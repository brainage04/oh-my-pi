import { describe, expect, it } from "bun:test";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import {
	buildProviderCards,
	notReportingTag,
	planWeight,
	weightedMeanFraction,
} from "../../../../src/ui/overlays/panels/usage-dashboard-model";

const NOW = 1_800_000_000_000;

const limit = (windowId: string, usedFraction: number): UsageLimit =>
	({
		id: `anthropic:${windowId}`,
		label: `Claude ${windowId}`,
		scope: { provider: "anthropic", windowId },
		window: { id: windowId, label: windowId, durationMs: windowId === "5h" ? 5 * 3_600_000 : 7 * 86_400_000 },
		amount: { usedFraction, unit: "percent" },
		status: "ok",
	}) as UsageLimit;

const report = (email: string, subscriptionPlan: string | undefined, limits: UsageLimit[]): UsageReport =>
	({
		provider: "anthropic",
		fetchedAt: NOW,
		limits,
		metadata: { email, ...(subscriptionPlan ? { subscriptionPlan } : {}) },
	}) as UsageReport;

describe("planWeight", () => {
	it("reads the multiplier from the plan label and defaults to 1", () => {
		expect(planWeight(report("a", "Max 20x", []))).toBe(20);
		expect(planWeight(report("a", "Max 5x", []))).toBe(5);
		expect(planWeight(report("a", "Team 5x", []))).toBe(5);
		expect(planWeight(report("a", "Pro", []))).toBe(1);
		expect(planWeight(report("a", undefined, []))).toBe(1);
		expect(planWeight(report("a", "MAX 20X", []))).toBe(20);
		expect(planWeight(report("a", "v2x", []))).toBe(1);
	});
});

describe("weightedMeanFraction", () => {
	it("weights each account by its plan size and skips accounts without a fraction", () => {
		expect(
			weightedMeanFraction([
				{ fraction: 0.13, weight: 20 },
				{ fraction: 0.18, weight: 1 },
				{ fraction: undefined, weight: 5 },
			]),
		).toBeCloseTo((0.13 * 20 + 0.18) / 21, 10);
		expect(weightedMeanFraction([{ fraction: undefined, weight: 1 }])).toBeUndefined();
	});
});

describe("buildProviderCards plan weighting", () => {
	it("weights a Max 20x account 20:1 against a Pro account instead of averaging 1:1", () => {
		const [card] = buildProviderCards(
			[report("max@test", "Max 20x", [limit("7d", 0.13)]), report("pro@test", "Pro", [limit("7d", 0.18)])],
			NOW,
		);
		const row = card!.windows[0]!;
		expect(row.fraction).toBeCloseTo((0.13 * 20 + 0.18) / 21, 10);
		expect(row.fraction).not.toBeCloseTo((0.13 + 0.18) / 2, 3);
		expect(row.notReporting).toEqual([]);
	});

	it("names the accounts with no 5h limit instead of letting them vanish from the mean", () => {
		const [card] = buildProviderCards(
			[
				report("max@test", "Max 20x", [limit("5h", 0.1), limit("7d", 0.13)]),
				report("pro@test", "Pro", [limit("7d", 0.18)]),
			],
			NOW,
		);
		const fiveHour = card!.windows.find(row => row.windowTag === "5h" || row.label.includes("5h"))!;
		expect(fiveHour.fraction).toBeCloseTo(0.1, 10);
		expect(fiveHour.notReporting).toEqual(["pro@test"]);
		expect(notReportingTag(fiveHour)).toBe("N/A ×1");
	});

	it("names an account whose limit carries no fraction when other accounts report one", () => {
		const noFraction = { ...limit("7d", 0), amount: { used: 15, unit: "usd" } } as UsageLimit;
		const [card] = buildProviderCards(
			[report("capped@test", "Pro", [limit("7d", 0.2)]), report("uncapped@test", "Pro", [noFraction])],
			NOW,
		);
		const row = card!.windows[0]!;
		expect(row.fraction).toBeCloseTo(0.2, 10);
		expect(row.notReporting).toEqual(["uncapped@test"]);
	});
});
