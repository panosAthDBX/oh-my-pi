/**
 * Runs the `heap` debug action in this small process and prints what it wrote:
 * `{ ok, file, mode, nodeFields, nodes }`. Usage: `bun debug-heap-probe.ts <debugDir> <reportsDir>`.
 */
import * as fs from "node:fs/promises";
import { debugRequestPath } from "../../src/debug/debug-request";
import { handleDebugSignal } from "../../src/debug/debug-signal";

const [dir, reportsDir] = process.argv.slice(2);
const pid = 424243;
await fs.mkdir(dir, { recursive: true });
await Bun.write(debugRequestPath(pid, dir), JSON.stringify({ action: "heap" }));
const result = await handleDebugSignal({ pid, dir, reportsDir });
if (!result?.ok) throw new Error(`heap action failed: ${JSON.stringify(result)}`);
const snapshot = await Bun.file(result.path).json();
console.log(
	JSON.stringify({
		ok: result.ok,
		file: result.path,
		mode: (await fs.stat(result.path)).mode & 0o777,
		nodeFields: snapshot.snapshot.meta.node_fields,
		nodes: snapshot.nodes.length,
	}),
);
