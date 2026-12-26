// A real daemon in a private runtime dir (test/fixtures/daemon-harness.ts) is killed and respawned
// under a live workspace lease: the reconnect neither releases nor holds the workspace, and the
// lease's gated release still runs afterwards.
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { daemonClient } from "../../src/daemon/client";
import {
	getWorkspaceLifecycleHost,
	getWorkspaceLifecycleService,
	WORKSPACE_LEASE_FILE,
} from "../../src/task/workspace-lifecycle";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

let harness: IsolatedDaemon;

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
});

afterEach(async () => {
	await harness.dispose();
});

it("keeps a workspace lease and its workspace across a daemon restart, then releases it through the gates", async () => {
	const client = await daemonClient();
	const firstPid = client.welcome.daemon.pid;
	harness.track(firstPid);
	let reconnects = 0;
	const removeReconnect = client.onReconnect(() => {
		reconnects++;
	});
	const gated: string[] = [];
	const unregister = getWorkspaceLifecycleHost().registerReleaseGate(async lease => {
		gated.push(lease.agentId);
		return { ok: true };
	});
	const service = getWorkspaceLifecycleService();
	const agentId = `Reconnect-${path.basename(harness.dir)}`;
	const baseDir = path.join(harness.dir, "slot");
	const workspaceDir = path.join(baseDir, "m");
	await fs.mkdir(workspaceDir, { recursive: true });
	await Bun.write(path.join(workspaceDir, "work.txt"), "unpreserved\n");
	let generation = "";
	// Stands in for the isolation runner's release: gates, then teardown.
	generation = service.register(
		{
			agentId,
			baseDir,
			workspaceDir,
			repoRoot: harness.dir,
			backend: "apfs",
			keepAlive: true,
			baseline: { commit: "0".repeat(40), source: "working-tree", nested: "source-working-copy" },
		},
		async () => {
			const hold = await service.runGates(agentId, generation);
			if (!hold) await fs.rm(workspaceDir, { recursive: true, force: true });
			service.update(agentId, generation, hold ? { state: "held", holdReason: hold } : { state: "released" });
		},
	);
	service.runFinished(agentId, generation);
	try {
		process.kill(firstPid, "SIGKILL");
		await waitFor(() => reconnects >= 1, "client reconnect to the respawned daemon", 40_000);
		harness.track(client.welcome.daemon.pid);
		expect(client.welcome.daemon.pid).not.toBe(firstPid);

		const lease = service.list().find(item => item.agentId === agentId);
		expect(lease).toMatchObject({ generation, state: "active" });
		expect(gated).toEqual([]);
		expect(await Bun.file(path.join(workspaceDir, "work.txt")).text()).toBe("unpreserved\n");
		expect(await Bun.file(path.join(baseDir, WORKSPACE_LEASE_FILE)).json()).toMatchObject({ generation });

		expect(await getWorkspaceLifecycleHost().release(agentId, { generation, reason: "retire" })).toMatchObject({
			status: "released",
		});
		expect(gated).toEqual([agentId]);
	} finally {
		removeReconnect();
		unregister();
	}
}, 60_000);
