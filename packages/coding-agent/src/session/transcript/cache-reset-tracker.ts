import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { normalizeSystemPrompts } from "@oh-my-pi/pi-ai/utils";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	DISCARDED_ENTRY_BRANCH_MARKER,
	PROVIDER_CACHE_IDENTITY_CHANGE_CUSTOM_TYPE,
	type SessionEntry,
} from "../session-entries";

function sameSystemPrompt(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((block, index) => block === right[index]);
}

export class CacheResetTracker {
	#mode = "none";
	#systemPrompt: string[] | undefined;
	#lastAssistantModel: string | undefined;
	#pendingReset = false;
	#trackedCount = 0;
	#trackedEntryId: string | undefined;
	lastResetId: string | undefined;

	sync(branch: readonly SessionEntry[]): string | undefined {
		if (
			this.#trackedCount > branch.length ||
			(this.#trackedCount > 0 && branch[this.#trackedCount - 1].id !== this.#trackedEntryId)
		) {
			this.#mode = "none";
			this.#systemPrompt = undefined;
			this.#lastAssistantModel = undefined;
			this.#pendingReset = false;
			this.lastResetId = undefined;
			this.#trackedCount = 0;
		}
		for (let i = this.#trackedCount; i < branch.length; i++) {
			const entry = branch[i];
			this.observeEntry(entry);
			if (entry.type === "message") this.trackMessage(entry.message);
		}
		this.#trackedCount = branch.length;
		this.#trackedEntryId = branch.at(-1)?.id;
		return this.lastResetId;
	}

	get pendingReset(): boolean {
		return this.#pendingReset;
	}

	observeEntry(entry: SessionEntry): void {
		let resets = false;
		switch (entry.type) {
			case "compaction":
			case "model_change":
			case "reset_boundary":
				resets = true;
				break;
			case "branch_summary":
				resets = !(isRecord(entry.details) && entry.details.kind === DISCARDED_ENTRY_BRANCH_MARKER);
				break;
			case "mode_change": {
				const mode = entry.mode === "plan_paused" || entry.mode === "goal_paused" ? "none" : entry.mode;
				resets = mode !== this.#mode;
				this.#mode = mode;
				break;
			}
			case "session_init": {
				const prompt = normalizeSystemPrompts(entry.systemPrompt);
				resets = this.#systemPrompt !== undefined && !sameSystemPrompt(this.#systemPrompt, prompt);
				this.#systemPrompt = prompt;
				break;
			}
			case "custom":
				resets = entry.customType === PROVIDER_CACHE_IDENTITY_CHANGE_CUSTOM_TYPE;
				break;
		}
		if (resets) {
			this.#pendingReset = true;
			this.lastResetId = entry.id;
		}
	}

	trackMessage(message: AgentMessage): boolean {
		if (message.role !== "assistant") return false;
		const usage = message.usage;
		if (usage.input + usage.cacheRead + usage.cacheWrite <= 0) return false;
		const model = `${message.provider}/${message.model}`;
		const modelChanged = this.#lastAssistantModel !== undefined && this.#lastAssistantModel !== model;
		this.#lastAssistantModel = model;
		const explained = this.#pendingReset || modelChanged;
		this.#pendingReset = false;
		return explained;
	}

	seed(entries: readonly SessionEntry[], end: number): void {
		for (let i = 0; i < end; i++) {
			const entry = entries[i];
			this.observeEntry(entry);
			if (entry.type === "message") this.trackMessage(entry.message);
		}
		this.#pendingReset = false;
	}
}
