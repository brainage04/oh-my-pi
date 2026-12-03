import { describe, expect, it } from "bun:test";
import type { Usage } from "@oh-my-pi/pi-ai";
import { detectCacheInvalidation } from "@oh-my-pi/pi-coding-agent/session/transcript/cache-invalidation-marker";

const MINUTE_MS = 60 * 1000;
const FIVE_HOURS_MS = 5 * 60 * MINUTE_MS;
const TWO_MINUTES_MS = 2 * MINUTE_MS;

function usage(parts: Partial<Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">>): Usage {
	const input = parts.input ?? 0;
	const output = parts.output ?? 0;
	const cacheRead = parts.cacheRead ?? 0;
	const cacheWrite = parts.cacheWrite ?? 0;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

describe("detectCacheInvalidation", () => {
	it("flags the observed Codex cache loss after a five-hour idle gap", () => {
		const prev = usage({ input: 108, output: 83, cacheRead: 125_056 });
		const current = usage({ input: 127_378, output: 131 });
		expect(detectCacheInvalidation(prev, current, FIVE_HOURS_MS)).toEqual({ reprocessedTokens: 127_378 });
	});

	it("does not flag the same Codex cache loss within two minutes", () => {
		const prev = usage({ input: 108, output: 83, cacheRead: 125_056 });
		const current = usage({ input: 127_378, output: 131 });
		expect(detectCacheInvalidation(prev, current, TWO_MINUTES_MS)).toBeUndefined();
	});

	it("does not flag the first turn after an idle gap", () => {
		expect(detectCacheInvalidation(undefined, usage({ input: 127_378 }), FIVE_HOURS_MS)).toBeUndefined();
	});

	it("preserves explicit-cache collapse detection without an idle gap", () => {
		const prev = usage({ cacheRead: 49_837, cacheWrite: 980, output: 79 });
		const current = usage({ cacheWrite: 50_900, input: 99, output: 99 });
		expect(detectCacheInvalidation(prev, current, 0)).toEqual({ reprocessedTokens: 50_999 });
	});

	it("does not flag an explicit-cache predecessor that only wrote its prefix", () => {
		const prev = usage({ cacheWrite: 50_900, input: 99 });
		const current = usage({ cacheWrite: 51_113, input: 16 });
		expect(detectCacheInvalidation(prev, current, FIVE_HOURS_MS)).toBeUndefined();
	});
});
