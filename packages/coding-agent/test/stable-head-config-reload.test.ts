import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgFindEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { YAML } from "bun";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const CLAUDE = getBundledModel("anthropic", "claude-opus-5-6");
/** Its prompt cache never expires. */
const CODEX = getBundledModel("openai-codex", "gpt-6.3-astra");
const GPT = getBundledModel("openai", "gpt-4o-mini");
const HOUR_MS = 60 * 60_000;

const BEFORE = {
	find: { enabled: "off" },
	security: { enabled: false },
	personality: "default",
	compaction: { methodOrder: ["snapcompact"] },
};
/** Adds a tool, rewrites the prompt and reorders compaction, as an edit of config.yml by another process does. */
const AFTER = {
	...BEFORE,
	find: { enabled: "on" },
	personality: "none",
	compaction: { methodOrder: ["snapcompact", "soft"] },
};

interface SentHead {
	systemPrompt: readonly string[];
	tools: string;
	toolNames: string[];
}

describe("config file edits under a running session", () => {
	const kits: LeanSessionKit[] = [];

	afterEach(async () => {
		for (const kit of kits.splice(0)) await kit[Symbol.asyncDispose]();
		vi.restoreAllMocks();
		setSystemTime();
	});

	async function start(model = CLAUDE) {
		const kit = new LeanSessionKit("pi-stable-head-", { keys: ["anthropic", "openai-codex", "openai"] });
		kits.push(kit);
		const configPath = path.join(kit.dir.path(), "config.yml");
		const write = (config: Record<string, unknown>) => Bun.write(configPath, YAML.stringify(config));
		await write(BEFORE);
		const settings = await Settings.loadIsolated({ cwd: kit.dir.path(), agentDir: kit.dir.path() });
		const session = await kit.start({ settings, model });
		const sent: SentHead[] = [];
		vi.spyOn(session.agent, "streamFn").mockImplementation((requestModel, context, options) => {
			sent.push({
				systemPrompt: [...(context.systemPrompt ?? [])],
				tools: JSON.stringify(context.tools),
				toolNames: (context.tools ?? []).map(tool => tool.name),
			});
			return createMockModel({
				id: requestModel.id,
				provider: requestModel.provider,
				responses: [{ content: ["ok"], usage: { input: 10, cacheWrite: 100_000 } }],
			}).stream(requestModel, context, options);
		});
		const edit = async (config: Record<string, unknown>) => {
			await write(config);
			await settings.reloadFromDisk();
			await settle(session);
		};
		await session.prompt("first");
		return { session, settings, sent, edit };
	}

	/** Lets setting listeners (microtask-queued, some chained) finish their registry mutations. */
	async function settle(session: AgentSession) {
		for (let round = 0; round < 5; round++) {
			await Promise.resolve();
			await session.runToolRegistryMutation(async () => undefined);
		}
	}

	function expectNewest(head: SentHead | undefined, first: SentHead) {
		expect(head?.toolNames).toContain("find");
		expect(head?.systemPrompt).not.toEqual(first.systemPrompt);
	}

	it.each([
		["Claude", CLAUDE],
		["Codex", CODEX],
	] as const)("sends a byte-identical head after an edit while the cache is warm (%s)", async (_label, model) => {
		const { session, sent, edit } = await start(model);
		await edit(AFTER);
		await session.prompt("second");
		await session.prompt("third");

		expect(sent).toHaveLength(3);
		expect(sent[0]!.toolNames).not.toContain("find");
		expect(sent[1]).toEqual(sent[0]!);
		expect(sent[2]).toEqual(sent[0]!);
	});

	it("applies the edit once the cache expired", async () => {
		const { session, sent, edit } = await start();
		await edit(AFTER);
		setSystemTime(new Date(Date.now() + 2 * HOUR_MS));
		await session.prompt("second");
		await session.prompt("third");

		expectNewest(sent[1], sent[0]!);
		expect(sent[2]).toEqual(sent[1]!);
	});

	it.each([
		["Claude", CLAUDE],
		["Codex", CODEX],
	] as const)("applies the edit at the next compaction (%s)", async (_label, model) => {
		const { session, sent, edit } = await start(model);
		for (let turn = 0; turn < 3; turn++) await session.prompt(`filler ${"words ".repeat(8_000)}`);
		await edit(AFTER);
		await session.compact();
		await session.prompt("after");

		expectNewest(sent.at(-1), sent[0]!);
	});

	it.each([
		["Claude", CLAUDE],
		["Codex", CODEX],
	] as const)("applies the edit in a new session (%s)", async (_label, model) => {
		const { session, sent, edit } = await start(model);
		await edit(AFTER);
		await session.newSession();
		await session.prompt("fresh");

		expectNewest(sent.at(-1), sent[0]!);
	});

	it("applies the edit when the model changes", async () => {
		const { session, sent, edit } = await start();
		await edit(AFTER);
		await session.setModel(GPT);
		await session.prompt("second");

		expectNewest(sent.at(-1), sent[0]!);
	});

	it.each([
		["Claude", CLAUDE],
		["Codex", CODEX],
		["GPT", GPT],
	] as const)("applies a tool switched on in the session itself at once (%s)", async (_label, model) => {
		const { session, settings, sent } = await start(model);
		cfgFindEnabled.override(settings, "on");
		await settle(session);
		await session.prompt("second");

		expect(sent[1]!.toolNames).toContain("find");
	});

	it("applies an edited security setting at once", async () => {
		const { session, sent, edit } = await start();
		await edit({ ...BEFORE, security: { enabled: true } });
		await session.prompt("second");

		expect(sent[1]!.systemPrompt.join("\n")).toContain("security://");
	});
});
