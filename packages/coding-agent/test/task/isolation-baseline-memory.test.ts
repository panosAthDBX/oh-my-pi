import { heapStats } from "bun:jsc";
import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	type IsolatedRunOptions,
	nativeWorkspace,
	prepareIsolationContext,
	runIsolatedSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { getWorkspaceLifecycleHost, type WorkspaceLease } from "@oh-my-pi/pi-coding-agent/task/workspace-lifecycle";
import { parseIsolationBackend } from "@oh-my-pi/pi-coding-agent/task/worktree";
import { setWorktreesDir } from "@oh-my-pi/pi-utils";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";

/** Size of the untracked file in the source checkout: every run's baseline holds at least this much. */
const UNTRACKED_BYTES = 32 * 2 ** 20;
const RUNS = 3;

let root: string;
let repo: string;
let artifactsDir: string;

async function git(cwd: string, ...args: string[]): Promise<void> {
	const proc = Bun.spawn(["git", ...args], { cwd, stdout: "ignore", stderr: "pipe" });
	const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
}

beforeAll(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-baseline-memory-")));
	repo = path.join(root, "repo");
	artifactsDir = path.join(root, "artifacts");
	await fs.mkdir(repo);
	await fs.mkdir(artifactsDir);
	setWorktreesDir(path.join(root, "wt"));
	await git(repo, "init", "-q", "-b", "main");
	await git(repo, "config", "user.email", "t@example.com");
	await git(repo, "config", "user.name", "t");
	await Bun.write(path.join(repo, "a.txt"), "one\n");
	await git(repo, "add", ".");
	await git(repo, "commit", "-qm", "one");
	// Incompressible text lines, so the baseline's untracked patch is as large as the file.
	const untracked = Buffer.from(randomBytes((UNTRACKED_BYTES / 4) * 3).toString("base64"));
	for (let i = 76; i < untracked.length; i += 77) untracked[i] = 0x0a;
	await Bun.write(path.join(repo, "big.txt"), untracked);
});

afterAll(async () => {
	// Keep the lifecycle manager from leaking adopted agents into other files.
	await AgentLifecycleManager.global().dispose();
	setWorktreesDir(undefined);
	await fs.rm(root, { recursive: true, force: true });
});

function lease(id: string): WorkspaceLease {
	const found = getWorkspaceLifecycleHost()
		.list()
		.find(l => l.agentId === id);
	if (!found) throw new Error(`no lease for ${id}`);
	return found;
}

/**
 * Real isolation runner, workspace and lifecycle; only the model subprocess is faked. Returns a weak handle
 * on the run's options, which in production carry the whole launch request (failure builder, progress).
 * With `wakeHolds`, the run defers its IRC wake release as a real session does; that release closes over a
 * stand-in for the child session, weakly recorded in `wakeHolds`.
 */
async function spawn(
	id: string,
	keepAlive: boolean,
	wakeHolds?: WeakRef<object>[],
): Promise<WeakRef<IsolatedRunOptions>> {
	const session = {
		prepareForHeadlessAdvisorDrain: () => {},
		waitForAdvisorCatchup: async () => true,
		dispose: async () => {},
	} as unknown as AgentSession;
	const base: SingleResult = {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "work",
		assignment: "work",
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
	};
	const child = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async run => {
		AgentRegistry.global().register({
			id: run.id,
			displayName: run.id,
			kind: "sub",
			session,
			sessionFile: path.join(root, `${run.id}.jsonl`),
			status: "running",
		});
		if (wakeHolds) {
			const childSession = { id: run.id };
			wakeHolds.push(new WeakRef(childSession));
			run.deferIrcWakeRelease?.(() => void childSession.id);
		}
		await Bun.write(path.join(run.worktree ?? "", "work.txt"), `${run.id}\n`);
		await executorModule.finalizeSubagentLifecycle({
			id: run.id,
			session,
			aborted: false,
			keepAlive,
			isolated: true,
			agentIdleTtlMs: 0,
			maxIdleAgents: 0,
			reviveSession: async () => session,
			onRelease: run.onRelease,
		});
		return base;
	});
	const options: IsolatedRunOptions = {
		baseOptions: {
			cwd: repo,
			agent: { name: "task", description: "Task agent", systemPrompt: "test", source: "bundled" },
			task: "work",
			index: 0,
			id,
			keepAlive,
		},
		context: await prepareIsolationContext(repo),
		openWorkspace: nativeWorkspace(parseIsolationBackend("apfs")),
		agentId: id,
		mergeMode: "patch",
		artifactsDir,
		buildFailureResult: error => ({ ...base, exitCode: 1, error: String(error) }),
	};
	try {
		await runIsolatedSubprocess(options);
		return new WeakRef(options);
	} finally {
		// The spy's call log would otherwise be one more owner of the run's options.
		child.mockClear();
		child.mockRestore();
	}
}

/** JSC heap size, large-string payloads included, after a full collection. */
async function heapSize(): Promise<number> {
	await Bun.sleep(0);
	Bun.gc(true);
	return heapStats().heapSize;
}

/**
 * Heap growth since `before`, polled until it falls below `bound` or {@link COLLECT_DEADLINE_MS} passes:
 * transient retention (a stale native stack slot, an in-flight JIT compile) ends on the runtime's own
 * schedule, which no fake clock drives.
 */
async function settledGrowth(before: number, bound: number): Promise<number> {
	const deadline = Date.now() + COLLECT_DEADLINE_MS;
	for (;;) {
		const growth = (await heapSize()) - before;
		if (growth < bound || Date.now() > deadline) return growth;
		await Bun.sleep(100);
	}
}

/** How many of `refs` outlive collection; one may sit in a stale native stack slot (see `liveAfterGc`). */
async function survivors(refs: WeakRef<object>[]): Promise<number> {
	const gone = await Promise.all(refs.map(ref => collected(ref, COLLECT_DEADLINE_MS)));
	return gone.filter(released => !released).length;
}

/** Which files the patch captured for `id` touches; `baselineFile` was already untracked when the run began. */
async function capturedFiles(id: string): Promise<{ work: boolean; later: boolean; baselineFile: boolean }> {
	const patch = await Bun.file(path.join(artifactsDir, `${id}.patch`)).text();
	return {
		work: patch.includes("work.txt"),
		later: patch.includes("later.txt"),
		baselineFile: patch.includes("big.txt"),
	};
}

describe("isolated run baseline memory", () => {
	it("frees a finished one-shot run's baseline and options", async () => {
		const before = await heapSize();
		const options: WeakRef<IsolatedRunOptions>[] = [];
		for (let run = 0; run < RUNS; run++) {
			const id = `OneShotBaseline${run}`;
			options.push(await spawn(id, false));
			expect(lease(id).state).toBe("released");
			expect(await capturedFiles(id)).toEqual({ work: true, later: false, baselineFile: false });
		}
		expect(await settledGrowth(before, UNTRACKED_BYTES)).toBeLessThan(UNTRACKED_BYTES);
		expect(await survivors(options)).toBeLessThanOrEqual(1);
	}, 120_000);

	it("keeps a parked run's baseline and options out of memory and still captures its later changes on release", async () => {
		const before = await heapSize();
		const ids = Array.from({ length: RUNS }, (_, run) => `ParkedBaseline${run}`);
		const options: WeakRef<IsolatedRunOptions>[] = [];
		for (const id of ids) {
			options.push(await spawn(id, true));
			await AgentLifecycleManager.global().park(id);
			expect(AgentRegistry.global().get(id)?.status).toBe("parked");
		}
		expect(await settledGrowth(before, UNTRACKED_BYTES)).toBeLessThan(UNTRACKED_BYTES);
		expect(await survivors(options)).toBeLessThanOrEqual(1);

		for (const id of ids) await Bun.write(path.join(lease(id).workspaceDir, "later.txt"), "after the run\n");
		for (const id of ids) {
			await AgentLifecycleManager.global().release(id);
			expect(lease(id).state).toBe("released");
			expect(await capturedFiles(id)).toEqual({ work: true, later: true, baselineFile: false });
		}
		expect(await settledGrowth(before, UNTRACKED_BYTES)).toBeLessThan(UNTRACKED_BYTES);
	}, 120_000);

	it("drops a parked run's IRC wake release once it ran, so the lease does not keep the session", async () => {
		const wakeHolds: WeakRef<object>[] = [];
		for (let run = 0; run < RUNS; run++) {
			const id = `ParkedWakes${run}`;
			await spawn(id, true, wakeHolds);
			await AgentLifecycleManager.global().park(id);
			expect(lease(id).state).toBe("parked");
		}
		expect(wakeHolds).toHaveLength(RUNS);
		expect(await survivors(wakeHolds)).toBeLessThanOrEqual(1);
	}, 120_000);
});
