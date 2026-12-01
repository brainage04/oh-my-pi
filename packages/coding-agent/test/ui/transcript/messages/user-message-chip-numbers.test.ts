/**
 * Contract: a sent message draws every attachment chip whole. Chip `📷 #1` is the start of chip `📷 #10`, so
 * styling labels one after another painted and linked the front of chip 10 as chip 1 and left its `0` plain.
 */
import { expect, it } from "bun:test";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { bubbleMarkdown } from "../../../../src/ui/styles/messages/user";

/** An OSC 8 link: its target and the text it wraps. */
const LINK = /\x1b\]8;[^;]*;([^\x07\x1b]*)(?:\x07|\x1b\\)(.*?)\x1b\]8;;(?:\x07|\x1b\\)/g;

it("links chip 10 to its own file as one label, after chip 1", () => {
	const rows = bubbleMarkdown(PLAIN_THEME, "📷 #1 📷 #10", 40, {
		chips: [
			{ t: "📷 #1", color: "#ffb366", link: { path: "/shots/one.png" } },
			{ t: "📷 #10", color: "#7dcfff", link: { path: "/shots/ten.png" } },
		],
		hyperlinks: true,
	});

	const links = [...rows.join("\n").matchAll(LINK)].map(match => ({
		uri: match[1]!,
		text: stripEscapes(match[2]!),
	}));
	expect(links.map(link => link.text)).toEqual(["📷 #1", "📷 #10"]);
	expect(links[0]!.uri).toEndWith("/shots/one.png");
	expect(links[1]!.uri).toEndWith("/shots/ten.png");
});
