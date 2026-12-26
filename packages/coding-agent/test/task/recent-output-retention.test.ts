import { heapStats } from "bun:jsc";
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { __saveDirsForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { taskAgent } from "../helpers/ucodingagen9";

const MOCK_API_SOURCE = "test/recent-output-retention";
const REPLY_BYTES = 8 * 2 ** 20;
const RUNS = 4;

let tmp: TempDir;
let restoreDirs: () => void;

beforeEach(() => {
	restoreDirs = __saveDirsForTests();
	tmp = TempDir.createSync("omp-recent-output-");
	vi.spyOn(os, "homedir").mockReturnValue(tmp.path());
	setAgentDir(path.join(tmp.path(), ".omp", "agent"));
	AgentLifecycleManager.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);
});

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	AgentStorage.close();
	try {
		await tmp.remove();
	} finally {
		restoreDirs();
	}
});

/** Live heap bytes after full collections; yields between them so stack-pinned cells can go. */
async function liveBytes(): Promise<number> {
	for (let i = 0; i < 6; i++) {
		Bun.gc(true);
		await Bun.sleep(0);
	}
	// `heapSize` already includes string storage (`extraMemorySize`).
	return heapStats().heapSize;
}

it("keeps only the recent-output tail of a multi-MB subagent reply in its progress, not the reply", async () => {
	// Regression: the 8 KB tail was a `slice` of the reply, which shares the reply's storage, so every
	// progress snapshot (and the parent's task result details) pinned each subagent's whole reply.
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	let replyBytes = 1024;
	let replies = 0;
	const mock = createMockModel({
		handler: context =>
			// Side requests (a spawn's label) carry no tools.
			context.tools?.length
				? { content: [`${"x".repeat(replyBytes)}\nlast line ${replies++}`] }
				: { content: ["Label"] },
	});
	const available = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...available(kind)]);
	const settings = Settings.isolated({
		"task.agentIdleTtlMs": 0,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"advisor.enabled": false,
		modelRoles: { default: "mock/mock-model" },
	});
	const kept: AgentProgress[] = [];
	const run = async (id: string) => {
		let last: AgentProgress | undefined;
		const result = await runSubprocess({
			cwd: tmp.path(),
			artifactsDir: path.join(tmp.path(), "artifacts"),
			agent: taskAgent,
			task: "report",
			index: 0,
			id,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
			parentAgentId: MAIN_AGENT_ID,
			onProgress: progress => {
				last = progress;
			},
		});
		expect(result.exitCode).toBe(0);
		await AgentLifecycleManager.global().release(id);
		return last;
	};
	const keepRun = async (id: string) => {
		const progress = await run(id);
		if (!progress) throw new Error(`no progress snapshot from ${id}`);
		kept.push(progress);
		// The mock records each request's live context; drop it so only the kept snapshots hold anything.
		mock.reset();
	};
	try {
		replyBytes = REPLY_BYTES;
		// The first big run carries one-off growth (JIT, the runtime's last-input string slots), so the
		// measured window starts after it: from there, each kept snapshot may add only its tail.
		await keepRun("Big0");
		const before = await liveBytes();
		for (let i = 1; i <= RUNS; i++) await keepRun(`Big${i}`);
		const grown = (await liveBytes()) - before;

		expect(kept.every(progress => progress.recentOutput[0]?.startsWith("last line"))).toBe(true);
		// Pinned replies add at least RUNS × REPLY_BYTES (32 MiB; measured ~37 MiB); kept tails plus
		// per-run bookkeeping stay far below half of that (measured ~5 MiB).
		expect(grown).toBeLessThan((RUNS * REPLY_BYTES) / 2);
	} finally {
		authStorage.close();
	}
}, 60_000);
