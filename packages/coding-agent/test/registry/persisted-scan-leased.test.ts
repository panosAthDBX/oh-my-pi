import { afterEach, beforeEach, expect, it } from "bun:test";
import * as path from "node:path";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	getWorkspaceLifecycleService,
	installWorkspaceLifecycleService,
	WorkspaceLifecycleService,
	type WorkspaceLifecycleServiceApi,
} from "@oh-my-pi/pi-coding-agent/task/workspace-lifecycle";
import { TempDir } from "@oh-my-pi/pi-utils";

const T = "2026-12-10T09:00:00.000Z";
const header = (id: string) => ({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: T, cwd: "/tmp" });
const INIT = {
	type: "session_init",
	id: "si",
	parentId: null,
	timestamp: T,
	systemPrompt: "work",
	task: "t",
	tools: ["read"],
};

let previousService: WorkspaceLifecycleServiceApi;
let workspaces: WorkspaceLifecycleService;
beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	previousService = getWorkspaceLifecycleService();
	workspaces = new WorkspaceLifecycleService();
	installWorkspaceLifecycleService(workspaces);
});
afterEach(() => {
	installWorkspaceLifecycleService(previousService);
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

it.each([
	{ leased: true, kept: true },
	{ leased: false, kept: false },
])(
	"a roster scan of another root's same-id transcript replaces a parked agent only without a live lease (leased: $leased)",
	async ({ leased, kept }) => {
		using tempDir = TempDir.createSync("omp-scan-leased-");
		const dir = tempDir.path();
		// Root A's isolated child: parked, adopted with its warm reviver (the only way back into its checkout).
		const registry = AgentRegistry.global();
		const owned = registry.register({
			id: "Worker",
			displayName: "Worker",
			kind: "sub",
			parentId: "main",
			session: null,
			sessionFile: path.join(dir, "a", "Worker.jsonl"),
			status: "parked",
		});
		const lifecycle = AgentLifecycleManager.global();
		lifecycle.adopt(
			"Worker",
			{
				idleTtlMs: 0,
				revive: async () => {
					throw new Error("not revived in this test");
				},
			},
			owned,
		);
		if (leased) {
			const generation = workspaces.register(
				{
					agentId: "Worker",
					keepAlive: true,
					repoRoot: dir,
					workspaceDir: path.join(dir, "wt"),
					baseDir: dir,
					backend: "fixture",
					baseline: { commit: "base", source: "working-tree", nested: "source-working-copy" },
				},
				async () => {},
			);
			workspaces.runFinished("Worker", generation);
		}
		// Root B (after `/resume`) holds a different transcript under the same id.
		await Bun.write(path.join(dir, "b.jsonl"), `${JSON.stringify(header("root-b"))}\n`);
		await Bun.write(
			path.join(dir, "b", "Worker.jsonl"),
			`${[header("worker-b"), INIT].map(r => JSON.stringify(r)).join("\n")}\n`,
		);

		await registerPersistedSubagents(registry, path.join(dir, "b.jsonl"));

		expect(registry.get("Worker") === owned).toBe(kept);
		expect(lifecycle.has("Worker", owned)).toBe(kept);
	},
);
