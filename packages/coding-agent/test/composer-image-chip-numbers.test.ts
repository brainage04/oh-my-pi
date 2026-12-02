/**
 * Contract: a draft with ten or more attached images keeps every chip whole. A chip is `<glyph> #N`, so
 * `📷 #1` is the start of `📷 #10`; the draft must still expand `📷 #10` to the marker of image 10 and
 * keep image 10 attached. Failure mode: `📷 #42` expands to `[Image #4, WxH]2`, which names image 4, and
 * submit drops every image the text no longer names.
 */
import { expect, it } from "bun:test";
import { chipLabel, type Atom, atomRanges, expandAtoms } from "../src/ui/composer/attachments";
import { Composer } from "../src/ui/composer/composer";
import { compactImageMarkers, formatVisionMarker } from "../src/modes/view-model/prompt/composer-attachments";

const IMAGE_COUNT = 42;
const DIMS = { width: 1568, height: 914 };

function image(n: number) {
	return { type: "image" as const, data: `bytes-${n}`, mimeType: "image/png" };
}

function pasteImages(composer: Composer, count: number): void {
	for (let n = 1; n <= count; n++) {
		composer.insertAtom(chipLabel("image", n), formatVisionMarker("image", n, DIMS), {
			kind: "image",
			image: image(n),
		});
	}
}

it("expands every one of 42 pasted image chips to its own marker, in order", () => {
	const composer = new Composer();
	pasteImages(composer, IMAGE_COUNT);

	const expected = Array.from({ length: IMAGE_COUNT }, (_, i) => `${formatVisionMarker("image", i + 1, DIMS)} `).join(
		"",
	);
	expect(composer.expandedText()).toBe(expected);
});

it("keeps all 42 pasted images attached when the submission is compacted against its text", () => {
	const composer = new Composer();
	pasteImages(composer, IMAGE_COUNT);

	expect(composer.pendingImages).toHaveLength(IMAGE_COUNT);
	expect(compactImageMarkers(composer.expandedText(), composer.pendingImages.length)).toBeNull();
});

it("lists exactly the chips the draft holds", () => {
	const composer = new Composer();
	pasteImages(composer, 12);
	expect(composer.chips().map(chip => chip.label)).toEqual(
		Array.from({ length: 12 }, (_, i) => chipLabel("image", i + 1)),
	);

	// Only `#10` is left in the text: chip #1 is not shown for the front of `#10`.
	composer.setText(chipLabel("image", 10));
	expect(composer.chips().map(chip => chip.n)).toEqual([10]);
});

it("matches the longest label at a position, for any chip kind", () => {
	const atoms: Atom[] = [
		{ label: chipLabel("paste", 1), kind: "paste", n: 1, expansion: "first" },
		{ label: chipLabel("paste", 10), kind: "paste", n: 10, expansion: "tenth" },
		{ label: chipLabel("video", 1), kind: "video", n: 1, expansion: "[Video #1]" },
		{ label: chipLabel("video", 11), kind: "video", n: 11, expansion: "[Video #11]" },
	];
	const text = `${chipLabel("paste", 10)} ${chipLabel("paste", 1)} ${chipLabel("video", 11)} ${chipLabel("video", 1)}`;

	expect(atomRanges(text, atoms).map(range => range.atom.n)).toEqual([10, 1, 11, 1]);
	expect(expandAtoms(text, atoms)).toBe("tenth first [Video #11] [Video #1]");
});

it("still deletes through two atoms whose labels overlap without one starting the other", () => {
	const composer = new Composer();
	composer.insertAtom("abc", "first");
	composer.insertAtom("bcd", "second");
	composer.setText("abcd");

	composer.replaceRange(0, 1, "");

	expect(composer.text()).toBe("");
});

it("keeps every other image when the first pending attachment fails", () => {
	const composer = new Composer();
	const first = composer.beginAttachment(chipLabel("image", 1), formatVisionMarker("image", 1, DIMS), "image");
	for (let n = 2; n <= IMAGE_COUNT; n++) {
		composer.insertAtom(chipLabel("image", n), formatVisionMarker("image", n, DIMS), {
			kind: "image",
			image: image(n),
		});
	}

	first.fail();

	const remaining = Array.from({ length: IMAGE_COUNT - 1 }, (_, i) => i + 2);
	expect(composer.chips().map(chip => chip.n)).toEqual(remaining);
	expect(composer.expandedText()).toBe(remaining.map(n => `${formatVisionMarker("image", n, DIMS)} `).join(""));
	expect(compactImageMarkers(composer.expandedText(), composer.pendingImages.length)?.keep).toEqual(
		remaining.map(n => n - 1),
	);
});
