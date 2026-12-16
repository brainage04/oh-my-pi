import { afterEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import type { PuppeteerBrowserHandle } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import {
	getTabsMapForTest,
	releaseRelayTabsForOwner,
	getTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { WorkerTabSession } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";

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

describe("relay tabs at run end", () => {
	it("closes an owned non-persist tab, detaches a borrowed tab without closing it, and leaves persist and other-owner tabs", async () => {
		const closedTargets: string[] = [];
		const handle = {
			key: "relay:run-end-test",
			kind: { kind: "relay", cdpUrl: "http://127.0.0.1:1" },
			refCount: 1,
			browser: {
				connected: false,
				_connection: {
					send: async (method: string, params?: { targetId?: string }) => {
						if (method === "Target.closeTarget") closedTargets.push(params?.targetId ?? "");
						return { success: true };
					},
					createSession: async () => {
						throw new Error("unused");
					},
				},
			},
		} as unknown as PuppeteerBrowserHandle;

		const makeTab = (
			name: string,
			overrides: Partial<WorkerTabSession> & { targetId: string },
		): WorkerTabSession & { stub: StubWorker } => {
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
		};

		const owned = makeTab("relay-run-end-owned", { targetId: "PAGECODE.1" });
		const borrowed = makeTab("relay-run-end-borrowed", { targetId: "PAGECODE.2", ownsPage: false });
		const persisted = makeTab("relay-run-end-persist", { targetId: "PAGECODE.3", persist: true });
		const foreign = makeTab("relay-run-end-other", {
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
});
