import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";

export const BASH_FILE_CHANGE_ROW_LIMIT = 5;

export interface FileChangeCall {
	readonly id: string;
	readonly name: "edit" | "write";
	readonly args: Record<string, unknown>;
	readonly result: { readonly content: readonly never[]; readonly details: unknown; readonly isError: false };
}

/** The files the settled `toolName` call `toolCallId` changed, from its result's `details`, in order; none for other tools. */
export function fileChangeCalls(
	toolCallId: string,
	toolName: string,
	details: unknown,
	paths: typeof path = path,
): FileChangeCall[] {
	if ((toolName !== "bash" && toolName !== "eval") || !isRecord(details) || !Array.isArray(details.changes)) return [];
	const calls: FileChangeCall[] = [];
	let writes = 0;
	let edits = 0;
	let directory: string | undefined;
	for (let index = 0; index < details.changes.length; index++) {
		const change: unknown = details.changes[index];
		if (!isRecord(change) || (change.tool !== "edit" && change.tool !== "write") || !isRecord(change.args)) continue;
		if (toolName === "bash") {
			if (typeof change.args.path !== "string") continue;
			if (change.tool === "write") writes++;
			else edits++;
			const parent = paths.dirname(change.args.path);
			directory ??= parent;
			while (true) {
				const relative = paths.relative(directory, parent);
				if (relative !== ".." && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative)) break;
				const ancestor = paths.dirname(directory);
				if (ancestor === directory) {
					throw new Error("Cannot summarize bash file changes across filesystem roots");
				}
				directory = ancestor;
			}
			if (writes + edits > BASH_FILE_CHANGE_ROW_LIMIT) continue;
		}
		calls.push({
			id: `${toolCallId}:change:${index}`,
			name: change.tool,
			args: change.args,
			result: { content: [], details: change.inner, isError: false },
		});
	}
	if (writes + edits > BASH_FILE_CHANGE_ROW_LIMIT) {
		return [
			{
				id: `${toolCallId}:change:summary`,
				name: "write",
				args: { path: directory },
				result: { content: [], details: { fileChangeSummary: { writes, edits } }, isError: false },
			},
		];
	}
	return calls;
}
