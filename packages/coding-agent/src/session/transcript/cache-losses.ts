import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { SHAKE_DELTA_TYPE } from "../compaction/types";
import type { SessionEntry } from "../session-entries";
import { CACHE_CONTEXT_TYPE, promptDigestOfEntry } from "../session-tools";
import { detectCacheInvalidation, MIN_CACHE_FOOTPRINT } from "./cache-invalidation-marker";

interface Turn {
	reply: AssistantMessage;
	base: string | undefined;
	context: string[];
	effort: string | null | undefined;
}

function changed<T>(before: T | undefined, after: T | undefined): boolean {
	return before !== undefined && after !== undefined && before !== after;
}

/** Local analysis of one branch. Changes are correlations, not proof of eviction. */
export function* cacheLosses(branch: readonly SessionEntry[]) {
	let previous: Turn | undefined;
	let base: string | undefined;
	let context: string[] = [];
	let level: string | null | undefined;
	let compacted = false;
	let warmedAt: number | undefined;
	for (const entry of branch) {
		if (entry.type === "reset_boundary") {
			previous = undefined;
			warmedAt = undefined;
			compacted = false;
			continue;
		}
		const digest = promptDigestOfEntry(entry);
		if (digest !== null) base = digest;
		if (entry.type === "custom" && entry.customType === CACHE_CONTEXT_TYPE) {
			context = typeof entry.data === "string" ? entry.data.split(":") : [];
		}
		if (entry.type === "thinking_level_change") level = entry.thinkingLevel;
		if (entry.type === "compaction" || (entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE))
			compacted = true;
		if (
			entry.type === "model_usage" &&
			entry.cacheRefresh &&
			(entry.cacheRefresh.hit || entry.usage.cacheWrite > 0)
		) {
			warmedAt = entry.cacheRefresh.sentAt;
		}
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const reply = entry.message;
		const usage = reply.usage;
		if (reply.stopReason === "error" || reply.stopReason === "aborted" || !usage.totalTokens) continue;
		const controls = reply.requestControls;
		const effort = controls?.effort ? controls.effort.topLevel : level;
		if (previous) {
			const before = previous.reply;
			const lost = Math.min(before.usage.cacheRead - usage.cacheRead, usage.input + usage.cacheWrite);
			if (lost >= MIN_CACHE_FOOTPRINT) {
				const changes: string[] = [];
				if (compacted) changes.push("compaction");
				if (changed(previous.context[0], context[0])) changes.push("process");
				if (before.provider !== reply.provider || before.api !== reply.api || before.model !== reply.model)
					changes.push("model");
				if (changed(previous.base, base)) changes.push("base-prompt");
				else if (changed(previous.context[2], context[2])) changes.push("effective-prompt");
				const priorTools = before.requestControls?.tools;
				const tools = controls?.tools;
				if (
					priorTools && tools
						? JSON.stringify([priorTools.declared, priorTools.deferred]) !==
							JSON.stringify([tools.declared, tools.deferred])
						: changed(previous.context[1], context[1])
				)
					changes.push("tools");
				if (changed(previous.effort, effort)) changes.push("effort");
				yield {
					at: reply.timestamp,
					gapMs: reply.timestamp - Math.max(before.timestamp + (before.duration ?? 0), warmedAt ?? 0),
					warmedAt,
					lost,
					changes,
					marker: detectCacheInvalidation(before.usage, usage) !== undefined,
					wroteCache: usage.cacheWrite > 0,
				};
			}
		}
		previous = { reply, base, context, effort };
		compacted = false;
		warmedAt = undefined;
	}
}
