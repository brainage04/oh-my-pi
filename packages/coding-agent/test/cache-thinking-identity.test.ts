import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getOpenAIPromptCacheKey } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { TranscriptReplica } from "@oh-my-pi/pi-coding-agent/modes/interactive/transcript-replica";
import { cfgDisplayCacheMissMarker } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { isTranscriptEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EPHEMERAL_MODEL_CHANGE_ROLE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { cfgProvidersCacheRetention } from "@oh-my-pi/pi-coding-agent/session/settings";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { signal } from "@oh-my-pi/pi-tui";
import { useSessionHarness } from "./helpers/agent-session-8";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { getTestModel } from "./helpers/model-fixtures";
import { assistant, emit, useEventControllerEnv } from "./helpers/t-coding-agen-1";
import { blockText, transcriptText } from "./helpers/transcript-text";

const harness = useSessionHarness();
const IDLE_MS = 5 * 60 * 60 * 1000;
const FOOTPRINT = 10_000;
const WIDTH = 120;
const LABEL = "cache miss ·";
const PROVIDER_CACHE_IDENTITY_CHANGE_CUSTOM_TYPE = "provider-cache-identity-change";
const CODEX_MODEL = getTestModel("openai-codex", model => model.reasoning);
const ANTHROPIC_MODEL = getTestModel("anthropic", model => model.reasoning);

function turn(warm: boolean, timestamp: number, model = CODEX_MODEL): AssistantMessage {
	return assistant(warm ? "Warm reply" : "Cold reply", {
		provider: model.provider,
		model: model.id,
		timestamp,
		usage: {
			...assistant().usage,
			input: warm ? 1 : FOOTPRINT,
			cacheRead: warm ? FOOTPRINT : 0,
			totalTokens: warm ? FOOTPRINT + 1 : FOOTPRINT,
		},
	});
}

describe("thinking changes and effective cache identity", () => {
	useEventControllerEnv();

	it.each([
		{
			name: "ordinary",
			fork: false,
			sameIdentity: false,
			pinned: false,
			changed: false,
			explained: false,
			model: CODEX_MODEL,
		},
		{
			name: "inherited fork",
			fork: true,
			sameIdentity: false,
			pinned: false,
			changed: true,
			explained: true,
			model: CODEX_MODEL,
		},
		{
			name: "inherited key equals fallback",
			fork: true,
			sameIdentity: true,
			pinned: false,
			changed: false,
			explained: false,
			model: CODEX_MODEL,
		},
		{
			name: "caller replaced inherited key",
			fork: true,
			sameIdentity: false,
			pinned: true,
			changed: false,
			explained: false,
			model: CODEX_MODEL,
		},
		{
			name: "non-Codex inherited fork",
			fork: true,
			sameIdentity: false,
			pinned: false,
			changed: true,
			explained: false,
			model: ANTHROPIC_MODEL,
		},
	])(
		"renders idle misses according to effective identity for $name",
		async ({ fork, sameIdentity, pinned, changed, explained, model }) => {
			let manager = SessionManager.create(harness.cwd, path.join(harness.cwd, `source-${fork}`));
			manager.appendMessage(turn(true, 1, model));
			await manager.flush();
			if (fork)
				manager = await SessionManager.forkFrom(
					manager.getSessionFile()!,
					harness.cwd,
					path.join(harness.cwd, "fork"),
				);
			const { session } = harness.create({
				sessionManager: manager,
				model,
				agent: { promptCacheKey: manager.getHeader()?.providerPromptCacheKey },
				config: {
					providerPromptCacheKeySource: fork ? "fork" : undefined,
					providerSessionId: sameIdentity ? manager.getHeader()?.providerPromptCacheKey : undefined,
				},
			});
			const ctx = createInteractiveModeContext({
				sessionManager: manager,
				session: { buildTranscriptSessionContext: () => manager.buildSessionContext({ transcript: true }) },
			});
			cfgDisplayCacheMissMarker.set(ctx.settings, true);
			const helpers = new UiHelpers(ctx);
			const controller = new EventController(ctx);
			helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
			if (pinned) session.agent.promptCacheKey = "caller-pinned-cache";
			const before = session.agent.promptCacheKey ?? session.agent.sessionId;
			session.setThinkingLevel(ThinkingLevel.High);
			const after = session.agent.promptCacheKey ?? session.agent.sessionId;
			expect(before !== after).toBe(changed);
			if (pinned) expect(session.agent.promptCacheKey).toBe("caller-pinned-cache");
			else expect(session.agent.promptCacheKey).toBeUndefined();

			const replicaText = () => {
				const replica = new TranscriptReplica(
					{
						mode: ctx,
						shell: ctx.shell,
						display: {
							usageItems: signal(new Set()),
							toolOutputExpanded: signal(false),
							toolActivity: signal("detailed"),
							hideThinking: signal(false),
							proseOnlyThinking: signal(false),
							expandThinkingBlocks: signal(false),
							showImages: signal(false),
							renderSvg: signal(false),
							renderEmbeds: signal(false),
							figureCell: signal(undefined),
							figureRows: signal(undefined),
							tableCharts: signal(true),
							shellVisualization: signal(true),
							mcpMarkdown: signal(false),
							readPreview: signal(false),
						},
						messages: {
							audioFile: () => undefined,
							expanded: () => false,
							activityVisible: () => true,
							advisorCollapsedLines: () => 0,
							renderer: () => undefined,
							onRenderError: () => {},
							imageLinks: () => undefined,
							skillPath: () => undefined,
							actions: () => false,
							hour12: () => undefined,
							promptZones: () => false,
							magicKeywords: () => [],
							onUserAction: () => {},
						},
						replaySteps: (target, context) => helpers.replaySteps(target, context),
					},
					manager.getBranch().filter(isTranscriptEntry),
					false,
				);
				try {
					return replica
						.blocks()
						.map(block => blockText(block, WIDTH))
						.join("\n");
				} finally {
					replica.dispose();
				}
			};
			const finish = async (message: AssistantMessage) => {
				manager.appendMessage(message);
				await emit(controller, "message_start", { message });
				await emit(controller, "message_end", { message });
			};
			const expectMarkers = (count: number) => {
				const markers = (text: string) => text.split(LABEL).length - 1;
				expect(markers(transcriptText(ctx.shell, WIDTH))).toBe(count);
				if (count === 1) expect(transcriptText(ctx.shell, WIDTH).includes("10K tokens · unknown")).toBe(!explained);
				for (const collapseCompactedHistory of [false, true]) {
					ctx.shell.transcript.clear();
					helpers.renderSessionContext(
						manager.buildSessionContext({ transcript: true, collapseCompactedHistory }),
					);
					expect(markers(transcriptText(ctx.shell, WIDTH))).toBe(count);
				}
				expect(markers(replicaText())).toBe(count);
			};
			await finish(turn(false, IDLE_MS + 1, model));
			expectMarkers(1);
			await finish(turn(true, IDLE_MS + 2, model));
			await finish(turn(false, IDLE_MS * 2 + 2, model));
			expectMarkers(2);
			expect(
				manager
					.getBranch()
					.filter(
						entry => entry.type === "custom" && entry.customType === PROVIDER_CACHE_IDENTITY_CHANGE_CUSTOM_TYPE,
					),
			).toHaveLength(explained ? 1 : 0);
		},
	);

	it.each([ThinkingLevel.High, AUTO_THINKING])(
		"restores pre-fallback thinking for a recorded same-model %s hop in a Codex fork",
		async fallbackLevel => {
			const originalLevel = ThinkingLevel.Low;
			const selector = formatModelStringWithRouting(CODEX_MODEL);
			const source = SessionManager.create(harness.cwd, path.join(harness.cwd, `fallback-source-${fallbackLevel}`));
			source.appendModelChange(selector);
			source.appendThinkingLevelChange(originalLevel, originalLevel);
			source.appendMessage(turn(true, 1));
			await source.flush();
			const manager = await SessionManager.forkFrom(
				source.getSessionFile()!,
				harness.cwd,
				path.join(harness.cwd, `fallback-fork-${fallbackLevel}`),
			);
			const inherited = manager.getHeader()?.providerPromptCacheKey;
			const { session } = harness.create({
				sessionManager: manager,
				model: CODEX_MODEL,
				agent: { promptCacheKey: inherited },
				config: { thinkingLevel: originalLevel, providerPromptCacheKeySource: "fork" },
			});
			expect(session.agent.promptCacheKey).toBe(inherited);
			expect(session.thinkingLevel).toBe(originalLevel);

			manager.appendModelChange(selector, EPHEMERAL_MODEL_CHANGE_ROLE, {
				fallback: { from: `${selector}:${originalLevel}`, trigger: "request-error" },
			});
			session.setThinkingLevel(fallbackLevel);

			expect(formatModelStringWithRouting(session.model!)).toBe(selector);
			expect(session.agent.promptCacheKey).toBeUndefined();
			expect(manager.getBranch().findLast(entry => entry.type === "thinking_level_change")).toMatchObject({
				configured: fallbackLevel,
			});
			const rebuilt = manager.buildSessionContext({ transcript: true });
			expect(rebuilt.thinkingLevel).toBe(originalLevel);
			expect(rebuilt.configuredThinkingLevel).toBe(originalLevel);
			expect(manager.getCacheMissReason(turn(false, IDLE_MS + 1))).toBe(
				"Effective prompt cache key changed (accounting boundary)",
			);

			const coldId = manager.appendMessage(turn(false, IDLE_MS + 1));
			await manager.flush();
			const reopened = await SessionManager.open(manager.getSessionFile()!);
			for (const view of [manager, reopened]) {
				expect(
					view
						.getBranch()
						.some(
							entry =>
								entry.type === "custom" && entry.customType === PROVIDER_CACHE_IDENTITY_CHANGE_CUSTOM_TYPE,
						),
				).toBe(true);
				for (const collapseCompactedHistory of [false, true]) {
					const context = view.buildSessionContext({ transcript: true, collapseCompactedHistory });
					expect(context.thinkingLevel).toBe(originalLevel);
					expect(context.configuredThinkingLevel).toBe(originalLevel);
					expect(context.cacheMissReasonsByEntryId?.get(coldId)).toBe(
						"Effective prompt cache key changed (accounting boundary)",
					);
					const ctx = createInteractiveModeContext({
						sessionManager: view,
						session: { buildTranscriptSessionContext: () => context },
					});
					cfgDisplayCacheMissMarker.set(ctx.settings, true);
					new UiHelpers(ctx).renderSessionContext(context);
					expect(transcriptText(ctx.shell, WIDTH)).toContain(
						"cache miss · Effective prompt cache key changed (accounting boundary)",
					);
				}
			}
		},
	);

	it("records explicit auto selection according to the effective inherited key change", async () => {
		const source = SessionManager.create(harness.cwd, path.join(harness.cwd, "auto-source"));
		source.appendMessage(turn(true, 1));
		await source.flush();
		for (const sameIdentity of [false, true]) {
			const manager = await SessionManager.forkFrom(
				source.getSessionFile()!,
				harness.cwd,
				path.join(harness.cwd, `auto-${sameIdentity}`),
			);
			const key = manager.getHeader()?.providerPromptCacheKey;
			const { session } = harness.create({
				sessionManager: manager,
				model: CODEX_MODEL,
				agent: { promptCacheKey: key },
				config: { providerPromptCacheKeySource: "fork", providerSessionId: sameIdentity ? key : undefined },
			});
			const before = session.agent.promptCacheKey ?? session.agent.sessionId;
			session.setThinkingLevel(AUTO_THINKING);
			expect(before !== (session.agent.promptCacheKey ?? session.agent.sessionId)).toBe(!sameIdentity);
			expect(manager.getBranch().findLast(entry => entry.type === "thinking_level_change")).toMatchObject({
				type: "thinking_level_change",
				configured: AUTO_THINKING,
			});
			expect(
				manager
					.getBranch()
					.filter(
						entry => entry.type === "custom" && entry.customType === PROVIDER_CACHE_IDENTITY_CHANGE_CUSTOM_TYPE,
					),
			).toHaveLength(sameIdentity ? 0 : 1);
		}
	});
	it.each(["disabled", "normalized"] as const)(
		"preserves effective identity when cache keys are %s",
		async scenario => {
			const source = SessionManager.create(harness.cwd, path.join(harness.cwd, `source-${scenario}`));
			source.appendMessage(turn(true, 1));
			await source.flush();
			const manager = await SessionManager.forkFrom(
				source.getSessionFile()!,
				harness.cwd,
				path.join(harness.cwd, `fork-${scenario}`),
			);
			const inherited = manager.getSessionId().repeat(2);
			const normalized = getOpenAIPromptCacheKey({ promptCacheKey: inherited, cacheRetention: "short" });
			expect(normalized).not.toBe(inherited);
			const { session } = harness.create({
				sessionManager: manager,
				model: CODEX_MODEL,
				agent: { promptCacheKey: inherited },
				config: { providerPromptCacheKeySource: "fork", providerSessionId: normalized },
			});
			const cacheRetention = scenario === "disabled" ? "none" : "short";
			cfgProvidersCacheRetention.set(session.settings, cacheRetention);
			const identity = () =>
				getOpenAIPromptCacheKey({
					promptCacheKey: session.getPromptCacheKeyForModel(session.model),
					sessionId: session.agent.sessionId,
					cacheRetention,
				});
			const before = identity();
			session.setThinkingLevel(ThinkingLevel.High);
			expect(session.agent.promptCacheKey).toBeUndefined();
			expect(identity()).toBe(before);
			expect(
				manager
					.getBranch()
					.filter(
						entry => entry.type === "custom" && entry.customType === PROVIDER_CACHE_IDENTITY_CHANGE_CUSTOM_TYPE,
					),
			).toHaveLength(0);
		},
	);
});
