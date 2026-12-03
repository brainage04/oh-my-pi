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
function response(warm: boolean, timestamp: number, fields: Partial<AssistantMessage> = {}): AssistantMessage {
	return assistant("Reply", {
		api: "openai-codex-responses", provider: "openai-codex", model: "gpt-6.1-sol", timestamp,
		usage: { ...assistant().usage, input: warm ? 1 : FOOTPRINT, cacheRead: warm ? FOOTPRINT : 0, totalTokens: FOOTPRINT + 1 },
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
		const discardedId = manager.appendMessage(billed);
		await manager.discardEntryDurably(discardedId);
		manager.appendMessage(response(false, IDLE_GAP + 1));
		const context = manager.buildSessionContext({ transcript: true });
		expect(context.messages).toContain(billed);
		expect(manager.buildSessionContext().messages).not.toContain(billed);
		expect(render(manager)).not.toContain("cache miss");
	});
});
