import { describe, expect, it } from "bun:test";
import * as path from "node:path";

const MAIN = path.join(import.meta.dir, "../fixtures/worker-teardown-main.ts");

/** Run the fixture's `mode` in its own process (only its own loop decides when it ends); killed after `timeoutMs`. */
async function run(mode: "dispose" | "hung" | "hung-overlap" | "closed-lease", timeoutMs: number) {
	const child = Bun.spawn([process.execPath, MAIN, mode], { stdout: "pipe", stderr: "inherit" });
	let timedOut = false;
	// A watchdog, not a wait: a hang is the failure under test (the child's own loop never ends), so it is
	// killed and reported as `timedOut` instead of stalling the suite. Passing runs end well before it.
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, timeoutMs);
	const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	clearTimeout(timer);
	return { stdout: stdout.trim(), exitCode, timedOut };
}

describe("main-side teardown of a worker-homed session", () => {
	it("stays alive for a worker-homed session's dispose reply when nothing else holds the process", async () => {
		expect(await run("dispose", 30_000)).toEqual({ stdout: "disposed", exitCode: 0, timedOut: false });
	}, 40_000);

	it("ends a worker that never answers dispose at the lifecycle bound, so the process still exits", async () => {
		expect(await run("hung", 15_000)).toEqual({
			stdout: "lifecycle disposed; worker ended",
			exitCode: 0,
			timedOut: false,
		});
	}, 25_000);

	it("keeps a worker that never answers dispose until the latest overlapping teardown's deadline", async () => {
		expect(await run("hung-overlap", 15_000)).toEqual({
			stdout: "worker alive between the deadlines; ended after both",
			exitCode: 0,
			timedOut: false,
		});
	}, 25_000);

	it("holds a lease that pins a worker whose session closed but never answered dispose, so the process exits", async () => {
		// Upstream's closed-session case is kept: the worker is not ended, only unheld.
		expect(await run("closed-lease", 15_000)).toEqual({
			stdout: "lifecycle disposed; worker alive; lease held",
			exitCode: 0,
			timedOut: false,
		});
	}, 25_000);
});
