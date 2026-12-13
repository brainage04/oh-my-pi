import { beforeAll, describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { renderUsageReports } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { initTheme } from "../../../../src/ui/theme/service";

beforeAll(() => initTheme());

const NOW = 1_790_000_000_000;
const DAY = 86_400_000;
const DETAILS_WIDTH = 98;

const account = (email: string, plan: string, usedFraction: number): UsageReport => ({
	provider: "anthropic",
	fetchedAt: NOW,
	limits: [
		{
			id: "anthropic:7d",
			label: "Claude 7 Day",
			scope: { provider: "anthropic", windowId: "7d", shared: true },
			window: { id: "7d", label: "7d", resetsAt: NOW + DAY },
			amount: { usedFraction, unit: "percent" },
			status: "ok",
		},
	],
	metadata: { email, subscriptionPlan: plan },
});

describe("/usage Details tab", () => {
	it("weights the average by plan size instead of averaging accounts 1:1", () => {
		const output = stripVTControlCharacters(
			renderUsageReports(
				[account("max@example.test", "Max 20x", 0.13), account("pro@example.test", "Pro", 0.18)],
				currentTheme(),
				NOW,
				DETAILS_WIDTH,
			),
		);
		// (87 * 20 + 82 * 1) / 21 = 86.76; the 1:1 mean would read 84.5.
		expect(output).toContain("86.8% free");
		expect(output).not.toContain("84.5% free");
	});
});
