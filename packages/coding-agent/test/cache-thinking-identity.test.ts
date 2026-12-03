import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { TranscriptReplica } from "@oh-my-pi/pi-coding-agent/modes/interactive/transcript-replica";
import { cfgDisplayCacheMissMarker } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { isTranscriptEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { signal } from "@oh-my-pi/pi-tui";
import { useSessionHarness } from "./helpers/agent-session-8";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { assistant, emit, useEventControllerEnv } from "./helpers/t-coding-agen-1";
import { blockText, transcriptText } from "./helpers/transcript-text";

const harness = useSessionHarness();
const IDLE_MS = 5 * 60 * 60 * 1000;
const FOOTPRINT = 10_000;
const WIDTH = 120;
const LABEL = "cache miss · 10K tokens";

function turn(warm: boolean, timestamp: number): AssistantMessage {
	return assistant(warm ? "Warm reply" : "Cold reply", {
		provider: "openai-codex",
		model: "gpt-6.1-sol",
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

	it.each([false, true])("renders an idle miss only when thinking preserves cache identity (fork: %s)", async fork => {
		let manager = SessionManager.create(harness.cwd, path.join(harness.cwd, `source-${fork}`));
		manager.appendMessage(turn(true, 1));
		await manager.flush();
		if (fork)
			manager = await SessionManager.forkFrom(
				manager.getSessionFile()!,
				harness.cwd,
				path.join(harness.cwd, "fork"),
			);
		const { session } = harness.create({
			sessionManager: manager,
			agent: { promptCacheKey: manager.getHeader()?.providerPromptCacheKey },
			config: { providerPromptCacheKeySource: fork ? "fork" : undefined },
		});
		const ctx = createInteractiveModeContext({
			sessionManager: manager,
			session: { buildTranscriptSessionContext: () => manager.buildSessionContext({ transcript: true }) },
		});
		cfgDisplayCacheMissMarker.set(ctx.settings, true);
		const helpers = new UiHelpers(ctx);
		const controller = new EventController(ctx);
		helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
		const before = session.agent.promptCacheKey ?? session.agent.sessionId;
		session.setThinkingLevel(ThinkingLevel.High);
		const after = session.agent.promptCacheKey ?? session.agent.sessionId;
		expect(before !== after).toBe(fork);

		const replicaText = () => {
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
			ctx.shell.transcript.clear();
			helpers.renderSessionContext(manager.buildSessionContext({ transcript: true }));
			expect(markers(transcriptText(ctx.shell, WIDTH))).toBe(count);
			expect(markers(replicaText())).toBe(count);
		};
		await finish(turn(false, IDLE_MS + 1));
		expectMarkers(fork ? 0 : 1);
		await finish(turn(true, IDLE_MS + 2));
		await finish(turn(false, IDLE_MS * 2 + 2));
		expectMarkers(fork ? 1 : 2);
	});
});
