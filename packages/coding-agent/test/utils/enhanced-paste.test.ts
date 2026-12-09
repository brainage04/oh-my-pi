import { describe, expect, it } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { EnhancedPasteController } from "@oh-my-pi/pi-coding-agent/utils/enhanced-paste";

const OSC = "\x1b]5522;";
const BEL = "\x07";
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const packet = (metadata: string, payload?: string) =>
	`${OSC}${metadata}${payload === undefined ? "" : `;${payload}`}\x1b\\`;
const DOT = b64(".");
const PASTE_EVENT = b64("Paste event");

/** A controller recording what it writes and pastes; unexpected native/HTML pastes are recorded too. */
function harness(
	options: { acceptsHtml?: boolean; nativeAvailable?: boolean; readTimeoutMs?: number; deliveryTimeoutMs?: number; htmlGate?: Promise<void> } = {},
) {
	const writes: string[] = [];
	const pasted: string[] = [];
	const images: Promise<ImageContent | null>[] = [];
	const controller = new EnhancedPasteController(
		{
		write: data => writes.push(data),
		pasteText: text => pasted.push(`text:${text}`),
		pasteImage: (image, mimeType) => {
			pasted.push(`image:${mimeType}`);
			images.push(image);
		},
		acceptsHtml: () => options.acceptsHtml ?? false,
		pasteHtml: html => {
			pasted.push(`html:${html}`);
			return options.htmlGate;
		},
		showStatus: message => pasted.push(`status:${message}`),
		pasteNative: () => {
			pasted.push("native");
			return options.nativeAvailable ?? false;
		},
		},
		{ readTimeoutMs: options.readTimeoutMs, deliveryTimeoutMs: options.deliveryTimeoutMs },
	);
	/** Feeds one OK → DATA… → DONE exchange; `head` extends the OK packet's metadata. */
	const exchange = (head: string, data: Array<[mime: string, payload?: string]>) => {
		const handled = [controller.handleInput(packet(`type=read:status=OK${head}`))];
		for (const [mime, payload] of data)
			handled.push(controller.handleInput(packet(`type=read:status=DATA:mime=${mime}`, payload)));
		handled.push(controller.handleInput(packet("type=read:status=DONE")));
		return handled;
	};
	/** Feeds the reply to the read `id`, the way Tern tags it: OK, DATA… and DONE all carry the `id`. */
	const reply = (id: string, data: Array<[mime: string, payload?: string]>) => {
		controller.handleInput(packet(`type=read:status=OK:id=${id}`));
		for (const [mime, payload] of data)
			controller.handleInput(packet(`type=read:status=DATA:id=${id}:mime=${mime}`, payload));
		controller.handleInput(packet(`type=read:status=DONE:id=${id}`));
	};
	return { controller, writes, pasted, images, exchange, reply };
}

describe("EnhancedPasteController", () => {
	it("hands an image paste over as soon as it is chosen, its bytes once they are in", async () => {
		const { controller, writes, pasted, images, exchange } = harness();
		controller.enable();
		expect(writes).toEqual(["\x1b[?5522h"]);

		const imageMime = b64("image/png");
		const password = b64("secret123");
		exchange(`:pw=${password}`, [[b64("text/plain")], [imageMime]]);
		expect(writes.at(-1)).toBe(`${OSC}type=read:id=omp-1:pw=${password}:name=${PASTE_EVENT}:mime=${imageMime}${BEL}`);
		// Its chip can show while the data arrives.
		expect(pasted).toEqual(["image:image/png"]);

		exchange("", [
			[imageMime, b64("image-")],
			[imageMime, b64("bytes")],
		]);
		expect(await images[0]).toEqual({ type: "image", data: b64("image-bytes"), mimeType: "image/png" });
	});

	it("settles a handed-over image with none when its read fails", async () => {
		const { controller, pasted, images, exchange } = harness();
		exchange("", [[b64("image/png")]]);
		controller.handleInput(packet("type=read:status=EIO"));
		expect(await images[0]).toBeNull();
		expect(pasted).toEqual(["image:image/png", "status:Enhanced paste failed: EIO"]);
	});

	it("falls back to text/plain and carries primary-selection location into the read request", () => {
		const { controller, writes, pasted, exchange } = harness();
		const textMime = b64("text/plain");
		const password = b64("secret456");
		expect(controller.handleInput("plain text")).toBe(false);
		exchange(`:loc=primary:pw=${password}`, [[textMime]]);
		expect(writes).toEqual([`${OSC}type=read:id=omp-1:loc=primary:pw=${password}:name=${PASTE_EVENT}:mime=${textMime}${BEL}`]);

		exchange("", [
			[textMime, b64("hello ")],
			[textMime, b64("world")],
		]);
		expect(pasted).toEqual(["text:hello world"]);
	});

	it("falls back to the native clipboard reader when the listing has no supported MIME type", () => {
		// macOS screenshots copied straight to the clipboard list only `image/tiff` (#17696).
		const local = harness({ nativeAvailable: true });
		expect(local.exchange("", [[b64("image/tiff")]])).toEqual([true, true, true]);
		expect(local.pasted).toEqual(["native"]);
		expect(local.writes).toEqual([]);

		// Remote session: the native clipboard is not the user's, so report the unsupported listing.
		const remote = harness({ nativeAvailable: false });
		remote.exchange("", [[b64("text/html")]]);
		expect(remote.pasted).toEqual(["native", "status:Clipboard paste has no supported text or image data"]);
		expect(remote.writes).toEqual([]);
	});

	it("does not paste the regular clipboard for an unsupported primary-selection listing", () => {
		const { pasted, exchange } = harness({ nativeAvailable: true });
		exchange(":loc=primary", [[b64("image/tiff")]]);
		expect(pasted).toEqual(["status:Clipboard paste has no supported text or image data"]);
	});

	describe("a paste event while a read is in flight", () => {
		const textMime = b64("text/plain");
		const readFor = (id: string, password: string, mime = textMime) =>
			`${OSC}type=read:id=${id}:pw=${password}:name=${PASTE_EVENT}:mime=${mime}${BEL}`;
		const listText = (exchange: ReturnType<typeof harness>["exchange"], password: string) =>
			exchange(`:pw=${password}`, [[textMime]]);

		// Ctrl+V twice, key repeat or a slow link: the second listing arrives before the first read's reply.
		// The reply has no `pw`, and a terminal refuses a read without one with EPERM.
		it("waits its turn and is read after the first paste", () => {
			const { controller, writes, pasted, exchange, reply } = harness();
			controller.enable();

			listText(exchange, "pw1");
			listText(exchange, "pw2");
			reply("omp-1", [[textMime, b64("one")]]);
			expect(pasted).toEqual(["text:one"]);
			expect(writes.slice(1)).toEqual([readFor("omp-1", "pw1"), readFor("omp-2", "pw2")]);

			reply("omp-2", [[textMime, b64("two")]]);
			expect(pasted).toEqual(["text:one", "text:two"]);
			expect(writes).toHaveLength(3);
		});

		it("is told apart from the reply packets written around and inside its listing", () => {
			const { controller, writes, pasted, reply } = harness();
			listTextInline(controller, "pw1");
			controller.handleInput(packet(`type=read:status=OK:id=omp-1`));
			controller.handleInput(packet(`type=read:status=DATA:id=omp-1:mime=${textMime}`, b64("on")));
			controller.handleInput(packet(`type=read:status=OK:pw=pw2`));
			controller.handleInput(packet(`type=read:status=DATA:id=omp-1:mime=${textMime}`, b64("e")));
			controller.handleInput(packet(`type=read:status=DATA:mime=${textMime}`));
			controller.handleInput(packet(`type=read:status=DONE:id=omp-1`));
			expect(pasted).toEqual(["text:one"]);
			controller.handleInput(packet("type=read:status=DONE"));
			expect(writes.at(-1)).toBe(readFor("omp-2", "pw2"));
			reply("omp-2", [[textMime, b64("two")]]);
			expect(pasted).toEqual(["text:one", "text:two"]);

			function listTextInline(c: typeof controller, password: string) {
				c.handleInput(packet(`type=read:status=OK:pw=${password}`));
				c.handleInput(packet(`type=read:status=DATA:mime=${textMime}`));
				c.handleInput(packet("type=read:status=DONE"));
			}
		});

		it("is not lost when the read in flight fails", () => {
			const { controller, writes, pasted, exchange } = harness();
			listText(exchange, "pw1");
			listText(exchange, "pw2");
			controller.handleInput(packet("type=read:status=EPERM:id=omp-1"));
			expect(pasted).toEqual(["status:Enhanced paste failed: EPERM"]);
			expect(writes).toEqual([readFor("omp-1", "pw1"), readFor("omp-2", "pw2")]);
		});

		it("gives up on a read that never answers, then reads the next paste", async () => {
			const { writes, pasted, exchange, reply } = harness({ readTimeoutMs: 40 });
			listText(exchange, "pw1");
			listText(exchange, "pw2");
			while (pasted.length === 0) await Bun.sleep(2);
			expect(pasted).toEqual(["status:Clipboard paste timed out"]);
			expect(writes).toEqual([readFor("omp-1", "pw1"), readFor("omp-2", "pw2")]);

			// The late answer of the abandoned read is not mistaken for anything.
			reply("omp-1", [[textMime, b64("late")]]);
			expect(writes).toHaveLength(2);
			reply("omp-2", [[textMime, b64("two")]]);
			expect(pasted).toEqual(["status:Clipboard paste timed out", "text:two"]);
		});

		it("keeps waiting while reply packets keep coming, however long the whole read takes", async () => {
			const { controller, writes, pasted, exchange } = harness({ readTimeoutMs: 60 });
			listText(exchange, "pw1");
			controller.handleInput(packet("type=read:status=OK:id=omp-1"));
			for (const chunk of ["a", "b", "c", "d", "e"]) {
				await Bun.sleep(25);
				controller.handleInput(packet(`type=read:status=DATA:id=omp-1:mime=${textMime}`, b64(chunk)));
			}
			controller.handleInput(packet("type=read:status=DONE:id=omp-1"));
			expect(pasted).toEqual(["text:abcde"]);
			expect(writes).toHaveLength(1);
		});

		it("forgets a listing that never got its DONE once the read it waited behind is over", () => {
			const { controller, writes, pasted, exchange, reply } = harness();
			listText(exchange, "pw1");
			controller.handleInput(packet("type=read:status=OK:pw=pw2"));
			controller.handleInput(packet(`type=read:status=DATA:mime=${textMime}`));
			reply("omp-1", [[textMime, b64("one")]]);
			expect(pasted).toEqual(["text:one"]);

			listText(exchange, "pw3");
			expect(writes.at(-1)).toBe(readFor("omp-2", "pw3"));
			reply("omp-2", [[textMime, b64("three")]]);
			expect(pasted).toEqual(["text:one", "text:three"]);
			expect(writes).toHaveLength(2);
		});

		it("does not wait for ever on a handler that never finishes", async () => {
			const htmlGate = new Promise<void>(() => {});
			const { writes, pasted, exchange, reply } = harness({ acceptsHtml: true, htmlGate, deliveryTimeoutMs: 10 });
			const htmlMime = b64("text/html");
			exchange(":pw=pw1", [[htmlMime]]);
			reply("omp-1", [[htmlMime, b64("<b>x</b>")]]);
			listText(exchange, "pw2");
			expect(writes).toHaveLength(1);
			while (writes.length < 2) await Bun.sleep(2);
			expect(pasted).toEqual(["html:<b>x</b>", "status:Paste handler timed out"]);
			expect(writes.at(-1)).toBe(readFor("omp-2", "pw2"));
		});

		it("shows no timeout for a handler that was dropped by disable", async () => {
			const htmlGate = new Promise<void>(() => {});
			const { controller, pasted, exchange, reply } = harness({ acceptsHtml: true, htmlGate, deliveryTimeoutMs: 10 });
			const htmlMime = b64("text/html");
			exchange(":pw=pw1", [[htmlMime]]);
			reply("omp-1", [[htmlMime, b64("<b>x</b>")]]);
			controller.disable();
			await Bun.sleep(40);
			expect(pasted).toEqual(["html:<b>x</b>"]);
		});

		it("keeps its own timeout when the delivery before it was dropped by disable", async () => {
			const htmlGate = new Promise<void>(() => {});
			const { controller, writes, pasted, exchange, reply } = harness({
				acceptsHtml: true,
				htmlGate,
				deliveryTimeoutMs: 20,
			});
			const htmlMime = b64("text/html");
			exchange(":pw=pw1", [[htmlMime]]);
			reply("omp-1", [[htmlMime, b64("one")]]);
			controller.disable();
			exchange(":pw=pw2", [[htmlMime]]);
			reply("omp-2", [[htmlMime, b64("two")]]);
			exchange(":pw=pw3", [[textMime]]);
			expect(writes.filter(w => w.includes("type=read"))).toHaveLength(2);
			while (writes.filter(w => w.includes("type=read")).length < 3) await Bun.sleep(2);
			expect(pasted).toEqual(["html:one", "html:two", "status:Paste handler timed out"]);
		});

		it("leaves no timer running when the handler itself calls disable", () => {
			const armed = new Set<unknown>();
			const realSet = globalThis.setTimeout;
			const realClear = globalThis.clearTimeout;
			globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
				const timer = realSet(...args);
				armed.add(timer);
				return timer;
			}) as typeof setTimeout;
			globalThis.clearTimeout = ((timer?: Parameters<typeof clearTimeout>[0]) => {
				armed.delete(timer);
				return realClear(timer);
			}) as typeof clearTimeout;
			try {
				let controller!: EnhancedPasteController;
				controller = new EnhancedPasteController({
					write: () => {},
					pasteText: () => {},
					pasteImage: () => {},
					acceptsHtml: () => true,
					pasteHtml: () => {
						controller.disable();
						return new Promise<void>(() => {});
					},
					showStatus: () => {},
					pasteNative: () => false,
				});
				const htmlMime = b64("text/html");
				controller.handleInput(packet("type=read:status=OK:pw=pw1"));
				controller.handleInput(packet(`type=read:status=DATA:mime=${htmlMime}`));
				controller.handleInput(packet("type=read:status=DONE"));
				controller.handleInput(packet("type=read:status=OK:id=omp-1"));
				controller.handleInput(packet(`type=read:status=DATA:id=omp-1:mime=${htmlMime}`, b64("x")));
				controller.handleInput(packet("type=read:status=DONE:id=omp-1"));
				expect(armed.size).toBe(0);
			} finally {
				globalThis.setTimeout = realSet;
				globalThis.clearTimeout = realClear;
			}
		});

		it("shows no failure for a stray error while nothing is being read", () => {
			const { controller, pasted } = harness();
			controller.handleInput(packet("type=read:status=EPERM"));
			expect(pasted).toEqual([]);
		});

		it("drops the oldest waiting paste once too many wait", () => {
			const { writes, pasted, exchange, reply } = harness();
			listText(exchange, "pw0");
			for (const n of [1, 2, 3, 4, 5]) listText(exchange, `pw${n}`);
			expect(pasted).toEqual(["status:Too many pastes waiting: dropped the oldest"]);

			reply("omp-1", [[textMime, b64("a")]]);
			expect(writes.at(-1)).toBe(readFor("omp-2", "pw2"));
		});

		it("skips a waiting paste with nothing to read and carries on with the next", () => {
			const { writes, pasted, exchange, reply } = harness();
			listText(exchange, "pw1");
			exchange(`:pw=pw2`, [[b64("image/tiff")]]);
			listText(exchange, "pw3");
			reply("omp-1", [[textMime, b64("one")]]);
			expect(pasted).toEqual(["text:one", "native", "status:Clipboard paste has no supported text or image data"]);
			expect(writes.at(-1)).toBe(readFor("omp-2", "pw3"));
		});

		it("stays behind a paste whose handler is still working", async () => {
			let release!: () => void;
			const htmlGate = new Promise<void>(resolve => {
				release = resolve;
			});
			const { writes, pasted, exchange, reply } = harness({ acceptsHtml: true, htmlGate });
			const htmlMime = b64("text/html");
			exchange(":pw=pw1", [[htmlMime]]);
			reply("omp-1", [[htmlMime, b64("<b>x</b>")]]);
			expect(pasted).toEqual(["html:<b>x</b>"]);

			listText(exchange, "pw2");
			listText(exchange, "pw3");
			expect(writes).toEqual([readFor("omp-1", "pw1", htmlMime)]);

			release();
			await Bun.sleep(0);
			expect(writes).toEqual([readFor("omp-1", "pw1", htmlMime), readFor("omp-2", "pw2")]);
			reply("omp-2", [[textMime, b64("two")]]);
			expect(writes.at(-1)).toBe(readFor("omp-3", "pw3"));
		});

		it("is dropped, with the paste in flight, by disable", () => {
			const { controller, writes, pasted, exchange, reply } = harness();
			listText(exchange, "pw1");
			listText(exchange, "pw2");
			controller.disable();
			reply("omp-1", [[textMime, b64("one")]]);
			expect(pasted).toEqual([]);
			expect(writes.filter(w => w.includes("type=read"))).toEqual([readFor("omp-1", "pw1")]);
		});
	});

	// Kitty bundles the MIME types into one DATA packet whose `mime` is a literal `.` and whose
	// payload is a whitespace-separated list.
	it("decodes Kitty's dot-listing DATA payload to discover plain-text and request it", () => {
		const { controller, writes, pasted, exchange } = harness();
		const textMime = b64("text/plain");
		const password = b64("secret-token-123");
		controller.handleInput(packet(`type=read:status=OK:pw=${password}`));
		controller.handleInput(packet(`type=read:status=DATA:mime=${DOT}:pw=${password}`, b64("text/plain\n")));
		controller.handleInput(packet(`type=read:status=DONE:pw=${password}`));
		expect(writes.at(-1)).toBe(`${OSC}type=read:id=omp-1:pw=${password}:name=${PASTE_EVENT};${textMime}${BEL}`);

		exchange("", [
			[textMime, b64("hello")],
			[textMime, b64(" world")],
		]);
		expect(pasted).toEqual(["text:hello world"]);
	});

	it.each([
		["images first", "text/plain image/png text/html\n", false, "image/png"],
		["HTML over plain text where styled text goes", "text/plain text/html", true, "text/html"],
		["plain text over HTML elsewhere", "text/plain text/html", false, "text/plain"],
	])("reads %s from a dot listing", (_name, listing, acceptsHtml, mime) => {
		const { writes, pasted, exchange } = harness({ acceptsHtml });
		exchange("", [[DOT, b64(listing)]]);
		expect(writes.at(-1)).toBe(`${OSC}type=read:id=omp-1;${b64(mime)}${BEL}`);
		if (mime === "image/png") return;

		const body = acceptsHtml ? "<b>hi</b>" : "hi";
		exchange("", [[b64(mime), b64(body)]]);
		expect(pasted).toEqual([acceptsHtml ? "html:<b>hi</b>" : "text:hi"]);
	});
});
