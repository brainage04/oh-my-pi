import { afterEach, beforeEach, expect, it } from "bun:test";
import { runRelayRpc } from "../extension/worker/relay-rpc";
import { preserveChrome } from "./helpers/Ubrowserrel1";

let restoreChrome: () => void;
let updates: Array<{ tabId: number; properties: Record<string, unknown> }>;
let contentSettingsCalls: string[];
let confirmed: boolean | undefined;
let mutedAfterNavigation: boolean;
let removed: number[];
let createdUrls: unknown[];
let pendingUrl: string | undefined;

beforeEach(() => {
	restoreChrome = preserveChrome();
	updates = [];
	contentSettingsCalls = [];
	confirmed = true;
	mutedAfterNavigation = true;
	removed = [];
	createdUrls = [];
	pendingUrl = undefined;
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
			create: async (properties: Record<string, unknown>) => {
				createdUrls.push(properties.url);
				return tab(nextTabId++, properties);
			},
			get: async (tabId: number) => tab(tabId),
			remove: async (tabId: number) => removed.push(tabId),
			update: async (tabId: number, properties: Record<string, unknown>) => {
				updates.push({ tabId, properties });
				const muted = properties.url ? mutedAfterNavigation : confirmed;
				return { ...tab(tabId, properties), pendingUrl, mutedInfo: { muted } };
			},
		},
		tabGroups: { TAB_GROUP_ID_NONE: -1 },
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
	const url = "https://example.com/";
	const muted = await runRelayRpc({ op: "createTab", url }, origin);
	expect(createdUrls).toEqual(["about:blank"]);
	expect(muted).toMatchObject({ tab: { tabId: 10 }, muted: true });
	expect(updates).toEqual([
		{ tabId: 10, properties: { muted: true } },
		{ tabId: 10, properties: { url } },
	]);

	updates = [];
	const audible = await runRelayRpc({ op: "createTab", url, audio: true }, origin);
	expect(audible).toMatchObject({ tab: { tabId: 11, url } });
	expect(audible).not.toHaveProperty("muted");
	expect(updates).toEqual([]);
	expect(contentSettingsCalls).toEqual([]);
});

it("preserves a blank staging marker without navigating the loading blank tab a second time", async () => {
	pendingUrl = "about:blank#agy-create-probe";
	const result = await runRelayRpc({ op: "createTab", url: pendingUrl, active: false }, { open: true });
	expect(result).toMatchObject({ tab: { url: pendingUrl }, muted: true });
	expect(createdUrls).toEqual([pendingUrl]);
	expect(updates).toEqual([{ tabId: 10, properties: { muted: true } }]);
});

it("closes the created tab if Chrome loses the mute during navigation", async () => {
	mutedAfterNavigation = false;
	await expect(runRelayRpc({ op: "createTab", url: "https://example.com/" }, { open: true })).rejects.toThrow(/mute/);
	expect(removed).toEqual([10]);
});

it("removes the staging tab without navigating if the caller disconnected", async () => {
	await expect(runRelayRpc({ op: "createTab", url: "https://example.com/" }, { open: false })).rejects.toThrow(
		/disconnected/,
	);
	expect(updates).toEqual([{ tabId: 10, properties: { muted: true } }]);
	expect(removed).toEqual([10]);
});

it.each([false, undefined])("closes the blank tab without navigating when Chrome reports muted=%s", async state => {
	confirmed = state;
	await expect(runRelayRpc({ op: "createTab", url: "https://example.com/" }, { open: true })).rejects.toThrow(/mute/);
	expect(createdUrls).toEqual(["about:blank"]);
	expect(updates).toEqual([{ tabId: 10, properties: { muted: true } }]);
	expect(removed).toEqual([10]);
});
