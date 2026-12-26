/**
 * The committed head (system prompt + wire tools) a transcript persists is restored on a resume while
 * the model's prompt cache may be warm. A head carries memory: it must not outlive a `/memory clear`.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { COMMITTED_HEAD_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { supermemoryBackend } from "@oh-my-pi/pi-coding-agent/supermemory/backend";
import { cfgSupermemoryRecallLimit, cfgSupermemoryScoping } from "@oh-my-pi/pi-coding-agent/supermemory/settings";
import { TempDir } from "@oh-my-pi/pi-utils";

const MODEL = buildModel({
	id: "mock",
	name: "mock",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 2048,
});

/** Supermemory configured against a closed loopback port: nothing here may reach a real server. */
const ENV = {
	SUPERMEMORY_API_KEY: "sm-synthetic-key",
	SUPERMEMORY_BASE_URL: "http://127.0.0.1:9",
	SUPERMEMORY_NAMESPACE: undefined,
} as const;
/** No automatic recall or retention: the prompts below never call the server. */
const QUIET = { "supermemory.autoRecall": false, "supermemory.autoRetain": false };

let temp: TempDir;
let savedEnv: Record<string, string | undefined>;
const sessions: AgentSession[] = [];

beforeEach(() => {
	temp = TempDir.createSync("supermemory-memory-head-");
	savedEnv = Object.fromEntries(Object.keys(ENV).map(name => [name, Bun.env[name]]));
	for (const [name, value] of Object.entries(ENV)) {
		if (value === undefined) delete Bun.env[name];
		else Bun.env[name] = value;
	}
});

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	for (const [name, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete Bun.env[name];
		else Bun.env[name] = value;
	}
	await temp.remove();
});

interface Harness {
	session: AgentSession;
	settings: Settings;
	/** System prompt per request. */
	systemPrompts: string[][];
}

/**
 * A session on `sessionManager` whose prompt renders `render(settings)`; replies report a cache write,
 * so the model's prompt cache is warm after the first one. A second call on the same manager resumes it.
 */
async function open(
	sessionManager: SessionManager,
	render: (settings: Settings) => string,
	overrides: Record<string, unknown> = {},
): Promise<Harness> {
	const settings = Settings.isolated({ "compaction.enabled": false, ...QUIET, ...overrides });
	const mock = createMockModel({
		id: MODEL.id,
		provider: MODEL.provider,
		responses: Array.from({ length: 4 }, () => ({ content: ["ok"], usage: { input: 10, cacheWrite: 100 } })),
	});
	const systemPrompts: string[][] = [];
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: MODEL,
			systemPrompt: ["initial"],
			tools: [],
			// A resumed session restores the transcript before it is constructed (sdk.ts).
			messages: sessionManager.buildSessionContext().messages,
		},
		convertToLlm,
		streamFn: async (model, context, options) => {
			systemPrompts.push([...(context.systemPrompt ?? [])]);
			return mock.stream(model, context, options);
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry: {
			getApiKey: async () => "test-key",
			find: (provider: string, id: string) => (provider === MODEL.provider && id === MODEL.id ? MODEL : undefined),
			isUsingOAuth: () => false,
		} as never,
		toolRegistry: new Map(),
		memoryAgentDir: temp.path(),
		rebuildSystemPrompt: async () => ({ systemPrompt: [render(settings)] }),
	});
	sessions.push(session);
	// The sdk renders the head before the first prompt; a resumed head stays while its cache is warm.
	await session.proposeHeadRefresh();
	return { session, settings, systemPrompts };
}

describe("a Supermemory /memory clear and the persisted head", () => {
	it("a resume before the next request does not restore the head that carried the cleared recall", async () => {
		const sessionManager = SessionManager.inMemory();
		const live = await open(sessionManager, () => "base\n<recall>old</recall>", { "memory.backend": "supermemory" });
		await live.session.prompt("first");
		expect(live.systemPrompts[0]).toEqual(["base\n<recall>old</recall>"]);

		// `/memory clear` with the cache still warm: no request persists the head it folds.
		await supermemoryBackend.start({
			session: live.session,
			settings: live.settings,
			modelRegistry: live.session.modelRegistry,
			agentDir: temp.path(),
			taskDepth: 0,
		});
		expect(live.session.getSupermemorySessionState()).toBeDefined();
		await supermemoryBackend.clear(temp.path(), temp.path(), live.session);
		await live.session.forceHeadFold();

		const resumed = await open(sessionManager, () => "base", { "memory.backend": "supermemory" });
		await resumed.session.prompt("second");
		expect(resumed.systemPrompts[0]).toEqual(["base"]);
	});
});

describe("the memory a head was rendered with", () => {
	/** Stands in for the memory block: what it is drawn from, plus a setting that does not move it. */
	const render = (settings: Settings) =>
		`memory:${cfgMemoryBackend.get(settings)}:${cfgSupermemoryScoping.get(settings)}:${cfgSupermemoryRecallLimit.get(settings)}`;
	const GLOBAL = { "memory.backend": "supermemory", "supermemory.scoping": "global" };

	it.each([
		["memory.backend", (settings: Settings) => cfgMemoryBackend.override(settings, "off")],
		["supermemory.scoping", (settings: Settings) => cfgSupermemoryScoping.override(settings, "per-project")],
	])("a live %s change reaches the next request even while the cache is warm", async (_id, change) => {
		const harness = await open(SessionManager.inMemory(), render, GLOBAL);
		await harness.session.prompt("first");

		change(harness.settings);
		await harness.session.settleMemoryBackend();
		await harness.session.prompt("second");

		expect(harness.systemPrompts[1]).toEqual([render(harness.settings)]);
		expect(harness.systemPrompts[1]).not.toEqual(harness.systemPrompts[0]);
	});

	it("an ordinary Supermemory setting change stays held while the cache is warm", async () => {
		const harness = await open(SessionManager.inMemory(), render, GLOBAL);
		await harness.session.prompt("first");

		cfgSupermemoryRecallLimit.override(harness.settings, 3);
		await harness.session.settleMemoryBackend();
		await harness.session.prompt("second");

		expect(harness.systemPrompts[1]).toEqual(harness.systemPrompts[0]);
	});

	// The resumed process also has another recall limit: a restored head keeps the transcript's bytes.
	it.each([
		["the same scope keeps the transcript's head", "global", "memory:supermemory:global:8"],
		["another scope renders a new head", "per-project", "memory:supermemory:per-project:3"],
	])("a resume under %s", async (_case, scoping, expected) => {
		const sessionManager = SessionManager.inMemory();
		const live = await open(sessionManager, render, GLOBAL);
		await live.session.prompt("first");

		const resumed = await open(sessionManager, render, {
			...GLOBAL,
			"supermemory.scoping": scoping,
			"supermemory.recallLimit": 3,
		});
		await resumed.session.prompt("second");

		expect(resumed.systemPrompts[0]).toEqual([expected]);
	});

	it("a resume renders a new head over one saved without its memory (another build's)", async () => {
		const sessionManager = SessionManager.inMemory();
		const live = await open(sessionManager, render, GLOBAL);
		await live.session.prompt("first");
		for (const entry of sessionManager.getEntries()) {
			if (entry.type === "custom" && entry.customType === COMMITTED_HEAD_CUSTOM_TYPE) {
				Reflect.deleteProperty(entry.data as object, "memory");
			}
		}

		const resumed = await open(sessionManager, render, { ...GLOBAL, "supermemory.recallLimit": 3 });
		await resumed.session.prompt("second");

		expect(resumed.systemPrompts[0]).toEqual(["memory:supermemory:global:3"]);
	});
});
