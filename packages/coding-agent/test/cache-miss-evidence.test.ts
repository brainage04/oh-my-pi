import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { cfgDisplayCacheMissMarker } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { assistant, useEventControllerEnv } from "./helpers/t-coding-agen-1";
import { transcriptText } from "./helpers/transcript-text";

const FOOTPRINT = 10_000;
const IDLE_GAP = 5 * 60 * 60 * 1000;
const WIDTH = 160;
const BILLED_COST = 0.03;
function response(warm: boolean, timestamp: number, fields: Partial<AssistantMessage> = {}): AssistantMessage {
	return assistant("Reply", {
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-6.1-sol",
		timestamp,
		usage: {
			...assistant().usage,
			input: warm ? 1 : FOOTPRINT,
			cacheRead: warm ? FOOTPRINT : 0,
			totalTokens: FOOTPRINT + 1,
		},
		...fields,
	});
}
function render(manager: SessionManager): string {
	const ctx = createInteractiveModeContext({ sessionManager: manager });
	cfgDisplayCacheMissMarker.set(ctx.settings, true);
	new UiHelpers(ctx).renderSessionContext(manager.buildSessionContext({ transcript: true }));
	return transcriptText(ctx.shell, WIDTH);
}
function request(manager: SessionManager, digest: string, extra: Record<string, unknown> = {}) {
	manager.appendCustomEntry("provider-request-cache-state", { systemPromptDigest: digest, ...extra });
}

describe("recorded cache miss evidence in the transcript reader", () => {
	useEventControllerEnv();
	it("leaves an appended effort update unknown instead of blaming thinking", () => {
		const manager = SessionManager.inMemory();
		request(manager, "stable", { thinkingConfigDigest: "same-wire-effort" });
		manager.appendMessage(response(true, 1));
		manager.appendThinkingLevelChange("high");
		request(manager, "stable", { thinkingConfigDigest: "same-wire-effort" });
		manager.appendMessage(response(false, IDLE_GAP));
		const text = render(manager);
		expect(text).toContain("cache miss · 10K tokens · unknown");
		expect(text).not.toContain("Thinking configuration changed");
	});
	it("explains a selected OpenAI tier boundary even without a long idle gap", () => {
		const manager = SessionManager.inMemory();
		manager.appendServiceTierChange({ openai: "default" });
		manager.appendMessage(response(true, 1));
		manager.appendServiceTierChange({ openai: "priority" });
		manager.appendMessage(response(false, 2));
		expect(render(manager)).toContain("Selected OpenAI service tier changed (returned tier unavailable)");
	});
	it("prefers the recorded serving tier to a changed selection", () => {
		const manager = SessionManager.inMemory();
		manager.appendServiceTierChange({ openai: "default" });
		manager.appendMessage(response(true, 1, { serviceTier: "default" }));
		manager.appendServiceTierChange({ openai: "priority" });
		manager.appendMessage(response(false, IDLE_GAP, { serviceTier: "default" }));
		const text = render(manager);
		expect(text).toContain("unknown");
		expect(text).not.toContain("service tier changed");
	});
	it("does not blame a TTSR reminder with a normal cache read", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(response(true, 1));
		manager.appendTtsrInjection(["rule"]);
		manager.appendCustomMessageEntry("ttsr-injection", "Reminder", false);
		manager.appendMessage(response(true, 2));
		expect(render(manager)).not.toContain("cache miss");
	});
	it("explains actual top-level thinking changes rather than selection receipts", () => {
		const manager = SessionManager.inMemory();
		request(manager, "stable", { thinkingConfigDigest: "budget-a" });
		manager.appendMessage(response(true, 1));
		request(manager, "stable", { thinkingConfigDigest: "budget-b" });
		manager.appendMessage(response(false, 2));
		expect(render(manager)).toContain("Top-level thinking configuration changed");
	});
	it("ignores base-prompt receipts when the effective hook prompt stays fixed", () => {
		const manager = SessionManager.inMemory();
		manager.appendSessionInit({ systemPrompt: ["base-a"], task: "task", tools: [] });
		request(manager, "effective", { hookOverride: true });
		manager.appendMessage(response(true, 1));
		manager.appendSessionInit({ systemPrompt: ["base-b"], task: "task", tools: [] });
		request(manager, "effective", { hookOverride: true });
		manager.appendMessage(response(false, IDLE_GAP));
		expect(render(manager)).toContain("cache miss · 10K tokens · unknown");
	});
	it("retains a discarded billed warm attempt as the reader's immediate baseline", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(response(true, 1));
		const billed = response(true, IDLE_GAP, { content: [], stopReason: "stop" });
		billed.usage.cost = { input: BILLED_COST, output: 0, cacheRead: 0, cacheWrite: 0, total: BILLED_COST };
		const discardedId = manager.appendMessage(billed);
		await manager.discardEntryDurably(discardedId);
		manager.appendMessage(response(false, IDLE_GAP + 1));
		const context = manager.buildSessionContext({ transcript: true });
		expect(manager.getUsageStatistics().cost).toBe(BILLED_COST);
		expect(context.messages).toContain(billed);
		expect(manager.buildSessionContext().messages).not.toContain(billed);
		expect(render(manager)).not.toContain("cache miss");
		expect(manager.getUsageStatistics().cost).toBe(BILLED_COST);
	});
	it("prefers raw returned OpenAI tier over pricing and selection metadata", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(response(true, 1, { reportedServiceTier: "default", serviceTier: "priority" }));
		manager.appendMessage(response(false, 2, { reportedServiceTier: "priority", serviceTier: "priority" }));
		expect(render(manager)).toContain("Returned OpenAI service tier changed");
	});
	it("explains an Anthropic fast speed change but ignores legacy tier assignment", () => {
		const manager = SessionManager.inMemory();
		const anthropic = { api: "anthropic-messages", provider: "anthropic", model: "claude-test" } as const;
		request(manager, "stable", { anthropicSpeed: "standard" });
		manager.appendMessage(response(true, 1, anthropic));
		manager.appendServiceTierChange({ anthropic: "priority" });
		request(manager, "stable", { anthropicSpeed: "fast" });
		manager.appendMessage(response(false, 2, anthropic));
		expect(render(manager)).toContain("Anthropic speed changed");
		const legacy = SessionManager.inMemory();
		legacy.appendMessage(response(true, 1, { ...anthropic, serviceTier: "default" }));
		legacy.appendMessage(response(false, IDLE_GAP, { ...anthropic, serviceTier: "priority" }));
		expect(render(legacy)).toContain("unknown");
		expect(render(legacy)).not.toContain("speed changed");
	});
	it.each([
		{ before: "first", after: "second", hookOverride: false, label: "Base system prompt changed" },
		{ before: "first", after: "second", hookOverride: true, label: "Effective hook system prompt changed" },
	])("explains $label only from effective request receipts", ({ before, after, hookOverride, label }) => {
		const manager = SessionManager.inMemory();
		request(manager, before, { hookOverride });
		manager.appendMessage(response(true, 1));
		request(manager, after, { hookOverride });
		manager.appendMessage(response(false, 2));
		expect(render(manager)).toContain(label);
	});
	it("names the compaction, not the prompt change that waited for it", () => {
		const manager = SessionManager.inMemory();
		request(manager, "first");
		const kept = manager.appendMessage(response(true, 1));
		manager.appendCompaction("summary", undefined, kept, 100_000);
		request(manager, "second");
		manager.appendMessage(response(false, 2));
		expect(render(manager)).toContain("History compacted");
		expect(render(manager)).not.toContain("system prompt changed");
	});
	it("binds serving scope to the billed response, not the next routing pin", () => {
		const manager = SessionManager.inMemory();
		const first = response(true, 1, { servingCredentialHash: "account-a" });
		const changed = response(false, 2, { servingCredentialHash: "account-b" });
		const same = response(false, 3, { servingCredentialHash: "account-b" });
		manager.appendMessage(first);
		manager.appendCredentialPin("openai-codex", "account-a");
		manager.appendMessage(changed);
		manager.appendCredentialPin("openai-codex", "account-b");
		manager.appendMessage(same);
		expect(manager.buildSessionContext({ transcript: true }).cacheMissReasonsAt).toEqual([
			undefined,
			"Serving account or billing scope changed",
			undefined,
		]);
		expect(manager.getCacheMissReason(structuredClone(changed))).toBe("Serving account or billing scope changed");
		expect(manager.getCacheMissReason(same)).toBeUndefined();
		expect(render(manager)).toContain("Serving account or billing scope changed");
	});
	it("leaves unbound historical routing pins unknown instead of assigning them one reply late", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(response(true, 1));
		manager.appendCredentialPin("openai-codex", "account-a");
		manager.appendMessage(response(false, IDLE_GAP));
		manager.appendCredentialPin("openai-codex", "account-b");
		const same = response(false, IDLE_GAP + 1);
		manager.appendMessage(same);
		expect(manager.getCacheMissReason(same)).toBeUndefined();
		expect(render(manager)).not.toContain("Serving account");
	});
	it.each(["ttsr_injection", "rules-changed", "skill-notice", "image-attachment"])(
		"does not guess a cache cause from %s labels",
		label => {
			const manager = SessionManager.inMemory();
			manager.appendMessage(response(true, 1));
			manager.appendCustomMessageEntry(label, "Tail notice", false);
			manager.appendMessage(response(false, IDLE_GAP));
			expect(render(manager)).toContain("cache miss · 10K tokens · unknown");
		},
	);
	it("shows a rule reason only with an earlier-message removal receipt", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(response(true, 1));
		manager.appendCustomEntry("ttsr-context-removed");
		manager.appendMessage(response(false, 2));
		expect(render(manager)).toContain("Rule interrupt removed earlier messages");
	});
});

describe("billable request boundaries", () => {
	useEventControllerEnv();
	it.each(["prompt", "thinking", "key", "account", "mode"])(
		"does not blame a reverted %s change before the next billed response",
		kind => {
			const manager = SessionManager.inMemory();
			const record = (value: string) => {
				if (kind === "account") manager.appendCredentialPin("openai-codex", value);
				else if (kind === "mode") manager.appendModeChange(value === "a" ? "none" : "plan");
				else
					request(manager, kind === "prompt" ? value : "stable", {
						...(kind === "thinking" ? { thinkingConfigDigest: value } : {}),
						...(kind === "key" ? { cacheKeyDigest: value } : {}),
					});
			};
			record("a");
			manager.appendMessage(response(true, 1));
			record("b");
			manager.appendMessage(response(false, 2, { stopReason: "aborted", content: [], usage: assistant().usage }));
			record("a");
			manager.appendMessage(response(false, IDLE_GAP));
			expect(render(manager)).toContain("cache miss · 10K tokens · unknown");
		},
	);
	it("uses an output-only billed abort as the immediate comparison baseline", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(response(true, 1));
		manager.appendMessage(
			response(false, IDLE_GAP, {
				stopReason: "aborted",
				content: [],
				usage: { ...assistant().usage, output: 4, totalTokens: 4 },
			}),
		);
		manager.appendMessage(response(false, IDLE_GAP + 1));
		const text = render(manager);
		expect(text).toContain("Aborted attempt");
		expect(text).not.toContain("cache miss");
	});
	it("does not treat an omitted effort followed by an explicit value as a proven default change", () => {
		const manager = SessionManager.inMemory();
		request(manager, "stable", { thinkingConfigDigest: "mode", effortConfigDigest: null });
		manager.appendMessage(response(true, 1));
		request(manager, "stable", { thinkingConfigDigest: "mode", effortConfigDigest: "explicit" });
		manager.appendMessage(response(false, IDLE_GAP));
		expect(render(manager)).toContain("cache miss · 10K tokens · unknown");
	});
});

describe("tier evidence authority", () => {
	useEventControllerEnv();
	it("ignores an inactive OpenAI preference on Copilot Responses", () => {
		const manager = SessionManager.inMemory();
		const copilot = { provider: "github-copilot", api: "openai-responses" } as const;
		manager.appendServiceTierChange({ openai: "default" });
		manager.appendMessage(response(true, 1, copilot));
		manager.appendServiceTierChange({ openai: "priority" });
		manager.appendMessage(response(false, IDLE_GAP, copilot));
		expect(render(manager)).toContain("unknown");
		expect(render(manager)).not.toContain("service tier changed");
	});
	it("prefers the actual outgoing tier to a dropped selection", () => {
		const manager = SessionManager.inMemory();
		manager.appendServiceTierChange({ openai: "default" });
		request(manager, "same", { openaiTier: "auto" });
		manager.appendMessage(response(true, 1));
		manager.appendServiceTierChange({ openai: "priority" });
		request(manager, "same", { openaiTier: "auto" });
		manager.appendMessage(response(false, IDLE_GAP));
		expect(render(manager)).toContain("unknown");
		expect(render(manager)).not.toContain("service tier changed");
	});
	it("explains an outgoing tier changed by a payload hook", () => {
		const manager = SessionManager.inMemory();
		request(manager, "same", { openaiTier: "default" });
		manager.appendMessage(response(true, 1));
		request(manager, "same", { openaiTier: "priority" });
		manager.appendMessage(response(false, 2));
		expect(render(manager)).toContain("Selected OpenAI service tier changed (returned tier unavailable)");
	});
	it.each([false, true])(
		"does not compare a returned tier with a selection when echo presence changes: %s",
		echoFirst => {
			const manager = SessionManager.inMemory();
			manager.appendServiceTierChange({ openai: "priority" });
			request(manager, "same", { openaiTier: "priority" });
			manager.appendMessage(response(true, 1, echoFirst ? { reportedServiceTier: "default" } : {}));
			request(manager, "same", { openaiTier: "priority" });
			manager.appendMessage(response(false, IDLE_GAP, echoFirst ? {} : { reportedServiceTier: "default" }));
			expect(render(manager)).toContain("unknown");
			expect(render(manager)).not.toContain("service tier changed");
		},
	);
});
