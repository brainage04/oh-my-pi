import { expect, it } from "bun:test";
import { RemoteAgentSession, type RemoteAgentSessionInit } from "../src/thread/remote-agent-session";
import {
	readSessionFields,
	SESSION_STATE_READERS,
	type PeerStateField,
	type SessionMirrorState,
} from "../src/thread/session-mirror";
import { assistant } from "./helpers/t-coding-agen-1";
import { useSessionHarness } from "./helpers/agent-session-9";

const FOOTPRINT = 10_000;
const h = useSessionHarness();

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
