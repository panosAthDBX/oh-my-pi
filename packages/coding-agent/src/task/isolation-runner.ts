/**
 * Reusable isolation lifecycle for subagent execution.
 *
 * Both `TaskTool` and the eval `agent()` bridge spawn subagents that can run
 * inside a copy-on-write worktree, capture their changes, and (optionally)
 * apply those changes back to the parent repo. The orchestration is identical
 * for both callers; this module hosts the shared lifecycle so eval `agent()`
 * does not need to round-trip through `TaskTool.#runSpawn`.
 *
 * Shape:
 *   1. {@link prepareIsolationContext} — resolve the git root.
 *   2. {@link runIsolatedSubprocess}    — start worktree, capture its
 *                                        baseline, run, capture changes, and
 *                                        transfer cleanup ownership.
 *   3. {@link mergeIsolatedChanges}     — apply captured changes back to the
 *                                        parent repo (skip when the caller
 *                                        opted out).
 *
 * Step 1 happens once per top-level call; steps 2 and 3 are per-spawn.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type * as natives from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { logger, postmortem, prompt } from "@oh-my-pi/pi-utils";
import isolationErrorTemplate from "../prompts/tools/isolation-error.md" with { type: "text" };
import isolationSummaryTemplate from "../prompts/tools/isolation-summary.md" with { type: "text" };
import {
	AgentIdOwnedError,
	AgentLifecycleManager,
	freeAgentIdForSpawn,
	releaseLaunchAfter,
} from "../registry/agent-lifecycle";
import { AgentRegistry } from "../registry/agent-registry";
import { readSnapshot } from "../commit/selective/journal";
import type { FileChangeReport, ToolSession } from "../tools";
import { generateCommitMessage } from "../utils/commit-message-generator";
import { patchSectionPaths, splitPatchSections } from "../utils/git-diff-paths";
import { trackLateCleanup } from "../utils/late-cleanup";
import { withRepoLock } from "../utils/repo-lock";
import type { ExecutorOptions } from "./executor";
import { runSubprocess } from "./executor";
import { ISOLATION_OWNER_FILE, needsNativeTeardown, writeRetainedBackend } from "./isolation-ownership";
import type { NestedRepoPatch, SingleResult } from "./task-details";
import {
	applyNestedPatches,
	captureDeltaPatch,
	captureIsolationBaseline,
	cleanupIsolation,
	cleanupTaskBranches,
	type CommitToBranchResult,
	commitToBranch,
	type DeltaPatchResult,
	ensureIsolation,
	formatIsolationBackend,
	getRepoRoot,
	mergeTaskBranches,
	type WorktreeBaseline,
} from "./worktree";
import { getWorkspaceLifecycleService } from "./workspace-lifecycle";

import { cfgTaskIsolationCommits } from "./settings";

type IsoBackendKind = natives.IsoBackendKind;

/** Which isolation outcome `isolation-summary.md` should describe. */
export type IsolationSummaryKind =
	| "captured"
	| "capture-error"
	| "nested-apply-failed"
	| "not-applied"
	| "branch-merge-failed"
	| "branch-capture-failed"
	| "merge-error";

/** Context for `isolation-summary.md`; unused fields are simply absent. */
export interface IsolationSummaryContext {
	kind: IsolationSummaryKind;
	branchName?: string;
	/** Root patch path, only when it holds changes. */
	rootPatchPath?: string;
	nestedCount?: number;
	nestedPatchPaths?: string[];
	error?: string;
	conflict?: string;
}

/**
 * Render one isolation outcome as the model-facing suffix appended to a task
 * result. Always starts with a blank line so it separates from the output it
 * follows.
 */
export function renderIsolationSummary(context: IsolationSummaryContext): string {
	return `\n\n${prompt.render(isolationSummaryTemplate, { ...context })}`;
}

/**
 * Record artifact locations for `agent://` and mark the result as an isolated run. A result with none records
 * nothing: a launch refused for an id another agent holds wrote none, and the record under the id is that agent's.
 */
function rememberAgentArtifacts(result: SingleResult): SingleResult {
	const { outputPath, patchPath, branchName, nestedPatchPaths } = result;
	if ([outputPath, patchPath, branchName, nestedPatchPaths].some(location => location !== undefined)) {
		AgentRegistry.global().setHistory(result.id, { outputPath, patchPath, branchName, nestedPatchPaths });
	}
	return { ...result, isolated: true };
}

/**
 * Decide the fate of a half-built task branch after apply-back threw.
 *
 * Returns the branch name when it carries at least one commit past `baseSha`
 * — the caller must keep it, because the isolation worktree that also held
 * those objects is about to be torn down. Returns `undefined` after deleting
 * a branch that is absent, empty, or still pinned at the baseline, preserving
 * the original stale-branch cleanup for the cases where nothing is at stake.
 *
 * `revList.range` throws when the branch does not exist, which is the common
 * "commitToBranch failed before it created anything" path; that is treated as
 * "nothing to rescue" only after confirming the ref is absent. Other probe
 * failures preserve the branch because deleting it could lose the only reachable
 * copy of the agent's commits.
 */
async function rescueTaskBranch(repoRoot: string, branchName: string, baseSha: string): Promise<string | undefined> {
	const repo = vcs.git(repoRoot);
	try {
		const carriedCommits = (await vcs.requireGit(repoRoot).revListRange(baseSha, branchName)).length;
		if (carriedCommits > 0) return branchName;
	} catch {
		try {
			if (await repo?.refExists(`refs/heads/${branchName}`)) return branchName;
		} catch {
			// An inconclusive recovery probe must never risk deleting the only ref.
			return branchName;
		}
	}
	try {
		await repo?.deleteBranch(branchName, true);
	} catch {
		// Best-effort cleanup matches the old façade's tryDelete semantics.
	}
	return undefined;
}

/** Resolved repo shared by every isolated spawn in a single call. */
export interface IsolationContext {
	repoRoot: string;
}

/**
 * Resolve the git repo root isolated spawns are copied from and merged back
 * into. Throws when the cwd is not inside a git repository; callers surface
 * the error as a task-tool failure. Each spawn captures its own baseline from
 * its isolation copy (see {@link captureIsolationBaseline}).
 */
export async function prepareIsolationContext(cwd: string): Promise<IsolationContext> {
	return { repoRoot: await getRepoRoot(cwd) };
}

/** Fingerprint of a captured delta, used to skip re-committing an unchanged workspace on release. */
function deltaFingerprint(rootPatch: string, nestedPatches: readonly NestedRepoPatch[]): bigint | number {
	let key = rootPatch;
	for (const { relativePath, patch } of nestedPatches) key += `\0${relativePath}\0${patch}`;
	return Bun.hash(key);
}

/** Build a commit-message callback for branch/nested commits; `undefined` ⇒ fall back to generic message. */
export type BuildCommitMessage = () => undefined | ((diff: string) => Promise<string | null>);

/**
 * Construct the commit-message factory used by isolation branch commits and
 * nested-repo patch commits. Returns a closure that, each time it's called,
 * either yields an AI-backed `(diff) => Promise<string|null>` callback (when
 * `task.isolation.commits === "ai"` and a model registry is available) or
 * `undefined` so the caller falls back to a generic commit message.
 *
 * Centralized so `TaskTool` and the eval `agent()` bridge share one wiring;
 * a drift here previously meant the two callers built subtly different
 * generators for the same setting.
 */
export function makeIsolationCommitMessage(session: ToolSession): BuildCommitMessage {
	return () => {
		const style = cfgTaskIsolationCommits.get(session.settings);
		if (style !== "ai" || !session.modelRegistry) return undefined;
		const registry = session.modelRegistry;
		const settings = session.settings;
		const sessionId = session.getSessionId?.() ?? undefined;
		return async (diff: string) =>
			generateCommitMessage(
				diff,
				registry,
				settings,
				sessionId,
				session.getActiveModel?.()?.provider,
				session.sessionManager,
			);
	};
}

export interface IsolatedRunOptions {
	/**
	 * Base run options handed to the subagent subprocess. This helper sets
	 * `worktree`, clears prepared/path extension preloads and custom-tool paths
	 * (isolated runs re-discover inside the worktree), and forwards everything
	 * else unchanged.
	 */
	baseOptions: ExecutorOptions;
	/** Context returned by {@link prepareIsolationContext}. */
	context: IsolationContext;
	/** Materialises the run's workspace: {@link nativeWorkspace} or `ovnfsWorkspace` (`./ovnfs`). */
	openWorkspace: OpenWorkspace;
	/** Stable id used as the isolation worktree namespace and as the branch suffix. */
	agentId: string;
	/** Merge mode driving how changes are captured ("branch" commits, "patch" diffs). */
	mergeMode: "patch" | "branch";
	/** Output dir for `${agentId}.patch` artifacts (patch mode and branch-mode commit failures). */
	artifactsDir: string;
	/** Human description carried onto the branch commit (branch mode). */
	description?: string;
	/** Build a commit-message callback (`task.isolation.commits === "ai"`). */
	buildCommitMessage?: BuildCommitMessage;
	/**
	 * Construct a `SingleResult` when isolation setup throws — the caller has
	 * the full metadata (index, agent, assignment, modelOverride) needed to
	 * build a result shape consistent with their non-isolated path.
	 */
	buildFailureResult: (err: unknown) => SingleResult;
	/** Observe the real child result before post-run isolation work. */
	onSubprocessResult?: (result: SingleResult) => void;
	/** Explicit commit-ish to materialise the workspace at instead of the root working tree. */
	baseline?: string;
}

async function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
	const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", windowsHide: true });
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { ok: code === 0, out: (code === 0 ? stdout : stderr || stdout).trim() };
}

/** Resolve a task `baseline` commit-ish in the source repo, or throw naming it. */
async function resolveBaselineCommit(repoRoot: string, baseline: string): Promise<string> {
	const resolved = baseline.trim()
		? await git(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${baseline}^{commit}`])
		: { ok: false, out: "empty baseline" };
	if (!resolved.ok) {
		throw new Error(`Task baseline "${baseline}" does not resolve to a commit in ${repoRoot}: ${resolved.out}`);
	}
	return resolved.out;
}

/**
 * Move a fresh isolation copy onto exactly `commit`: tracked files forced to
 * the commit, non-ignored untracked files (nested repos included) removed,
 * ignored files kept, then verified clean so no root working-tree state leaks
 * into the successor.
 */
async function materializeBaselineCommit(dir: string, commit: string, requested: string): Promise<void> {
	for (const args of [
		["checkout", "--quiet", "--detach", "--force", commit],
		["clean", "-ffdq"],
	]) {
		const step = await git(dir, args);
		if (!step.ok) throw new Error(`Task baseline "${requested}" could not be checked out: ${step.out}`);
	}
	const head = await git(dir, ["rev-parse", "HEAD"]);
	const status = await git(dir, ["status", "--porcelain", "-uall"]);
	if (head.out !== commit || !status.ok || status.out !== "") {
		throw new Error(`Task baseline "${requested}" did not materialise cleanly at ${commit} (HEAD ${head.out})`);
	}
}

/**
 * Write each nested-repo patch to `${artifactsDir}/${agentId}.nested-<n>-<path>.patch`
 * and return the paths. Throws on the first write failure: the caller must
 * then keep the isolation workspace alive, because it is the only other copy.
 * Every attempted destination is removed best-effort on failure — including
 * the in-progress file, which `Bun.write` may have created or truncated
 * before rejecting — so a half-written set cannot be mistaken for the
 * complete capture by the persisted-agent scanner.
 */
export async function persistNestedPatches(
	artifactsDir: string,
	agentId: string,
	nestedPatches: readonly NestedRepoPatch[],
): Promise<string[]> {
	const saved: string[] = [];
	try {
		for (const [index, nestedPatch] of nestedPatches.entries()) {
			const destination = path.join(
				artifactsDir,
				`${agentId}.nested-${index}-${nestedPatch.relativePath.replace(/[^a-zA-Z0-9._-]/g, "_") || "root"}.patch`,
			);
			// Track before writing: a mid-write failure (ENOSPC, quota) can
			// leave a truncated file behind, and `force: true` makes removing
			// a never-created path a no-op.
			saved.push(destination);
			await Bun.write(destination, nestedPatch.patch);
		}
	} catch (error) {
		await Promise.all(saved.map(file => fs.rm(file, { force: true }).catch(() => undefined)));
		throw error;
	}
	return saved;
}

interface IsolationPatchArtifacts {
	patchPath: string;
	hasRootChanges: boolean;
	nestedPatches: NestedRepoPatch[];
	nestedPatchPaths: string[];
}

interface IsolationPatchCapture {
	artifacts: IsolationPatchArtifacts;
	/** The delta written. */
	delta: DeltaPatchResult;
	/** {@link deltaFingerprint} of the written delta. */
	fingerprint: bigint | number;
}

/**
 * Capture the isolation delta and write every part of it to disk — the root
 * patch and one file per nested repo — before the caller tears the workspace
 * down. Throws when any write fails so nothing captured is ever the only copy.
 */
async function writeIsolationPatch(
	changes: RunChanges,
	artifactsDir: string,
	agentId: string,
): Promise<IsolationPatchCapture> {
	const delta = await changes.delta();
	const patchPath = path.join(artifactsDir, `${agentId}.patch`);
	await Bun.write(patchPath, delta.rootPatch);
	const nestedPatchPaths = await persistNestedPatches(artifactsDir, agentId, delta.nestedPatches);
	return {
		artifacts: {
			patchPath,
			hasRootChanges: delta.rootPatch.trim().length > 0,
			nestedPatches: delta.nestedPatches,
			nestedPatchPaths,
		},
		delta,
		fingerprint: deltaFingerprint(delta.rootPatch, delta.nestedPatches),
	};
}

/** How an isolated run's changes are read: relative to the state its workspace opened in. */
interface RunChanges {
	/** Every change since the workspace opened. */
	delta(): Promise<DeltaPatchResult>;
	/** The baseline the workspace opened in, for branch commits. */
	baseline(): Promise<WorktreeBaseline>;
	/** HEAD of the baseline taken at start; absent when the workspace keeps its own starting state. */
	headCommit?: string;
}

/** Holds, in a workspace's base dir, the baseline its run's changes are read against (see {@link spillBaseline}). */
const BASELINE_SPILL_FILE = ".omp-isolation-baseline.json";

/** Reader of a spilled baseline. Module-level, so the reader's scope holds `file` alone. */
function spilledBaseline(file: string): () => Promise<WorktreeBaseline> {
	return () => Bun.file(file).json();
}

/**
 * Write `baseline` to `file` and return its reader, so a run kept leased or alive until release does not hold
 * the snapshot (staged and unstaged diffs plus every untracked byte, up to the budget per repo) in memory.
 * A failed write keeps the baseline in memory instead of failing the run.
 */
async function spillBaseline(file: string, baseline: WorktreeBaseline): Promise<() => Promise<WorktreeBaseline>> {
	try {
		await Bun.write(file, JSON.stringify(baseline), { createPath: false });
		return spilledBaseline(file);
	} catch (error) {
		logger.warn("isolation baseline spill failed; keeping it in memory", {
			file,
			error: error instanceof Error ? error.message : String(error),
		});
		return async () => baseline;
	}
}

/**
 * Read `workspace`'s changes. A workspace that keeps its own starting state
 * ({@link IsolationWorkspace.start}) needs nothing taken now, unless `fromStart`
 * is false (the checkout was moved off that state); any other gets its baseline
 * captured before the run begins. Either baseline is kept in `spillFile`.
 */
async function trackChanges(
	workspace: IsolationWorkspace,
	repoRoot: string,
	fromStart: boolean,
	spillFile: string,
): Promise<RunChanges> {
	const start = fromStart ? workspace.start : undefined;
	if (!start) {
		const captured = await captureIsolationBaseline(workspace.dir, repoRoot);
		const baseline = await spillBaseline(spillFile, captured);
		return {
			delta: async () => captureDeltaPatch(workspace.dir, await baseline()),
			baseline,
			headCommit: captured.root.headCommit,
		};
	}
	let pending: Promise<() => Promise<WorktreeBaseline>> | undefined;
	const baseline = async (): Promise<WorktreeBaseline> => {
		pending ??= start.baseline().then(
			read => spillBaseline(spillFile, read),
			(err: unknown) => {
				pending = undefined;
				throw err;
			},
		);
		return (await pending)();
	};
	return {
		delta: async () => {
			const rootPatch = await start.rootPatch();
			if (rootPatch !== undefined) return { rootPatch, nestedPatches: [] };
			return captureDeltaPatch(workspace.dir, await baseline());
		},
		baseline,
	};
}

/**
 * The lease's baseline commit for a workspace that took no baseline at start (an ovnfs
 * capture): its checkout's HEAD when it reads as a repository, else "" — lease metadata
 * must never fail the run.
 */
async function checkoutHead(dir: string): Promise<string> {
	try {
		return (await vcs.git(dir)?.headSha()) ?? "";
	} catch {
		return "";
	}
}

/**
 * Move a retained isolation workspace out of its deterministic
 * (`repoRoot` + agent id) slot into a globally unique sibling, so a later
 * isolated run with the same id cannot wipe it: `ensureIsolation`
 * unconditionally removes the deterministic base dir before writing its
 * owner marker. The owner marker, `m` mount, and backend sidecar move along,
 * so `omp worktree clear` still classifies and reclaims the workspace with
 * native teardown. Backends needing it (mounts, Btrfs subvolumes) record the
 * sidecar BEFORE the move so it travels atomically — a crash between rename
 * and a later write would leave a mounted workspace with a dead owner and
 * no metadata, and cleanup would traverse the live mount.
 */
export interface RetainedWorkspace {
	/** Workspace path to report (unique sibling on success, original dir when the move fails). */
	dir: string;
	/** Ownership record directory when it is separate from the checkout. */
	baseDir?: string;
	/**
	 * False when cleanup metadata is missing that `clear` would need: the
	 * sidecar could not be written (plausible under the same disk pressure
	 * that forced retention). The error must then say the mount needs a
	 * manual unmount instead of advertising plain `worktree clear`.
	 */
	sidecarOk: boolean;
}

export async function retainIsolationWorkspace(
	isolationDir: string,
	backend?: natives.IsoBackendKind,
	assertOwnership?: () => void,
): Promise<RetainedWorkspace> {
	assertOwnership?.();
	const baseDir = path.dirname(isolationDir);
	const needsSidecar = backend !== undefined && needsNativeTeardown(backend);
	let sidecarOk = !needsSidecar;
	if (needsSidecar && backend !== undefined) {
		try {
			await writeRetainedBackend(baseDir, backend);
			sidecarOk = true;
		} catch {
			sidecarOk = false;
		}
	}
	const retainedBase = await vacateIsolationSlot(baseDir, assertOwnership);
	return { dir: retainedBase ? path.join(retainedBase, path.basename(isolationDir)) : isolationDir, sidecarOk };
}

/**
 * Move a task-isolation base dir out of its deterministic slot into a unique
 * sibling and return the sibling, or `undefined` when the move keeps failing
 * (the workspace then stays where it is).
 */
export async function vacateIsolationSlot(baseDir: string, assertOwnership?: () => void): Promise<string | undefined> {
	const retainedBase = `${baseDir}.retained-${Date.now().toString(36)}-${Math.floor(Math.random() * 2 ** 32).toString(16)}`;
	// A valid move can still fail transiently (Windows AV/indexer locks);
	// retry briefly before conceding the deterministic slot.
	for (let attempt = 0; attempt < 3; attempt++) {
		assertOwnership?.();
		try {
			await fs.rename(baseDir, retainedBase);
			return retainedBase;
		} catch {
			if (attempt < 2) await Bun.sleep(25);
		}
	}
	return undefined;
}

/**
 * The state a workspace opened in, kept by the workspace itself (an ovnfs
 * checkout's capture), so the runner need not take a baseline when it opens.
 */
export interface WorkspaceStart {
	/**
	 * The root repo's changes since the workspace opened, as `git diff --binary`
	 * writes them; `undefined` when only git can tell (they are then diffed
	 * against {@link baseline}).
	 */
	rootPatch(): Promise<string | undefined>;
	/** The baseline the workspace opened in, read from a copy of that state; for branch commits. */
	baseline(): Promise<WorktreeBaseline>;
}

/**
 * The checkout an isolated run works in, from materialisation to teardown:
 * a native copy or mount ({@link nativeWorkspace}) or an ovnfs checkout
 * (`ovnfsWorkspace` in `./ovnfs`). Capture and merge only see {@link dir}.
 */
export interface IsolationWorkspace {
	/** The checkout the subagent runs in. */
	readonly dir: string;
	/** Set when the workspace keeps the state it opened in; then no baseline is taken at start. */
	readonly start?: WorkspaceStart;
	/** Backend label recorded in the workspace lifecycle lease. */
	readonly backend?: string;
	/** Ownership record directory when it is separate from the checkout. */
	readonly baseDir?: string;
	/** Keep the workspace past the run (its changes could not be captured) and say where it stays. */
	retain(assertOwnership?: () => void): Promise<RetainedWorkspace>;
	/** Tear the workspace down. */
	cleanup(): Promise<void>;
}

/** Opens the workspace of one isolated run in `repoRoot` for agent `agentId`. */
export type OpenWorkspace = (repoRoot: string, agentId: string) => Promise<IsolationWorkspace>;

/** Workspaces materialised by the natives PAL, `backend` a hint (`undefined` ⇒ the resolver picks). */
export function nativeWorkspace(backend: IsoBackendKind | undefined): OpenWorkspace {
	return async (repoRoot, agentId) => {
		const handle = await ensureIsolation(repoRoot, agentId, backend);
		return {
			dir: handle.mergedDir,
			backend: formatIsolationBackend(handle.backend),
			retain: assertOwnership => retainIsolationWorkspace(handle.mergedDir, handle.backend, assertOwnership),
			cleanup: () => cleanupIsolation(handle),
		};
	};
}
/** Context for `isolation-error.md`: the `result.error` text for a run whose changes could not be captured or landed. */
interface IsolationErrorContext {
	kind: "merge-failed" | "patch-capture-failed" | "nested-capture-failed";
	message: string;
	captureError?: string;
	rescueBranch?: string;
	/** Set when the workspace was kept because its changes could not be written out. */
	retainedDir?: string;
	/**
	 * Set when the retained mount's unmount metadata is missing: cleanup
	 * cannot unmount before removal, so the message must direct a manual
	 * unmount instead of advertising plain `worktree clear`.
	 */
	sidecarMissing?: boolean;
}

function renderIsolationError(context: IsolationErrorContext): string {
	return prompt.render(isolationErrorTemplate, { ...context });
}

/**
 * The capture and teardown of one isolated run, and the state they share with the run. It outlives the run:
 * the workspace lease holds {@link releaseIsolation} until the lease settles, and the agent lifecycle holds
 * it for a kept-alive run until release, so it keeps only what release reads. Like the warm reviver, it is
 * built outside the run's async body: JSC keeps an async function's parameters in the scope of every closure
 * its body creates, and the run options hold the whole request (failure builder, base options and their
 * progress callback).
 */
class IsolationTeardown {
	workspace: IsolationWorkspace | undefined;
	changes: RunChanges | undefined;
	/** Lease generation; set once the workspace is registered with the lifecycle host. */
	generation: string | undefined;
	/** Fingerprint of the delta already handed to the caller at run end; release only re-captures on change. */
	handedOff: bigint | number | undefined;
	/** The run's executor cleanup deferred past its deadline (owner jobs, shutdown hooks). */
	deferredCleanup: Promise<void> | undefined;
	/** The run's IRC wake hold, released only once the run-end capture is done. */
	releaseIrcWakes: (() => void) | undefined;
	/** The workspace is kept (see {@link retain}); nothing removes it. */
	retained = false;
	readonly #lifecycle = getWorkspaceLifecycleService();
	readonly #agentId: string;
	readonly #artifactsDir: string;
	readonly #description: string | undefined;
	readonly #onBaseRelease: (() => Promise<void>) | undefined;
	#baseReleasePromise: Promise<void> | undefined;
	/** The release captured changes nobody was handed: its patches in the artifacts dir are their only copy. */
	#captureKept = false;
	#cleanupPromise: Promise<void> | undefined;
	#releasePromise: Promise<void> | undefined;

	constructor(
		agentId: string,
		artifactsDir: string,
		description: string | undefined,
		onBaseRelease: (() => Promise<void>) | undefined,
	) {
		this.#agentId = agentId;
		this.#artifactsDir = artifactsDir;
		this.#description = description;
		this.#onBaseRelease = onBaseRelease;
	}

	/** {@link releaseIsolation} started: it owns the workspace's capture and cleanup. */
	get releasing(): boolean {
		return this.#releasePromise !== undefined;
	}

	readonly deferIrcWakeRelease = (release: () => void): void => {
		this.releaseIrcWakes = release;
	};

	readonly releaseBase = (): Promise<void> => {
		// The caller's hook may remove a temporary (`--no-session`) artifacts dir with the agent's hold on it.
		// ponytail: a kept capture keeps that dir for the process lifetime, as 19.6.1 did; move captures out to free it.
		this.#baseReleasePromise ??= (this.#captureKept ? undefined : this.#onBaseRelease?.()) ?? Promise.resolve();
		return this.#baseReleasePromise;
	};

	/** Keep the workspace under a unique `.retained-*` sibling and settle the lease as held. */
	async retain(isolation: IsolationWorkspace, holdReason: string): Promise<RetainedWorkspace> {
		this.retained = true;
		const assertOwnership = (): void => {
			const generation = this.generation;
			if (!generation) return;
			const baseDir = path.resolve(isolation.baseDir ?? path.dirname(isolation.dir));
			const successor = this.#lifecycle
				.list()
				.find(lease => lease.generation !== generation && path.resolve(lease.baseDir) === baseDir);
			if (successor) {
				throw new Error(`Workspace slot now belongs to lease ${successor.generation}; left in place: ${baseDir}`);
			}
		};
		assertOwnership();
		const retained = await isolation.retain(assertOwnership);
		const baseDir = retained.baseDir ?? path.dirname(retained.dir);
		// Nothing reads the run's changes from a kept workspace again.
		await fs.rm(path.join(baseDir, BASELINE_SPILL_FILE), { force: true }).catch(() => undefined);
		if (this.generation) {
			this.#lifecycle.update(this.#agentId, this.generation, {
				state: "held",
				holdReason,
				workspaceDir: retained.dir,
				baseDir,
				retainedDir: retained.dir,
			});
		}
		return retained;
	}

	readonly cleanupHandle = (): Promise<void> => {
		this.#cleanupPromise ??= (async () => {
			await this.releaseBase();
			const workspace = this.workspace;
			if (!workspace || this.retained) return;
			// Teardown only after every release gate passes; a hold keeps the workspace.
			const hold = this.generation ? await this.#lifecycle.runGates(this.#agentId, this.generation) : undefined;
			if (hold) {
				await this.retain(workspace, hold);
				return;
			}
			try {
				await workspace.cleanup();
			} catch (err) {
				await this.retain(workspace, err instanceof Error ? err.message : String(err));
				return;
			}
			if (this.generation) this.#lifecycle.update(this.#agentId, this.generation, { state: "released" });
		})();
		return this.#cleanupPromise;
	};

	readonly releaseIsolation = (): Promise<void> => {
		if (this.#releasePromise) return this.#releasePromise;
		const releasePromise = (async () => {
			// Owner jobs/shutdown hooks may still write the workspace; capture after they drain.
			await this.deferredCleanup?.catch(() => undefined);
			const isolation = this.workspace;
			const changes = this.changes;
			if (!isolation || !changes || this.retained) {
				await this.cleanupHandle();
				return;
			}
			try {
				let capture: IsolationPatchCapture;
				try {
					capture = await writeIsolationPatch(changes, this.#artifactsDir, this.#agentId);
				} catch (captureErr) {
					const message = captureErr instanceof Error ? captureErr.message : String(captureErr);
					const retained = await this.retain(isolation, `capture failed: ${message}`);
					throw new Error(
						renderIsolationError({
							kind: "patch-capture-failed",
							message,
							retainedDir: retained.dir,
							sidecarMissing: !retained.sidecarOk,
						}),
					);
				}
				const patchResult = capture.artifacts;
				AgentRegistry.global().setHistory(this.#agentId, {
					patchPath: patchResult.patchPath,
					nestedPatchPaths: patchResult.nestedPatchPaths,
				});
				if (this.generation) {
					this.#lifecycle.update(this.#agentId, this.generation, {
						capture: { patchPath: patchResult.patchPath, nestedPatchPaths: patchResult.nestedPatchPaths },
					});
				}
				// Nothing changed since the run-end capture the caller already
				// merged or applied: a branch now would only duplicate that work.
				if (capture.fingerprint === this.handedOff) return;
				// Nested repositories get no branch: their patches are the only copy once the workspace goes.
				this.#captureKept = true;
				let commitResult: CommitToBranchResult | null;
				try {
					commitResult = await commitToBranch(
						isolation.dir,
						await changes.baseline(),
						this.#agentId,
						this.#description,
						undefined,
						capture.delta,
					);
				} catch (commitErr) {
					// The patch is on disk, but the workspace still holds the only
					// copy of any commits; keep it rather than reporting success.
					await this.retain(
						isolation,
						`branch commit failed: ${commitErr instanceof Error ? commitErr.message : String(commitErr)}`,
					);
					throw commitErr;
				}
				AgentRegistry.global().setHistory(this.#agentId, {
					patchPath: patchResult.patchPath,
					branchName: commitResult?.branchName,
					nestedPatchPaths: patchResult.nestedPatchPaths,
				});
				if (this.generation) {
					this.#lifecycle.update(this.#agentId, this.generation, {
						capture: {
							patchPath: patchResult.patchPath,
							branchName: commitResult?.branchName,
							nestedPatchPaths: patchResult.nestedPatchPaths,
						},
					});
				}
			} finally {
				await this.cleanupHandle();
			}
		})();
		this.#releasePromise = releasePromise;
		// Session teardown has only a short grace period. Once the session has
		// stopped, let a signal exit wait for the final capture and backend stop
		// rather than abandoning a large sandbox when that grace period expires.
		const unregister = postmortem.register(`isolation-release:${this.#agentId}`, () => releasePromise, {
			exitOnly: true,
			deadlineMs: 120_000,
			waitMessage: "Finishing isolated task cleanup",
		});
		void releasePromise.then(unregister, unregister);
		return releasePromise;
	};
}

/** An isolated run's `onCleanupDeferred`: note the deferral for release, then pass it to the caller's own. */
function recordCleanupDeferred(
	teardown: IsolationTeardown,
	next: ((completion: Promise<void>) => void) | undefined,
): (completion: Promise<void>) => void {
	return completion => {
		teardown.deferredCleanup = completion;
		next?.(completion);
	};
}

/**
 * Run a subagent inside an isolation worktree and capture its changes.
 *
 * Branch mode: on success, commits the diff onto `omp/task/${agentId}` and
 * returns `branchName` + `nestedPatches` (+ `nestedPatchPaths`). On commit
 * failure the still-live isolation diff is written to
 * `${artifactsDir}/${agentId}.patch`, the task branch is kept when it already
 * carries commits (deleted otherwise), and `result.error` carries the
 * merge-failure message plus recovery hint.
 *
 * Patch mode: on success, writes `${artifactsDir}/${agentId}.patch` plus one
 * `${agentId}.nested-<n>-<path>.patch` per nested repo and returns
 * `patchPath` + `nestedPatches` + `nestedPatchPaths`.
 *
 * Failure paths preserve the underlying `SingleResult` whenever possible so
 * the caller can still surface the subagent's output; only isolation setup
 * itself routes through {@link IsolatedRunOptions.buildFailureResult}, and so
 * does a launch for an id another agent holds, refused before its workspace
 * opens so the holder's workspace, patches, branch and record stay as they were.
 *
 * Kept-alive runs retain the isolation handle through idle/parked lifecycle
 * transitions, then capture final changes and clean up on release. One-shot
 * and failed startup paths clean up in `finally`. If captured changes cannot
 * be written to disk, the workspace is retained under a unique `.retained-*`
 * sibling and its path is named in the resulting error.
 */
export async function runIsolatedSubprocess(opts: IsolatedRunOptions): Promise<SingleResult> {
	const teardown = new IsolationTeardown(
		opts.agentId,
		opts.artifactsDir,
		opts.description,
		opts.baseOptions.onRelease,
	);
	/** The launch reservation of the id this launch holds, from the registry on main. */
	let reservation: string | undefined;
	const refusal = (): SingleResult => ({
		...opts.buildFailureResult(new AgentIdOwnedError(opts.agentId)),
		isolated: true,
	});
	const lifecycle = getWorkspaceLifecycleService();
	const remember = (result: SingleResult): SingleResult => {
		if (teardown.generation) {
			lifecycle.update(opts.agentId, teardown.generation, {
				capture: {
					patchPath: result.patchPath,
					branchName: result.branchName,
					nestedPatchPaths: result.nestedPatchPaths,
				},
			});
		}
		return rememberAgentArtifacts(result);
	};
	try {
		// The workspace slot is keyed by the id, and an agent holding the id owns the
		// checkout there: the id must be free before the workspace opens. The launch
		// reserves the id in main's registry, in one step with checking that no other
		// launch on any thread holds it, then asks whether the id is free while it
		// holds that reservation.
		const registry = AgentRegistry.global();
		reservation = registry.reserveLaunch(opts.agentId);
		if (reservation === undefined) return refusal();
		if (!(await freeAgentIdForSpawn(registry, opts.agentId))) return refusal();
		// Resolve before materialising anything: an unresolvable baseline must
		// never fall back to a copy of the root working tree.
		const explicitCommit =
			opts.baseline === undefined ? undefined : await resolveBaselineCommit(opts.context.repoRoot, opts.baseline);
		const workspace = await opts.openWorkspace(opts.context.repoRoot, opts.agentId);
		teardown.workspace = workspace;
		const isolationDir = workspace.dir;
		if (explicitCommit) await materializeBaselineCommit(isolationDir, explicitCommit, opts.baseline ?? "");
		const baseDir = workspace.baseDir ?? path.dirname(isolationDir);
		// An explicit baseline moves the checkout off the state it opened in (an
		// ovnfs capture), so the run's changes are read against a fresh baseline.
		const runChanges = await trackChanges(
			workspace,
			opts.context.repoRoot,
			explicitCommit === undefined,
			path.join(baseDir, BASELINE_SPILL_FILE),
		);
		teardown.changes = runChanges;
		const owner = await Bun.file(path.join(baseDir, ISOLATION_OWNER_FILE))
			.json()
			.catch(() => undefined);
		teardown.generation = lifecycle.register(
			{
				agentId: opts.agentId,
				keepAlive: opts.baseOptions.keepAlive !== false,
				repoRoot: opts.context.repoRoot,
				workspaceDir: isolationDir,
				baseDir,
				backend: workspace.backend ?? "custom",
				baseline: explicitCommit
					? {
							commit: explicitCommit,
							requested: opts.baseline,
							source: "explicit-commit",
							nested: "source-working-copy",
						}
					: {
							commit: runChanges.headCommit ?? (await checkoutHead(isolationDir)),
							source: "working-tree",
							nested: "source-working-copy",
						},
			},
			teardown.releaseIsolation,
			typeof owner?.startToken === "string" ? owner.startToken : undefined,
		);
		const result = await runSubprocess({
			...opts.baseOptions,
			worktree: isolationDir,
			launchReservation: reservation,
			preloadedExtensionPaths: undefined,
			preloadedPreparedExtensions: undefined,
			preloadedCustomToolPaths: undefined,
			onCleanupDeferred: recordCleanupDeferred(teardown, opts.baseOptions.onCleanupDeferred),
			// One-shot runs get `releaseBase` (never touches the worktree): their
			// `finalizeSubagentLifecycle` calls `onRelease` before this function's
			// post-run capture, so the handle must survive until the `finally`
			// below cleans it up. Only kept-alive runs hand full capture+cleanup
			// (`releaseIsolation`) to the agent lifecycle.
			onRelease: opts.baseOptions.keepAlive === false ? teardown.releaseBase : teardown.releaseIsolation,
			deferIrcWakeRelease: teardown.deferIrcWakeRelease,
		});
		opts.onSubprocessResult?.(result);
		// A successful result cannot be captured while deferred owner jobs or
		// shutdown hooks may still write the worktree. Failed runs skip capture,
		// so their cleanup remains asynchronous.
		if (teardown.deferredCleanup && result.exitCode === 0) {
			await teardown.deferredCleanup;
		}
		if (opts.mergeMode === "branch" && result.exitCode === 0) {
			let commitResult: CommitToBranchResult | null;
			let baseline: WorktreeBaseline | undefined;
			try {
				baseline = await runChanges.baseline();
				commitResult = await commitToBranch(
					isolationDir,
					baseline,
					opts.agentId,
					opts.description,
					opts.buildCommitMessage?.(),
					await runChanges.delta(),
				);
			} catch (mergeErr) {
				// Agent succeeded but the branch commit failed. `commitToBranch`
				// is not atomic: the clean-baseline path fetches the agent's
				// commits into the parent ODB and creates `omp/task/<id>` before
				// it commits the leftover working-tree delta, so a throw from
				// that trailing step leaves behind a branch that already holds
				// every commit the agent made. The isolation worktree — the only
				// other copy of those objects — is destroyed by the `finally`
				// below, so deleting the branch unconditionally turned a
				// recoverable merge conflict into permanent loss of committed
				// work (#8868). Delete only when nothing is at stake. Without a
				// baseline no branch was started.
				const branchName = `omp/task/${opts.agentId}`;
				const rescueBranch = baseline
					? await rescueTaskBranch(opts.context.repoRoot, branchName, baseline.root.headCommit)
					: undefined;
				const msg = mergeErr instanceof Error ? mergeErr.message : String(mergeErr);
				try {
					const capture = await writeIsolationPatch(runChanges, opts.artifactsDir, opts.agentId);
					return remember({
						...result,
						...capture.artifacts,
						error: renderIsolationError({ kind: "merge-failed", message: msg, rescueBranch }),
					});
				} catch (patchErr) {
					const captureError = patchErr instanceof Error ? patchErr.message : String(patchErr);
					const retained = await teardown.retain(workspace, `capture failed: ${captureError}`);
					return remember({
						...result,
						error: renderIsolationError({
							kind: "merge-failed",
							message: msg,
							captureError,
							rescueBranch,
							retainedDir: retained.dir,
							sidecarMissing: !retained.sidecarOk,
						}),
					});
				}
			}
			teardown.handedOff = deltaFingerprint(commitResult?.rootPatch ?? "", commitResult?.nestedPatches ?? []);
			// The branch holds the root-repo work, but nested-repo patches exist
			// only in memory until written; the workspace goes away in `finally`.
			try {
				const nestedPatchPaths = await persistNestedPatches(
					opts.artifactsDir,
					opts.agentId,
					commitResult?.nestedPatches ?? [],
				);
				return remember({
					...result,
					branchName: commitResult?.branchName,
					branchBaseSha: commitResult?.baseSha,
					nestedPatches: commitResult?.nestedPatches,
					nestedPatchPaths,
				});
			} catch (persistErr) {
				const message = persistErr instanceof Error ? persistErr.message : String(persistErr);
				const retained = await teardown.retain(workspace, `capture failed: ${message}`);
				return remember({
					...result,
					branchName: commitResult?.branchName,
					branchBaseSha: commitResult?.baseSha,
					nestedPatches: commitResult?.nestedPatches,
					error: renderIsolationError({
						kind: "nested-capture-failed",
						message,
						retainedDir: retained.dir,
						sidecarMissing: !retained.sidecarOk,
					}),
				});
			}
		}
		if (result.exitCode === 0) {
			try {
				const capture = await writeIsolationPatch(runChanges, opts.artifactsDir, opts.agentId);
				teardown.handedOff = capture.fingerprint;
				return remember({ ...result, ...capture.artifacts });
			} catch (patchErr) {
				const message = patchErr instanceof Error ? patchErr.message : String(patchErr);
				const retained = await teardown.retain(workspace, `capture failed: ${message}`);
				return remember({
					...result,
					error: renderIsolationError({
						kind: "patch-capture-failed",
						message,
						retainedDir: retained.dir,
						sidecarMissing: !retained.sidecarOk,
					}),
				});
			}
		}
		return remember(result);
	} catch (err) {
		return remember(opts.buildFailureResult(err));
	} finally {
		// Post-run capture is over: explicit release may now take the workspace.
		if (teardown.generation) lifecycle.runFinished(opts.agentId, teardown.generation);
		/** The workspace cleanup this `finally` hands on past the run's deferred executor cleanup. */
		let lateCleanup: Promise<void> | undefined;
		try {
			if (
				teardown.workspace &&
				!teardown.retained &&
				!teardown.releasing &&
				!(opts.baseOptions.keepAlive !== false && AgentLifecycleManager.global().has(opts.agentId))
			) {
				if (teardown.deferredCleanup) {
					lateCleanup = teardown.deferredCleanup.then(teardown.cleanupHandle);
					trackLateCleanup(lateCleanup, {
						agentId: opts.agentId,
						resource: "isolation",
					});
				} else {
					await teardown.cleanupHandle();
				}
			}
			// The worktree is captured: a held peer message may now wake a turn in it. Taken off the teardown first:
			// the release closes over the child session, and the lease keeps the teardown until it settles.
			const releaseIrcWakes = teardown.releaseIrcWakes;
			teardown.releaseIrcWakes = undefined;
			if (releaseIrcWakes && opts.baseOptions.deferIrcWakeRelease)
				opts.baseOptions.deferIrcWakeRelease(releaseIrcWakes);
			else releaseIrcWakes?.();
		} finally {
			// The id is this launch's until its run's deferred cleanup, and the workspace cleanup this `finally`
			// hands on after it, have settled.
			if (reservation !== undefined) {
				releaseLaunchAfter(
					AgentRegistry.global(),
					opts.agentId,
					reservation,
					lateCleanup ?? teardown.deferredCleanup,
				);
			}
		}
	}
}

export interface IsolationMergeOptions {
	result: SingleResult;
	repoRoot: string;
	mergeMode: "patch" | "branch";
	/**
	 * Journal each file a patch-mode merge rewrites as the subagent's change
	 * (see {@link ToolSession.recordFileChange}); the subagent's own edit records
	 * name its isolated checkout, not this repository.
	 */
	recordFileChange?: (change: FileChangeReport) => void;
	/** Agent id of the session merging the result (the subagent's parent). */
	parentAgentId?: string;
}

/** Repo-relative paths a git patch touches (both sides of each `diff --git` header). */
function patchPaths(patch: string): string[] {
	const paths = new Set<string>();
	for (const section of splitPatchSections(patch)) {
		for (const file of patchSectionPaths(section)) paths.add(file);
	}
	return [...paths];
}

export interface IsolationMergeOutcome {
	/** Trailing summary appended to the subagent's result text. May be empty. */
	summary: string;
	/**
	 * Tri-state apply outcome:
	 * - `true`  — merge ran (or had nothing to apply) and left the repo clean.
	 * - `false` — merge attempted and failed; artifacts are preserved.
	 * - `null`  — caller skipped the merge phase entirely (e.g. `apply=false`).
	 */
	changesApplied: boolean | null;
	hadAnyChanges: boolean;
	/** True iff the root branch actually merged — gates nested-repo patch application. */
	mergedBranchForNestedPatches: boolean;
}

/**
 * Apply changes captured by {@link runIsolatedSubprocess} back to the parent
 * repo: patch apply (patch mode) or cherry-pick + cleanup (branch mode).
 *
 * The caller decides whether to run this at all — eval `agent()` with
 * `apply=False` skips this step and surfaces the patch artifact / branch name
 * instead.
 */
export async function mergeIsolatedChanges(opts: IsolationMergeOptions): Promise<IsolationMergeOutcome> {
	const { result, repoRoot, mergeMode } = opts;
	const repo = vcs.requireGit(repoRoot);
	try {
		if (mergeMode === "branch") {
			if (!result.branchName && result.exitCode === 0 && !result.aborted && result.error) {
				return {
					summary: renderIsolationSummary({
						kind: "branch-capture-failed",
						error: result.error,
						rootPatchPath: result.patchPath,
						nestedPatchPaths: result.nestedPatchPaths,
					}),
					changesApplied: false,
					hadAnyChanges: false,
					mergedBranchForNestedPatches: false,
				};
			}
			const canApplyNestedOnly =
				!result.branchName && result.exitCode === 0 && !result.aborted && (result.nestedPatches?.length ?? 0) > 0;
			if (!result.branchName || result.exitCode !== 0 || result.aborted) {
				return {
					summary: canApplyNestedOnly
						? "\n\nNo root changes to apply; nested repository patches captured."
						: "\n\nNo changes to apply.",
					changesApplied: true,
					hadAnyChanges: canApplyNestedOnly,
					mergedBranchForNestedPatches: canApplyNestedOnly,
				};
			}
			const mergeResult = await mergeTaskBranches(repoRoot, [
				{
					branchName: result.branchName,
					taskId: result.id,
					description: result.description,
					baseSha: result.branchBaseSha,
				},
			]);
			const mergedBranchForNestedPatches = mergeResult.merged.includes(result.branchName);
			const changesApplied = mergeResult.failed.length === 0;
			const hadAnyChanges = changesApplied && mergeResult.merged.length > 0;

			let summary: string;
			if (changesApplied) {
				summary = hadAnyChanges ? `\n\nMerged branch: ${result.branchName}` : "\n\nNo changes to apply.";
			} else {
				// The nested patches are skipped when the branch did not merge; name
				// their files so the parent can recover them alongside the branch.
				summary = renderIsolationSummary({
					kind: "branch-merge-failed",
					branchName: result.branchName,
					conflict: mergeResult.conflict,
					nestedPatchPaths: result.nestedPatchPaths,
				});
			}

			// Clean up the merged branch (keep failed ones for manual resolution)
			if (changesApplied) {
				await cleanupTaskBranches(repoRoot, [result.branchName]);
			}
			return { summary, changesApplied, hadAnyChanges, mergedBranchForNestedPatches };
		}

		// Patch mode: apply the patch from a successful run. A failed or
		// aborted run has nothing to apply and must not block the result.
		let changesApplied: boolean;
		let hadAnyChanges: boolean;
		const succeeded = result.exitCode === 0 && !result.error && !result.aborted;
		if (!succeeded) {
			changesApplied = true;
			hadAnyChanges = false;
		} else if (!result.patchPath) {
			changesApplied = false;
			hadAnyChanges = false;
		} else {
			const patchText = await Bun.file(result.patchPath).text();
			if (!patchText.trim()) {
				changesApplied = true;
				hadAnyChanges = false;
			} else {
				const normalized = patchText.endsWith("\n") ? patchText : `${patchText}\n`;
				const touched = opts.recordFileChange
					? await Promise.all(
							patchPaths(normalized).map(async file => {
								const absolute = path.join(repoRoot, file);
								return { absolute, before: await readSnapshot(absolute) };
							}),
						)
					: [];
				({ changesApplied, hadAnyChanges } = await applyRootPatch(repo, repoRoot, normalized));
				if (changesApplied && hadAnyChanges) {
					for (const { absolute, before } of touched) {
						const after = await readSnapshot(absolute);
						if (!before || !after || before.text === after.text) continue;
						opts.recordFileChange?.({
							path: absolute,
							tool: "task",
							before: before.text,
							after: after.text,
							agent: { agent: result.id, parent: opts.parentAgentId },
						});
					}
				}
			}
		}

		let summary: string;
		if (changesApplied) {
			summary = hadAnyChanges ? "\n\nApplied patches: yes" : "\n\nNo changes to apply.";
		} else {
			// Nested apply is skipped when the root patch did not apply; the
			// persisted nested patches are the parent's only pointer to that work.
			summary = renderIsolationSummary({
				kind: "not-applied",
				rootPatchPath: result.patchPath,
				nestedPatchPaths: result.nestedPatchPaths,
			});
		}
		return { summary, changesApplied, hadAnyChanges, mergedBranchForNestedPatches: false };
	} catch (mergeErr) {
		return {
			summary: renderIsolationSummary({
				kind: "merge-error",
				error: mergeErr instanceof Error ? mergeErr.message : String(mergeErr),
				branchName: result.branchName,
				rootPatchPath: result.patchPath,
				nestedPatchPaths: result.nestedPatchPaths,
			}),
			changesApplied: false,
			hadAnyChanges: false,
			mergedBranchForNestedPatches: false,
		};
	}
}

/**
 * Check and apply one isolated run's root patch to the parent worktree.
 *
 * Holds the per-repo lock across the checks and the apply: `git apply`
 * rewrites each touched file whole, so concurrent merge-backs touching the
 * same file would otherwise read the same preimage and the last writer would
 * silently drop the others' hunks while every caller reports success.
 */
async function applyRootPatch(
	repo: natives.VcsGitRepo,
	repoRoot: string,
	patch: string,
): Promise<{ changesApplied: boolean; hadAnyChanges: boolean }> {
	return withRepoLock(repoRoot, async () => {
		// Idempotence: declare a no-op only when the reverse patch applies AND
		// the forward patch does not. `--reverse --check` alone can theoretically
		// succeed if the file happens to carry the postimage at another location
		// via git-apply's fuzz factor; requiring the forward check to fail
		// removes that ambiguity while still catching true already-applied
		// runs. Reads only — neither call touches the worktree, unlike
		// `--3way --check`, which exits 0 even when the real apply would
		// leave conflict markers and unmerged index entries.
		const [alreadyApplied, forwardApplies] = await Promise.all([
			repo.canApplyPatch(patch, { reverse: true }).catch(() => false),
			repo.canApplyPatch(patch, {}).catch(() => false),
		]);
		if (alreadyApplied && !forwardApplies) return { changesApplied: true, hadAnyChanges: false };
		if (!forwardApplies) return { changesApplied: false, hadAnyChanges: false };
		try {
			await repo.applyPatch(patch, {});
			return { changesApplied: true, hadAnyChanges: true };
		} catch {
			return { changesApplied: false, hadAnyChanges: false };
		}
	});
}

export interface NestedPatchApplyOptions {
	/** Subagent result carrying `nestedPatches`/`exitCode`/`aborted`. */
	result: SingleResult;
	repoRoot: string;
	mergeMode: "patch" | "branch";
	/** Parent merge outcome — patch mode skips nested apply when this is `false`. */
	changesApplied: boolean | null;
	/** Branch mode gates nested apply on whether the root branch merged. */
	mergedBranchForNestedPatches: boolean;
	/** Optional AI commit-message callback for nested commits; falls back to a generic message. */
	commitMessage?: (diff: string) => Promise<string | null>;
}

/**
 * Apply nested-repo patches after the parent merge phase. Centralizes the
 * three-way gate (exitCode/aborted, patch-mode failed parent, branch-mode
 * branch-merged) and the non-fatal failure handling so `TaskTool` and the
 * eval `agent()` bridge use one implementation.
 *
 * Returns a system-notification suffix to append to the parent merge summary,
 * or an empty string when nothing was applied or the nested apply succeeded.
 */
export async function applyEligibleNestedPatches(opts: NestedPatchApplyOptions): Promise<string> {
	const { result, repoRoot, mergeMode, changesApplied, mergedBranchForNestedPatches, commitMessage } = opts;
	if (mergeMode === "patch" && changesApplied === false) return "";
	const nestedPatches = result.nestedPatches ?? [];
	const eligible =
		nestedPatches.length > 0 &&
		result.exitCode === 0 &&
		!result.aborted &&
		(mergeMode !== "branch" || mergedBranchForNestedPatches);
	if (!eligible) return "";
	try {
		const warnings = await applyNestedPatches(repoRoot, nestedPatches, commitMessage);
		if (warnings.length === 0) return "";
		return `\n\n<system-notification>${warnings.join("\n")}</system-notification>`;
	} catch (applyErr) {
		// Nested patch failures are non-fatal to the parent merge, but the patch
		// files are the only surviving copy of that work — name them.
		return renderIsolationSummary({
			kind: "nested-apply-failed",
			error: applyErr instanceof Error ? applyErr.message : String(applyErr),
			nestedPatchPaths: result.nestedPatchPaths,
		});
	}
}
