import { expect, it } from "bun:test";
import { fileChangeCalls } from "../src/session/transcript/file-change-calls";

const changes = [
	{ tool: "write", args: { path: "/workspace/checkout/one.ts" }, inner: { bytes: 12 } },
	{ tool: "write", args: { path: "/workspace/checkout/two.ts" }, inner: { bytes: 24 } },
	{ tool: "edit", args: { path: "/workspace/checkout/three.ts" }, inner: { diff: "-before\n+after" } },
];

it("does not turn bash filesystem changes into extra transcript tool rows", () => {
	expect(fileChangeCalls("checkout", "bash", { changes })).toEqual([]);
});

it("keeps eval file changes as settled write and edit rows", () => {
	expect(fileChangeCalls("cell", "eval", { changes })).toEqual(
		changes.map((change, index) => ({
			id: `cell:change:${index}`,
			name: change.tool,
			args: change.args,
			result: { content: [], details: change.inner, isError: false },
		})),
	);
});
