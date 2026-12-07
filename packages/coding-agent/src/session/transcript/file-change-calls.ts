import { isRecord } from "@oh-my-pi/pi-utils";

/** One changed file drawn as a call: the card's id, the tool, its args and its settled result. */
export interface FileChangeCall {
	/** `<call id>:change:<n>`: unique per transcript, stable across rebuilds. */
	readonly id: string;
	readonly name: "edit" | "write";
	readonly args: Record<string, unknown>;
	readonly result: { readonly content: readonly never[]; readonly details: unknown; readonly isError: false };
}

/** The files the settled `toolName` call `toolCallId` changed, from its result's `details`, in order; none for other tools. */
export function fileChangeCalls(toolCallId: string, toolName: string, details: unknown): FileChangeCall[] {
	if (toolName !== "eval" || !isRecord(details) || !Array.isArray(details.changes)) return [];
	const calls: FileChangeCall[] = [];
	details.changes.forEach((change: unknown, index: number) => {
		if (!isRecord(change) || (change.tool !== "edit" && change.tool !== "write") || !isRecord(change.args)) return;
		calls.push({
			id: `${toolCallId}:change:${index}`,
			name: change.tool,
			args: change.args,
			result: { content: [], details: change.inner, isError: false },
		});
	});
	return calls;
}
