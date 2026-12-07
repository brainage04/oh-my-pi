import { expect, it } from "bun:test";
import * as path from "node:path";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { fileChangeCalls } from "../src/session/transcript/file-change-calls";
import { writePresenter } from "../src/ui/tools/write";
import { ToolCall } from "../src/ui/transcript/tool-block";
import { plainToolRows } from "./ui/tools/screens";

const changes = [
	{ tool: "write", args: { path: "/workspace/checkout/one.ts" }, inner: { bytes: 12 } },
	{ tool: "write", args: { path: "/workspace/checkout/two.ts" }, inner: { bytes: 24 } },
	{ tool: "edit", args: { path: "/workspace/checkout/three.ts" }, inner: { diff: "-before\n+after" } },
] as const;

it("keeps individual bash rows for up to five changed files", () => {
	const fewChanges = [...changes, changes[0], changes[1]];
	expect(fileChangeCalls("small", "bash", { changes: fewChanges })).toEqual(
		fewChanges.map((change, index) => ({
			id: `small:change:${index}`,
			name: change.tool,
			args: change.args,
			result: { content: [], details: change.inner, isError: false },
		})),
	);
});

it("collapses a mixed bash burst into one row with separate write and edit counts", () => {
	const burst = [...changes, ...changes];
	expect(fileChangeCalls("checkout", "bash", { changes: burst })).toEqual([
		{
			id: "checkout:change:summary",
			name: "write",
			args: { path: "/workspace/checkout" },
			result: {
				content: [],
				details: { fileChangeSummary: { writes: 4, edits: 2 } },
				isError: false,
			},
		},
	]);
});

it("finds the common directory across nested sibling paths without confusing shared prefixes", () => {
	const burst = Array.from({ length: 6 }, (_, index) => ({
		tool: "write",
		args: { path: `/workspace/checkout${index % 2 ? "-other" : ""}/nested/file-${index}.ts` },
	}));
	expect(fileChangeCalls("checkout", "bash", { changes: burst })[0]?.args).toEqual({ path: "/workspace" });
});

it("does not collapse an eval burst", () => {
	const burst = [...changes, ...changes];
	expect(fileChangeCalls("cell", "eval", { changes: burst }).map(call => call.args.path)).toEqual(
		burst.map(change => change.args.path),
	);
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

it("renders the burst as one count-and-directory summary without a file body", () => {
	const call = fileChangeCalls("checkout", "bash", { changes: [...changes, ...changes] })[0];
	const view = writePresenter.result?.(
		{
			content: [],
			details: { fileChangeSummary: { writes: 1240, edits: 2 } },
		},
		{ expanded: false, isPartial: false, argsComplete: true, executionStarted: true },
		call?.args,
	);
	expect(view?.head).toEqual({
		title: "Wrote 1,240 files, edited 2 files in",
		target: "/workspace/checkout",
		targetKind: "path",
	});
	expect(view?.body).toBeUndefined();
});

it.each([
	[{ writes: 6, edits: 0 }, "Wrote 6 files in"],
	[{ writes: 0, edits: 6 }, "Edited 6 files in"],
	[{ writes: 1, edits: 5 }, "Wrote 1 file, edited 5 files in"],
	[{ writes: 5, edits: 1 }, "Wrote 5 files, edited 1 file in"],
] as const)("renders only the changed operation counts for %j", (fileChangeSummary, title) => {
	const view = writePresenter.result?.(
		{ content: [], details: { fileChangeSummary } },
		{ expanded: false, isPartial: false, argsComplete: true, executionStarted: true },
		{ path: "/workspace/checkout" },
	);
	expect(view?.head?.title).toBe(title);
});

it("paints one visible terminal summary with both counts and the directory", () => {
	const change = fileChangeCalls("checkout", "bash", { changes: [...changes, ...changes] })[0];
	if (!change) throw new Error("Expected a burst summary");
	const call = new ToolCall({ id: change.id, name: change.name, presenter: writePresenter, args: change.args });
	call.setExecutionStarted();
	call.updateResult(change.result, false);
	const rows = plainToolRows(call, staticEnvironment(loadThemeSync("dark")), 160).filter(row => row.trim());
	expect(rows).toHaveLength(1);
	expect(rows[0]).toContain("Wrote 4 files, edited 2 files in /workspace/checkout");
});

it("keeps individual Windows changes across drives below the burst threshold", () => {
	const driveChanges = [
		{ tool: "write", args: { path: "C:\\work\\one.ts" } },
		{ tool: "write", args: { path: "D:\\work\\two.ts" } },
	];
	expect(fileChangeCalls("small", "bash", { changes: driveChanges }, path.win32).map(call => call.args.path)).toEqual(
		driveChanges.map(change => change.args.path),
	);
});

it("summarizes a Windows burst across drives without claiming a common directory", () => {
	const driveChanges = Array.from({ length: 6 }, (_, index) => ({
		tool: "write",
		args: { path: `${index % 2 ? "D" : "C"}:\\work\\file-${index}.ts` },
	}));
	expect(fileChangeCalls("checkout", "bash", { changes: driveChanges }, path.win32)).toEqual([
		{
			id: "checkout:change:summary",
			name: "write",
			args: {},
			result: { content: [], details: { fileChangeSummary: { writes: 6, edits: 0 } }, isError: false },
		},
	]);
});
