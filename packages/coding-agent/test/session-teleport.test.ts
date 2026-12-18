import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import {
	credentialsInDiff,
	hostCheckoutScript,
	hostSyncScript,
	parseTeleportArgs,
	pushCheckout,
	remoteCwdFor,
	TeleportError,
	toolsetDifferences,
} from "../src/session/teleport";

const TOKEN = `ghp_${"aB1".repeat(12)}`;

describe("credentialsInDiff", () => {
	it("names the file of an added credential and ignores removed lines", () => {
		const diff = [
			"diff --git a/conf.env b/conf.env",
			"--- a/conf.env",
			"+++ b/conf.env",
			`-OLD=${TOKEN}`,
			`+NEW=${TOKEN}`,
			"diff --git a/gone.env b/gone.env",
			"--- a/gone.env",
			"+++ /dev/null",
			`-X=${TOKEN}`,
		].join("\n");
		expect(credentialsInDiff(diff)).toEqual(["conf.env"]);
	});
});

describe("git sync", () => {
	let root: string;
	// Hermetic git: no user config, a fixed identity, no signing.
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_AUTHOR_NAME: "T",
		GIT_AUTHOR_EMAIL: "t@example.com",
		GIT_COMMITTER_NAME: "T",
		GIT_COMMITTER_EMAIL: "t@example.com",
	};
	const run = async (argv: string[], cwd = root) => {
		const proc = Bun.spawn(argv, { cwd, env, stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (code !== 0) throw new Error(`${argv.join(" ")} failed (${code}): ${err}`);
		return out.trim();
	};
	const git = (cwd: string, ...args: string[]) => run(["git", "-C", cwd, ...args]);
	const sh = (script: string) => run(["sh", "-c", script]);
	const clone = async (dir: string) => {
		await git(root, "clone", "-q", path.join(root, "origin.git"), dir);
		for (const [key, value] of [
			["user.name", "T"],
			["user.email", "t@example.com"],
			["commit.gpgsign", "false"],
		]) {
			await git(dir, "config", key, value);
		}
	};

	beforeEach(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "teleport-git-")));
		await git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
		await clone(path.join(root, "seed"));
		await Bun.write(path.join(root, "seed", "a.txt"), "one\n");
		await git(path.join(root, "seed"), "add", "a.txt");
		await git(path.join(root, "seed"), "commit", "-q", "-m", "seed");
		await git(path.join(root, "seed"), "push", "-q", "origin", "main");
	});
	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	it("pushes every local change as one WIP commit, and refuses a credential without committing", async () => {
		const local = path.join(root, "local");
		await clone(local);
		await Bun.write(path.join(local, "a.txt"), "two\n");
		await Bun.write(path.join(local, "new.txt"), "untracked\n");

		const pushed = await pushCheckout(vcs.requireGit(local), "host", "id");
		expect(pushed.branch).toBe("main");
		expect(await git(local, "status", "--porcelain")).toBe("");
		expect(await git(root, "--git-dir", "origin.git", "rev-parse", "main")).toBe(pushed.head);
		expect(await git(root, "--git-dir", "origin.git", "show", "main:new.txt")).toBe("untracked");

		await Bun.write(path.join(local, "secret.env"), `TOKEN=${TOKEN}\n`);
		await expect(pushCheckout(vcs.requireGit(local), "host", "id")).rejects.toBeInstanceOf(TeleportError);
		expect(await git(local, "rev-parse", "HEAD")).toBe(pushed.head);
		expect(await git(local, "status", "--porcelain")).toBe("?? secret.env");
	});

	it("clones a missing host checkout, saves host WIP on a pushed branch, then syncs to the pushed commit", async () => {
		const host = path.join(root, "host");
		const origin = path.join(root, "origin.git");
		const prepare = (stamp: string) => sh(hostCheckoutScript({ root: host, cwd: host, origin, stamp, from: "here" }));

		expect(await prepare("s1")).toContain("note=cloned origin");
		for (const [key, value] of [
			["user.name", "T"],
			["user.email", "t@example.com"],
		]) {
			await git(host, "config", key, value);
		}
		// Host work origin never saw: a local commit on main, then uncommitted edits.
		await Bun.write(path.join(host, "host.txt"), "host commit\n");
		await git(host, "add", "host.txt");
		await git(host, "commit", "-q", "-m", "host only");
		const diverged = await git(host, "rev-parse", "HEAD");
		await Bun.write(path.join(host, "a.txt"), "host edit\n");

		expect(await prepare("s2")).toContain("note=saved its uncommitted changes on teleport-wip/s2");
		expect(await git(root, "--git-dir", "origin.git", "show", "teleport-wip/s2:a.txt")).toBe("host edit");

		const local = path.join(root, "local");
		await clone(local);
		await Bun.write(path.join(local, "b.txt"), "local\n");
		const pushed = await pushCheckout(vcs.requireGit(local), "host", "id");

		const synced = await sh(hostSyncScript({ cwd: host, branch: "main", head: pushed.head, stamp: "s3" }));
		expect(synced).toContain("note=kept its diverged main as teleport-saved/main-s3");
		expect(await git(host, "rev-parse", "HEAD")).toBe(pushed.head);
		expect(await git(host, "branch", "--show-current")).toBe("main");
		expect(await git(host, "rev-parse", "teleport-saved/main-s3")).toBe(diverged);
	});

	it("creates a missing host worktree from the host's clone of the repo", async () => {
		const primary = path.join(root, "primary");
		await clone(primary);
		const worktree = path.join(root, "primary-wt");
		const output = await sh(
			hostCheckoutScript({ root: worktree, cwd: worktree, primary, origin: "unused", stamp: "s", from: "here" }),
		);
		expect(output).toContain("as a worktree of");
		expect(await fs.realpath(await git(worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"))).toBe(
			path.join(primary, ".git"),
		);
	});
});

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
