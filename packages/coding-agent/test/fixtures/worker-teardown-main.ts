// Main side of `worker-teardown.test.ts`, run as its own process so the test sees whether this
// process's event loop stays alive. Nothing else keeps it alive once setup ends, as an RPC host
// after stdin EOF. No top-level await: a pending one keeps Bun's loop alive and would hide a drain.
//
// - `dispose`: dispose a real worker-homed session's mirror. The home drops the mirror's hold on the
//   worker when its dispose begins, so the reply is awaited from a worker nothing else holds. Prints
//   `disposed` once it lands, `drained` if the loop ran dry first.
// - `hung`: the worker never answers `dispose`; tear down the agent lifecycle with a 200 ms bound.
//   Prints when that returns; the process must then end on its own.
// - `hung-overlap`: as `hung`, with a second teardown granting 1500 ms started alongside. Prints whether
//   the worker was still alive between the two deadlines, and once both returned.
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { RemoteAgentSession } from "../../src/thread/remote-agent-session";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { identityThreadService } from "../../src/thread/services/identity";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import type { AgentsProbe, AgentsProbeGlobals } from "./agents-bridge-worker";

const mode = process.argv[2];

async function main(): Promise<void> {
	const probe = Promise.withResolvers<AgentsProbe>();
	const probeService: ThreadService = {
		name: "agents-probe",
		globals: (): AgentsProbeGlobals => ({ ready: received => probe.resolve(received) }),
	};
	const hung = mode === "hung" || mode === "hung-overlap";
	const entry = hung ? "./agents-bridge-hung-dispose-worker.ts" : "./agents-bridge-worker.ts";
	const worker = new SubagentWorker({
		entry: new URL(entry, import.meta.url),
		services: [identityThreadService, agentsThreadService, probeService],
		initTimeoutMs: 60_000,
	});
	// Setup holds the worker like a run would; from teardown on, only the session's own hold is left.
	const setup = worker.retain();
	await worker.ready;
	const agents = await probe.promise;
	await agents.open("Homed", {});
	const session = AgentRegistry.global().get("Homed")?.session;
	if (!(session instanceof RemoteAgentSession)) throw new Error("expected a worker-homed session mirror on main");
	const state = (): string => (worker.alive ? "alive" : "ended");

	if (hung) {
		await agents.adopt("Homed");
		const lifecycle = AgentLifecycleManager.global();
		while (!lifecycle.has("Homed")) await Bun.sleep(10);
		setup();
		if (mode === "hung-overlap") {
			const start = Date.now();
			const teardowns = [lifecycle.dispose(start + 200, start + 200), lifecycle.dispose(start + 1500, start + 1500)];
			// Real time: what is under test is the first teardown's deadline passing while the second still grants time.
			await Bun.sleep(700);
			const between = state();
			await Promise.all(teardowns);
			console.log(`worker ${between} between the deadlines; ${state()} after both`);
			return;
		}
		await lifecycle.dispose(Date.now() + 200, Date.now() + 200);
		console.log(`lifecycle disposed; worker ${state()}`);
		return;
	}

	setup();
	let disposed = false;
	process.on("beforeExit", () => {
		if (disposed) return;
		console.log("drained");
		worker.terminate("drained before the dispose reply");
	});
	await session.dispose();
	disposed = true;
	console.log("disposed");
	worker.terminate("done");
}

void main();
