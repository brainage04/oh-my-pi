import { afterEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import type { PuppeteerBrowserHandle } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import {
	getTab,
	getTabsMapForTest,
	releaseRelayTabsForOwner,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { WorkerTabSession } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { createTestSession } from "../helpers/t-agent-session-7";

const OWNER = "relay-run-end-owner";
const OTHER_OWNER = "relay-run-end-other";

const tabs = getTabsMapForTest();

afterEach(() => {
	for (const name of tabs.keys()) {
		if (name.startsWith("relay-run-end-")) tabs.delete(name);
	}
});

interface StubWorker {
	worker: unknown;
	messages: Array<{ type?: string }>;
}

function stubWorker(): StubWorker {
	const listeners = new Set<(message: { type?: string }) => void>();
	const messages: Array<{ type?: string }> = [];
	return {
		messages,
		worker: {
			send(message: { type?: string }) {
				messages.push(message);
				if (message.type === "close") {
					queueMicrotask(() => {
						for (const listener of listeners) listener({ type: "closed" });
					});
				}
			},
			onMessage(listener: (message: { type?: string }) => void) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			onError: () => () => {},
			terminate: async () => {},
		},
	};
}

function relayHandle(
	send: (method: string, params?: { targetId?: string }) => Promise<unknown>,
): PuppeteerBrowserHandle {
	return {
		key: "relay:run-end-test",
		kind: { kind: "relay", cdpUrl: "http://127.0.0.1:1" },
		refCount: 1,
		browser: {
			connected: false,
			_connection: {
				send,
				createSession: async () => {
					throw new Error("unused");
				},
			},
		},
	} as unknown as PuppeteerBrowserHandle;
}

function stubRelayTab(
	name: string,
	handle: PuppeteerBrowserHandle,
	overrides: Record<string, unknown> & { targetId: string },
): WorkerTabSession & { stub: StubWorker } {
	const stub = stubWorker();
	const tab = {
		name,
		backend: "worker",
		browser: handle,
		kindTag: "relay",
		state: "alive",
		info: { url: "https://example.com/", title: "Example" },
		pending: new Map(),
		ownsPage: true,
		ownerSessionId: OWNER,
		persist: false,
		lastActivityAt: Date.now(),
		frozen: false,
		worker: stub.worker,
		uploadDir: path.join(os.tmpdir(), `omp-relay-run-end-${process.pid}-${name}`),
		...overrides,
		stub,
	} as unknown as WorkerTabSession & { stub: StubWorker };
	tabs.set(name, tab);
	return tab;
}

describe("relay tabs at run end", () => {
	it("closes an owned non-persist tab, detaches a borrowed tab without closing it, and leaves persist and other-owner tabs", async () => {
		const closedTargets: string[] = [];
		const handle = relayHandle(async (method, params) => {
			if (method === "Target.closeTarget") closedTargets.push(params?.targetId ?? "");
			return { success: true };
		});
		const owned = stubRelayTab("relay-run-end-owned", handle, { targetId: "PAGECODE.1" });
		const borrowed = stubRelayTab("relay-run-end-borrowed", handle, { targetId: "PAGECODE.2", ownsPage: false });
		const persisted = stubRelayTab("relay-run-end-persist", handle, { targetId: "PAGECODE.3", persist: true });
		const foreign = stubRelayTab("relay-run-end-other", handle, {
			targetId: "PAGECODE.4",
			ownerSessionId: OTHER_OWNER,
		});

		expect(await releaseRelayTabsForOwner(OWNER, { kill: false })).toBe(2);
		expect(closedTargets).toEqual([owned.targetId]);
		expect(getTab("relay-run-end-owned")).toBeUndefined();
		expect(getTab("relay-run-end-borrowed")).toBeUndefined();
		expect(borrowed.stub.messages.some(message => message.type === "close")).toBe(true);
		expect(getTab("relay-run-end-persist")).toBe(persisted);
		expect(persisted.stub.messages).toEqual([]);
		expect(persisted.state).toBe("alive");
		expect(getTab("relay-run-end-other")).toBe(foreign);
		expect(foreign.stub.messages).toEqual([]);
	});

	it("continues releasing remaining relay tabs after one close fails", async () => {
		const closedTargets: string[] = [];
		const handle = relayHandle(async (method, params) => {
			if (method === "Target.closeTarget") closedTargets.push(params?.targetId ?? "");
			return { success: true };
		});
		stubRelayTab(
			"relay-run-end-failing",
			relayHandle(async () => ({ success: true })),
			{
				targetId: "PAGECODE.FAIL",
				backend: "tern",
				ternTab: {
					product: "test",
					discardRuntime: () => {},
					close: async () => Promise.reject(new Error("close failed")),
				},
			},
		);
		stubRelayTab("relay-run-end-healthy", handle, { targetId: "PAGECODE.OK" });

		expect(await releaseRelayTabsForOwner(OWNER, { kill: false })).toBe(1);
		expect(closedTargets).toEqual(["PAGECODE.OK"]);
		expect(getTab("relay-run-end-failing")).toBeUndefined();
		expect(getTab("relay-run-end-healthy")).toBeUndefined();
	});

	it("closes relay tabs when a conversation transition abandons an active run", async () => {
		const { session } = createTestSession({
			config: { evalKernelOwnerId: OWNER },
			mock: { responses: [{ content: ["slow"], delayMs: 5_000 }] },
		});
		const closedTargets: string[] = [];
		const handle = relayHandle(async (method, params) => {
			if (method === "Target.closeTarget") closedTargets.push(params?.targetId ?? "");
			return { success: true };
		});
		stubRelayTab("relay-run-end-transition", handle, { targetId: "PAGECODE.TRANSITION" });
		const running = Promise.withResolvers<void>();
		const unsubscribe = session.subscribeRunState(state => {
			if (state === "running") running.resolve();
		});
		const prompt = session.prompt("hold this run open").catch(() => undefined);
		try {
			await running.promise;
			expect(await session.newSession()).toBe(true);
			await prompt;
			for (let attempt = 0; attempt < 50 && getTab("relay-run-end-transition"); attempt++) {
				const yielded = Promise.withResolvers<void>();
				setImmediate(yielded.resolve);
				await yielded.promise;
			}
			expect(closedTargets).toEqual(["PAGECODE.TRANSITION"]);
			expect(getTab("relay-run-end-transition")).toBeUndefined();
		} finally {
			unsubscribe();
			await session.dispose();
		}
	});
});
