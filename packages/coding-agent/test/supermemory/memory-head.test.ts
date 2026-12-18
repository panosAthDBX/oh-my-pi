/**
 * The committed head (system prompt + wire tools) a transcript persists is restored on a resume while
 * the model's prompt cache may be warm. A head carries memory: it must not outlive a `/memory clear`.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { supermemoryBackend } from "@oh-my-pi/pi-coding-agent/supermemory/backend";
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
			find: (provider: string, id: string) =>
				provider === MODEL.provider && id === MODEL.id ? MODEL : undefined,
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
