import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createTaskTab, installTaskWindowCleanup } from "../extension/worker/task-window.ts";

const USER_WINDOW = 1;
const USER_TAB = 1;
type TestTab = { id: number; windowId: number; active?: boolean; url?: string };
type TestWindow = { id: number; focused?: boolean; type?: string; tabs?: TestTab[] };
type WindowOptions = { url: string; type: string; focused: boolean; state: string };
type TabOptions = { windowId?: number; url?: string; active?: boolean };
let tabs: Map<number, TestTab>;
let windows: Map<number, TestWindow>;
let storage: Record<string, unknown>;
let removed: ((id: number) => unknown)[];
let creates: WindowOptions[];
let nextId: number;
let previous: unknown;
async function closeTab(id: number) {
	const tab = tabs.get(id);
	tabs.delete(id);
	if (tab && ![...tabs.values()].some(other => other.windowId === tab.windowId)) windows.delete(tab.windowId);
	for (const listener of removed) await listener(id);
}
beforeEach(() => {
	previous = Reflect.get(globalThis, "chrome");
	tabs = new Map([[USER_TAB, { id: USER_TAB, windowId: USER_WINDOW, active: true, url: "https://user.example/" }]]);
	windows = new Map([[USER_WINDOW, { id: USER_WINDOW, focused: true, type: "normal" }]]);
	storage = {};
	removed = [];
	creates = [];
	nextId = USER_TAB + 1;
	Reflect.set(globalThis, "chrome", {
		runtime: { getURL: (path: string) => `chrome-extension://relay/${path}` },
		storage: { session: { get: async (key: string) => ({ [key]: storage[key] }), set: async (value: object) => Object.assign(storage, value) } },
		windows: {
			create: async (options: WindowOptions) => {
				creates.push(options);
				const id = nextId++;
				const tab = { id: nextId++, windowId: id, active: true, url: options.url };
				tabs.set(tab.id, tab);
				const window = { id, focused: options.focused, type: options.type, tabs: [tab] };
				windows.set(id, window);
				return window;
			},
			get: async (id: number) => {
				if (!windows.has(id)) throw new Error("No window");
				return { ...windows.get(id), tabs: [...tabs.values()].filter(tab => tab.windowId === id) };
			},
		},
		tabs: {
			create: async (options: TabOptions) => {
				const tab = { id: nextId++, windowId: options.windowId ?? USER_WINDOW, ...options };
				tabs.set(tab.id, tab);
				return tab;
			},
			remove: closeTab,
			onRemoved: { addListener: (listener: (id: number) => unknown) => removed.push(listener) },
		},
	});
	installTaskWindowCleanup();
});
afterEach(() => Reflect.set(globalThis, "chrome", previous));

test("creates an unfocused minimized extension popup and keeps task tabs unselected", async () => {
	const tab = await createTaskTab("https://task.example/");
	assert.equal(creates.length, 1);
	assert.deepEqual(creates[0], { url: "chrome-extension://relay/task-window.html", type: "popup", focused: false, state: "minimized" });
	assert.notEqual(tab.windowId, USER_WINDOW);
	assert.equal(tab.active, false);
	assert.equal(windows.get(USER_WINDOW).focused, true);
	assert.equal(tabs.get(USER_TAB).url, "https://user.example/");
});

test("reuses the window and closes it only after its last task tab", async () => {
	const first = await createTaskTab("https://first.example/");
	const second = await createTaskTab("https://second.example/");
	assert.equal(first.windowId, second.windowId);
	assert.equal(creates.length, 1);
	await closeTab(first.id!);
	assert.equal(windows.has(first.windowId), true);
	await closeTab(second.id!);
	assert.equal(windows.has(first.windowId), false);
	assert.equal(windows.has(USER_WINDOW), true);
	assert.equal(tabs.has(USER_TAB), true);
});

test("leaves a user tab in the task window untouched when the task ends", async () => {
	const task = await createTaskTab("https://task.example/");
	const user = { id: nextId++, windowId: task.windowId, url: "https://user-in-task.example/", active: true };
	tabs.set(user.id, user);
	await closeTab(task.id!);
	assert.deepEqual(tabs.get(user.id), user);
	assert.equal(windows.has(user.windowId), true);
	assert.equal([...tabs.values()].filter(tab => tab.windowId === user.windowId).length, 1);
});

test("serializes concurrent opens into one dedicated window", async () => {
	const opened = await Promise.all([createTaskTab("https://one.example/"), createTaskTab("https://two.example/")]);
	assert.equal(creates.length, 1);
	assert.equal(opened[0].windowId, opened[1].windowId);
});
