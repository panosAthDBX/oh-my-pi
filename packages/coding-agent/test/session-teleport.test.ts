import { describe, expect, it } from "bun:test";
import { parseTeleportArgs, remoteCwdFor, TeleportError } from "../src/session/teleport";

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
