import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { isRecord } from "@oh-my-pi/pi-utils";
import { convertMessages, streamOpenAICompletions } from "../src/providers/openai-completions";
import { defaultUsageProvider } from "../src/usage/registry";
import { type CapturedRequest, captureFetch as captureSseFetch } from "./helpers/sse-capture";
import { captureFetch, loginWith } from "./helpers/uai9";

const auto = getBundledModel<"openai-completions">("fireworks-nexus", "auto");

function signIn(token: Record<string, unknown>) {
	let state: string | null = "";
	return loginWith("fireworks-nexus", {
		onAuth: ({ url }) => {
			state = new URL(url).searchParams.get("state");
		},
		onManualCodeInput: async () => `code#${state}`,
		fetch: captureFetch(() => Response.json(token)).fetch,
	});
}

it("stores the minted key's expiry, and refuses a key that reports none", async () => {
	const token = { api_key: "fw_minted", parent: "accounts/a/users/u" };
	expect(await signIn({ ...token, expire_time: "2026-12-12T17:36:32Z" })).toMatchObject({
		access: "fw_minted",
		accountId: "accounts/a/users/u",
		expires: Date.parse("2026-12-12T17:31:32Z"),
	});
	await expect(signIn(token)).rejects.toThrow("missing expire_time");
});

it.each([
	["priority", 3, [{ usage: { prompt_tokens: 1_000_000 } }]],
	["default", 2, [{ usage: { prompt_tokens: 1_000_000 } }, { service_tier: "default" }]],
] as const)("records the routed model and bills the served tier: %s", async (tier, cost, frames) => {
	const chunks = [...frames, { choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] }];
	const result = await streamOpenAICompletions(
		{
			...auto,
			cost: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0 },
			serviceTiers: ["priority"],
			serviceTierCost: { priority: 1.5 },
		},
		{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
		{
			apiKey: "fw",
			serviceTier: "priority",
			fetch: captureSseFetch(
				[],
				chunks.map(chunk => JSON.stringify({ id: "1", model: "glm-5p3", choices: [], ...chunk })),
			),
		},
	).result();
	expect(result).toMatchObject({ upstreamModel: "glm-5p3", serviceTier: tier });
	expect(result.usage.cost.total).toBeCloseTo(cost);
});

it("meters a pasted key by looking up the user it belongs to", async () => {
	const routes: Record<string, () => Response> = {
		"/verifyApiKey": () =>
			new Response(null, { headers: { "x-fireworks-account-id": "a", "x-fireworks-developer-email": "u@x.dev" } }),
		"/v1/accounts/a/users": () => Response.json({ users: [{ name: "accounts/a/users/u" }] }),
		"/v1/accounts/a/users/u/nexusPlanUsage": () =>
			Response.json({ rollingWindow: { usedPercent: 40 }, monthly: { usedPercent: 95 } }),
		"/v1/accounts/a/nexusPlans": () => Response.json({ nexusPlans: [{ state: "ACTIVE", level: "ULTRA" }] }),
	};
	const report = await defaultUsageProvider("fireworks-nexus")!.fetchUsage(
		{ provider: "fireworks-nexus", credential: { type: "api_key", apiKey: "fw" } },
		{ fetch: async input => routes[new URL(String(input)).pathname]?.() ?? new Response(null, { status: 404 }) },
	);
	expect(report?.metadata?.subscriptionPlan).toBe("Ultra");
	expect(report?.limits.map(limit => [limit.window?.id, limit.amount.used, limit.status])).toEqual([
		["5h", 40, "ok"],
		["monthly", 95, "warning"],
	]);
});

const EMPTY_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

it("replays real reasoning and omits synthetic '.' placeholders on Fireworks Kimi tool turns", async () => {
	const model = buildModel({
		id: "kimi-k3.1-pro-ultrafast",
		requestModelId: "accounts/fireworks/routers/kimi-k3p1-pro-ultrafast",
		name: "Kimi K3.1 Pro (Ultrafast)",
		api: "openai-completions",
		provider: "fireworks-nexus",
		baseUrl: "https://api.fireworks.ai/inference/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 131_072,
	});
	const messages = [
		{ role: "user" as const, content: "Inspect a.ts and b.ts", timestamp: 1 },
		// Prior turn from a different model with no text and no thinking (e.g. session handoff).
		{
			role: "assistant" as const,
			api: "google-generative-ai" as const,
			provider: "antigravity-cli",
			model: "gemini-helium",
			content: [{ type: "toolCall" as const, id: "c1", name: "read", arguments: { path: "a.ts" } }],
			usage: EMPTY_USAGE,
			stopReason: "toolUse" as const,
			timestamp: 2,
		},
		{
			role: "toolResult" as const,
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text" as const, text: "alpha" }],
			isError: false,
			timestamp: 3,
		},
		// Same-model turn with real thinking and empty visible text.
		{
			role: "assistant" as const,
			api: "openai-completions" as const,
			provider: "fireworks-nexus",
			model: "kimi-k3.1-pro-ultrafast",
			content: [
				{ type: "thinking" as const, thinking: "Read b.ts next.", thinkingSignature: "reasoning_content" },
				{ type: "toolCall" as const, id: "c2", name: "read", arguments: { path: "b.ts" } },
			],
			usage: EMPTY_USAGE,
			stopReason: "toolUse" as const,
			timestamp: 4,
		},
		{
			role: "toolResult" as const,
			toolCallId: "c2",
			toolName: "read",
			content: [{ type: "text" as const, text: "beta" }],
			isError: false,
			timestamp: 5,
		},
		// Portable K3.1 Pro turn carried from Kimi Code keeps native reasoning_content.
		{
			role: "assistant" as const,
			api: "openai-completions" as const,
			provider: "kimi-code",
			model: "k3.1-pro",
			content: [
				{
					type: "thinking" as const,
					thinking: "Cross-host K3.1 trace.",
					thinkingSignature: "reasoning_content",
					summary: false,
				},
				{ type: "toolCall" as const, id: "c3", name: "read", arguments: { path: "c.ts" } },
			],
			usage: EMPTY_USAGE,
			stopReason: "toolUse" as const,
			timestamp: 6,
		},
		{
			role: "toolResult" as const,
			toolCallId: "c3",
			toolName: "read",
			content: [{ type: "text" as const, text: "gamma" }],
			isError: false,
			timestamp: 7,
		},
		// Nexus Auto turn reporting Fireworks' wire spelling (`kimi-k3p1-pro`) carries into the pinned lane.
		{
			role: "assistant" as const,
			api: "openai-completions" as const,
			provider: "fireworks-nexus",
			model: "auto",
			upstreamModel: "kimi-k3p1-pro",
			content: [
				{
					type: "thinking" as const,
					thinking: "Auto-routed K3.1 trace.",
					thinkingSignature: "reasoning_content",
					summary: false,
				},
				{ type: "toolCall" as const, id: "c4", name: "read", arguments: { path: "d.ts" } },
			],
			usage: EMPTY_USAGE,
			stopReason: "toolUse" as const,
			timestamp: 8,
		},
		{
			role: "toolResult" as const,
			toolCallId: "c4",
			toolName: "read",
			content: [{ type: "text" as const, text: "delta" }],
			isError: false,
			timestamp: 9,
		},
	];

	const converted = convertMessages(model, { messages }, model.compat).filter(m => m.role === "assistant");
	expect(converted).toHaveLength(4);
	expect(converted[0]).toMatchObject({ content: "" });
	expect(converted[0]).not.toHaveProperty("reasoning_content");
	expect(converted[1]).toMatchObject({ content: "", reasoning_content: "Read b.ts next." });
	expect(converted[2]).toMatchObject({ content: "", reasoning_content: "Cross-host K3.1 trace." });
	expect(converted[3]).toMatchObject({ content: "", reasoning_content: "Auto-routed K3.1 trace." });

	// Bundled rows on fireworks and firepass carry the same baked compat.
	expect(getBundledModel<"openai-completions">("fireworks", "kimi-k3").compat).toMatchObject({
		supportsPromptCacheKey: true,
		replayReasoningContent: true,
		requiresAssistantContentForToolCalls: false,
		requiresReasoningContentForToolCalls: false,
	});
	expect(getBundledModel<"openai-completions">("firepass", "kimi-k3-fast").compat).toMatchObject({
		supportsPromptCacheKey: true,
		replayReasoningContent: true,
		requiresAssistantContentForToolCalls: false,
		requiresReasoningContentForToolCalls: false,
	});
});

it.each(["minimax-m4", "qwen4-max", "glm-5.4"] as const)(
	"replays own reasoning_content and sends prompt_cache_key on Fireworks Nexus %s",
	async id => {
		const model = buildModel({
			id,
			requestModelId: `accounts/fireworks/models/${id}`,
			name: id,
			api: "openai-completions",
			provider: "fireworks-nexus",
			baseUrl: "https://api.fireworks.ai/inference/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0 },
			contextWindow: 1_048_576,
			maxTokens: 131_072,
		});
		const captured: CapturedRequest[] = [];
		const chunks = [{ choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] }];
		await streamOpenAICompletions(
			model,
			{
				messages: [
					{ role: "user", content: "Read foo.txt", timestamp: 1 },
					{
						role: "assistant",
						api: "openai-completions",
						provider: "fireworks-nexus",
						model: id,
						content: [
							{ type: "thinking", thinking: "Check foo.txt first.", thinkingSignature: "reasoning_content" },
							{ type: "toolCall", id: "c1", name: "read", arguments: { path: "foo.txt" } },
						],
						usage: EMPTY_USAGE,
						stopReason: "toolUse",
						timestamp: 2,
					},
					{
						role: "toolResult",
						toolCallId: "c1",
						toolName: "read",
						content: [{ type: "text", text: "hello" }],
						isError: false,
						timestamp: 3,
					},
				],
			},
			{
				apiKey: "fw",
				sessionId: "sess-fw-cache",
				fetch: captureSseFetch(
					captured,
					chunks.map(chunk => JSON.stringify({ id: "1", model: id, ...chunk })),
				),
			},
		).result();
		const body = captured[0]?.body;
		if (!body) throw new Error("Expected captured Fireworks request body");
		expect(body).toMatchObject({ prompt_cache_key: "sess-fw-cache" });
		if (!Array.isArray(body.messages)) throw new Error("Expected Fireworks request messages array");
		const asst = body.messages.find(m => isRecord(m) && m.role === "assistant");
		expect(asst).toMatchObject({ content: "", reasoning_content: "Check foo.txt first." });
	},
);
