import { type NativeClock, SYSTEM_CLOCK } from "@oh-my-pi/pi-tui/native/connection";
import { logger } from "@oh-my-pi/pi-utils";

/** How long one link of the session-event dispatch chain may stay in flight before it is reported. */
export const DISPATCH_LINK_STALL_MS = 5000;
/** Queued links named in the warning; the rest are only counted. */
const MAX_QUEUED_LINKS_NAMED = 8;

/**
 * Reports a link of the serialized session-event dispatch chain that stays in
 * flight past {@link DISPATCH_LINK_STALL_MS}, once per link, with what waits
 * behind it. A link that never settles blocks every later event, and nothing
 * else in the process notices.
 *
 * The normal path stores a timestamp and a label per link and arms one timer at
 * most once per threshold: the timer re-arms for the remainder when the link in
 * flight is younger than the threshold, and stops when the chain is idle.
 */
export class DispatchStallWatch {
	readonly #clock: NativeClock;
	readonly #thresholdMs: number;
	readonly #queued: string[] = [];
	#nextId = 0;
	#activeId = 0;
	#activeLabel = "";
	#activeSince = 0;
	#reportedId = 0;
	#cancelTimer: (() => void) | undefined;
	readonly #check = (): void => {
		this.#cancelTimer = undefined;
		if (this.#activeId === 0) return;
		const inFlightMs = this.#clock.now() - this.#activeSince;
		if (inFlightMs < this.#thresholdMs) {
			this.#arm(this.#thresholdMs - inFlightMs);
			return;
		}
		this.#report(inFlightMs);
	};

	constructor(clock: NativeClock = SYSTEM_CLOCK, thresholdMs: number = DISPATCH_LINK_STALL_MS) {
		this.#clock = clock;
		this.#thresholdMs = thresholdMs;
	}

	enqueue(label: string): void {
		this.#queued.push(label);
	}

	/** Start a link; `queued` when it was {@link enqueue}d first. Returns the id to pass to {@link end}. */
	begin(label: string, queued: boolean): number {
		if (queued) this.#queued.shift();
		const id = ++this.#nextId;
		this.#activeId = id;
		this.#activeLabel = label;
		this.#activeSince = this.#clock.now();
		if (!this.#cancelTimer) this.#arm(this.#thresholdMs);
		return id;
	}

	/**
	 * The link `id` settled. A link that blocked the loop past the threshold settles before its
	 * overdue timer can run, so it is reported here when the timer has not.
	 */
	end(id: number): void {
		if (this.#activeId !== id) return;
		const inFlightMs = this.#clock.now() - this.#activeSince;
		if (inFlightMs >= this.#thresholdMs) this.#report(inFlightMs);
		this.#activeId = 0;
	}

	#report(inFlightMs: number): void {
		if (this.#reportedId === this.#activeId) return;
		this.#reportedId = this.#activeId;
		logger.warn("TUI dispatch link stalled", {
			link: this.#activeLabel,
			inFlightMs: Math.round(inFlightMs),
			queued: this.#queued.length,
			queuedLinks: this.#queued.slice(0, MAX_QUEUED_LINKS_NAMED),
		});
	}

	#arm(ms: number): void {
		this.#cancelTimer = this.#clock.setTimeout(this.#check, ms);
	}
}
