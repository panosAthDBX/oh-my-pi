/**
 * `/teleport <ssh-host>`: continue this session on another machine.
 *
 * {@link prepareTeleport} checks the host while the session still runs, so a refusal leaves it
 * untouched. {@link teleportSession} runs once the session was torn down as a process exit (as
 * `/restart` does): the interrupted turn and its subagents then go on through `omp --restore` on
 * the host, in a new Tern session there. The host must run the same omp, Tern and enabled plugins;
 * every difference is reported at once, so it can be fixed from this session.
 *
 * A git checkout travels through `origin`: the host gets a checkout if it has none (a worktree of
 * its clone of the repo, else a fresh clone), its own uncommitted work is saved on a pushed
 * `teleport-wip/*` branch, this checkout's changes are committed as WIP and pushed, and the host
 * checks out that exact commit. Nothing that looks like a credential is ever committed.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import { $which, errorMessage, NonZeroExitError, TempDir, VERSION } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { PluginManager } from "../extensibility/plugins/manager";
import { detectPastedSecrets } from "../secrets/detect";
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
	/** What preparing the host's checkout changed there. */
	notes: string[];
}

/** Result of {@link teleportSession}. */
export interface TeleportResult {
	/** The session file on the host. */
	remoteSessionFile: string;
	/** The Tern session running it on the host. */
	ternSession: string;
	/** Why the local copy could not be marked stale, when it could not. */
	warning?: string;
	/** What syncing this checkout changed here and on origin. */
	notes: string[];
}

/** Largest untracked file the credential scan reads; bigger ones are data, not configuration. */
const SCAN_FILE_BYTES = 1024 * 1024;
const SCAN_DIFF_BYTES = 64 * 1024 * 1024;

/** Added lines of a unified diff, per file. */
function addedLines(diff: string): Map<string, string> {
	const added = new Map<string, string[]>();
	let lines: string[] | undefined;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+++ ")) {
			const file = line.slice(4).replace(/^b\//, "");
			lines = file === "/dev/null" ? undefined : (added.get(file) ?? []);
			if (lines) added.set(file, lines);
		} else if (line.startsWith("+") && lines) {
			lines.push(line.slice(1));
		}
	}
	return new Map([...added].map(([file, text]) => [file, text.join("\n")]));
}

/** Files whose text holds a known credential shape (only names: values are never reported). */
function credentialHits(files: Map<string, string>): string[] {
	// Entropy alone flags hashes and lockfiles; only known credential shapes block a push.
	return [...files]
		.filter(([, text]) => detectPastedSecrets(text).some(span => span.kind !== "high-entropy"))
		.map(([file]) => file);
}

/** Credential hits in a unified diff's added lines. */
export function credentialsInDiff(diff: string): string[] {
	return credentialHits(addedLines(diff));
}

/** Credential hits in what committing every change of `repo` (untracked files included) would add. */
async function localCredentialHits(repo: VcsGitRepo, signal?: AbortSignal): Promise<string[]> {
	const files = addedLines(await repo.diffText({ base: "HEAD", maxBytes: SCAN_DIFF_BYTES }, signal));
	const root = repo.info().repoRoot;
	for (const file of await repo.lsFiles(true, true, signal)) {
		const blob = Bun.file(path.join(root, file));
		if (blob.size <= SCAN_FILE_BYTES) files.set(file, await blob.text());
	}
	return credentialHits(files);
}

/** Git ref-safe timestamp for branch names. */
function stamp(): string {
	return new Date().toISOString().replace(/[:.]/g, "-");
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
 * Shell script that gives the host a checkout at `root` (the repo root holding the session's `cwd`):
 * a worktree of the host's clone at `primary` when that exists, else a clone of `origin`. Uncommitted
 * work already there is committed on a new `teleport-wip/<stamp>` branch and pushed to origin.
 * Prints `note=` lines saying what it changed.
 */
export function hostCheckoutScript(p: {
	root: string;
	cwd: string;
	primary?: string;
	origin: string;
	stamp: string;
	from: string;
}): string {
	const wip = `teleport-wip/${p.stamp}`;
	const primary = p.primary ? q(p.primary) : "''";
	return [
		"set -e",
		"export GIT_TERMINAL_PROMPT=0",
		`if [ ! -e ${q(p.root)} ]; then`,
		`  if [ -n ${primary} ] && git -C ${primary} rev-parse --git-dir >/dev/null 2>&1; then`,
		`    git -C ${primary} worktree add -q --detach ${q(p.root)}`,
		`    printf 'note=%s\\n' ${q(`created ${p.root} as a worktree of ${p.primary}`)}`,
		"  else",
		`    git clone -q ${q(p.origin)} ${q(p.root)}`,
		`    printf 'note=%s\\n' ${q(`cloned origin into ${p.root}`)}`,
		"  fi",
		"fi",
		`cd ${q(p.cwd)}`,
		'if [ -n "$(git status --porcelain)" ]; then',
		`  git switch -q -c ${q(wip)}`,
		"  git add -A",
		`  git -c commit.gpgsign=false commit -q --no-verify -m ${q(`WIP saved by /teleport from ${p.from}`)}`,
		`  git push -q origin ${q(`${wip}:refs/heads/${wip}`)}`,
		`  printf 'note=%s\\n' ${q(`saved its uncommitted changes on ${wip}, pushed to origin`)}`,
		"fi",
	].join("\n");
}

/**
 * Shell script that checks the host's `cwd` out at `head` on `branch`, fetched from origin. A host
 * `branch` holding commits `head` lacks is first kept as `teleport-saved/<branch>-<stamp>`.
 */
export function hostSyncScript(p: { cwd: string; branch: string; head: string; stamp: string }): string {
	const ref = q(`refs/heads/${p.branch}`);
	const saved = `teleport-saved/${p.branch}-${p.stamp}`;
	return [
		"set -e",
		"export GIT_TERMINAL_PROMPT=0",
		`cd ${q(p.cwd)}`,
		`git fetch -q origin ${ref}`,
		`git cat-file -e ${q(`${p.head}^{commit}`)}`,
		`if git rev-parse -q --verify ${ref} >/dev/null && ! git merge-base --is-ancestor ${ref} ${q(p.head)}; then`,
		`  git branch -f ${q(saved)} ${ref}`,
		`  printf 'note=%s\\n' ${q(`kept its diverged ${p.branch} as ${saved}`)}`,
		"fi",
		`git checkout -q -B ${q(p.branch)} ${q(p.head)}`,
	].join("\n");
}

/**
 * Commit every change of `repo` (untracked files included, ignored ones not) as WIP, then push its
 * branch (`teleport/<id>` when detached) to origin. Refuses, committing nothing, when a change looks
 * like a credential.
 */
export async function pushCheckout(
	repo: VcsGitRepo,
	host: string,
	id: string,
	signal?: AbortSignal,
): Promise<{ branch: string; head: string; notes: string[] }> {
	const notes: string[] = [];
	if (await repo.isDirty(signal)) {
		const hits = await localCredentialHits(repo, signal);
		if (hits.length > 0) throw new TeleportError(`Not committing ${hits.join(", ")}: it looks like a credential.`);
		await repo.stageFiles([], signal);
		const sha = await repo.commitCreate(`WIP: /teleport to ${host}`, { noVerify: true }, signal);
		notes.push(`Committed this checkout's changes as WIP ${sha.slice(0, 12)}.`);
	}
	const head = await repo.headSha(signal);
	if (!head) throw new TeleportError("This checkout has no commit to push.");
	const branch = (await repo.currentBranch(signal)) ?? `teleport/${id}`;
	try {
		await repo.push({ remote: "origin", refspec: `HEAD:refs/heads/${branch}` }, signal);
	} catch (error) {
		throw new TeleportError(`Could not push ${branch} to origin: ${errorMessage(error).trim()}`);
	}
	notes.push(`Pushed ${branch} (${head.slice(0, 12)}) to origin.`);
	return { branch, head, notes };
}

/** `note=` lines a host script printed. */
function notesOf(output: string): string[] {
	return output
		.split("\n")
		.filter(line => line.startsWith("note="))
		.map(line => line.slice(5));
}

/**
 * Check `host` can take this session: SSH works; the host runs the same omp, Tern and enabled
 * plugins as here (from its login PATH); and nothing to sync looks like a credential. Throws
 * {@link TeleportError} listing every difference to fix, changing nothing. Then, for a git
 * checkout, prepares the host's (see {@link hostCheckoutScript}).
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
	let remoteRoot = "";
	let remotePrimary: string | undefined;
	const repo = vcs.git(cwd);
	const [localTern, localPlugins, origin, localHeadSha, localHits] = await Promise.all([
		localTernVersion(),
		new PluginManager(cwd).list(),
		repo?.remoteUrl("origin", signal),
		repo?.headSha(signal),
		repo ? localCredentialHits(repo, signal) : [],
	]);
	const localToolset = { omp: VERSION, tern: localTern, plugins: enabledPlugins(localPlugins) };
	try {
		home = await remoteHomeDirectory(target, { signal, timeoutMs: REMOTE_TIMEOUT_MS });
		remoteCwd = remoteCwdFor(cwd, home, options.requestedCwd);
		if (repo) {
			// A session in a subdirectory: the host checkout's root sits as far above its cwd.
			const relative = path.relative(repo.info().repoRoot, cwd).split(path.sep).join("/");
			remoteRoot =
				relative && remoteCwd.endsWith(`/${relative}`) ? remoteCwd.slice(0, -relative.length - 1) : remoteCwd;
			const primary = repo.linkedWorktree()?.primaryRoot;
			remotePrimary = primary && remoteCwdFor(primary, home);
		}
		const preflight = [
			`if cd ${q(remoteCwd)} 2>/dev/null; then here=1; else echo missing=1; cd; here=; fi`,
			// The verified transfer shell may not read the profile that sets PATH; ask the login shell too.
			`omp=$(command -v omp || "$SHELL" -lc 'command -v omp')`,
			`tern=$(command -v tern || "$SHELL" -lc 'command -v tern')`,
			// printf, not echo: some shells' echo expands the backslash escapes JSON carries.
			`printf 'omp=%s\\ntern=%s\\nshell=%s\\n' "$omp" "$tern" "$SHELL"`,
			`case $omp in /*) printf 'ompv=%s\\nplugins=%s\\n' "$("$omp" --version 2>/dev/null | head -n 1)" "$("$omp" plugin list --json 2>/dev/null | tr -d '\\n')";; esac`,
			`case $tern in /*) printf 'ternv=%s\\n' "$("$tern" --version 2>/dev/null | head -n 1)";; esac`,
			'if [ -n "$here" ]; then',
			'  printf "head=%s\\n" "$(git rev-parse --verify -q HEAD 2>/dev/null)"',
			'  [ -z "$(git status --porcelain 2>/dev/null)" ] || echo dirty=1',
			"fi",
		].join("\n");
		facts = parseFacts(await runRemoteCommand(target, preflight, { signal, timeoutMs: REMOTE_TIMEOUT_MS }));
	} catch (error) {
		if (error instanceof TeleportError) throw error;
		throw new TeleportError(`Could not reach ${host} over SSH: ${errorMessage(error).trim()}`);
	}
	const where = `${host}:${remoteCwd}`;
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
	if (!repo) {
		if (facts.has("missing")) problems.push(`${where} does not exist; pass --cwd <remote-dir>`);
	} else {
		if (!origin) problems.push("this checkout has no origin remote to sync the host through");
		if (!localHeadSha) problems.push("this checkout has no commit yet");
		for (const hit of localHits) problems.push(`here, ${hit} looks like it holds a credential; remove or ignore it`);
		if (!facts.has("missing") && !facts.get("head")) problems.push(`${where} exists but is not a git checkout`);
		if (facts.has("dirty")) {
			for (const hit of await hostCredentialHits(target, remoteCwd, signal)) {
				problems.push(`on ${host}, ${hit} looks like it holds a credential; remove or ignore it there`);
			}
		}
	}
	if (problems.length > 0 || !omp || !tern) {
		// `omp`/`tern` missing always left a problem line; the check narrows their types.
		throw new TeleportError(
			`${host} does not match this machine; fix these, then /teleport again:\n${problems.map(line => `- ${line}`).join("\n")}`,
		);
	}
	let notes: string[] = [];
	if (repo && origin) {
		const script = hostCheckoutScript({
			root: remoteRoot,
			cwd: remoteCwd,
			primary: remotePrimary,
			origin,
			stamp: stamp(),
			from: os.hostname(),
		});
		try {
			notes = notesOf(await runRemoteCommand(target, script, { signal, timeoutMs: UPLOAD_TIMEOUT_MS }));
		} catch (error) {
			throw new TeleportError(`Could not prepare the checkout on ${host}: ${errorMessage(error).trim()}`);
		}
	}
	return {
		target,
		home,
		cwd: remoteCwd,
		omp,
		tern,
		shell: executable(facts.get("shell")) ?? "/bin/sh",
		notes: notes.map(note => `${host}: ${note}`),
	};
}

/** Credential hits in what committing every change at the host's `cwd` would add; reads only. */
async function hostCredentialHits(target: SSHConnectionTarget, cwd: string, signal?: AbortSignal): Promise<string[]> {
	// A scratch index stages untracked files for the diff without touching the host's own index.
	const script = [
		"set -e",
		`cd ${q(cwd)}`,
		"index=$(mktemp); trap 'rm -f \"$index\"' EXIT",
		'cp "$(git rev-parse --git-path index)" "$index" 2>/dev/null || true',
		"GIT_INDEX_FILE=$index git add -A",
		"GIT_INDEX_FILE=$index git diff --cached --no-color --no-ext-diff",
	].join("\n");
	try {
		return credentialsInDiff(await runRemoteCommand(target, script, { signal, timeoutMs: REMOTE_TIMEOUT_MS }));
	} catch (error) {
		throw new TeleportError(
			`Could not scan the uncommitted changes on ${target.name}: ${errorMessage(error).trim()}`,
		);
	}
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
		// Committed only now: the interrupted turn may have changed files until the teardown.
		const repo = vcs.git(cwd);
		const notes: string[] = [];
		if (repo) {
			const pushed = await pushCheckout(repo, plan.target.name, id, signal);
			notes.push(...pushed.notes);
			const script = hostSyncScript({ cwd: plan.cwd, branch: pushed.branch, head: pushed.head, stamp: stamp() });
			try {
				const output = await runRemoteCommand(plan.target, script, { signal, timeoutMs: REMOTE_TIMEOUT_MS });
				notes.push(...notesOf(output).map(note => `${plan.target.name}: ${note}`));
			} catch (error) {
				throw new TeleportError(
					`Could not check out ${pushed.branch} on ${plan.target.name}: ${errorMessage(error).trim()}`,
				);
			}
		}
		return { ...(await transfer(plan, sessionFile, id, signal)), notes };
	} finally {
		release();
	}
}

async function transfer(
	plan: TeleportPlan,
	sessionFile: string,
	id: string,
	signal?: AbortSignal,
): Promise<Omit<TeleportResult, "notes">> {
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
