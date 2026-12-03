import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { TranscriptReplica } from "@oh-my-pi/pi-coding-agent/modes/interactive/transcript-replica";
import { cfgDisplayCacheMissMarker } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { isTranscriptEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { detectCacheInvalidation } from "@oh-my-pi/pi-coding-agent/session/transcript/cache-invalidation-marker";
import { signal } from "@oh-my-pi/pi-tui";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { assistant, emit, useEventControllerEnv } from "./helpers/t-coding-agen-1";
import { blockText, transcriptText } from "./helpers/transcript-text";

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const RENDER_WIDTH = 120;
const FOOTPRINT = 10_000;
const CACHE_MISS_LABEL = "cache miss · 10K tokens";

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

function expectRecordedReset(
	record: (manager: SessionManager, previousId: string) => void,
	initialMode = "none",
): void {
	const { ctx, manager, helpers } = fixture();
	manager.appendModeChange(initialMode);
	const previousId = manager.appendMessage(turn("Warm reply", true, 1));
	record(manager, previousId);
	const firstCold = turn("Reply after recorded reset", false, FIVE_HOURS_MS + 1);
	manager.appendMessage(firstCold);
	helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
	expect(transcriptText(ctx.shell, RENDER_WIDTH)).not.toContain(CACHE_MISS_LABEL);
	expect(replicaText(ctx, manager)).not.toContain(CACHE_MISS_LABEL);

	manager.appendMessage(turn("Cache warmed again", true, firstCold.timestamp + 1));
	manager.appendMessage(turn("Reply after another idle gap", false, firstCold.timestamp + FIVE_HOURS_MS + 1));
	ctx.shell.transcript.clear();
	helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
	expect(transcriptText(ctx.shell, RENDER_WIDTH).split(CACHE_MISS_LABEL).length - 1).toBe(1);
	expect(replicaText(ctx, manager).split(CACHE_MISS_LABEL).length - 1).toBe(1);
}

function replicaText(ctx: InteractiveModeContext, manager: SessionManager, leafId?: string): string {
	const helpers = new UiHelpers(ctx);
	const replica = new TranscriptReplica(
		{
			mode: ctx,
			shell: ctx.shell,
			display: {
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
		manager.getBranch(leafId).filter(isTranscriptEntry),
		false,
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

describe("cache miss lifecycle suppression", () => {
	useEventControllerEnv();

	it.each([
		{ from: "none", to: "vibe" },
		{ from: "vibe", to: "none" },
		{ from: "none", to: "goal" },
		{ from: "goal", to: "goal_paused" },
		{ from: "goal_paused", to: "goal" },
		{ from: "goal", to: "none" },
	])("explains the $from to $to tool-prefix transition, then detects a later genuine miss", ({ from, to }) => {
		expectRecordedReset(manager => manager.appendModeChange(to), from);
	});

	it("explains a durable context reset, then detects a later genuine miss", () => {
		expectRecordedReset(manager => manager.appendResetBoundary());
	});

	it("explains a recorded branch rewrite, then detects a later genuine miss", () => {
		expectRecordedReset((manager, previousId) => manager.branchWithSummary(previousId, "Rewind summary"));
	});

	it("does not explain a genuine miss with an unchanged-mode metadata update", () => {
		const { ctx, manager, helpers } = fixture();
		manager.appendModeChange("goal");
		manager.appendMessage(turn("Warm reply", true, 1));
		manager.appendModeChange("goal");
		manager.appendMessage(turn("Reply after idle", false, FIVE_HOURS_MS + 1));
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).toContain(CACHE_MISS_LABEL);
		expect(replicaText(ctx, manager)).toContain(CACHE_MISS_LABEL);
	});

	it.each([
		{ provider: "openai-codex", model: "another-model" },
		{ provider: "another-provider", model: "gpt-6.1-sol" },
	])("keeps model/provider switches silent live, on replay, and in replicas: $provider/$model", async identity => {
		const { ctx, manager, helpers, controller } = fixture();
		const previous = turn("Warm reply", true, 1);
		const current = turn("Reply on different model", false, FIVE_HOURS_MS + 1, identity);
		for (const message of [previous, current]) {
			manager.appendMessage(message);
			await finish(controller, message);
		}
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).not.toContain("cache miss");
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).not.toContain("cache miss");
		expect(replicaText(ctx, manager)).not.toContain("cache miss");
	});

	it.each(["compaction", "model change"] as const)("keeps an explained %s reset silent in replicas", reset => {
		const { ctx, manager, helpers } = fixture();
		const previousId = manager.appendMessage(turn("Warm reply", true, 1));
		if (reset === "compaction") manager.appendCompaction("Summary", undefined, previousId, FOOTPRINT);
		else manager.appendModelChange("openai-codex/gpt-6.1-sol");
		manager.appendMessage(turn("Reply after reset", false, FIVE_HOURS_MS + 1));
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).not.toContain("cache miss");
		expect(replicaText(ctx, manager)).not.toContain("cache miss");
	});

	it("preserves compaction suppression when a dangling tool call rewrites the assistant", () => {
		const { ctx, manager, helpers } = fixture();
		const previousId = manager.appendMessage(turn("Warm reply", true, 1));
		manager.appendCompaction("Summary", undefined, previousId, FOOTPRINT);
		const current = turn("Reply before interruption", false, FIVE_HOURS_MS + 1);
		current.content.push({ type: "toolCall", id: "unpaired-call", name: "bash", arguments: { command: "pwd" } });
		manager.appendMessage(current);
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).not.toContain(CACHE_MISS_LABEL);
		expect(replicaText(ctx, manager)).not.toContain(CACHE_MISS_LABEL);
	});

	it("uses the selected branch's reset metadata without silencing genuine misses", () => {
		const { ctx, manager } = fixture();
		const previousId = manager.appendMessage(turn("Warm reply", true, 1));
		const missedId = manager.appendMessage(turn("Reply after idle", false, FIVE_HOURS_MS + 1));
		manager.branch(previousId);
		manager.appendCompaction("Summary", undefined, previousId, FOOTPRINT);
		const resetId = manager.appendMessage(turn("Explained cold reply", false, FIVE_HOURS_MS + 1));
		expect(replicaText(ctx, manager, missedId)).toContain(CACHE_MISS_LABEL);
		manager.branch(missedId);
		expect(replicaText(ctx, manager, resetId)).not.toContain(CACHE_MISS_LABEL);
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
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).not.toContain("cache miss");
		manager.appendMessage(replacement);
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).not.toContain("cache miss");
	});

	it("keeps compaction suppression through a zero-usage abort live and on replay", async () => {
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
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).not.toContain("cache miss");
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		expect(transcriptText(ctx.shell, RENDER_WIDTH)).not.toContain("cache miss");
		expect(replicaText(ctx, manager)).not.toContain("cache miss");
	});
});
