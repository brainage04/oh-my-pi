import { afterAll, afterEach, beforeAll, expect, it } from "bun:test";
import { PROVIDER_PROMPT_CACHE_KEY_RETIRED_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { hostContext, joinRawGuest, runDeferred, startHost } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

beforeAll(installInMemoryRelay);
afterEach(runDeferred);
afterAll(uninstallInMemoryRelay);

it.each([
	["active inheritance", undefined, "parent-affinity"],
	["retirement in the host session", "host", undefined],
	["retirement in an ancestor session", "ancestor", "parent-affinity"],
] as const)("welcomes a guest with %s resolved on the host", async (_name, retiredSession, expectedKey) => {
	using dir = TempDir.createSync("omp-collab-cache-retirement-");
	const manager = SessionManager.inMemory(dir.path());
	await manager.newSession({ parentSession: "parent", providerPromptCacheKey: "parent-affinity" });
	if (retiredSession) {
		manager.appendCustomEntry(PROVIDER_PROMPT_CACHE_KEY_RETIRED_CUSTOM_TYPE, {
			sessionId: retiredSession === "host" ? manager.getSessionId() : "parent",
		});
	}
	const host = await startHost(hostContext({ sessionManager: manager }));
	const guest = await joinRawGuest(host.link);
	const welcome = await guest.expect("welcome");
	expect(welcome.header.providerPromptCacheKey).toBe(expectedKey);
	expect(welcome.entryCount).toBe(0);
	expect(manager.getHeader()?.providerPromptCacheKey).toBe("parent-affinity");
});
