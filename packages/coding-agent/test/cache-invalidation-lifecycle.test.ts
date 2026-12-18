import { describe, expect, it } from "bun:test";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { TranscriptReplica } from "@oh-my-pi/pi-coding-agent/modes/interactive/transcript-replica";
import { cfgDisplayCacheMissMarker } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { buildSessionContext, isTranscriptEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { detectCacheInvalidation } from "@oh-my-pi/pi-coding-agent/session/transcript/cache-invalidation-marker";
import { SILENT_ABORT_MARKER } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { signal } from "@oh-my-pi/pi-tui";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { assistant, emit, useEventControllerEnv } from "./helpers/t-coding-agen-1";
import { blockText, transcriptText } from "./helpers/transcript-text";

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const RENDER_WIDTH = 120;
const BILLED_ATTEMPT_COST = 0.030064;
const BILLED_ATTEMPT_COST_LABEL = "$0.030064";
const FOOTPRINT = 10_000;
const CACHE_MISS_LABEL = "cache miss ·";
const PROVIDER_CACHE_IDENTITY_CHANGE_CUSTOM_TYPE = "provider-cache-identity-change";

function turn(
	text: string,
	warm: boolean,
	timestamp: number,
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return assistant(text, {
		provider: "openai-codex",
		model: "gpt-6.1-sol",
		timestamp,
		usage: {
			...assistant().usage,
			input: warm ? 1 : FOOTPRINT,
			cacheRead: warm ? FOOTPRINT : 0,
			totalTokens: warm ? FOOTPRINT + 1 : FOOTPRINT,
		},
		...overrides,
	});
}

function fixture(manager = SessionManager.inMemory()) {
	const ctx = createInteractiveModeContext({
		sessionManager: manager,
		session: { buildTranscriptSessionContext: () => manager.buildSessionContext({ transcript: true }) },
	});
	cfgDisplayCacheMissMarker.set(ctx.settings, true);
	return { ctx, manager, helpers: new UiHelpers(ctx), controller: new EventController(ctx) };
}

async function expectRecordedEvent(
	record: (manager: SessionManager, previousId: string) => unknown,
	{
		initialMode = "none",
		resets = true,
		compactBeforeWarm = false,
		clearsBaseline = false,
	}: { initialMode?: string; resets?: boolean; compactBeforeWarm?: boolean; clearsBaseline?: boolean } = {},
): Promise<void> {
	const { ctx, manager, helpers, controller } = fixture();
	manager.appendSessionInit({ systemPrompt: ["Stable instructions"], task: "Task", tools: ["read"] });
	manager.appendModeChange(initialMode);
	if (compactBeforeWarm) {
		const keptId = manager.appendMessage({ role: "user", content: "Retained request", timestamp: 0 });
		manager.appendCompaction("Summary", undefined, keptId, FOOTPRINT);
	}
	const finishRecorded = async (message: AssistantMessage) => {
		const id = manager.appendMessage(message);
		await finish(controller, message);
		return id;
	};
	const rendered = () => {
		const texts = [
			{ text: transcriptText(ctx.shell, RENDER_WIDTH), hasPrevious: !clearsBaseline },
			{ text: replicaText(ctx, manager), hasPrevious: true },
		];
		for (const collapseCompactedHistory of [false, true]) {
			const replay = fixture(manager);
			replay.helpers.renderSessionContext(
				manager.buildSessionContext({ transcript: true, collapseCompactedHistory }),
			);
			texts.push({
				text: transcriptText(replay.ctx.shell, RENDER_WIDTH),
				hasPrevious: !clearsBaseline || !collapseCompactedHistory,
			});
		}
		return texts;
	};
	const previousId = await finishRecorded(turn("Warm reply", true, 1));
	await record(manager, previousId);
	if (clearsBaseline) {
		ctx.shell.transcript.clear();
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true, collapseCompactedHistory: true }));
	}
	const firstCold = turn("Reply after recorded event", false, FIVE_HOURS_MS + 1);
	await finishRecorded(firstCold);
	for (const { text, hasPrevious } of rendered()) {
		expect(text.split(CACHE_MISS_LABEL).length - 1).toBe(hasPrevious ? 1 : 0);
		if (hasPrevious) expect(text.includes("10K tokens · unknown")).toBe(!resets);
	}
	await finishRecorded(turn("Cache warmed again", true, firstCold.timestamp + 1));
	await finishRecorded(turn("Reply after another idle gap", false, firstCold.timestamp + FIVE_HOURS_MS + 1));
	for (const { text, hasPrevious } of rendered())
		expect(text.split(CACHE_MISS_LABEL).length - 1).toBe((hasPrevious ? 1 : 0) + 1);
}

function replicaText(ctx: InteractiveModeContext, manager: SessionManager, leafId?: string): string {
	const helpers = new UiHelpers(ctx);
	const branch = manager.getBranch(leafId);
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
		branch.filter(isTranscriptEntry),
		false,
		branch.at(-1)?.id,
		manager,
	);
	try {
		return replica
			.blocks()
			.map(block => blockText(block, RENDER_WIDTH))
			.join("\n");
	} finally {
		replica.dispose();
	}
}

async function finish(controller: EventController, message: AssistantMessage): Promise<void> {
	await emit(controller, "message_start", { message });
	await emit(controller, "message_end", { message });
}

describe("cache miss lifecycle reasons", () => {
	useEventControllerEnv();

	it.each([
		{ stopReason: "stop", errorMessage: undefined, label: "No visible response" },
		{ stopReason: "aborted", errorMessage: "Aborted by user", label: "Aborted attempt" },
		{ stopReason: "aborted", errorMessage: SILENT_ABORT_MARKER, label: "Aborted attempt" },
	] as const)("retains a billed empty $stopReason attempt live and on replay ($errorMessage)", async attempt => {
		const { ctx, manager, controller } = fixture();
		const message = turn("", false, 1, {
			stopReason: attempt.stopReason,
			errorMessage: attempt.errorMessage,
			content: [],
			usage: {
				...turn("", false, 1).usage,
				cost: { ...assistant().usage.cost, total: BILLED_ATTEMPT_COST },
			},
		});
		manager.appendMessage(message);
		await finish(controller, message);
		const replay = fixture(manager);
		replay.helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		for (const text of [
			transcriptText(ctx.shell, RENDER_WIDTH),
			transcriptText(replay.ctx.shell, RENDER_WIDTH),
			replicaText(ctx, manager),
		]) {
			expect(text.split(attempt.label).length - 1).toBe(1);
			expect(text).toContain(`${attempt.label} · ${BILLED_ATTEMPT_COST_LABEL}`);
			expect(text).not.toContain(SILENT_ABORT_MARKER);
		}
	});

	it.each([
		{ stopReason: "toolUse", mixed: false, attemptLabels: 0 },
		{ stopReason: "toolUse", mixed: true, attemptLabels: 0 },
		{ stopReason: "aborted", mixed: false, attemptLabels: 1 },
		{ stopReason: "aborted", mixed: true, attemptLabels: 1 },
	] as const)(
		"labels a billed $stopReason tool attempt once across live, replay and replica (mixed=$mixed)",
		async ({ stopReason, mixed, attemptLabels }) => {
			const { ctx, manager, controller } = fixture();
			const calls: ToolCall[] = [
				{ type: "toolCall", id: "attempt-tool-1", name: "bash", arguments: { command: "pwd" } },
				{ type: "toolCall", id: "attempt-tool-2", name: "bash", arguments: { command: "ls" } },
			];
			const message = turn("", false, 1, {
				stopReason,
				errorMessage: stopReason === "aborted" ? "Aborted by user" : undefined,
				content: mixed
					? [
							{ type: "text", text: "Partial introduction" },
							calls[0]!,
							{ type: "text", text: "Partial progress" },
							calls[1]!,
							{ type: "thinking", thinking: " " },
						]
					: [calls[0]!],
				usage: {
					...turn("", false, 1).usage,
					cost: { ...assistant().usage.cost, total: BILLED_ATTEMPT_COST },
				},
			});
			manager.appendMessage(message);
			await emit(controller, "message_start", { message: assistant() });
			for (const call of message.content) {
				if (call.type !== "toolCall") continue;
				await emit(controller, "message_update", {
					message,
					assistantMessageEvent: {
						type: "toolcall_end",
						contentIndex: message.content.indexOf(call),
						toolCall: call,
						partial: message,
					},
				});
			}
			await emit(controller, "message_end", { message });
			for (const call of message.content) {
				if (call.type !== "toolCall") continue;
				const result: ToolResultMessage = {
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text: `Result for ${call.id}` }],
					isError: stopReason === "aborted",
					timestamp: message.timestamp + 1,
				};
				await emit(controller, "tool_execution_start", {
					toolCallId: call.id,
					toolName: call.name,
					args: call.arguments,
				});
				await emit(controller, "tool_execution_end", {
					toolCallId: call.id,
					toolName: call.name,
					result: { content: result.content },
					isError: result.isError,
				});
				manager.appendMessage(result);
			}
			const replay = fixture(manager);
			replay.helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
			for (const text of [
				transcriptText(ctx.shell, RENDER_WIDTH),
				transcriptText(replay.ctx.shell, RENDER_WIDTH),
				replicaText(ctx, manager),
			]) {
				expect(text).toContain("Result for attempt-tool-1");
				expect(text).not.toContain("No visible response");
				expect(text.split("Aborted attempt").length - 1).toBe(attemptLabels);
				if (mixed) {
					expect(text).toContain("Partial introduction");
					expect(text).toContain("Partial progress");
				}
				if (attemptLabels) expect(text).toContain(BILLED_ATTEMPT_COST_LABEL);
			}
		},
	);

	it.each([
		{ stopReason: "stop", premium: false },
		{ stopReason: "aborted", premium: false },
		{ stopReason: "stop", premium: true },
	] as const)(
		"keeps a trailing discarded billed $stopReason attempt in full replay and the selected replica (premium=$premium)",
		async ({ stopReason, premium }) => {
			const { ctx, manager, helpers } = fixture();
			const userId = manager.appendMessage({ role: "user", content: "Request before discard", timestamp: 0 });
			const discardedId = manager.appendMessage(
				turn("", false, 1, {
					content: stopReason === "aborted" ? [{ type: "text", text: "Discarded partial answer" }] : [],
					stopReason,
					errorMessage: stopReason === "aborted" ? "Aborted by user" : undefined,
					usage: premium
						? { ...assistant().usage, premiumRequests: 1 }
						: {
								...turn("", false, 1).usage,
								cost: { ...assistant().usage.cost, total: BILLED_ATTEMPT_COST },
							},
				}),
			);
			await manager.discardEntryDurably(discardedId);
			const selectedLeafId = manager.getBranch().at(-1)!.id;
			manager.branch(userId);
			manager.appendMessage(turn("Unrelated branch reply", false, 2));
			const selectedContext = buildSessionContext(manager.getEntries(), selectedLeafId, undefined, {
				transcript: true,
			});
			helpers.renderSessionContext(selectedContext);
			for (const text of [transcriptText(ctx.shell, RENDER_WIDTH), replicaText(ctx, manager, selectedLeafId)]) {
				expect(text.split(stopReason === "aborted" ? "Aborted attempt" : "No visible response").length - 1).toBe(1);
				if (!premium) expect(text).toContain(BILLED_ATTEMPT_COST_LABEL);
				expect(text).not.toContain("Unrelated branch reply");
				if (stopReason === "aborted") expect(text).toContain("Discarded partial answer");
			}
		},
	);

	it.each([
		{ from: "none", to: "vibe", resets: true },
		{ from: "vibe", to: "none", resets: true },
		{ from: "none", to: "plan", resets: true },
		{ from: "plan", to: "plan_paused", resets: true },
		{ from: "plan_paused", to: "plan", resets: true },
		{ from: "plan_paused", to: "none", resets: false },
		{ from: "none", to: "goal", resets: true },
		{ from: "goal", to: "goal_paused", resets: true },
		{ from: "goal_paused", to: "goal", resets: true },
		{ from: "goal", to: "none", resets: true },
		{ from: "goal_paused", to: "none", resets: false },
		{ from: "goal", to: "goal", resets: false },
	])("classifies $from to $to consistently on every render path", async ({ from, to, resets }) => {
		await expectRecordedEvent(manager => manager.appendModeChange(to), { initialMode: from, resets });
	});

	it("starts a new comparison baseline after a durable context reset on every render path", async () => {
		await expectRecordedEvent(manager => manager.appendResetBoundary(), { clearsBaseline: true });
	});

	it("explains a real branch rewrite on every render path", async () => {
		await expectRecordedEvent((manager, previousId) => {
			manager.appendMessage(turn("Explored reply", true, 2));
			manager.branchWithSummary(previousId, "Rewind summary");
		});
	});

	it("keeps discarded billed attempts visible and immediate in full replay and replicas", async () => {
		const { ctx, manager, helpers } = fixture();
		manager.appendMessage(turn("Old warm reply", true, 1));
		const discardedId = manager.appendMessage(turn("", true, FIVE_HOURS_MS, { content: [] }));
		await manager.discardEntryDurably(discardedId);
		manager.appendMessage(turn("Immediate retry", false, FIVE_HOURS_MS + 1));
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		for (const text of [transcriptText(ctx.shell, RENDER_WIDTH), replicaText(ctx, manager)]) {
			expect(text).toContain("No visible response");
			expect(text).not.toContain("cache miss");
		}
	});

	it("preserves genuine misses after metadata-only discard markers", async () => {
		await expectRecordedEvent(
			async manager => {
				const empty = manager.appendMessage(turn("", false, 1, { usage: assistant().usage }));
				await manager.discardEntryDurably(empty);
			},
			{ resets: false },
		);
	});

	it("preserves goal accounting across the collapsed compaction boundary", async () => {
		await expectRecordedEvent(manager => manager.appendModeChange("goal"), {
			initialMode: "goal",
			resets: false,
			compactBeforeWarm: true,
		});
	});

	it.each([true, false])(
		"keeps unobserved effective session-init prompt changes unknown, changed=%s",
		async changesInstructions => {
			await expectRecordedEvent(
				manager =>
					manager.appendSessionInit({
						systemPrompt: [changesInstructions ? "Changed instructions" : "Stable instructions"],
						task: "Task",
						tools: ["read"],
						workPoolYieldItems: [{ id: "revived-item", index: 0 }],
					}),
				{ resets: false },
			);
		},
	);

	it("preserves genuine misses when recorded prompt changes normalize to the same request prefix", async () => {
		await expectRecordedEvent(
			manager =>
				manager.appendSessionInit({
					systemPrompt: ["", "Stable instructions"],
					task: "Task",
					tools: ["read"],
				}),
			{ resets: false },
		);
	});

	it.each([true, false])("classifies effective cache-identity changes, changed=%s", async cacheIdentityChanged => {
		await expectRecordedEvent(
			manager => {
				if (cacheIdentityChanged) manager.appendCustomEntry(PROVIDER_CACHE_IDENTITY_CHANGE_CUSTOM_TYPE);
				manager.appendThinkingLevelChange("high", "high");
			},
			{
				resets: cacheIdentityChanged,
			},
		);
	});

	it.each([
		{ provider: "openai-codex", model: "another-model" },
		{ provider: "another-provider", model: "gpt-6.1-sol" },
	])("explains model/provider switches live, on replay, and in replicas: $provider/$model", async identity => {
		const { ctx, manager, helpers, controller } = fixture();
		const previous = turn("Warm reply", true, 1);
		const current = turn("Reply on different model", false, FIVE_HOURS_MS + 1, identity);
		for (const message of [previous, current]) {
			manager.appendMessage(message);
			await finish(controller, message);
		}
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).toContain("cache miss · Model changed");
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).toContain("cache miss · Model changed");
		expect(replicaText(ctx, manager)).toContain("cache miss · Model changed");
	});

	it.each(["compaction", "model change"] as const)("shows recorded %s evidence in replicas", reset => {
		const { ctx, manager, helpers } = fixture();
		const previousId = manager.appendMessage(turn("Warm reply", true, 1));
		if (reset === "compaction") manager.appendCompaction("Summary", undefined, previousId, FOOTPRINT);
		else manager.appendModelChange("openai-codex/gpt-6.1-sol");
		manager.appendMessage(turn("Reply after reset", false, FIVE_HOURS_MS + 1));
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		const label = reset === "compaction" ? "cache miss · History compacted" : "cache miss · 10K tokens · unknown";
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).toContain(label);
		expect(replicaText(ctx, manager)).toContain(label);
	});

	it("preserves compaction evidence when a dangling tool call rewrites the assistant", () => {
		const { ctx, manager, helpers } = fixture();
		const previousId = manager.appendMessage(turn("Warm reply", true, 1));
		manager.appendCompaction("Summary", undefined, previousId, FOOTPRINT);
		const current = turn("Reply before interruption", false, FIVE_HOURS_MS + 1);
		current.content.push({ type: "toolCall", id: "unpaired-call", name: "bash", arguments: { command: "pwd" } });
		manager.appendMessage(current);
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).toContain("cache miss · History compacted");
		expect(replicaText(ctx, manager)).toContain("cache miss · History compacted");
	});

	it("uses the selected branch's reset metadata without silencing genuine misses", () => {
		const { ctx, manager } = fixture();
		const previousId = manager.appendMessage(turn("Warm reply", true, 1));
		const missedId = manager.appendMessage(turn("Reply after idle", false, FIVE_HOURS_MS + 1));
		manager.branch(previousId);
		manager.appendCompaction("Summary", undefined, previousId, FOOTPRINT);
		const resetId = manager.appendMessage(turn("Explained cold reply", false, FIVE_HOURS_MS + 1));
		expect(replicaText(ctx, manager, missedId)).toContain("cache miss · 10K tokens · unknown");
		manager.branch(missedId);
		expect(replicaText(ctx, manager, resetId)).toContain("cache miss · History compacted");
	});

	it("preserves a genuine miss when assistant journaling follows live model rendering", async () => {
		const { ctx, manager, controller } = fixture();
		const first = turn("Warm reply on first model", true, 1);
		const switched = turn("Warm reply on next model", true, first.timestamp + 1, { model: "another-model" });
		const cold = turn("Reply after idle", false, switched.timestamp + FIVE_HOURS_MS, { model: switched.model });
		for (const message of [first, switched, cold]) {
			await finish(controller, message);
			manager.appendMessage(message);
		}
		expect(transcriptText(ctx.shell, RENDER_WIDTH).split(CACHE_MISS_LABEL).length - 1).toBe(1);
		for (const collapseCompactedHistory of [false, true]) {
			const replay = fixture(manager);
			replay.helpers.renderSessionContext(
				manager.buildSessionContext({ transcript: true, collapseCompactedHistory }),
			);
			expect(transcriptText(replay.ctx.shell, RENDER_WIDTH).split(CACHE_MISS_LABEL).length - 1).toBe(1);
		}
		expect(replicaText(ctx, manager).split(CACHE_MISS_LABEL).length - 1).toBe(1);
	});

	it("does not claim cache loss when caching was disabled for two cold Anthropic turns", () => {
		const previous = turn("Cold previous", false, 1, { provider: "anthropic", model: "claude-test" });
		const current = turn("Cold current", false, FIVE_HOURS_MS + 1, { provider: "anthropic", model: "claude-test" });
		expect(detectCacheInvalidation(previous.usage, current.usage, FIVE_HOURS_MS)).toBeUndefined();
	});

	it("keeps a trailing compaction reset when fast rewind submits a replacement request", async () => {
		const { ctx, manager, helpers, controller } = fixture();
		const previousId = manager.appendMessage(turn("Warm reply", true, 1));
		const compactId = manager.appendCompaction("Summary", undefined, previousId, FOOTPRINT);
		const user = { role: "user" as const, content: "Discarded question", timestamp: FIVE_HOURS_MS };
		manager.appendMessage(user);
		manager.appendMessage(turn("Discarded reply", false, FIVE_HOURS_MS + 1));
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		manager.branch(compactId);
		expect(helpers.truncateTranscriptFromMessage(user)).toBe(true);
		const replacement = turn("Replacement reply", false, FIVE_HOURS_MS + 1);
		await finish(controller, replacement);
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).toContain("cache miss · History compacted");
		manager.appendMessage(replacement);
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).toContain("cache miss · History compacted");
	});

	it("keeps compaction evidence through a zero-usage abort live and on replay", async () => {
		const { ctx, manager, helpers, controller } = fixture();
		const previousId = manager.appendMessage(turn("Warm reply", true, 1));
		manager.appendCompaction("Summary", undefined, previousId, FOOTPRINT);
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		const aborted = assistant([], {
			provider: "openai-codex",
			model: "gpt-6.1-sol",
			timestamp: FIVE_HOURS_MS,
			stopReason: "aborted",
		});
		const current = turn("Successful retry", false, FIVE_HOURS_MS + 1);
		for (const message of [aborted, current]) {
			manager.appendMessage(message);
			await finish(controller, message);
		}
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).toContain("cache miss · History compacted");
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).toContain("cache miss · History compacted");
		expect(replicaText(ctx, manager)).toContain("cache miss · History compacted");
	});

	it("rebuilds rewind replicas from the main session manager even while a subagent viewSession is focused", async () => {
		const mainManager = SessionManager.inMemory();
		mainManager.appendMessage({ role: "user", content: "Main session prompt", timestamp: 1 });
		mainManager.appendMessage(turn("Main session reply", true, 2));

		const subagentManager = SessionManager.inMemory();
		subagentManager.appendMessage({ role: "user", content: "Subagent prompt", timestamp: 3 });
		subagentManager.appendMessage(turn("Subagent reply", true, 4));

		const ctx = createInteractiveModeContext({
			sessionManager: mainManager,
			session: { buildTranscriptSessionContext: () => mainManager.buildSessionContext({ transcript: true }) },
		});
		Object.defineProperty(ctx, "viewSession", {
			value: {
				...ctx.viewSession,
				sessionManager: subagentManager,
			},
		});

		const text = replicaText(ctx, mainManager);
		expect(text).toContain("Main session prompt");
		expect(text).toContain("Main session reply");
		expect(text).not.toContain("Subagent prompt");

		let passedManager: unknown;
		Object.defineProperty(ctx.shell, "native", { value: () => true });
		ctx.createTranscriptReplica = (_entries, _clipped, _leafId, sourceManager) => {
			passedManager = sourceManager;
			return {
				expanded: signal(false),
				turns: [],
				blocks: () => [],
				dispose: () => {},
			} as unknown as TranscriptReplica;
		};
		const selector = new SelectorController(ctx);
		await selector.showUserMessageSelector();
		expect(ctx.shell.overlays.open()).toBe(true);
		ctx.shell.overlays.nodes();
		expect(passedManager).toBe(mainManager);
		ctx.shell.overlays.top()?.close();
	});
});
