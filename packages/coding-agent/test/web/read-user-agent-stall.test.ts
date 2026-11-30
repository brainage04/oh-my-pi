import { afterEach, describe, expect, it, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { NATIVE_USER_AGENTS, PAGE_STALL_MS, readUrl } from "@oh-my-pi/pi-coding-agent/web/read";
import { Reader } from "@oh-my-pi/pi-natives";

const ARTICLE = `<html><head><title>Filing</title></head><body><main><h1>Quarterly report</h1>
<p>${"Revenue grew in the quarter while operating costs held steady across every segment. ".repeat(4)}</p>
</main></body></html>`;

describe("read URL a server never answers for one user agent", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("tries the next user agent once the stall budget passes, long before the read's timeout", async () => {
		vi.useFakeTimers();
		const agents: (string | null)[] = [];
		const curlSent = Promise.withResolvers<void>();
		const fetchImpl: FetchImpl = (_input, init) => {
			const agent = new Headers(init?.headers).get("user-agent");
			agents.push(agent);
			if (!agent?.startsWith("curl/")) {
				return Promise.resolve(new Response(ARTICLE, { headers: { "content-type": "text/html" } }));
			}
			// Unanswered until the request's signal aborts, as www.minecraft.net treats curl.
			const unanswered = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => unanswered.reject(init.signal?.reason));
			curlSent.resolve();
			return unanswered.promise;
		};
		const pending = readUrl("https://silent.test/filing.htm", {
			raw: true,
			browser: false,
			fetch: fetchImpl,
			timeoutMs: 60_000,
		});
		await curlSent.promise;

		vi.advanceTimersByTime(PAGE_STALL_MS);
		const result = await pending;

		expect(result.kind).not.toBe("failed");
		expect(result.content).toContain("Revenue grew in the quarter");
		expect(agents).toEqual(NATIVE_USER_AGENTS.slice(0, 2));
	});

	it("waits past the stall budget for the ladder's last user agent", async () => {
		vi.useFakeTimers();
		const lastAgent = NATIVE_USER_AGENTS[NATIVE_USER_AGENTS.length - 1];
		const lastSent = Promise.withResolvers<RequestInit | undefined>();
		const answer = Promise.withResolvers<Response>();
		const fetchImpl: FetchImpl = (_input, init) => {
			if (new Headers(init?.headers).get("user-agent") !== lastAgent) {
				return Promise.resolve(new Response("Forbidden", { status: 403 }));
			}
			lastSent.resolve(init);
			return answer.promise;
		};
		const pending = readUrl("https://slow.test/filing.htm", {
			raw: true,
			browser: false,
			fetch: fetchImpl,
			timeoutMs: 60_000,
		});
		const init = await lastSent.promise;

		vi.advanceTimersByTime(PAGE_STALL_MS * 2);
		expect(init?.signal?.aborted).toBe(false);
		answer.resolve(new Response(ARTICLE, { headers: { "content-type": "text/html" } }));
		const result = await pending;

		expect(result.content).toContain("Revenue grew in the quarter");
	});

	it("knows the native reader's default user-agent ladder", async () => {
		const reader = new Reader({ raw: true, browser: false });
		const agents: (string | undefined)[] = [];
		let step = reader.open("https://ladder.test/page");
		while (step.kind === "fetch" && (step.purpose === "page" || step.purpose === "ua-retry")) {
			agents.push(step.headers?.find(({ name }) => name.toLowerCase() === "user-agent")?.value);
			step = await reader.resolve({ status: 0, url: step.url ?? "", headers: [], error: "unreachable" });
		}
		expect(agents).toEqual(NATIVE_USER_AGENTS);
	});
});
