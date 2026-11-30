import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { NATIVE_USER_AGENTS, PAGE_STALL_MS, readUrl } from "@oh-my-pi/pi-coding-agent/web/read";
import { loadPage } from "@oh-my-pi/pi-coding-agent/web/scrapers/types";
import { Reader } from "@oh-my-pi/pi-natives";

function makeSession(): ToolSession {
	const cwd = process.cwd();
	const artifactsDir = path.join(cwd, ".fetch-user-agent-retry-artifacts");
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getArtifactsDir: () => artifactsDir,
		getSessionSpawns: () => null,
		allocateOutputArtifact: async () => ({ id: "test", path: path.join(artifactsDir, `test.log`) }),
		settings: Settings.isolated({ "fetch.enabled": true }),
	};
}

const ARTICLE = `<html><head><title>Filing</title></head><body><main><h1>Quarterly report</h1>
<p>${"Revenue grew in the quarter while operating costs held steady across every segment. ".repeat(4)}</p>
</main></body></html>`;

describe("read URL refused for one user agent", () => {
	const servers: Bun.Server<undefined>[] = [];
	afterEach(() => {
		for (const server of servers) server.stop(true);
		servers.length = 0;
	});

	function serveRefusingCurl(refusal: () => Response): Bun.Server<undefined> {
		const server = Bun.serve({
			port: 0,
			fetch: request =>
				request.headers.get("user-agent")?.startsWith("curl/")
					? refusal()
					: new Response(ARTICLE, { headers: { "content-type": "text/html" } }),
		});
		servers.push(server);
		return server;
	}

	async function readText(server: Bun.Server<undefined>) {
		const result = await new ReadTool(makeSession()).execute("call", {
			path: `http://127.0.0.1:${server.port}/filing.htm`,
		});
		return { method: result.details?.method, text: result.content.find(block => block.type === "text")?.text };
	}

	it("reads the page from the next user agent when a bare 403 page names no bot check", async () => {
		const server = serveRefusingCurl(
			() =>
				new Response("<html><head><title>403 Forbidden</title></head><body><h1>403 Forbidden</h1></body></html>", {
					status: 403,
					headers: { "content-type": "text/html" },
				}),
		);

		const { method, text } = await readText(server);

		expect(method).not.toBe("failed");
		expect(text).toContain("Revenue grew in the quarter");
	});

	it("reads the page from the next user agent when curl receives a 200 challenge page", async () => {
		const server = serveRefusingCurl(
			() =>
				new Response('<html><body><form><input name="js_challenge" value="1"/></form></body></html>', {
					headers: { "content-type": "text/html" },
				}),
		);

		const { method, text } = await readText(server);

		expect(method).not.toBe("blocked");
		expect(text).toContain("Revenue grew in the quarter");
	});

	it("still tries the last user agent when the one after curl's challenge gets an error page", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				const agent = request.headers.get("user-agent") ?? "";
				if (agent.startsWith("curl/")) {
					return new Response('<html><body><input name="js_challenge"/></body></html>', {
						headers: { "content-type": "text/html" },
					});
				}
				if (agent.includes("TextBot")) return new Response("Not Found", { status: 404 });
				return new Response(ARTICLE, { headers: { "content-type": "text/html" } });
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/filing.htm`);

		expect(result.ok).toBe(true);
		expect(result.content).toContain("Revenue grew in the quarter");
	});

	const jsChallenge = () =>
		new Response('<html><body><input name="js_challenge"/></body></html>', {
			headers: { "content-type": "text/html" },
		});
	const cloudflareChallenge = () =>
		new Response("<html><head><title>Just a moment...</title></head></html>", {
			status: 403,
			headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
		});
	const refused = () => new Response("Forbidden", { status: 403 });
	const unreachable = () => Promise.withResolvers<Response>().promise;

	it.each([
		{
			wall: jsChallenge,
			later: "fail to connect",
			refuse: unreachable,
			stop: true,
			blockedBy: "JavaScript challenge",
			status: 200,
		},
		{
			wall: jsChallenge,
			later: "are refused",
			refuse: refused,
			stop: false,
			blockedBy: "JavaScript challenge",
			status: 200,
		},
		{
			wall: cloudflareChallenge,
			later: "are refused",
			refuse: refused,
			stop: false,
			blockedBy: "Cloudflare",
			status: 403,
		},
	])(
		"keeps curl's $blockedBy wall, never ok, when later user agents $later",
		async ({ wall, refuse, stop, blockedBy, status }) => {
			const server = Bun.serve({
				port: 0,
				fetch: request => {
					if (request.headers.get("user-agent")?.startsWith("curl/")) return wall();
					if (stop) server.stop(true);
					return refuse();
				},
			});
			servers.push(server);
			const url = `http://127.0.0.1:${server.port}/canonical`;

			const result = await loadPage(url);

			expect(result.blockedBy).toBe(blockedBy);
			expect(result.ok).toBe(false);
			expect(result.finalUrl).toBe(url);
			expect(result.status).toBe(status);
		},
	);

	it("reads the page from the next user agent before waiting out a 429's Retry-After", async () => {
		const server = serveRefusingCurl(
			() => new Response("Too Many Requests", { status: 429, headers: { "retry-after": "10" } }),
		);

		const started = performance.now();
		const { method, text } = await readText(server);

		expect(method).not.toBe("failed");
		expect(text).toContain("Revenue grew in the quarter");
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	it("sends a caller's own User-Agent once instead of repeating a refused request, whatever its spelling", async () => {
		const agents: (string | null)[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				agents.push(request.headers.get("user-agent"));
				return new Response("Access denied by bot detection", { status: 403 });
			},
		});
		servers.push(server);

		for (const name of ["User-Agent", "user-agent"]) {
			const result = await loadPage(`http://127.0.0.1:${server.port}/api`, { headers: { [name]: "omp/test" } });
			expect(result.ok).toBe(false);
			expect(result.status).toBe(403);
		}

		expect(agents).toEqual(["omp/test", "omp/test"]);
	});

	it("still retries a caller's own User-Agent after a transport error", async () => {
		const agents: (string | null)[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				agents.push(request.headers.get("user-agent"));
				// The first request never answers, so loadPage's own timeout ends it.
				if (agents.length === 1) return Promise.withResolvers<Response>().promise;
				return new Response("recovered", { headers: { "content-type": "text/plain" } });
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/api`, {
			headers: { "User-Agent": "omp/test" },
			timeout: 0.2,
		});

		expect(result.ok).toBe(true);
		expect(result.content).toBe("recovered");
		expect(agents).toEqual(["omp/test", "omp/test"]);
	});
});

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
