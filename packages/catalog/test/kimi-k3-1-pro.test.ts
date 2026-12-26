import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { carriesReasoning } from "@oh-my-pi/pi-catalog/compat/reasoning-carry";
import {
	kimiCodeModelManagerOptions,
	modelsDevCatalogFallback,
	moonshotModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const pro = "k3.1-pro";
const highspeed = "k3.1-pro-highspeed";
const cases = [
	[pro, { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 }],
	[highspeed, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 }],
] as const;

it.each(["kimi-code", "moonshot"] as const)(
	"uses K3.1 pricing for sparse %s discovery, not the K3 tariff",
	async provider => {
		const prefix = provider === "moonshot" ? "kimi-" : "";
		const fetch: FetchImpl = async () =>
			Response.json({
				data: cases.map(([id]) => ({
					id: `${prefix}${id}`,
					context_length: 1_048_576,
					supports_reasoning: true,
					supports_thinking_type: "only",
					think_efforts: { support: true, valid_efforts: ["low", "high", "max"], default_effort: "max" },
				})),
			});
		const setup = { apiKey: "test-key", fetch };
		const options = provider === "moonshot" ? moonshotModelManagerOptions(setup) : kimiCodeModelManagerOptions(setup);
		const specs = await options.fetchDynamicModels?.();
		for (const [id, cost] of cases) {
			const spec = specs?.find(model => model.id === `${prefix}${id}`);
			if (!spec) throw new Error(`Missing ${provider}/${prefix}${id}`);
			const model = buildModel(spec);
			expect(model.cost).toMatchObject(cost);
			if (provider === "kimi-code")
				expect(model).toMatchObject({
					maxTokens: 131_072,
					compat: { nativeKimiK3Reasoning: true, clampOutputToModelMax: true },
				});
		}
	},
);

it("caps shared-catalog Moonshot K3.1 output at the output budget rather than the full 1M window", () => {
	const fallback = modelsDevCatalogFallback("moonshot");
	if (!fallback) throw new Error("Moonshot did not configure a shared catalog fallback");
	const row = { reasoning: true, tool_call: true, limit: { context: 1_048_576, output: 1_048_576 } };
	const models = Object.fromEntries(cases.map(([id]) => [`kimi-${id}`, row]));
	const specs = fallback.map({ moonshotai: { models } }, "moonshot");
	expect(specs.map(spec => buildModel(spec).maxTokens)).toEqual([131_072, 131_072]);
});

it("replays reasoning between K3.1 Pro hosts but never from K3 into K3.1 Pro", () => {
	const target = { provider: "kimi-code", api: "openai-completions", id: pro } as const;
	for (const [model, replay] of [
		["kimi-k3.1-pro", true],
		["kimi-k3", false],
	] as const) {
		expect(carriesReasoning({ provider: "moonshot", api: "openai-completions", model }, target)).toBe(replay);
	}
	const fwUltrafast = {
		provider: "fireworks-nexus",
		api: "openai-completions",
		id: "kimi-k3.1-pro-ultrafast",
	} as const;
	expect(carriesReasoning({ provider: "kimi-code", api: "openai-completions", model: pro }, fwUltrafast)).toBe(true);
	expect(
		carriesReasoning({ provider: "fireworks-nexus", api: "openai-completions", model: "kimi-k3" }, fwUltrafast),
	).toBe(false);
	// Fireworks wire spellings (including Nexus Auto upstream responses) carry into pinned lanes.
	for (const wireId of [
		"kimi-k3p1-pro",
		"accounts/fireworks/models/kimi-k3p1-pro",
		"accounts/fireworks/routers/kimi-k3p1-pro-ultrafast",
	]) {
		expect(
			carriesReasoning({ provider: "fireworks-nexus", api: "openai-completions", model: wireId }, fwUltrafast),
		).toBe(true);
	}
	const fwK32Ultrafast = {
		provider: "fireworks-nexus",
		api: "openai-completions",
		id: "kimi-k3.2-flash-ultrafast",
	} as const;
	expect(
		carriesReasoning(
			{ provider: "fireworks-nexus", api: "openai-completions", model: "kimi-k3p2-flash" },
			fwK32Ultrafast,
		),
	).toBe(true);
	expect(
		carriesReasoning(
			{ provider: "fireworks-nexus", api: "openai-completions", model: "kimi-k3p1-pro" },
			fwK32Ultrafast,
		),
	).toBe(false);
	for (const unrelated of [
		"kimi-k3.1-pro-abliterated",
		"custom/ft-kimi-k3.1-pro-fast",
		"unrelated-k3.1-pro-fast",
		"unrelated-kimi-k3p1-pro",
	]) {
		expect(carriesReasoning({ provider: "custom", api: "openai-completions", model: unrelated }, fwUltrafast)).toBe(
			false,
		);
	}
	expect(
		carriesReasoning(
			{ provider: "custom", api: "openai-completions", model: "custom/ft-kimi-k3.2-flash-ultrafast" },
			fwK32Ultrafast,
		),
	).toBe(false);
});

it("keeps K3.1/K3.2 revisions and K3.2 default effort on serving-lane ids without absorbing fine-tunes", () => {
	const fwBase = {
		api: "openai-completions" as const,
		provider: "fireworks-nexus" as const,
		baseUrl: "https://api.fireworks.ai/inference/v1",
		reasoning: true,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 131_072,
	};
	for (const suffix of ["ultrafast", "fast", "flex", "us"]) {
		const k31 = buildModel({ ...fwBase, id: `kimi-k3.1-pro-${suffix}`, name: `Kimi K3.1 Pro (${suffix})` });
		expect(k31.identity).toEqual({ class: "kimi", family: "k3", revision: "3.1.0" });
		const k32 = buildModel({ ...fwBase, id: `kimi-k3.2-flash-${suffix}`, name: `Kimi K3.2 Flash (${suffix})` });
		expect(k32.identity).toEqual({ class: "kimi", family: "k3", revision: "3.2.0" });
		expect(k32.thinking?.defaultLevel).toBe(Effort.High);
	}
	for (const id of [
		"kimi-k3.1-pro-abliterated",
		"custom/ft-kimi-k3.1-pro-fast",
		"unrelated-k3.1-pro-fast",
		"custom/ft-kimi-k3.2-flash-ultrafast",
	]) {
		const fineTune = buildModel({ ...fwBase, provider: "custom", id, name: id });
		expect(fineTune.identity?.revision).toBeUndefined();
	}
});
