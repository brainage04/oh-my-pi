import type { ImageContent } from "@oh-my-pi/pi-ai";
import { OMP_RICHTEXT_MIME } from "../atoms/clipboard";

const OSC5522_PREFIX = "\x1b]5522;";
const OSC_TERMINATOR_ST = "\x1b\\";
const OSC_TERMINATOR_BEL = "\x07";
const PASTE_EVENT_NAME_BASE64 = Buffer.from("Paste event", "utf8").toString("base64");

/** A read that stays silent this long is abandoned, so the paste after it can go on. Every reply packet restarts it. */
export const PASTE_READ_TIMEOUT_MS = 10_000;
/** A handler still working this long after its paste was read no longer holds back the pastes waiting. */
export const PASTE_DELIVERY_TIMEOUT_MS = 30_000;
/** Paste events kept waiting behind a read; one more drops the oldest. */
export const MAX_QUEUED_PASTES = 4;

const IMAGE_MIME_PRIORITY = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
const TEXT_MIME_TYPE = "text/plain";
const HTML_MIME_TYPE = "text/html";
/** Kitty's "give me the list of available MIME types" sentinel — see `TARGETS_MIME` in `kitty/clipboard.py`. */
const MIME_LISTING_TARGET = ".";

type PasteReadKind = "image" | "text" | "html" | "richText";

export interface Osc5522Packet {
	metadata: Map<string, string>;
	payload: string;
}

interface PasteListingState {
	phase: "listing";
	mimes: string[];
	kittyDotPayload?: true;
	pw?: string;
	loc?: string;
}

interface PasteReadState {
	phase: "reading";
	/** Sent as `id` on the read: a terminal that echoes it tags every reply packet with it. */
	id: string;
	kind: PasteReadKind;
	mimeType: string;
	chunks: string[];
	/** An image read's bytes, handed over (`pasteImage`) before they arrive: settled at DONE. */
	image?: PromiseWithResolvers<ImageContent | null>;
}

/** The paste has been read and is being handed over; a handler may take a while. */
interface PasteDeliveringState {
	phase: "delivering";
	/** The wait for the handler: its timeout, and what ends the wait early. Both belong to this delivery alone. */
	timer?: ReturnType<typeof setTimeout>;
	release?: () => void;
}

type PasteState = PasteListingState | PasteReadState | PasteDeliveringState;

export interface EnhancedPasteHandlers {
	write(data: string): void;
	pasteText(text: string): void;
	/**
	 * An image paste of `mimeType`, as soon as it is chosen: `image` settles once its bytes are in
	 * (`null` when none came), so its chip can show while they arrive.
	 */
	pasteImage(image: Promise<ImageContent | null>, mimeType: string): void | Promise<void>;
	/** Whether the paste lands where styled text goes (the composer): HTML on the clipboard is then read. */
	acceptsHtml(): boolean;
	/** A rich paste: the clipboard's HTML, styled text with its images (see `html-paste.ts`). */
	pasteHtml(html: string): void | Promise<void>;
	/** Structured clipboard fallback when HTML is not available. */
	pasteRichText?(json: string): void | Promise<void>;
	acceptsRichText?(): boolean;
	showStatus(message: string): void;
	/**
	 * Paste from the system clipboard when the terminal's regular clipboard listing offers no
	 * supported MIME type (e.g. macOS TIFF-only screenshots). Returns false
	 * when the system clipboard is unreachable (remote session), so the unsupported status shows.
	 */
	pasteNative(): boolean;
}

export function isOsc5522Packet(data: string): boolean {
	return data.startsWith(OSC5522_PREFIX) && (data.endsWith(OSC_TERMINATOR_ST) || data.endsWith(OSC_TERMINATOR_BEL));
}

function decodeBase64Utf8(value: string): string | undefined {
	try {
		return Buffer.from(value, "base64").toString("utf8");
	} catch {
		return undefined;
	}
}

function parseMetadata(raw: string): Map<string, string> {
	const metadata = new Map<string, string>();
	for (const part of raw.split(":")) {
		const eq = part.indexOf("=");
		if (eq <= 0) continue;
		metadata.set(part.slice(0, eq), part.slice(eq + 1));
	}
	return metadata;
}

export function parseOsc5522Packet(data: string): Osc5522Packet | undefined {
	if (!isOsc5522Packet(data)) return undefined;
	const bodyEnd = data.endsWith(OSC_TERMINATOR_BEL) ? data.length - 1 : data.length - OSC_TERMINATOR_ST.length;
	const body = data.slice(OSC5522_PREFIX.length, bodyEnd);
	const separator = body.indexOf(";");
	const metadataRaw = separator === -1 ? body : body.slice(0, separator);
	const payload = separator === -1 ? "" : body.slice(separator + 1);
	return { metadata: parseMetadata(metadataRaw), payload };
}

/** Preserve a structured document before considering any standalone bitmap it also offers. */
function choosePasteMime(
	mimes: readonly string[],
	html: boolean,
	richText: boolean,
): { kind: PasteReadKind; mimeType: string } | undefined {
	if (richText && mimes.includes(OMP_RICHTEXT_MIME)) {
		return html && mimes.includes(HTML_MIME_TYPE)
			? { kind: "html", mimeType: HTML_MIME_TYPE }
			: { kind: "richText", mimeType: OMP_RICHTEXT_MIME };
	}
	for (const mimeType of IMAGE_MIME_PRIORITY) {
		if (mimes.includes(mimeType)) return { kind: "image", mimeType };
	}
	if (html && mimes.includes(HTML_MIME_TYPE)) return { kind: "html", mimeType: HTML_MIME_TYPE };
	return mimes.includes(TEXT_MIME_TYPE) ? { kind: "text", mimeType: TEXT_MIME_TYPE } : undefined;
}

export interface EnhancedPasteOptions {
	/** Silence that ends a read or an open listing (default `PASTE_READ_TIMEOUT_MS`). */
	readTimeoutMs?: number;
	/** Handler time that ends a delivery (default `PASTE_DELIVERY_TIMEOUT_MS`). */
	deliveryTimeoutMs?: number;
}

/**
 * Reads pastes from a terminal speaking OSC 5522. A paste event (OK, DATA..., DONE) lists the types on
 * offer, and a read answers with the data. One read is in flight at a time and later events wait.
 *
 * The read carries an `id`. Tern echoes it on every packet of the reply, OK, DATA, DONE and errors alike
 * (checked against Tern 0.9.42), and a paste event never has one. So:
 * - a packet with an `id` is the reply to the read with that `id`, and with any other `id` it is the late
 *   reply to a read already given up, which is ignored;
 * - a packet without an `id` belongs to the paste event being listed. A terminal that does not echo the
 *   `id` still works one paste at a time: its reply's OK has no `pw`, which a paste event's OK has.
 *   A second event arriving during such a read stays as ambiguous as before, and the read timeout ends it.
 * Each listing is written in one piece, so only one is open at a time.
 */
export class EnhancedPasteController {
	#state: PasteState | undefined;
	/** A paste event listing while the controller is busy with another paste. */
	#incoming: PasteListingState | undefined;
	#queued: PasteListingState[] = [];
	#nextReadId = 1;
	#readTimer: ReturnType<typeof setTimeout> | undefined;
	#incomingTimer: ReturnType<typeof setTimeout> | undefined;
	#handlers: EnhancedPasteHandlers;
	#readTimeoutMs: number;
	#deliveryTimeoutMs: number;

	constructor(handlers: EnhancedPasteHandlers, options: EnhancedPasteOptions = {}) {
		this.#handlers = handlers;
		this.#readTimeoutMs = options.readTimeoutMs ?? PASTE_READ_TIMEOUT_MS;
		this.#deliveryTimeoutMs = options.deliveryTimeoutMs ?? PASTE_DELIVERY_TIMEOUT_MS;
	}

	enable(): void {
		this.#handlers.write("\x1b[?5522h");
	}

	disable(): void {
		this.#handlers.write("\x1b[?5522l");
		this.#abandon();
	}

	/** Drop the paste in progress and every paste waiting; an image already handed over gets none. */
	#abandon(): void {
		this.#endRead();
		if (this.#state?.phase === "delivering") {
			clearTimeout(this.#state.timer);
			this.#state.release?.();
		}
		this.#state = undefined;
		this.#dropIncoming();
		this.#queued.length = 0;
	}

	/** Forget a listing that never got its DONE. */
	#dropIncoming(): void {
		clearTimeout(this.#incomingTimer);
		this.#incomingTimer = undefined;
		this.#incoming = undefined;
	}

	#startIncoming(listing: PasteListingState): void {
		this.#incoming = listing;
		this.#restartIncomingTimer(listing);
	}

	#restartIncomingTimer(listing: PasteListingState): void {
		clearTimeout(this.#incomingTimer);
		this.#incomingTimer = setTimeout(() => {
			if (this.#incoming === listing) this.#dropIncoming();
		}, this.#readTimeoutMs);
		this.#incomingTimer.unref?.();
	}

	/** (Re)start the wait for the next reply packet of `reading`. */
	#restartReadTimer(reading: PasteReadState): void {
		clearTimeout(this.#readTimer);
		this.#readTimer = setTimeout(() => {
			if (this.#state === reading) this.#fail("Clipboard paste timed out");
		}, this.#readTimeoutMs);
		this.#readTimer.unref?.();
	}

	/** Stop waiting for the read in flight; an image already handed over gets none. */
	#endRead(): void {
		clearTimeout(this.#readTimer);
		this.#readTimer = undefined;
		if (this.#state?.phase === "reading") {
			this.#state.image?.resolve(null);
			this.#state = undefined;
		}
	}

	handleInput(data: string): boolean {
		const packet = parseOsc5522Packet(data);
		if (!packet) return false;
		void this.#handlePacket(packet);
		return true;
	}

	/** Where a DATA or DONE packet belongs: the read in flight, the listing being received, or nowhere. */
	#route(id: string | undefined): "reply" | "incoming" | "state" | undefined {
		if (id !== undefined) {
			return this.#state?.phase === "reading" && this.#state.id === id ? "reply" : undefined;
		}
		return this.#incoming ? "incoming" : "state";
	}

	async #handlePacket(packet: Osc5522Packet): Promise<void> {
		const type = packet.metadata.get("type");
		if (type !== "read") return;

		const status = packet.metadata.get("status");
		if (status === "OK") {
			this.#handleOk(packet);
			return;
		}
		if (status === "DATA") {
			this.#handleData(packet);
			return;
		}
		if (status === "DONE") {
			await this.#handleDone(packet);
			return;
		}
		if (status) this.#handleError(packet, status);
	}

	#handleOk(packet: Osc5522Packet): void {
		// An OK with an `id` opens the reply to a read (ours or one given up): nothing to start.
		const id = packet.metadata.get("id") || undefined;
		if (id !== undefined) {
			if (this.#state?.phase === "reading" && this.#state.id === id) this.#restartReadTimer(this.#state);
			return;
		}
		const loc = packet.metadata.get("loc");
		const pw = packet.metadata.get("pw") || undefined;
		const listing: PasteListingState = {
			phase: "listing",
			mimes: [],
			pw,
			loc: loc === "primary" ? loc : undefined,
		};
		if (this.#state?.phase === "reading" && !pw) {
			this.#restartReadTimer(this.#state);
			return;
		}
		if (this.#state?.phase === "reading" || this.#state?.phase === "delivering") {
			this.#startIncoming(listing);
			return;
		}
		// A listing still open while nothing is in flight never got its DONE.
		this.#dropIncoming();
		this.#state = listing;
	}

	#handleData(packet: Osc5522Packet): void {
		const target = this.#route(packet.metadata.get("id") || undefined);
		const state = target === "incoming" ? this.#incoming : target ? this.#state : undefined;
		if (!state || state.phase === "delivering") return;
		if (state.phase === "reading") this.#restartReadTimer(state);
		else if (target === "incoming") this.#restartIncomingTimer(state);
		const encodedMime = packet.metadata.get("mime");
		if (!encodedMime) return;
		const mimeType = decodeBase64Utf8(encodedMime);
		if (!mimeType) return;

		if (state.phase === "listing") {
			// Kitty (as of writing) implements the "list available MIME types"
			// response shape by sending a single DATA packet with `mime="."` and
			// the available types packed into the payload as a whitespace-
			// separated list (see `fulfill_read_request` in
			// kovidgoyal/kitty:kitty/clipboard.py). The 5522-mode ancillary
			// spec instead encodes each type as its own DATA packet with an
			// empty payload. Support both — fall through to the per-packet
			// form when the dot sentinel has no payload, or when the packet
			// already names a concrete MIME type.
			if (mimeType === MIME_LISTING_TARGET) {
				if (!packet.payload) return;
				const listing = decodeBase64Utf8(packet.payload);
				if (!listing) return;
				state.kittyDotPayload = true;
				for (const candidate of listing.split(/\s+/)) {
					if (candidate && candidate !== MIME_LISTING_TARGET) state.mimes.push(candidate);
				}
				return;
			}
			state.mimes.push(mimeType);
			return;
		}

		if (state.mimeType === mimeType && packet.payload) {
			state.chunks.push(packet.payload);
		}
	}

	async #handleDone(packet: Osc5522Packet): Promise<void> {
		const target = this.#route(packet.metadata.get("id") || undefined);
		if (target === "incoming") {
			const listing = this.#incoming;
			this.#dropIncoming();
			if (listing) this.#enqueue(listing);
			this.#readQueued();
			return;
		}
		const state = target ? this.#state : undefined;
		if (!state || state.phase === "delivering") return;
		if (state.phase === "listing") {
			this.#finishListing(state);
			return;
		}
		clearTimeout(this.#readTimer);
		this.#readTimer = undefined;
		const delivering: PasteDeliveringState = { phase: "delivering" };
		this.#state = delivering;
		try {
			// Awaited only when a handler is async, so the next waiting paste starts at once otherwise.
			const pending = this.#deliver(state);
			// A handler that called disable() has already dropped this delivery: nothing to wait for.
			if (pending && this.#state === delivering) await this.#settleWithin(pending, delivering);
		} finally {
			// A disable() while delivering has already dropped the state and the queue.
			if (this.#state === delivering) {
				this.#state = undefined;
				this.#readQueued();
			}
		}
	}

	/** Wait for a handler, but no longer than the delivery timeout: a handler that never settles must not hold the queue. */
	async #settleWithin(pending: Promise<void>, delivering: PasteDeliveringState): Promise<void> {
		const released = new Promise<void>(resolve => {
			delivering.release = resolve;
			delivering.timer = setTimeout(() => {
				if (this.#state === delivering) this.#handlers.showStatus("Paste handler timed out");
				resolve();
			}, this.#deliveryTimeoutMs);
			delivering.timer.unref?.();
		});
		try {
			await Promise.race([pending, released]);
		} finally {
			clearTimeout(delivering.timer);
		}
	}

	/** An error ends the read it answers and nothing else: the pastes waiting go on. */
	#handleError(packet: Osc5522Packet, status: string): void {
		const id = packet.metadata.get("id") || undefined;
		const phase = this.#state?.phase;
		if (id === undefined ? phase !== "reading" && phase !== "listing" : !(this.#state?.phase === "reading" && this.#state.id === id))
			return;
		this.#fail(`Enhanced paste failed: ${status}`);
	}

	#fail(message: string): void {
		this.#endRead();
		if (this.#state?.phase === "listing") this.#state = undefined;
		this.#handlers.showStatus(message);
		this.#readQueued();
	}

	#enqueue(listing: PasteListingState): void {
		if (this.#queued.length >= MAX_QUEUED_PASTES) {
			this.#queued.shift();
			this.#handlers.showStatus("Too many pastes waiting: dropped the oldest");
		}
		this.#queued.push(listing);
	}

	/** Start the next waiting paste once nothing is in flight. */
	#readQueued(): void {
		while (!this.#state) {
			const next = this.#queued.shift();
			if (!next) return;
			this.#finishListing(next);
		}
	}

	#deliver(state: PasteReadState): void | Promise<void> {
		const bytes = Buffer.concat(state.chunks.map(chunk => Buffer.from(chunk, "base64")));
		if (bytes.byteLength === 0) {
			state.image?.resolve(null);
			this.#handlers.showStatus("Clipboard paste was empty");
			return;
		}
		if (state.kind === "text") {
			this.#handlers.pasteText(bytes.toString("utf8"));
			return;
		}
		if (state.kind === "html") {
			return this.#handlers.pasteHtml(bytes.toString("utf8"));
		}
		if (state.kind === "richText") {
			return this.#handlers.pasteRichText?.(bytes.toString("utf8"));
		}
		state.image?.resolve({ type: "image", data: bytes.toString("base64"), mimeType: state.mimeType });
	}

	#finishListing(state: PasteListingState): void {
		const selected = choosePasteMime(
			state.mimes,
			this.#handlers.acceptsHtml(),
			this.#handlers.acceptsRichText?.() ?? false,
		);
		if (!selected) {
			this.#state = undefined;
			// Native readers use the regular clipboard, not the terminal's primary selection.
			if (state.loc === "primary" || !this.#handlers.pasteNative()) {
				this.#handlers.showStatus("Clipboard paste has no supported text or image data");
			}
			return;
		}

		const reading: PasteReadState = {
			phase: "reading",
			id: `omp-${this.#nextReadId++}`,
			kind: selected.kind,
			mimeType: selected.mimeType,
			chunks: [],
		};
		this.#state = reading;
		this.#restartReadTimer(reading);
		if (selected.kind === "image") {
			reading.image = Promise.withResolvers<ImageContent | null>();
			void this.#handlers.pasteImage(reading.image.promise, selected.mimeType);
		}

		const encodedMime = Buffer.from(selected.mimeType, "utf8").toString("base64");
		const metadata = ["type=read", `id=${reading.id}`];
		if (state.loc) metadata.push(`loc=${state.loc}`);
		if (state.pw) {
			metadata.push(`pw=${state.pw}`, `name=${PASTE_EVENT_NAME_BASE64}`);
		}
		if (state.kittyDotPayload) {
			this.#handlers.write(`${OSC5522_PREFIX}${metadata.join(":")};${encodedMime}${OSC_TERMINATOR_BEL}`);
			return;
		}
		metadata.push(`mime=${encodedMime}`);
		this.#handlers.write(`${OSC5522_PREFIX}${metadata.join(":")}${OSC_TERMINATOR_BEL}`);
	}
}
