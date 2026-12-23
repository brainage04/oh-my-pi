import { expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { getOpenAIPromptCacheKey } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Model, ProviderSessionState } from "@oh-my-pi/pi-ai";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { captureRequest } from "../../ai/test/helpers/tai4";
import { sse, textEvents } from "../../ai/test/fixtures/openai-responses-server";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { credentialPinHash } from "@oh-my-pi/pi-coding-agent/session/credential-pin";
import { assistantMessage, useSessionHarness, ZERO_USAGE } from "./helpers/agent-session-9";
import { getTestModel } from "./helpers/model-fixtures";

const MODEL = getTestModel("openai-codex", model => model.reasoning);
const REQUEST_STATE = "provider-request-cache-state";
const h = useSessionHarness({ "openai-codex": "test-key", openai: "test-key" });

it.each([undefined, "caller-pinned"])(
	"keeps retired inherited affinity retired on SDK resume with %s override",
	async callerKey => {
		const cwd = h.dir.path();
		const source = SessionManager.create(cwd, h.dir.join("source"));
		source.appendModelChange(formatModelStringWithRouting(MODEL));
		source.appendThinkingLevelChange(ThinkingLevel.Low, ThinkingLevel.Low);
		source.appendMessage(assistantMessage(MODEL, [{ type: "text", text: "Warm reply" }]));
		await source.flush();
		const manager = await SessionManager.forkFrom(source.getSessionFile()!, cwd, h.dir.join("fork"));
		const { session } = h.create({
			model: MODEL,
			sessionManager: manager,
			agent: { promptCacheKey: manager.getHeader()?.providerPromptCacheKey },
			providerPromptCacheKeySource: "fork",
		});
		const beforeRetirement = manager.getLeafId()!;
		session.setThinkingLevel(ThinkingLevel.High);
		const retiredIdentity = getOpenAIPromptCacheKey({
			sessionId: session.agent.sessionId,
			promptCacheKey: session.agent.promptCacheKey,
		});
		expect(session.agent.promptCacheKey).toBeUndefined();
		await manager.flush();
		if (callerKey === undefined) {
			manager.branch(beforeRetirement);
			manager.appendCustomEntry("after-rewind");
			await manager.flush();
		}
		const reopened = await SessionManager.open(manager.getSessionFile()!, h.dir.join("fork"));
		const { session: resumed } = await createAgentSession({
			cwd,
			agentDir: h.dir.path(),
			authStorage: h.auth,
			modelRegistry: h.registry,
			sessionManager: reopened,
			providerPromptCacheKey: callerKey,
			settings: Settings.isolated({ "marketplace.autoUpdate": "off" }),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			enableMCP: false,
			enableLsp: false,
		});
		h.defer(() => resumed.dispose());
		expect(resumed.agent.promptCacheKey).toBe(callerKey);
		expect(
			getOpenAIPromptCacheKey({ sessionId: resumed.agent.sessionId, promptCacheKey: resumed.agent.promptCacheKey }),
		).toBe(callerKey ?? retiredIdentity);
	},
);

it("inherits the parent's current affinity without inheriting ownership of its retirement", async () => {
	const cwd = h.dir.path();
	const source = SessionManager.create(cwd, h.dir.join("source"));
	source.appendModelChange(formatModelStringWithRouting(MODEL));
	source.appendThinkingLevelChange(ThinkingLevel.Low, ThinkingLevel.Low);
	source.appendMessage(assistantMessage(MODEL, [{ type: "text", text: "Warm reply" }]));
	await source.flush();
	const parent = await SessionManager.forkFrom(source.getSessionFile()!, cwd, h.dir.join("parent"));
	const { session } = h.create({
		model: MODEL,
		sessionManager: parent,
		agent: { promptCacheKey: parent.getHeader()?.providerPromptCacheKey },
		providerPromptCacheKeySource: "fork",
	});
	session.setThinkingLevel(ThinkingLevel.High);
	await parent.flush();
	const child = await SessionManager.forkFrom(parent.getSessionFile()!, cwd, h.dir.join("child"));
	expect(child.getHeader()?.providerPromptCacheKey).toBe(session.agent.sessionId);
	const { session: forked } = h.create({
		model: MODEL,
		sessionManager: child,
		agent: { promptCacheKey: child.getHeader()?.providerPromptCacheKey },
		providerPromptCacheKeySource: "fork",
	});
	expect(forked.agent.promptCacheKey).toBe(session.agent.sessionId);
});

it("records the effective hook prompt before requests and ignores hidden base changes", async () => {
	const effectivePrompts: string[][] = [];
	const receiptsAtRequest: unknown[] = [];
	let base = "first base";
	const model = getBundledModel("openai", "gpt-6.1-sol") as Model<"openai-responses">;
	const wire: unknown[] = [];
	const created = h.create({
		model,
		systemPrompt: [base],
		settings: { "compaction.enabled": false, "todo.enabled": false },
		extensionRunner: {
			emitBeforeAgentStart: async () => ({ systemPrompt: ["stable hook prompt"] }),
			emit: async () => undefined,
		} as unknown as ExtensionRunner,
		rebuildSystemPrompt: async () => ({ systemPrompt: [base] }),
		streamFn: (streamModel, context, options) =>
			streamOpenAIResponses(streamModel as Model<"openai-responses">, context, {
				...options,
				apiKey: "test-key",
				fetch: async (_url, init) => {
					wire.push(JSON.parse(String(init?.body)));
					const record = created.session.sessionManager
						.getBranch()
						.findLast(entry => entry.type === "custom" && entry.customType === REQUEST_STATE);
					receiptsAtRequest.push(record?.type === "custom" ? record.data : undefined);
					return sse(textEvents("ok", `resp_${wire.length}`));
				},
				onRequestPayload: payload => {
					effectivePrompts.push([...(context.systemPrompt ?? [])]);
					created.session.recordProviderRequestCacheState(context.systemPrompt ?? [], payload, streamModel);
				},
			}),
	});
	created.session.sessionManager.appendSessionInit({ systemPrompt: [base], task: "task", tools: [] });
	await created.session.prompt("first");
	await created.session.waitForIdle();
	const firstReason = created.session.sessionManager
		.buildSessionContext({ transcript: true })
		.cacheMissReasonsAt?.at(-1);
	base = "changed hidden base";
	await created.session.proposeHeadRefresh();
	await created.session.prompt("second");
	await created.session.waitForIdle();
	expect(effectivePrompts).toEqual([["stable hook prompt"], ["stable hook prompt"]]);
	expect(receiptsAtRequest).toHaveLength(2);
	expect(receiptsAtRequest[0]).toMatchObject({ systemPromptDigest: expect.any(String), hookOverride: true });
	const firstReceipt = receiptsAtRequest[0];
	if (!firstReceipt || typeof firstReceipt !== "object") throw new Error("missing first request receipt");
	expect(receiptsAtRequest[1]).toEqual({ ...firstReceipt, systemPromptDigest: null });
	expect(created.session.sessionManager.buildSessionContext({ transcript: true }).cacheMissReasonsAt?.at(-1)).toBe(
		firstReason,
	);
});

it("records observed top-level configuration and keys without treating appended effort as a change", () => {
	const { session } = h.create({ model: MODEL });
	const prompt = ["Test"];
	const payload = { reasoning: { effort: "low" }, prompt_cache_key: "first-key" };
	const receipts = () =>
		session.sessionManager.getBranch().filter(entry => entry.type === "custom" && entry.customType === REQUEST_STATE);
	session.recordProviderRequestCacheState(prompt, payload, MODEL);
	const initial = receipts().at(-1);
	session.recordProviderRequestCacheState(
		prompt,
		{
			...payload,
			input: [{ type: "configuration_update", reasoning: { effort: "high" } }],
		},
		MODEL,
	);
	expect(receipts()).toEqual([initial!]);
	session.recordProviderRequestCacheState(prompt, { ...payload, reasoning: { effort: "high" } }, MODEL);
	expect(receipts()).toHaveLength(2);
	session.recordProviderRequestCacheState(prompt, { ...payload, prompt_cache_key: "second-key" }, MODEL);
	expect(receipts()).toHaveLength(3);
	const data = receipts().map(entry =>
		entry.type === "custom" ? (entry.data as { thinkingConfigDigest: string; cacheKeyDigest: string }) : undefined,
	);
	expect(data[0]?.thinkingConfigDigest).not.toBe(data[1]?.thinkingConfigDigest);
	expect(data[0]?.cacheKeyDigest).toBe(data[1]?.cacheKeyDigest);
	expect(data[0]?.cacheKeyDigest).not.toBe(data[2]?.cacheKeyDigest);
});

it.each([
	["fixed wire and changing context", ["first", "second"], ["stable", "stable"], false],
	["changing wire and fixed context", ["stable", "stable"], ["first", "second"], true],
] as const)("records final hook instructions for %s", async (_label, prompts, instructions, changed) => {
	const model = getBundledModel("openai", "gpt-4o-mini")!;
	const { session } = h.create({ model });
	const digests: unknown[] = [];
	for (let index = 0; index < prompts.length; index++) {
		const prompt = [prompts[index]];
		const body = await captureRequest(
			model,
			{
				systemPrompt: prompt,
				messages: [{ role: "user", content: "hello", timestamp: 1 }],
			},
			{
				onPayload: payload => ({ ...(payload as object), instructions: instructions[index] }),
				onRequestPayload: payload => session.recordProviderRequestCacheState(prompt, payload, model),
			},
		);
		expect(body.instructions).toBe(instructions[index]);
		const receipt = session.sessionManager
			.getBranch()
			.findLast(entry => entry.type === "custom" && entry.customType === REQUEST_STATE);
		digests.push(
			receipt?.type === "custom" &&
				receipt.data &&
				typeof receipt.data === "object" &&
				"systemPromptDigest" in receipt.data
				? receipt.data.systemPromptDigest
				: undefined,
		);
	}
	expect(digests[0] === digests[1]).toBe(!changed);
});

it.each([true, false])("records standard Responses effort with configuration updates supported=%s", async supported => {
	const model = buildModel({
		...getBundledModel("openai", "gpt-6.1-sol")!,
		compat: { supportsConfigurationUpdate: supported },
	}) as Model<"openai-responses">;
	const { session } = h.create({ model });
	const providerSessionState = new Map<string, ProviderSessionState>();
	const bodies: Record<string, unknown>[] = [];
	const digests: unknown[] = [];
	for (const reasoning of [Effort.Low, Effort.High]) {
		bodies.push(
			await captureRequest(
				model,
				{
					systemPrompt: ["stable"],
					messages: [{ role: "user", content: reasoning, timestamp: 1 }],
				},
				{
					sessionId: "effort-receipt",
					providerSessionState,
					reasoning,
					onRequestPayload: payload => session.recordProviderRequestCacheState(["stable"], payload, model),
				},
			),
		);
		const receipt = session.sessionManager
			.getBranch()
			.findLast(entry => entry.type === "custom" && entry.customType === REQUEST_STATE);
		digests.push(
			receipt?.type === "custom" &&
				receipt.data &&
				typeof receipt.data === "object" &&
				"thinkingConfigDigest" in receipt.data
				? receipt.data.thinkingConfigDigest
				: undefined,
		);
	}
	expect(
		bodies.map(body => {
			const reasoning = body.reasoning;
			return reasoning && typeof reasoning === "object" && "effort" in reasoning ? reasoning.effort : undefined;
		}),
	).toEqual(supported ? ["low", "low"] : ["low", "high"]);
	expect(digests[0] === digests[1]).toBe(supported);
	if (supported)
		expect(bodies[1].input).toContainEqual({ type: "configuration_update", reasoning: { effort: "high" } });
});

it("publishes serving account boundaries before live and persisted assistants despite another sticky account", async () => {
	h.auth.keys.removeRuntime(MODEL.provider);
	await h.auth.credentials.set(
		MODEL.provider,
		["a", "b"].map(account => ({
			type: "oauth" as const,
			access: `access-${account}`,
			refresh: `refresh-${account}`,
			expires: Number.MAX_SAFE_INTEGER,
			accountId: account,
		})),
	);
	const accounts = h.auth.oauth.accounts(MODEL.provider);
	const [a, b] = accounts;
	expect(a).toBeDefined();
	expect(b).toBeDefined();
	let turn = 0;
	const { session } = h.create({
		model: MODEL,
		streamFn: () => {
			const message = assistantMessage(MODEL, [{ type: "text", text: "answer" }], {
				credentialId: [a!.credentialId, b!.credentialId, b!.credentialId][turn++],
				usage: { ...ZERO_USAGE, input: 1, output: 1, totalTokens: 2 },
			});
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "stop", message });
			return stream;
		},
	});
	h.auth.sessions.pin(MODEL.provider, session.sessionId, a!.credentialId);
	const seen: Array<string | undefined> = [];
	session.subscribe(event => {
		if (event.type !== "message_end" || event.message.role !== "assistant") return;
		seen.push(event.message.servingCredentialHash);
	});
	for (const prompt of ["first", "second", "third"]) {
		await session.prompt(prompt);
		await session.waitForIdle();
	}
	expect(seen).toEqual([a, b, b].map(account => credentialPinHash(MODEL.provider, account!)));
	const journal = session.sessionManager
		.getBranch()
		.filter(
			entry => entry.type === "credential_pin" || (entry.type === "message" && entry.message.role === "assistant"),
		);
	expect(journal.map(entry => entry.type)).toEqual([
		"credential_pin",
		"message",
		"credential_pin",
		"message",
		"message",
	]);
	const context = session.sessionManager.buildSessionContext({ transcript: true });
	expect(
		context.messages.flatMap((message, index) =>
			message.role === "assistant" ? [context.cacheMissReasonsAt?.[index]] : [],
		),
	).toEqual([undefined, "Serving account or billing scope changed", undefined]);
});

it.each(["openai", "github-copilot"] as const)("records outgoing tier authority for %s", async provider => {
	const model = buildModel({
		...getBundledModel("openai", "gpt-4o-mini")!,
		provider,
	});
	const { session } = h.create({ model });
	await captureRequest(
		model,
		{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
		{
			onPayload: payload => ({ ...(payload as object), service_tier: "priority" }),
			onRequestPayload: payload => session.recordProviderRequestCacheState([], payload, model),
		},
	);
	const receipt = session.sessionManager
		.getBranch()
		.findLast(entry => entry.type === "custom" && entry.customType === REQUEST_STATE);
	expect(receipt?.type === "custom" && receipt.data).toMatchObject({
		openaiTier: provider === "openai" ? "priority" : null,
	});
});

it("includes additional Codex developer blocks and marks chained prompt evidence unknown", () => {
	const { session } = h.create({ model: MODEL });
	const record = (payload: unknown) => {
		session.recordProviderRequestCacheState(["unchanged context"], payload, MODEL);
		const receipt = session.sessionManager
			.getBranch()
			.findLast(entry => entry.type === "custom" && entry.customType === REQUEST_STATE);
		if (
			receipt?.type !== "custom" ||
			!receipt.data ||
			typeof receipt.data !== "object" ||
			!("systemPromptDigest" in receipt.data)
		)
			throw new Error("missing prompt receipt");
		return receipt.data.systemPromptDigest;
	};
	const first = record({
		instructions: "stable",
		input: [{ role: "developer", content: [{ type: "input_text", text: "first" }] }],
	});
	const second = record({
		instructions: "stable",
		input: [{ role: "developer", content: [{ type: "input_text", text: "second" }] }],
	});
	expect(first).not.toBe(second);
	expect(record({ previous_response_id: "previous", input: [{ role: "user", content: "next" }] })).toBeNull();
});

it.each([
	["base prompt changes without a hook", ["first", "second"], false, "Base system prompt changed"],
	["tail developer notice stays outside the base prompt", ["stable", "stable"], true, undefined],
] as const)("%s", async (_label, prompts, appendNotice, expectedReason) => {
	const model = getBundledModel("openai", "gpt-6.1-sol")!;
	const { session } = h.create({ model, systemPrompt: [prompts[0]] });
	for (let index = 0; index < prompts.length; index++) {
		const prompt = [prompts[index]];
		await captureRequest(
			model,
			{
				systemPrompt: prompt,
				messages: [{ role: "user", content: "hello", timestamp: 1 }],
			},
			{
				sessionId: session.agent.sessionId,
				...(appendNotice && index > 0
					? {
							onPayload: (payload: unknown) => {
								if (
									!payload ||
									typeof payload !== "object" ||
									!("input" in payload) ||
									!Array.isArray(payload.input)
								) {
									throw new Error("expected Responses input");
								}
								return { ...payload, input: [...payload.input, { role: "developer", content: "tail notice" }] };
							},
						}
					: {}),
				onRequestPayload: payload => session.recordProviderRequestCacheState(prompt, payload, model),
			},
		);
		session.sessionManager.appendMessage(
			assistantMessage(model, [{ type: "text", text: "answer" }], {
				usage: { ...ZERO_USAGE, input: 1, output: 1, totalTokens: 2 },
			}),
		);
	}
	const context = session.sessionManager.buildSessionContext({ transcript: true });
	expect(context.cacheMissReasonsAt?.at(-1)).toBe(expectedReason);
});

it("does not blame the system prompt for Claude's per-request billing line", () => {
	const model = getTestModel("anthropic", candidate => candidate.api === "anthropic-messages");
	const { session } = h.create({ model, systemPrompt: ["stable"] });
	const send = (attestation: string, text: string) => {
		session.recordProviderRequestCacheState(
			[text],
			{
				system: [
					{
						type: "text",
						text: `x-anthropic-billing-header: cc_version=2.1.0; cc_entrypoint=cli; cch=${attestation};`,
					},
					{ type: "text", text },
				],
			},
			model,
		);
		session.sessionManager.appendMessage(
			assistantMessage(model, [{ type: "text", text: "answer" }], {
				usage: { ...ZERO_USAGE, input: 1, output: 1, totalTokens: 2 },
			}),
		);
		return session.sessionManager.buildSessionContext({ transcript: true }).cacheMissReasonsAt?.at(-1);
	};
	send("00001", "stable");
	expect(send("00002", "stable")).toBeUndefined();
	expect(send("00003", "changed")).toBe("Base system prompt changed");
});

it("ignores Anthropic cache_control metadata and rejects unsupported system content as unknown", () => {
	const model = getTestModel("anthropic", candidate => candidate.api === "anthropic-messages");
	const { session } = h.create({ model, systemPrompt: ["stable"] });
	for (const cacheControl of [undefined, { type: "ephemeral", ttl: "1h" }]) {
		session.recordProviderRequestCacheState(
			["stable"],
			{
				system: [{ type: "text", text: "stable", ...(cacheControl && { cache_control: cacheControl }) }],
			},
			model,
		);
		session.sessionManager.appendMessage(
			assistantMessage(model, [{ type: "text", text: "answer" }], {
				usage: { ...ZERO_USAGE, input: 1, output: 1, totalTokens: 2 },
			}),
		);
	}
	const context = session.sessionManager.buildSessionContext({ transcript: true });
	expect(context.cacheMissReasonsAt?.at(-1)).toBeUndefined();
	expect(
		session.sessionManager.getBranch().filter(entry => entry.type === "custom" && entry.customType === REQUEST_STATE),
	).toHaveLength(1);
	session.recordProviderRequestCacheState(["stable"], { system: [{ type: "image", source: {} }] }, model);
	const receipt = session.sessionManager
		.getBranch()
		.findLast(entry => entry.type === "custom" && entry.customType === REQUEST_STATE);
	expect(receipt?.type === "custom" && receipt.data).toMatchObject({ systemPromptDigest: null });
});
