import { afterEach, beforeEach, expect, it } from "bun:test";
import { runRelayRpc } from "../extension/worker/relay-rpc";
import { preserveChrome } from "./helpers/Ubrowserrel1";

let restoreChrome: () => void;
let updates: Array<{ tabId: number; properties: Record<string, unknown> }>;
let contentSettingsCalls: string[];

beforeEach(() => {
	restoreChrome = preserveChrome();
	updates = [];
	contentSettingsCalls = [];
	let nextTabId = 10;
	const tab = (tabId: number, properties: Record<string, unknown> = {}) => ({
		id: tabId,
		windowId: 1,
		url: String(properties.url ?? ""),
		title: "",
		active: properties.active !== false,
		discarded: false,
		pinned: false,
		groupId: -1,
		status: "complete",
	});
	Reflect.set(globalThis, "chrome", {
		tabs: {
			create: async (properties: Record<string, unknown>) => tab(nextTabId++, properties),
			update: async (tabId: number, properties: Record<string, unknown>) => {
				updates.push({ tabId, properties });
				return tab(tabId, properties);
			},
		},
		contentSettings: {
			set: async (details: unknown) => {
				contentSettingsCalls.push(`set:${JSON.stringify(details)}`);
			},
			get: async (details: unknown) => {
				contentSettingsCalls.push(`get:${JSON.stringify(details)}`);
				return { value: "allow" };
			},
			clear: async (details: unknown) => {
				contentSettingsCalls.push(`clear:${JSON.stringify(details)}`);
			},
		},
	});
});
afterEach(() => restoreChrome());

it("mutes a created relay tab by tab id unless audio was requested, never through contentSettings", async () => {
	const origin = { open: true };
	const muted = (await runRelayRpc({ op: "createTab", url: "https://example.com/" }, origin)) as {
		tab: { tabId: number };
	};
	expect(updates).toEqual([{ tabId: muted.tab.tabId, properties: { muted: true } }]);

	updates = [];
	const audible = (await runRelayRpc({ op: "createTab", url: "https://example.com/", audio: true }, origin)) as {
		tab: { tabId: number };
	};
	expect(audible.tab.tabId).not.toBe(muted.tab.tabId);
	expect(updates).toEqual([]);
	expect(contentSettingsCalls).toEqual([]);
});
