/**
 * A link of the serialized session-event dispatch chain that stays in flight
 * past DISPATCH_LINK_STALL_MS logs one warning naming the link, how long it has
 * run and what waits behind it. A chain that keeps moving logs nothing.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	DISPATCH_LINK_STALL_MS,
	DispatchStallWatch,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/dispatch-stall-watch";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { logger } from "@oh-my-pi/pi-utils";
import { ManualClock } from "../../../../tui/test/native/fake-tern";
import { initTheme } from "../../../src/ui/theme/service";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";

const STALL_MESSAGE = "TUI dispatch link stalled";
const LATE_SETTLE_OVERRUN_MS = 2000;
/** Microtask turns that let a settled link start the one queued behind it. */
const CHAIN_DRAIN_TURNS = 12;

function stallWarnings(spy: { mock: { calls: unknown[][] } }): unknown[][] {
	return spy.mock.calls.filter(call => call[0] === STALL_MESSAGE);
}

beforeAll(() => {
	initTheme();
});

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
});

describe("DispatchStallWatch", () => {
	it("warns once for a link past the threshold, naming it and what is queued behind it", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const clock = new ManualClock();
		const watch = new DispatchStallWatch(clock);
		const stuck = watch.begin("tool_execution_end", false);
		watch.enqueue("agent_end");
		watch.enqueue("message_end");

		clock.advance(DISPATCH_LINK_STALL_MS - 1);
		expect(stallWarnings(warn)).toHaveLength(0);
		clock.advance(1);
		expect(stallWarnings(warn)).toHaveLength(1);
		expect(stallWarnings(warn)[0]![1]).toEqual({
			link: "tool_execution_end",
			inFlightMs: DISPATCH_LINK_STALL_MS,
			queued: 2,
			queuedLinks: ["agent_end", "message_end"],
		});

		clock.advance(DISPATCH_LINK_STALL_MS * 10);
		expect(stallWarnings(warn)).toHaveLength(1);

		watch.end(stuck);
		const next = watch.begin("agent_end", true);
		clock.advance(DISPATCH_LINK_STALL_MS);
		expect(stallWarnings(warn)).toHaveLength(2);
		expect(stallWarnings(warn)[1]![1]).toMatchObject({ link: "agent_end", queued: 1, queuedLinks: ["message_end"] });
		watch.end(next);
	});

	it("stays quiet while links keep settling, however long the chain runs", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const clock = new ManualClock();
		const watch = new DispatchStallWatch(clock);
		for (let i = 0; i < 100; i++) {
			const id = watch.begin("message_update", false);
			clock.advance(DISPATCH_LINK_STALL_MS - 1);
			watch.end(id);
		}
		clock.advance(DISPATCH_LINK_STALL_MS * 3);
		expect(stallWarnings(warn)).toHaveLength(0);
	});

	it("reports a link that settles after blocking past the threshold, before its timer ran", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		let now = 0;
		let fire: (() => void) | undefined;
		const watch = new DispatchStallWatch({
			now: () => now,
			setTimeout: fn => {
				fire = fn;
				return () => {};
			},
		});
		const id = watch.begin("tool_execution_end", false);
		watch.enqueue("agent_end");
		now = DISPATCH_LINK_STALL_MS + LATE_SETTLE_OVERRUN_MS;
		watch.end(id);
		expect(stallWarnings(warn)).toHaveLength(1);
		expect(stallWarnings(warn)[0]![1]).toEqual({
			link: "tool_execution_end",
			inFlightMs: DISPATCH_LINK_STALL_MS + LATE_SETTLE_OVERRUN_MS,
			queued: 1,
			queuedLinks: ["agent_end"],
		});
		fire?.();
		expect(stallWarnings(warn)).toHaveLength(1);
	});

	it("catches a link that starts late in a window the timer armed for an earlier link", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const clock = new ManualClock();
		const watch = new DispatchStallWatch(clock);
		watch.end(watch.begin("first", false));
		clock.advance(DISPATCH_LINK_STALL_MS - 100);
		watch.begin("second", false);
		clock.advance(DISPATCH_LINK_STALL_MS - 1);
		expect(stallWarnings(warn)).toHaveLength(0);
		clock.advance(1);
		expect(stallWarnings(warn)).toHaveLength(1);
		expect(stallWarnings(warn)[0]![1]).toMatchObject({ link: "second", inFlightMs: DISPATCH_LINK_STALL_MS });
	});
});

describe("EventController dispatch chain", () => {
	it("reports a handler that never settles with the events queued behind it, then recovers", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const clock = new ManualClock();
		const controller = new EventController(createInteractiveModeContext(), new DispatchStallWatch(clock));
		const order: string[] = [];
		const release = Promise.withResolvers<void>();

		const stuck = controller.runSerialized(async () => {
			order.push("stuck");
			await release.promise;
		}, "tool_execution_end");
		const second = controller.runSerialized(async () => {
			order.push("second");
		}, "message_end");
		const third = controller.runSerialized(async () => {
			order.push("third");
		}, "agent_end");

		clock.advance(DISPATCH_LINK_STALL_MS);
		for (let i = 0; i < CHAIN_DRAIN_TURNS; i++) await Promise.resolve();
		expect(order).toEqual(["stuck"]);
		expect(stallWarnings(warn)).toHaveLength(1);
		expect(stallWarnings(warn)[0]![1]).toEqual({
			link: "tool_execution_end",
			inFlightMs: DISPATCH_LINK_STALL_MS,
			queued: 2,
			queuedLinks: ["message_end", "agent_end"],
		});

		release.resolve();
		await Promise.all([stuck, second, third]);
		expect(order).toEqual(["stuck", "second", "third"]);
		clock.advance(DISPATCH_LINK_STALL_MS * 4);
		expect(stallWarnings(warn)).toHaveLength(1);
	});

	it("names the next link when the one before it rejected", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const clock = new ManualClock();
		const controller = new EventController(createInteractiveModeContext(), new DispatchStallWatch(clock));
		const release = Promise.withResolvers<void>();

		const failed = controller.runSerialized(async () => {
			throw new Error("boom");
		}, "tool_execution_end");
		const stuck = controller.runSerialized(async () => {
			await release.promise;
		}, "message_end");
		const last = controller.runSerialized(async () => {}, "agent_end");
		await expect(failed).rejects.toThrow("boom");
		for (let i = 0; i < CHAIN_DRAIN_TURNS; i++) await Promise.resolve();

		clock.advance(DISPATCH_LINK_STALL_MS);
		expect(stallWarnings(warn)).toHaveLength(1);
		expect(stallWarnings(warn)[0]![1]).toMatchObject({ link: "message_end", queued: 1, queuedLinks: ["agent_end"] });

		release.resolve();
		await Promise.all([stuck, last]);
		clock.advance(DISPATCH_LINK_STALL_MS * 4);
		expect(stallWarnings(warn)).toHaveLength(1);
	});

	it("logs nothing for a chain whose links settle", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const clock = new ManualClock();
		const controller = new EventController(createInteractiveModeContext(), new DispatchStallWatch(clock));
		for (let i = 0; i < 20; i++) {
			await controller.runSerialized(async () => {}, "agent_end");
			clock.advance(DISPATCH_LINK_STALL_MS);
		}
		expect(stallWarnings(warn)).toHaveLength(0);
	});
});
