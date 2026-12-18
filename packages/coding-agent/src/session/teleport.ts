/**
 * `/teleport <ssh-host>`: continue this session on another machine.
 *
 * {@link prepareTeleport} checks the host while the session still runs, so a refusal leaves it
 * untouched. {@link teleportSession} runs once the session was torn down as a process exit (as
 * `/restart` does): the interrupted turn and its subagents then go on through `omp --restore` on
 * the host, in a new Tern session there. Only the session travels: both checkouts must already be
 * at the same commit with no uncommitted tracked changes, and the host must run the same omp, Tern
 * and enabled plugins. Every difference is reported at once, so it can be fixed from this session.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { $which, errorMessage, NonZeroExitError, TempDir, VERSION } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { PluginManager } from "../extensibility/plugins/manager";
import type { SSHConnectionTarget } from "../ssh/connection-manager";
import { remoteHomeDirectory, runRemoteCommand, writeRemoteFile } from "../ssh/file-transfer";
import { quotePosixArgument as q } from "../utils/shell-quote";
import { readSessionHeaderId } from "./session-loader";
import { FileSessionStorage } from "./session-storage";
import { markSessionMoved, packSession } from "./session-transfer";

/**
 * User-facing refusal or failure of a teleport. `unconfirmed`: the host may have started the session
 * anyway (the connection dropped while Tern launched it), so it must not also continue here.
 */
export class TeleportError extends Error {
	constructor(
		message: string,
		readonly unconfirmed = false,
	) {
		super(message);
		this.name = "TeleportError";
	}
}

/** What {@link prepareTeleport} found on the host. */
export interface TeleportPlan {
	target: SSHConnectionTarget;
	/** The host account's HOME. */
	home: string;
	/** Directory the session continues in on the host. */
	cwd: string;
	/** Absolute paths on the host's login PATH. */
	omp: string;
	tern: string;
	/** The host account's login shell; it starts omp in the Tern pane so the pane gets the account's PATH. */
	shell: string;
	/** Local checkout's HEAD the host matched; `undefined` outside a git checkout. */
	head?: string;
}

/** Result of {@link teleportSession}. */
export interface TeleportResult {
	/** The session file on the host. */
	remoteSessionFile: string;
	/** The Tern session running it on the host. */
	ternSession: string;
	/** Why the local copy could not be marked stale, when it could not. */
	warning?: string;
}

/** Local checkout's HEAD and whether tracked files changed; `undefined` outside a git checkout. */
async function localHead(cwd: string, signal?: AbortSignal): Promise<{ head: string; dirty: boolean } | undefined> {
	const repo = vcs.git(cwd);
	if (!repo) return undefined;
	const [head, status] = await Promise.all([repo.headSha(signal), repo.statusSummary(signal)]);
	return { head: head ?? "", dirty: status.staged + status.unstaged > 0 };
}

/** This machine's `tern --version`; `undefined` without Tern here (nothing to match). */
async function localTernVersion(): Promise<string | undefined> {
	const tern = $which("tern");
	if (!tern) return undefined;
	const result = await $`${tern} --version`.quiet().nothrow();
	return result.exitCode === 0 ? result.text().trim() : undefined;
}

/** Enabled plugins as `name → version`, from `omp plugin list --json`'s `npm` list or {@link PluginManager.list}. */
function enabledPlugins(plugins: readonly { name: string; version: string; enabled?: boolean }[]): Map<string, string> {
	return new Map(plugins.filter(plugin => plugin.enabled !== false).map(plugin => [plugin.name, plugin.version]));
}

/** Report lines for what differs between this machine (`here`) and the host (`there`). */
export function toolsetDifferences(
	here: { omp: string; tern?: string; plugins: Map<string, string> },
	there: { omp?: string; tern?: string; plugins?: Map<string, string> },
): string[] {
	const lines: string[] = [];
	const differ = (label: string, a: string | undefined, b: string | undefined) => {
		if (a !== b) lines.push(`${label}: here ${a ?? "not installed"}, there ${b ?? "not installed"}`);
	};
	differ("omp", here.omp, there.omp);
	if (here.tern !== undefined) differ("tern", here.tern, there.tern);
	// Without omp there, its plugins are moot until it is installed.
	if (there.omp === undefined) return lines;
	if (!there.plugins) {
		lines.push("plugins: could not list them there (`omp plugin list --json` failed)");
		return lines;
	}
	for (const name of [...new Set([...here.plugins.keys(), ...there.plugins.keys()])].sort()) {
		differ(`plugin ${name}`, here.plugins.get(name), there.plugins.get(name));
	}
	return lines;
}

const REMOTE_TIMEOUT_MS = 2 * 60_000;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;

/** Parse `/teleport` arguments: `<ssh-host> [--cwd <remote-dir>]`. */
export function parseTeleportArgs(args: string): { host: string; cwd?: string } {
	const words = args.trim().split(/\s+/).filter(Boolean);
	const cwdIndex = words.indexOf("--cwd");
	let cwd: string | undefined;
	if (cwdIndex >= 0) {
		cwd = words[cwdIndex + 1];
		if (!cwd) throw new TeleportError("Usage: /teleport <ssh-host> [--cwd <remote-dir>]");
		words.splice(cwdIndex, 2);
	}
	if (words.length !== 1 || words[0].startsWith("-")) {
		throw new TeleportError("Usage: /teleport <ssh-host> [--cwd <remote-dir>]");
	}
	return { host: words[0], cwd };
}

/**
 * The host directory the session continues in: `requested` (absolute, or relative to the host's
 * HOME with `~/`), else `cwd` with the local HOME swapped for the host's (unchanged outside HOME).
 */
export function remoteCwdFor(cwd: string, remoteHome: string, requested?: string, localHome = os.homedir()): string {
	if (requested !== undefined) {
		if (requested === "~") return remoteHome;
		if (requested.startsWith("~/")) return path.posix.join(remoteHome, requested.slice(2));
		if (requested.startsWith("/")) return requested;
		throw new TeleportError(`--cwd must be absolute or start with ~/: ${requested}`);
	}
	const relative = path.relative(localHome, cwd);
	if (relative === "") return remoteHome;
	if (relative.startsWith("..") || path.isAbsolute(relative)) return cwd;
	return path.posix.join(remoteHome, ...relative.split(path.sep));
}

/** `key=value` facts the preflight prints; login-shell noise around them is ignored, the last value wins. */
function parseFacts(output: string): Map<string, string> {
	const facts = new Map<string, string>();
	for (const line of output.split("\n")) {
		const match = /^(missing|omp|tern|ompv|ternv|plugins|shell|head|dirty)=(.*)$/.exec(line.trim());
		if (match) facts.set(match[1], match[2]);
	}
	return facts;
}

/** A `command -v` answer that names an executable (not an alias, function or builtin). */
function executable(value: string | undefined): string | undefined {
	return value?.startsWith("/") ? value : undefined;
}

/** The host's enabled plugins from `omp plugin list --json` (newlines stripped); `undefined` if unreadable. */
function remotePlugins(json: string | undefined): Map<string, string> | undefined {
	if (!json) return undefined;
	try {
		const listed: { npm?: { name: string; version: string; enabled?: boolean }[] } = JSON.parse(json);
		return listed.npm ? enabledPlugins(listed.npm) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Check `host` can take this session: SSH works and the target directory exists; the host runs the
 * same omp, Tern and enabled plugins as here (from its login PATH); and when `cwd` is a git
 * checkout, both sides sit on the same commit with no uncommitted tracked changes. Throws
 * {@link TeleportError} listing every difference to fix.
 */
export async function prepareTeleport(
	host: string,
	cwd: string,
	options: { requestedCwd?: string; multiplexing: boolean; signal?: AbortSignal },
): Promise<TeleportPlan> {
	const { signal } = options;
	const target: SSHConnectionTarget = options.multiplexing
		? { name: host, host }
		: { name: host, host, multiplexing: false };
	let home: string;
	let facts: Map<string, string>;
	let remoteCwd: string;
	const [localState, localTern, localPlugins] = await Promise.all([
		localHead(cwd, signal),
		localTernVersion(),
		new PluginManager(cwd).list(),
	]);
	const localToolset = { omp: VERSION, tern: localTern, plugins: enabledPlugins(localPlugins) };
	try {
		home = await remoteHomeDirectory(target, { signal, timeoutMs: REMOTE_TIMEOUT_MS });
		remoteCwd = remoteCwdFor(cwd, home, options.requestedCwd);
		const preflight = [
			`cd -- ${q(remoteCwd)} 2>/dev/null || { echo missing=1; exit 0; }`,
			// The verified transfer shell may not read the profile that sets PATH; ask the login shell too.
			`omp=$(command -v omp || "$SHELL" -lc 'command -v omp')`,
			`tern=$(command -v tern || "$SHELL" -lc 'command -v tern')`,
			// printf, not echo: some shells' echo expands the backslash escapes JSON carries.
			`printf 'omp=%s\\ntern=%s\\nshell=%s\\n' "$omp" "$tern" "$SHELL"`,
			`case $omp in /*) printf 'ompv=%s\\nplugins=%s\\n' "$("$omp" --version 2>/dev/null | head -n 1)" "$("$omp" plugin list --json 2>/dev/null | tr -d '\\n')";; esac`,
			`case $tern in /*) printf 'ternv=%s\\n' "$("$tern" --version 2>/dev/null | head -n 1)";; esac`,
			'printf "head=%s\\n" "$(git rev-parse --verify -q HEAD 2>/dev/null)"',
			"git diff --quiet HEAD -- 2>/dev/null || echo dirty=1",
		].join("\n");
		facts = parseFacts(await runRemoteCommand(target, preflight, { signal, timeoutMs: REMOTE_TIMEOUT_MS }));
	} catch (error) {
		if (error instanceof TeleportError) throw error;
		throw new TeleportError(`Could not reach ${host} over SSH: ${errorMessage(error).trim()}`);
	}
	const where = `${host}:${remoteCwd}`;
	if (facts.has("missing")) throw new TeleportError(`${where} does not exist; pass --cwd <remote-dir>.`);
	const omp = executable(facts.get("omp"));
	const tern = executable(facts.get("tern"));
	// `omp --version` prints `omp/<version>`.
	const problems = toolsetDifferences(localToolset, {
		omp: omp ? facts.get("ompv")?.split("/").pop() || "unknown version" : undefined,
		tern: tern ? facts.get("ternv") || "unknown version" : undefined,
		plugins: remotePlugins(facts.get("plugins")),
	});
	// Tern runs the session there even when this machine has none to compare with.
	if (!tern && localToolset.tern === undefined) problems.push("tern: not installed there");
	if (localState) {
		const remoteHead = facts.get("head");
		if (localState.dirty) problems.push("this checkout has uncommitted changes; commit or stash them here");
		if (!remoteHead) problems.push(`${where} is not a git checkout`);
		else if (facts.has("dirty")) problems.push(`${where} has uncommitted changes; commit or stash them there`);
		else if (remoteHead !== localState.head) {
			problems.push(
				`git: here ${localState.head.slice(0, 12) || "no commit"}, there ${remoteHead.slice(0, 12)}; check out the same commit on both`,
			);
		}
	}
	if (problems.length > 0 || !omp || !tern) {
		// `omp`/`tern` missing always left a problem line; the check narrows their types.
		throw new TeleportError(
			`${host} does not match this machine; fix these, then /teleport again:\n${problems.map(line => `- ${line}`).join("\n")}`,
		);
	}
	return {
		target,
		home,
		cwd: remoteCwd,
		omp,
		tern,
		shell: executable(facts.get("shell")) ?? "/bin/sh",
		head: localState?.head,
	};
}

/**
 * Move the torn-down session at `sessionFile` (from local `cwd`) to `plan`'s host: pack it, upload
 * the archive, unpack it there, start `omp --restore` on it in a new Tern session, then mark the
 * local copy as moved. Holds the session's lease throughout so no other local omp resumes it meanwhile.
 * Throws before the host runs the session (the local copy as it was), or with `unconfirmed` set when
 * the host may run it.
 */
export async function teleportSession(
	plan: TeleportPlan,
	sessionFile: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<TeleportResult> {
	const id = await readSessionHeaderId(sessionFile);
	if (!id) throw new TeleportError(`Not an omp session file: ${sessionFile}`);
	const release = new FileSessionStorage().claimSession(id, sessionFile);
	if (!release) throw new TeleportError("Another omp process took over this session.");
	try {
		// The interrupted turn may have edited or committed files while the host was checked.
		const local = await localHead(cwd, signal);
		if (local?.dirty) throw new TeleportError("The interrupted turn left uncommitted changes here.");
		if (local?.head !== plan.head) {
			throw new TeleportError("The checkout moved to another commit while the host was checked.");
		}
		return await transfer(plan, sessionFile, id, signal);
	} finally {
		release();
	}
}

async function transfer(
	plan: TeleportPlan,
	sessionFile: string,
	id: string,
	signal?: AbortSignal,
): Promise<TeleportResult> {
	const host = plan.target.name;
	await using tmp = await TempDir.create("@omp-teleport-");
	const archive = path.join(tmp.path(), "session.tar");
	await packSession(sessionFile, archive);
	const remoteDir = path.posix.join(plan.home, ".omp", "teleport");
	const remoteArchive = path.posix.join(remoteDir, `${crypto.randomUUID()}.tar`);
	let remoteSessionFile: string | undefined;
	try {
		// The archive carries private transcripts: stage it in a directory only the account can read.
		// `remoteDir` is absolute, so it cannot read as an option; BSD chmod rejects `--`.
		await runRemoteCommand(plan.target, `mkdir -p ${q(remoteDir)} && chmod 700 ${q(remoteDir)}`, {
			signal,
			timeoutMs: REMOTE_TIMEOUT_MS,
		});
		await writeRemoteFile(plan.target, remoteArchive, await fs.readFile(archive), {
			signal,
			timeoutMs: UPLOAD_TIMEOUT_MS,
		});
		const unpacked = await runRemoteCommand(
			plan.target,
			`${q(plan.omp)} session unpack ${q(remoteArchive)} --cwd ${q(plan.cwd)}; s=$?; rm -f -- ${q(remoteArchive)}; exit $s`,
			{ signal, timeoutMs: REMOTE_TIMEOUT_MS },
		);
		remoteSessionFile = unpacked.trim().split("\n").at(-1)?.trim();
		if (!remoteSessionFile?.endsWith(".jsonl")) {
			throw new TeleportError(`omp on ${host} did not report the unpacked session: ${unpacked.trim()}`);
		}
	} catch (error) {
		if (error instanceof TeleportError) throw error;
		throw new TeleportError(`Could not copy the session to ${host}: ${errorMessage(error).trim()}`);
	}

	const ternSession = `teleport-${id}`;
	const launch = `exec ${q(plan.omp)} --restore ${q(remoteSessionFile)}`;
	try {
		// `tern new` needs the host's session daemon; `--login` starts it unless it runs (as a Tern window would).
		await runRemoteCommand(
			plan.target,
			`${q(plan.tern)} daemon --login && ${q(plan.tern)} new session ${q(ternSession)} --cwd ${q(plan.cwd)} --keep-open -- ${q(plan.shell)} -l -c ${q(launch)}`,
			{ signal, timeoutMs: REMOTE_TIMEOUT_MS },
		);
	} catch (error) {
		// A remote exit status means Tern refused; anything else (ssh's 255, a timeout) leaves it unknown.
		const refused = error instanceof NonZeroExitError && error.exitCode !== 255;
		const message = `Tern on ${host} did not confirm the session started: ${errorMessage(error).trim()}`;
		if (refused) throw new TeleportError(message);
		await markSessionMoved(sessionFile, host).catch(() => {});
		throw new TeleportError(message, true);
	}

	// The host runs the session now: a failure here must not continue it locally as well.
	let warning: string | undefined;
	try {
		await markSessionMoved(sessionFile, host);
	} catch (error) {
		warning = `could not mark the local copy as moved (${errorMessage(error)}); resuming it here would continue it twice.`;
	}
	return { remoteSessionFile, ternSession, warning };
}
