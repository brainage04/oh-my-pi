import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadCustomTools } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/loader";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { compactionResult, toolCallResponse } from "./helpers/agent-session-8";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

async function createTestSession(
	cwd: string,
	options: CreateAgentSessionOptions = {},
	mode: "print" | "tui" = "print",
) {
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
	const settings = Settings.isolated({ "startup.quiet": true, "marketplace.autoUpdate": "off" });
	const sessionManager = SessionManager.inMemory(cwd);
	const eventBus = new EventBus();
	let session: AgentSession | undefined;
	try {
		({ session } = await createAgentSession({
			...bareSessionOptions(),
			cwd,
			agentDir: cwd,
			sessionManager,
			authStorage,
			modelRegistry,
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			toolNames: ["read"],
			rules: [],
			eventBus,
			...options,
		}));
		const runner = session.extensionRunner!;
		runner.setFlagValue("hot-reload-flag", "cli");
		const errors: unknown[] = [];
		if (mode === "tui") {
			const ctx = createInteractiveModeContext({
				session,
				sessionManager,
				settings: session.settings,
				setToolUIContext: vi.fn(),
				refreshSlashCommandState: vi.fn(async () => {}),
				showError: message => void errors.push(message),
			});
			await new ExtensionUiController(ctx).initHooksAndCustomTools();
		} else {
			await initializeExtensions(session, {
				reportSendError: (_action, error) => errors.push(error),
				reportRuntimeError: error => errors.push(error),
			});
		}
		const live = session;
		return {
			session: live,
			runner,
			modelRegistry,
			sessionManager,
			settings,
			eventBus,
			errors,
			async [Symbol.asyncDispose]() {
				try {
					await live.dispose();
				} finally {
					authStorage.close();
				}
			},
		};
	} catch (error) {
		await session?.dispose();
		authStorage.close();
		throw error;
	}
}

function extensionSource(version: string): string {
	return `export default pi => {
	pi.registerFlag("hot-reload-flag", { type: "string", default: "default" });
	pi.registerProvider("hot-reload-test", {
		baseUrl: "https://example.invalid/${version}", api: "openai-completions", apiKey: "test",
		models: [{ id: "probe", name: "Probe", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 4096 }],
	});
	const register = name => pi.registerTool({
		name, label: "${version}", description: "Extension tool",
		parameters: pi.typebox.Type.Object({}), execute: async () => ({ content: [] }),
	});
	register("extension_${version}");
	pi.on("session_shutdown", () => {
		throw new Error("a failing handler must not stop a reload");
	});
	pi.on("session_start", async () => {
		register("late_tool");
		await pi.setSessionName("${version}:" + pi.getFlag("hot-reload-flag"));
	});
	pi.events.on("reload-probe", () => pi.appendEntry("reload-probe", "${version}"));
};`;
}

test("reload rebinds live actions, flags and providers and replaces tools and subscriptions", async () => {
	await using dir = await TempDir.create("@omp-hot-reload-");
	const cwd = dir.join("project");
	vi.spyOn(os, "homedir").mockReturnValue(dir.path());
	const file = path.join(cwd, ".omp", "extensions", "probe.ts");
	await Bun.write(file, extensionSource("v1"));
	await Bun.write(
		path.join(cwd, ".omp", "tools", "probe.ts"),
		`export default api => ({
			name: "custom_probe", description: "File custom tool", parameters: api.typebox.Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "custom" }] }),
		});`,
	);
	let inlineStarts = 0;
	await using testSession = await createTestSession(cwd, {
		disableExtensionDiscovery: false,
		extensions: [pi => pi.on("session_start", () => void inlineStarts++)],
	});
	const { session, runner, modelRegistry, sessionManager, eventBus, errors } = testSession;
	expect(session.getAllToolNames()).toContain("extension_v1");
	expect(sessionManager.getSessionName()).toBe("v1:cli");
	expect(modelRegistry.find("hot-reload-test", "probe")?.baseUrl).toBe("https://example.invalid/v1");

	await Bun.write(file, extensionSource("v2"));
	const reloads = await Promise.all([runner.reloadExtensions(), runner.reloadExtensions()]);
	for (const result of reloads) expect(result?.errors).toEqual([]);
	expect(sessionManager.getSessionName()).toBe("v2:cli");
	expect(modelRegistry.find("hot-reload-test", "probe")?.baseUrl).toBe("https://example.invalid/v2");
	expect(session.getAllToolNames()).not.toContain("extension_v1");
	expect(session.getEnabledToolNames()).not.toContain("extension_v1");
	expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining(["extension_v2", "late_tool", "custom_probe"]));
	expect(session.getToolByName("late_tool")?.label).toBe("v2");
	expect((await session.getToolByName("custom_probe")?.execute("probe", {}))?.content).toEqual([
		{ type: "text", text: "custom" },
	]);
	expect(inlineStarts).toBe(2);
	expect(runner.getRegisteredCommands().map(command => command.name)).toContain("autoresearch");
	eventBus.emit("reload-probe", null);
	expect(
		sessionManager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "reload-probe"),
	).toEqual([expect.objectContaining({ data: "v2" })]);
	// The old version's throwing shutdown handler is reported and stops nothing.
	expect(errors).toEqual([expect.objectContaining({ event: "session_shutdown" })]);
}, 30_000);

test("reload rebinds prepared inline sources without importing their synthetic paths", async () => {
	await using dir = await TempDir.create("@omp-inline-reload-");
	const sourceId = "<inline-0>";
	const starts: string[] = [];
	await using testSession = await createTestSession(dir.path(), {
		preloadedPreparedExtensions: [
			{
				path: sourceId,
				resolvedPath: sourceId,
				factory: pi => pi.on("session_start", () => void starts.push(sourceId)),
				error: null,
			},
		],
	});
	expect((await testSession.runner.reloadExtensions())?.errors).toEqual([]);
	expect(starts).toEqual([sourceId, sourceId]);
}, 30_000);

test("reload finds new sources in the current cwd and drops the old cwd's extensions", async () => {
	await using dir = await TempDir.create("@omp-cwd-reload-");
	vi.spyOn(os, "homedir").mockReturnValue(dir.path());
	const cwd = dir.join("before");
	const nextCwd = dir.join("after");
	await Bun.write(path.join(cwd, ".omp", "extensions", "before.ts"), extensionSource("before"));
	await fs.mkdir(nextCwd);
	await using testSession = await createTestSession(cwd, { disableExtensionDiscovery: false });
	const { session, sessionManager, runner } = testSession;
	expect(session.getAllToolNames()).toContain("extension_before");
	await sessionManager.moveTo(nextCwd);
	await session.refreshProjectScope();
	await Bun.write(path.join(nextCwd, ".omp", "extensions", "after.ts"), extensionSource("after"));
	expect((await runner.reloadExtensions())?.errors).toEqual([]);
	expect(session.getAllToolNames()).not.toContain("extension_before");
	expect(session.getAllToolNames()).toContain("extension_after");
	expect(sessionManager.getSessionName()).toBe("after:cli");
}, 30_000);

test("the slash command reports a broken extension and keeps its running version", async () => {
	await using dir = await TempDir.create("@omp-broken-reload-");
	const file = dir.join("broken-edit.ts");
	await Bun.write(file, extensionSource("good"));
	await using testSession = await createTestSession(dir.path(), { additionalExtensionPaths: [file] });
	const { session, runner, sessionManager, settings } = testSession;
	expect(session.getAllToolNames()).toContain("extension_good");
	// One does not parse; the other loads, then throws after registering a tool.
	for (const broken of [
		"export default function (",
		`export default pi => { pi.registerTool({ name: "half", label: "half", description: "half",
			parameters: pi.typebox.Type.Object({}), execute: async () => ({ content: [] }) }); throw new Error("no"); };`,
	]) {
		await Bun.write(file, broken);
		const output: string[] = [];
		const result = await executeAcpBuiltinSlashCommand("/reload", {
			session,
			sessionManager,
			settings,
			cwd: dir.path(),
			output: text => void output.push(text),
			refreshCommands: () => {},
			reloadPlugins: restart => session.reloadSources(restart),
		});
		expect(result).toMatchObject({ consumed: true, failed: true });
		expect(output.join("\n")).toContain("broken-edit.ts");
		expect(session.getEnabledToolNames()).toContain("extension_good");
		expect(session.getAllToolNames()).not.toContain("half");
		expect(sessionManager.getSessionName()).toStartWith("good:");
	}
	await Bun.write(file, extensionSource("recovered"));
	expect((await runner.reloadExtensions())?.errors).toEqual([]);
	expect(session.getAllToolNames()).toContain("extension_recovered");
}, 30_000);

test("a reload during a reply waits for the agent to yield and holds new prompts until it is done", async () => {
	await using dir = await TempDir.create("@omp-queued-reload-");
	const file = dir.join("queued.ts");
	await Bun.write(file, extensionSource("v1"));
	await using testSession = await createTestSession(dir.path(), { additionalExtensionPaths: [file] });
	const { session, modelRegistry } = testSession;
	vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
	const started = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	const offered: string[][] = [];
	const events: string[] = [];
	session.agent.streamFn = createMockModel({
		handler: async context => {
			offered.push((context.tools ?? []).map(tool => tool.name).filter(name => name.startsWith("extension_")));
			started.resolve();
			if (offered.length === 1) await reply.promise;
			events.push("reply");
			return { content: ["ok"] };
		},
	}).stream;

	const first = session.prompt("one");
	await started.promise;
	await Bun.write(file, extensionSource("v2"));
	const reload = (name: string) => async () => {
		events.push(name);
		const result = await session.reloadSources(true);
		events.push(`${name} done`);
		return result;
	};
	const queued = session.reloadAll(reload("first"), true);
	// A second request joins the one still waiting.
	const joined = session.reloadAll(reload("second"));
	reply.resolve();
	await first;
	const outcome = await queued;
	expect(outcome.errors).toEqual([]);
	expect(await joined).toBe(outcome);

	const swapping = Promise.withResolvers<void>();
	session.yieldQueue.register<string>("reload-probe", {
		build: entries => ({ role: "user", content: entries.join(), timestamp: Date.now() }),
	});
	const next = session.reloadAll(() => {
		// What a finished background job does: with no turn running it starts one.
		session.yieldQueue.enqueue("reload-probe", "job result");
		swapping.resolve();
		return reload("third")();
	});
	await swapping.promise;
	expect(session.reloadWouldWait).toBe(true);
	await session.prompt("two");
	await next;
	await session.waitForIdle();
	expect(events.slice(0, 6)).toEqual(["reply", "first", "first done", "third", "third done", "reply"]);
	expect(offered.slice(1).every(names => names.join() === "extension_v2")).toBe(true);
	expect(JSON.stringify(session.messages)).toContain("job result");
}, 30_000);

async function cacheReloadSession(dir: TempDir, responses: MockHandler[] = []) {
	const file = dir.join("cache-reload.ts");
	await Bun.write(file, extensionSource("v1"));
	let veto = false;
	let onCompact: (() => void) | undefined;
	const live = await createTestSession(
		dir.path(),
		{
			additionalExtensionPaths: [file],
			settings: Settings.isolated({
				"startup.quiet": true,
				"marketplace.autoUpdate": "off",
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 1,
				"compaction.thresholdTokens": 50_000,
				"compaction.midTurnEnabled": true,
				"compaction.autoContinue": false,
			}),
			extensions: [
				pi => {
					pi.on("session_before_compact", event =>
						veto ? { cancel: true } : { compaction: compactionResult(event.preparation) },
					);
					pi.on("session_compact", () => onCompact?.());
				},
			],
		},
		"tui",
	);
	const { session, modelRegistry } = live;
	vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
	const model = session.agent.requireModel();
	const mock = createMockModel({
		id: model.id,
		provider: model.provider,
		responses,
		handler: { content: ["answer"], usage: { input: 1000, cacheWrite: 100 } },
	});
	session.agent.streamFn = mock.stream;
	return {
		...live,
		edit: () => Bun.write(file, extensionSource("v2")),
		request: live.runner.getUIContext().requestReload!,
		remaining: live.runner.getUIContext().promptCacheRemainingMs!,
		veto: (value: boolean) => {
			veto = value;
		},
		onCompact: (handler: () => void) => {
			onCompact = handler;
		},
		heads: () =>
			mock.calls.map(({ context }) => ({
				prompt: context.systemPrompt,
				tools: context.tools?.filter(tool => tool.name.startsWith("extension_")).map(tool => tool.name),
			})),
	};
}

test("cache-aware reload replaces a cold idle extension without sending a prompt", async () => {
	await using dir = await TempDir.create("@omp-cold-reload-");
	await using live = await cacheReloadSession(dir);
	await live.edit();
	expect(live.remaining()).toBe(0);
	await live.request();
	expect(live.session.getEnabledToolNames()).toContain("extension_v2");
	expect(live.heads()).toEqual([]);
}, 30_000);

test("cache-aware reload rechecks a warm request when switching to a cold model", async () => {
	await using dir = await TempDir.create("@omp-model-reload-");
	await using live = await cacheReloadSession(dir);
	await live.session.prompt("one");
	await live.edit();
	const reload = live.request();
	await live.session.prompt("two");
	await live.session.waitForIdle();
	await nextTick();
	expect(live.heads()[1]).toEqual(live.heads()[0]);
	vi.spyOn(live.modelRegistry, "hasConfiguredAuth").mockReturnValue(true);
	await live.session.setModel(getBundledModel("openai", "gpt-4o"), "default", { persist: false });
	await reload;
	expect(live.session.getEnabledToolNames()).toContain("extension_v2");
}, 10_000);

test("cache-aware reload reports a failed import even when the hook does not await it", async () => {
	await using dir = await TempDir.create("@omp-broken-reload-");
	await using live = await cacheReloadSession(dir);
	await Bun.write(dir.join("cache-reload.ts"), `throw new Error("bad extension import")`);
	void live.request();
	await vi.waitFor(() => expect(live.errors.join("\n")).toContain("bad extension import"));
});

test("cache-aware reload waits for the active tool loop to finish", async () => {
	await using dir = await TempDir.create("@omp-active-reload-");
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	await using live = await cacheReloadSession(dir, [
		async () => {
			started.resolve();
			await release.promise;
			return toolCallResponse("extension_v1", {});
		},
		{ content: ["finished"] },
	]);
	const turn = live.session.prompt("use the extension");
	await started.promise;
	await live.edit();
	let reload: Promise<void>;
	try {
		reload = live.request();
	} finally {
		release.resolve();
		await turn;
	}
	await reload;
	expect(live.heads().map(head => head.tools)).toEqual([["extension_v1"], ["extension_v1"]]);
	expect(JSON.stringify(live.session.messages)).toContain("finished");
	expect(live.session.getEnabledToolNames()).toContain("extension_v2");
}, 30_000);

test("cache-aware reload preserves a warm head across a veto and applies once after manual compaction", async () => {
	await using dir = await TempDir.create("@omp-warm-reload-");
	await using live = await cacheReloadSession(dir);
	const { session } = live;
	await session.prompt("one");
	expect(live.remaining()).toBeGreaterThan(0);
	await live.edit();
	const reload = live.request();
	await session.prompt("two");
	live.veto(true);
	await expect(session.compact()).rejects.toBeInstanceOf(CompactionCancelledError);
	await session.prompt("three");
	const [original, warm, afterVeto] = live.heads();
	expect(original?.tools).toEqual(["extension_v1"]);
	expect(warm).toEqual(original);
	expect(afterVeto).toEqual(original);
	expect(session.getEnabledToolNames()).toContain("extension_v1");

	live.veto(false);
	await session.compact();
	await session.prompt("four");
	await session.prompt("five");
	await reload;
	const [, , , first, second] = live.heads();
	expect(first?.tools).toEqual(["extension_v2"]);
	expect(second).toEqual(first);
	expect(live.errors).toHaveLength(1);
}, 30_000);

test("cache-aware reload from session_compact reaches the first automatic continuation", async () => {
	await using dir = await TempDir.create("@omp-auto-reload-");
	await using live = await cacheReloadSession(dir, [
		{ content: ["answer"], usage: { input: 1000, cacheWrite: 100 } },
		{ ...toolCallResponse("extension_v1", {}), usage: { input: 90_000 } },
	]);
	await live.session.prompt("one");
	await live.edit();
	let reload: Promise<void> | undefined;
	live.onCompact(() => {
		reload = live.request();
	});
	await live.session.prompt("use the extension");
	expect(live.sessionManager.getLatestCompaction()?.summary).toBe("compacted");
	expect(live.heads().map(head => head.tools)).toEqual([["extension_v1"], ["extension_v1"], ["extension_v2"]]);
	await reload;
	await live.session.prompt("next");
	expect(live.heads()[3]).toEqual(live.heads()[2]);
}, 30_000);

test("reload picks up edited, added, broken and removed standalone tools, and later sessions share them", async () => {
	await using dir = await TempDir.create("@omp-tool-reload-");
	const cwd = dir.join("project");
	vi.spyOn(os, "homedir").mockReturnValue(dir.path());
	const file = (name: string) => path.join(cwd, ".omp", "tools", `${name}.ts`);
	const source = (name: string) => `import { text } from "../lib/text";
		export default api => ({ name: "${name}", description: text, parameters: api.typebox.Type.Object({}),
			execute: async () => ({ content: [] }) });`;
	const helper = path.join(cwd, ".omp", "lib", "text.ts");
	await Bun.write(helper, `export const text = "v1";`);
	await Bun.write(file("alpha"), source("alpha"));
	await using testSession = await createTestSession(cwd, { disableExtensionDiscovery: false });
	const { session, runner } = testSession;
	expect(session.getToolByName("alpha")?.description).toBe("v1");

	await Bun.write(helper, `export const text = "v2";`);
	await Bun.write(file("beta"), source("beta"));
	expect((await runner.reloadExtensions())?.errors).toEqual([]);
	expect(session.getToolByName("alpha")?.description).toBe("v2");
	expect(session.getEnabledToolNames()).toContain("beta");
	const shared = await loadCustomTools([{ path: file("alpha") }], cwd, []);
	expect(shared.tools.map(loaded => loaded.tool.description)).toEqual(["v2"]);

	await fs.rm(file("alpha"));
	await Bun.write(file("beta"), "export default (");
	await Bun.write(file("gamma"), "export default (");
	const failed = (await runner.reloadExtensions())?.errors.map(error => path.basename(error.path));
	expect(failed?.sort()).toEqual(["beta.ts", "gamma.ts"]);
	expect(session.getAllToolNames()).not.toContain("alpha");
	expect(session.getToolByName("beta")?.description).toBe("v2");
}, 30_000);

test("reload follows a symlinked extension to its new target even when file times match", async () => {
	await using dir = await TempDir.create("@omp-symlink-reload-");
	const cwd = dir.join("project");
	vi.spyOn(os, "homedir").mockReturnValue(dir.path());
	const link = path.join(cwd, ".omp", "extensions", "probe");
	await fs.mkdir(path.dirname(link), { recursive: true });
	// Nix gives every store file the same mtime.
	const store = async (version: string) => {
		const target = dir.join("store", version);
		await Bun.write(path.join(target, "index.ts"), extensionSource(version));
		await fs.utimes(path.join(target, "index.ts"), 1, 1);
		return target;
	};
	await fs.symlink(await store("v1"), link, "junction");
	await using testSession = await createTestSession(cwd, { disableExtensionDiscovery: false });
	const { session, runner } = testSession;
	expect(session.getAllToolNames()).toContain("extension_v1");

	await fs.unlink(link);
	await fs.symlink(await store("v2"), link, "junction");
	expect((await runner.reloadExtensions())?.errors).toEqual([]);

	expect(session.getAllToolNames()).toContain("extension_v2");
	expect(session.getAllToolNames()).not.toContain("extension_v1");
}, 30_000);

test("reload clears old timers and distinguishes reload from real shutdown", async () => {
	await using dir = await TempDir.create("@omp-timer-reload-");
	const ticks = vi.fn();
	const lifecycle: string[] = [];
	await using testSession = await createTestSession(dir.path(), {
		extensions: [
			pi => {
				pi.on("session_shutdown", event => void lifecycle.push(event.reason ?? "unset"));
				pi.on("session_start", (_event, ctx) => {
					if (vi.isFakeTimers()) ctx.setInterval(ticks, 1000);
				});
			},
		],
	});
	const { runner } = testSession;
	vi.useFakeTimers();
	await runner.emit({ type: "session_start" });
	vi.advanceTimersByTime(1000);
	expect(ticks).toHaveBeenCalledTimes(1);
	await runner.reloadExtensions();
	vi.advanceTimersByTime(1000);
	expect(ticks).toHaveBeenCalledTimes(2);
	vi.useRealTimers();
	await testSession.session.dispose();
	expect(lifecycle).toEqual(["reload", "shutdown"]);
}, 30_000);
