import { expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { getOpenAIPromptCacheKey } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-9";
import { getTestModel } from "./helpers/model-fixtures";

const MODEL = getTestModel("openai-codex", model => model.reasoning);
const REQUEST_STATE = "provider-request-cache-state";
const h = useSessionHarness({ "openai-codex": "test-key" });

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
			settings: Settings.isolated({ "async.enabled": false, "marketplace.autoUpdate": "off" }),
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
	const created = h.create({
		model: MODEL,
		systemPrompt: [base],
		settings: { "compaction.enabled": false, "todo.enabled": false },
		extensionRunner: {
			emitBeforeAgentStart: async () => ({ systemPrompt: ["stable hook prompt"] }),
			emit: async () => undefined,
		} as unknown as ExtensionRunner,
		rebuildSystemPrompt: async () => ({ systemPrompt: [base] }),
		streamFn: (model, context, options) => {
			effectivePrompts.push([...(context.systemPrompt ?? [])]);
			const record = created.session.sessionManager
				.getBranch()
				.findLast(entry => entry.type === "custom" && entry.customType === REQUEST_STATE);
			receiptsAtRequest.push(record?.type === "custom" ? record.data : undefined);
			return created.mock.stream(model, context, options);
		},
	});
	created.session.sessionManager.appendSessionInit({ systemPrompt: [base], task: "task", tools: [] });
	await created.session.prompt("first");
	await created.session.waitForIdle();
	const firstReason = created.session.sessionManager
		.buildSessionContext({ transcript: true })
		.cacheMissReasonsAt?.at(-1);
	base = "changed hidden base";
	await created.session.refreshBaseSystemPrompt();
	await created.session.prompt("second");
	await created.session.waitForIdle();
	expect(effectivePrompts).toEqual([["stable hook prompt"], ["stable hook prompt"]]);
	expect(receiptsAtRequest).toHaveLength(2);
	expect(receiptsAtRequest[0]).toEqual({ systemPromptDigest: expect.any(String), hookOverride: true });
	expect(receiptsAtRequest[1]).toEqual(receiptsAtRequest[0]);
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
