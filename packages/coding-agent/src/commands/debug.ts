/**
 * Run a debug action (CPU profile, report bundle, memory stats, heap snapshot) on a live omp process from another terminal.
 */

import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { debugHelp as commandHelp } from "../cli/command-help";
import { runDebugCommand } from "../cli/debug-cli";
import { DEBUG_ACTIONS, type DebugAction } from "../debug/debug-request";

export default class Debug extends Command {
	static description = commandHelp.description;

	static args = {
		action: Args.string({
			description:
				"profile (main thread + every subagent worker), report (the /debug dump bundle), memory (memory stats + bundle), or heap (main-thread V8 heap snapshot; holds credentials, keep it local; pauses the target while it runs and needs free memory about the heap's size)",
			required: true,
			options: [...DEBUG_ACTIONS],
		}),
		pid: Args.string({ description: "Process id of the running omp", required: true }),
	};

	static flags = {
		seconds: Flags.integer({ char: "s", description: "Profile length in seconds (profile; default 10, max 600)" }),
		timeout: Flags.integer({
			description: "Seconds to wait for the result (default: 60, plus the profile length for profile; 900 for heap)",
		}),
		json: Flags.boolean({ char: "j", description: "Print the raw result record as JSON" }),
	};

	static examples = [
		"omp debug profile 12345",
		"omp debug profile 12345 --seconds 3",
		"omp debug report 12345",
		"omp debug memory 12345 --json",
		"omp debug heap 12345",
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Debug);
		await runDebugCommand({
			action: args.action as DebugAction,
			pid: args.pid,
			seconds: flags.seconds,
			timeoutSeconds: flags.timeout,
			json: flags.json ?? false,
		});
	}
}
