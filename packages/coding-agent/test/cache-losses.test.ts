import { expect, it } from "bun:test";
import { SessionManager } from "../src/session/session-manager";
import { cacheLosses } from "../src/session/transcript/cache-losses";
import { createAssistantMessage } from "./helpers/agent-session-setup";

it("keeps implicit drops out of banners and distinguishes tool-result growth from lost reads", () => {
	const session = SessionManager.inMemory();
	const turn = (cacheRead: number, input: number, cacheWrite = 0) => {
		const reply = createAssistantMessage("private response");
		Object.assign(reply.usage, { cacheRead, input, cacheWrite, totalTokens: cacheRead + input + cacheWrite });
		return session.appendMessage(reply);
	};
	session.appendCustomEntry("system-prompt-digest", "a");
	session.appendCustomEntry("cache-context", "first:1:a");
	turn(50000, 10);
	turn(50000, 90000);
	session.appendCustomEntry("system-prompt-digest", "b");
	turn(0, 10, 50000);
	turn(50000, 10);
	session.appendCustomEntry("cache-context", "first:2:a");
	turn(0, 50000);
	turn(50000, 10);
	session.appendCustomEntry("cache-context", "second:2:a");
	turn(0, 50000);
	const id = turn(50000, 10);
	session.appendCompaction("private summary", undefined, id, 50000);
	turn(0, 50000);
	turn(50000, 10);
	turn(0, 50000);
	const losses = [...cacheLosses(session.getBranchView())];
	expect(losses.map(loss => [loss.changes, loss.marker])).toEqual([
		[["base-prompt"], true],
		[["tools"], false],
		[["process"], false],
		[["compaction"], false],
		[[], false],
	]);
	expect(JSON.stringify(losses)).not.toContain("private");
});

it("uses the last successful refresh and the provider's declared roster and effort", () => {
	const session = SessionManager.inMemory();
	const before = createAssistantMessage("before");
	before.timestamp = 1000;
	before.usage.cacheRead = before.usage.totalTokens = 50000;
	before.requestControls = {
		messageIndex: 0,
		tools: { declared: ["read"], deferred: [], active: ["read"] },
		effort: { topLevel: "low", tail: "low" },
	};
	const parentId = session.appendMessage(before);
	session.appendModelUsage(
		{
			purpose: "cache-warm",
			api: before.api,
			provider: before.provider,
			model: before.model,
			usage: before.usage,
			stopReason: "stop",
			cacheRefresh: { sentAt: 9000, hit: true },
		},
		{ sessionId: session.getSessionId(), parentId },
	);
	const after = createAssistantMessage("after");
	after.timestamp = 10000;
	after.model = "another";
	after.usage.input = after.usage.totalTokens = 50000;
	after.requestControls = {
		messageIndex: 1,
		tools: { declared: ["read", "edit"], deferred: [], active: ["read"] },
		effort: { topLevel: "high", tail: "high" },
	};
	session.appendMessage(after);
	expect([...cacheLosses(session.getBranchView())]).toMatchObject([
		{ changes: ["model", "tools", "effort"], gapMs: 1000, warmedAt: 9000 },
	]);
});
