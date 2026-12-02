import { parentPort } from "node:worker_threads";

// Evaluated before the worker entry, so this listener sees each frame first: a session `dispose`
// called from main is hidden from the entry (its `t` tag removed) and never answered, like a
// worker that is alive but wedged in teardown.
parentPort?.on("message", (message: unknown) => {
	if (
		typeof message === "object" &&
		message !== null &&
		Reflect.get(message, "t") === "call" &&
		Reflect.get(message, "a")?.[1] === "dispose"
	) {
		Reflect.deleteProperty(message, "t");
	}
});
