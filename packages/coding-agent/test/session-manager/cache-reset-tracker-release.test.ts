import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

function seedTrackedSession(dir: string): { manager: SessionManager; ref: WeakRef<object> } {
	const manager = SessionManager.inMemory(dir);
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const first = {
		...makeAssistantMessage(),
		model: "claude-sonnet-4-5",
		timestamp: 2,
	};
	manager.appendMessage(first);
	manager.appendMessage({ role: "user", content: "second", timestamp: 3 });
	const second = {
		...makeAssistantMessage(),
		model: "claude-opus-4-5",
		timestamp: 4,
	};
	manager.appendMessage(second);
	const stored = manager.getEntries().at(-1);
	if (stored?.type !== "message") throw new Error("Expected message entry");
	expect(manager.getCacheMissReason(stored.message)).toBe("Model changed");
	return { manager, ref: new WeakRef(stored) };
}

function forceGc(): void {
	Bun.gc(true);
	Bun.gc(true);
}

describe("SessionManager #cacheResetTracker memory release", () => {
	it("releases tracked assistant messages on releaseRetainedEntries()", async () => {
		using tempDir = TempDir.createSync("@pi-cache-tracker-release-");
		const { manager, ref } = seedTrackedSession(tempDir.path());
		manager.releaseRetainedEntries();
		await Bun.sleep(0);
		forceGc();
		expect(ref.deref()).toBeUndefined();
		expect(manager.getEntries()).toHaveLength(0);
	});

	it("releases tracked assistant messages when replacing the session via newSession()", async () => {
		using tempDir = TempDir.createSync("@pi-cache-tracker-new-session-");
		const { manager, ref } = seedTrackedSession(tempDir.path());
		await manager.newSession();
		await Bun.sleep(0);
		forceGc();
		expect(ref.deref()).toBeUndefined();
		expect(manager.getEntries()).toHaveLength(0);
	});
});
