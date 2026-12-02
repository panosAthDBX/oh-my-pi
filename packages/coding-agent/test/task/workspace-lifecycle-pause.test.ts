/**
 * A v19 run paused on a wake source (`agent_pause`, not terminal `agent_end`) keeps its owner's
 * workspace lease protected: release is refused before any gate runs, and succeeds once the run ends.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	getWorkspaceLifecycleHost,
	getWorkspaceLifecycleService,
} from "@oh-my-pi/pi-coding-agent/task/workspace-lifecycle";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";

describe("workspace lease of a paused run", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	const cleanups: Array<() => void> = [];

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-wl-pause-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		IrcBus.installGlobal(new IrcBus(AgentRegistry.global()));
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) cleanup();
		await session?.dispose();
		IrcBus.resetGlobalForTests();
		authStorage.close();
		tempDir.removeSync();
	});

	it("refuses release while a wake source holds the run open, then releases after the run ends", async () => {
		const registry = AgentRegistry.global();
		const id = `Paused-${Snowflake.next()}`;
		const child = `${id}-Child`;
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model");
		const mock = createMockModel({ handler: () => ({ content: ["Asked the child; waiting for its reply."] }) });
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			}),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
			agentId: id,
			agentRegistry: registry,
			asyncJobManager: new AsyncJobManager({}),
		});
		// The executor's wiring for a subagent session: the registry mirrors its run state.
		registry.register({ id, displayName: id, kind: "sub", session, status: "idle" });
		cleanups.push(registry.syncSessionStatus(id, session));
		// A running child of this agent: a wake source that keeps the paused run open.
		const childSession = { runStartedAt: Date.now() } as unknown as AgentSessionHandle;
		registry.register({ id: child, displayName: child, kind: "sub", parentId: id, session: childSession });
		cleanups.push(() => {
			registry.unregister(child);
			registry.unregister(id);
		});

		const host = getWorkspaceLifecycleHost();
		const service = getWorkspaceLifecycleService();
		const gated: string[] = [];
		cleanups.push(
			host.registerReleaseGate(async lease => {
				gated.push(lease.agentId);
				return { ok: true };
			}),
		);
		const baseDir = tempDir.path();
		let generation = "";
		// Stands in for the isolation runner's release: gates, then teardown.
		generation = service.register(
			{
				agentId: id,
				baseDir,
				workspaceDir: path.join(baseDir, "m"),
				repoRoot: baseDir,
				backend: "fixture",
				keepAlive: true,
				baseline: { commit: "0".repeat(40), source: "working-tree", nested: "source-working-copy" },
			},
			async () => {
				const hold = await service.runGates(id, generation);
				service.update(id, generation, hold ? { state: "held", holdReason: hold } : { state: "released" });
			},
		);
		service.runFinished(id, generation);

		await session.prompt("Ask the child, then wait");
		await session.waitForIdle();
		await Promise.resolve();

		expect(session.isRunActive).toBe(true);
		expect(session.wakeSources?.agents).toEqual([child]);
		expect(registry.get(id)?.status).toBe("running");
		expect(host.list().find(lease => lease.agentId === id)?.state).toBe("active");
		expect(await host.release(id, { generation, reason: "retire" })).toMatchObject({
			status: "refused",
			reason: "active-owner",
		});
		expect(gated).toEqual([]);

		// The child stops without replying: nothing can wake the run, so it ends (terminal `agent_end`).
		registry.setStatus(child, "idle");
		await session.waitForRunEnd();

		expect(registry.get(id)?.status).toBe("idle");
		expect(host.list().find(lease => lease.agentId === id)?.state).toBe("idle");
		expect(await host.release(id, { generation, reason: "retire" })).toMatchObject({ status: "released" });
		expect(gated).toEqual([id]);
		await service.whenSettled(id, generation);
	});
});
