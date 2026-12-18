import { describe, expect, it } from "bun:test";
import { parseTeleportArgs, remoteCwdFor, TeleportError, toolsetDifferences } from "../src/session/teleport";

describe("toolsetDifferences", () => {
	const here = {
		omp: "19.6.1",
		tern: "tern 0.9.60 (ce4a63c)",
		plugins: new Map([
			["fff", "0.11.1-omp.2"],
			["lifecycle", "0.8.1"],
		]),
	};

	it("reports nothing for an identical host", () => {
		expect(toolsetDifferences(here, { ...here, plugins: new Map(here.plugins) })).toEqual([]);
	});

	it("lists each omp, Tern and plugin difference, plugins missing on either side included", () => {
		expect(
			toolsetDifferences(here, {
				omp: "18.20.0",
				tern: "tern 0.9.59 (abc1234)",
				plugins: new Map([
					["fff", "0.11.1-omp.1"],
					["extra", "1.0.0"],
				]),
			}),
		).toEqual([
			"omp: here 19.6.1, there 18.20.0",
			"tern: here tern 0.9.60 (ce4a63c), there tern 0.9.59 (abc1234)",
			"plugin extra: here not installed, there 1.0.0",
			"plugin fff: here 0.11.1-omp.2, there 0.11.1-omp.1",
			"plugin lifecycle: here 0.8.1, there not installed",
		]);
	});

	it("skips plugins when omp is missing there, and Tern when this machine has none", () => {
		expect(toolsetDifferences({ ...here, tern: undefined }, { tern: "tern 1.0" })).toEqual([
			"omp: here 19.6.1, there not installed",
		]);
	});
});

describe("remoteCwdFor", () => {
	const home = "/Users/me";
	const remoteHome = "/home/other";

	it("swaps the local HOME for the host's, and keeps paths outside HOME", () => {
		expect(remoteCwdFor("/Users/me/code/app", remoteHome, undefined, home)).toBe("/home/other/code/app");
		expect(remoteCwdFor("/Users/me", remoteHome, undefined, home)).toBe("/home/other");
		expect(remoteCwdFor("/Users/meow/app", remoteHome, undefined, home)).toBe("/Users/meow/app");
		expect(remoteCwdFor("/srv/app", remoteHome, undefined, home)).toBe("/srv/app");
	});

	it("takes --cwd as absolute or ~/-relative to the host's HOME, and refuses a relative one", () => {
		expect(remoteCwdFor("/Users/me/app", remoteHome, "~/src/app", home)).toBe("/home/other/src/app");
		expect(remoteCwdFor("/Users/me/app", remoteHome, "/opt/app", home)).toBe("/opt/app");
		expect(() => remoteCwdFor("/Users/me/app", remoteHome, "src/app", home)).toThrow(TeleportError);
	});
});

describe("parseTeleportArgs", () => {
	it("reads the host and an optional --cwd in either order", () => {
		expect(parseTeleportArgs("ella")).toEqual({ host: "ella", cwd: undefined });
		expect(parseTeleportArgs("--cwd ~/x ella")).toEqual({ host: "ella", cwd: "~/x" });
	});

	it("refuses a missing host or a dangling --cwd", () => {
		expect(() => parseTeleportArgs("")).toThrow(TeleportError);
		expect(() => parseTeleportArgs("ella --cwd")).toThrow(TeleportError);
	});
});
