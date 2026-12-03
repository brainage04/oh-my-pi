import { expect, it } from "bun:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@oh-my-pi/pi-ai";
import { deobfuscateAssistantContent } from "../src/secrets/message-transform";
import { SecretObfuscator } from "../src/secrets/obfuscator";
import { RemoteAgentSession, type RemoteAgentSessionInit } from "../src/thread/remote-agent-session";
import {
	readSessionFields,
	SESSION_STATE_READERS,
	type PeerStateField,
	type SessionMirrorState,
} from "../src/thread/session-mirror";
import { assistant } from "./helpers/t-coding-agen-1";
import { assistantMessage, useSessionHarness, ZERO_USAGE } from "./helpers/agent-session-9";
import { getTestModel } from "./helpers/model-fixtures";

const FOOTPRINT = 10_000;
const h = useSessionHarness({ anthropic: "test-key", google: "test-key" });

it.each([false, true])(
	"preserves the journal reason for a cloned response without a provider ID, later reply: %s",
	laterReply => {
		const { session } = h.create();
		const manager = session.sessionManager;
		manager.appendCustomEntry("provider-request-cache-state", { systemPromptDigest: "before" });
		manager.appendMessage(
			assistant("warm", {
				timestamp: 1,
				usage: { ...assistant().usage, cacheRead: FOOTPRINT, totalTokens: FOOTPRINT },
			}),
		);
		manager.appendCustomEntry("provider-request-cache-state", { systemPromptDigest: "after" });
		const changed = assistant("changed", {
			timestamp: 2,
			responseId: undefined,
			usage: { ...assistant().usage, input: FOOTPRINT, totalTokens: FOOTPRINT },
		});
		manager.appendMessage(changed);
		if (laterReply)
			manager.appendMessage(
				assistant("later", {
					timestamp: 3,
					usage: { ...assistant().usage, input: FOOTPRINT, totalTokens: FOOTPRINT },
				}),
			);
		const snapshot = readSessionFields(session, Object.keys(SESSION_STATE_READERS) as PeerStateField[]) as Omit<
			SessionMirrorState,
			"ircQueuedFrom"
		>;
		const { sessionStats, effectiveExtensionRoots, ...state } = snapshot;
		const mirror = new RemoteAgentSession({
			key: "cache-reason-test",
			home: "w1",
			agentId: undefined,
			host: {} as NonNullable<RemoteAgentSessionInit["host"]>,
			state: { ...state, ircQueuedFrom: [], ownSessionStats: sessionStats, extensionRoots: effectiveExtensionRoots },
			messages: [],
		});
		mirror.applyEntries({ kind: "append", entries: JSON.parse(JSON.stringify(manager.getEntries())) });
		const forwarded = { type: "message_end", message: structuredClone(changed) } as const;
		mirror.applyEvent(forwarded, undefined);
		expect(mirror.sessionManager.getCacheMissReason(forwarded.message)).toBe("Base system prompt changed");
		expect(manager.getCacheMissReason(structuredClone(changed))).toBe("Base system prompt changed");
	},
);

it("keeps the persisted model-change reason for secret-restored completions without provider IDs", async () => {
	const before = getTestModel("anthropic");
	const after = getTestModel("google");
	const secret = "cache-marker-fixture-secret";
	const obfuscator = new SecretObfuscator([{ type: "plain", content: secret, friendlyName: "cache-fixture" }]);
	const placeholder = obfuscator.obfuscate(secret);
	const completions: AssistantMessage[] = [];
	let turn = 0;
	const { session } = h.create({
		model: before,
		streamFn: model => {
			const reply = assistantMessage(model, [{ type: "text", text: placeholder }], {
				usage: {
					...ZERO_USAGE,
					cacheRead: turn === 0 ? FOOTPRINT : 0,
					input: turn === 0 ? 0 : FOOTPRINT,
					totalTokens: FOOTPRINT,
				},
			});
			turn++;
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: reply });
			stream.end();
			return stream;
		},
	});
	session.setObfuscator(obfuscator);
	session.subscribe(event => {
		if (event.type === "message_end" && event.message.role === "assistant") completions.push(event.message);
	});
	await session.prompt("warm");
	await session.waitForIdle();
	await session.setModel(after);
	await session.prompt("changed model");
	await session.waitForIdle();
	const displayed = completions.at(-1)!;
	const manager = session.sessionManager;
	const persisted = manager
		.getEntries()
		.flatMap(entry => (entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []))
		.at(-1)!;
	expect(displayed.responseId).toBeUndefined();
	expect(persisted.content).toEqual([{ type: "text", text: placeholder }]);
	expect(displayed.content).toEqual([{ type: "text", text: secret }]);
	expect(manager.getCacheMissReason(persisted)).toBe("Model changed");
	expect(manager.getCacheMissReason(displayed)).toBe("Model changed");

	const snapshot = readSessionFields(session, Object.keys(SESSION_STATE_READERS) as PeerStateField[]) as Omit<
		SessionMirrorState,
		"ircQueuedFrom"
	>;
	const { sessionStats, effectiveExtensionRoots, ...state } = snapshot;
	const mirror = new RemoteAgentSession({
		key: "secret-cache-reason-test",
		home: "w1",
		agentId: undefined,
		host: {} as NonNullable<RemoteAgentSessionInit["host"]>,
		state: { ...state, ircQueuedFrom: [], ownSessionStats: sessionStats, extensionRoots: effectiveExtensionRoots },
		messages: [],
	});
	const entries = manager.getEntries().map(entry =>
		entry.type === "message" && entry.message.role === "assistant"
			? {
					...entry,
					message: {
						...entry.message,
						content: deobfuscateAssistantContent(obfuscator, entry.message.content),
					},
				}
			: entry,
	);
	mirror.applyEntries({ kind: "append", entries: JSON.parse(JSON.stringify(entries)) });
	const forwarded = { type: "message_end", message: structuredClone(displayed) } as const;
	mirror.applyEvent(forwarded, undefined);
	expect(mirror.sessionManager.getCacheMissReason(forwarded.message)).toBe("Model changed");
});
