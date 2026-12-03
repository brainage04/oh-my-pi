/**
 * Exiting plan mode mid-stream aborts the in-flight turn (#9699), and `/plan` cycles
 * plan → plan_paused → none so mode-gated commands such as `/goal` unblock.
 */
import { describe, expect, it, vi } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { cfgDisplayCacheMissMarker } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { cfgPlanEnabled } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { isTranscriptEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { assistant, emit } from "./helpers/t-coding-agen-1";
import { useModeHarness } from "./helpers/tcodingagen19";
import { blockText, transcriptText } from "./helpers/transcript-text";

const CACHE_MARKER_FOOTPRINT = 10_000;
const CACHE_MARKER_IDLE_GAP_MS = 5 * 60 * 60 * 1000;
const CACHE_MARKER_WIDTH = 120;
const CACHE_MARKER_LABEL = "cache miss · 10K tokens";

describe("InteractiveMode plan mode exit", () => {
	let streamFn: StreamFn | undefined;
	const h = useModeHarness({
		eventBus: true,
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: {
			streamFn: (...args) => {
				if (!streamFn) throw new Error("No test stream configured");
				return streamFn(...args);
			},
		},
	});

	it("aborts the in-flight turn when exited mid-stream (#9699)", async () => {
		const { mode, session } = h;
		const started = Promise.withResolvers<void>();
		let abortReason: unknown;
		streamFn = (_model, _context, options) => {
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				options?.signal?.addEventListener(
					"abort",
					() => {
						abortReason = options.signal?.reason;
						stream.push({ type: "error", reason: "aborted", error: createAssistantMessage("Aborted") });
					},
					{ once: true },
				);
				started.resolve();
			});
			return stream;
		};

		await mode.handlePlanModeCommand();
		const prompt = session.prompt("Investigate and plan");
		await started.promise;
		expect(session.isStreaming).toBe(true);

		await mode.handlePlanModeCommand();
		await prompt;

		expect(mode.planModeEnabled).toBe(false);
		expect(session.isStreaming).toBe(false);
		expect(session.getPlanModeState()).toBeUndefined();
		expect(abortReason).toBe(USER_INTERRUPT_LABEL);
	});

	it("cycles plan → paused → none, and a later /plan starts fresh rather than re-entering", async () => {
		const states: unknown[] = [];
		for (let i = 0; i < 3; i++) {
			await h.mode.handlePlanModeCommand();
			states.push([
				h.mode.planModeEnabled,
				h.mode.planModePaused,
				h.session.sessionManager.buildSessionContext().mode,
			]);
		}
		expect(states).toEqual([
			[true, false, "plan"],
			[false, true, "plan_paused"],
			[false, false, "none"],
		]);

		await h.mode.handlePlanModeCommand();
		expect(h.mode.planModeEnabled).toBe(true);
		// A fresh /plan after a full exit reads as a first entry, not a resume.
		expect(h.session.getPlanModeState()?.reentry).toBe(false);
	});

	for (const transition of ["active pause", "paused disable"] as const) {
		it.each(["live", "full replay", "collapsed replay", "replica"] as const)(
			`renders the plan ${transition} cache boundary in %s and detects a later idle miss`,
			async surface => {
				const { mode, session } = h;
				vi.spyOn(vcs, "repo").mockReturnValue(null);
				vi.spyOn(vcs, "git").mockReturnValue(null);
				await mode.init({ suppressWelcomeIntro: true });
				cfgDisplayCacheMissMarker.set(session.settings, true);
				cfgDisplayCacheMissMarker.set(settings, true);
				await executeBuiltinSlashCommand("/plan", { ctx: mode });
				if (transition === "paused disable") await executeBuiltinSlashCommand("/plan", { ctx: mode });
				const controller = new EventController(mode);
				const finish = async (text: string, timestamp: number, warm: boolean) => {
					const reply = assistant(text, {
						provider: "openai-codex",
						model: "gpt-6.1-sol",
						timestamp,
						usage: {
							...assistant().usage,
							input: warm ? 1 : CACHE_MARKER_FOOTPRINT,
							cacheRead: warm ? CACHE_MARKER_FOOTPRINT : 0,
							totalTokens: warm ? CACHE_MARKER_FOOTPRINT + 1 : CACHE_MARKER_FOOTPRINT,
						},
					});
					session.sessionManager.appendMessage(reply);
					await emit(controller, "message_start", { message: reply });
					await emit(controller, "message_end", { message: reply });
				};
				const markerCount = () => {
					if (surface === "replica") {
						const replica = mode.createTranscriptReplica(
							session.sessionManager.getBranch().filter(isTranscriptEntry),
							false,
						);
						try {
							return (
								replica
									.blocks()
									.map(block => blockText(block, CACHE_MARKER_WIDTH))
									.join("\n")
									.split(CACHE_MARKER_LABEL).length - 1
							);
						} finally {
							replica.dispose();
						}
					}
					if (surface !== "live") {
						mode.shell.transcript.clear();
						mode.renderSessionContext(
							session.buildTranscriptSessionContext({
								collapseCompactedHistory: surface === "collapsed replay",
							}),
						);
					}
					return transcriptText(mode.shell, CACHE_MARKER_WIDTH).split(CACHE_MARKER_LABEL).length - 1;
				};

				await finish("The first review is complete.", 1, true);
				await executeBuiltinSlashCommand("/plan", { ctx: mode });
				expect(session.sessionManager.buildSessionContext().mode).toBe(
					transition === "active pause" ? "plan_paused" : "none",
				);
				const firstColdTimestamp = CACHE_MARKER_IDLE_GAP_MS + 1;
				await finish("The second review is complete.", firstColdTimestamp, false);
				const expectedMarkers = transition === "active pause" ? 0 : 1;
				expect(markerCount()).toBe(expectedMarkers);

				await finish("The third review is complete.", firstColdTimestamp + 1, true);
				await finish("The final review is complete.", firstColdTimestamp + CACHE_MARKER_IDLE_GAP_MS + 1, false);
				expect(markerCount()).toBe(expectedMarkers + 1);
			},
		);
	}

	it("allows /plan to pause an active plan mode after plan.enabled is disabled", async () => {
		await h.mode.handlePlanModeCommand();
		cfgPlanEnabled.set(h.session.settings, false);
		vi.spyOn(h.mode, "showHookConfirm").mockResolvedValue(true);

		await h.mode.handlePlanModeCommand();

		expect(h.mode.planModeEnabled).toBe(false);
		expect(h.mode.planModePaused).toBe(true);
	});
});
