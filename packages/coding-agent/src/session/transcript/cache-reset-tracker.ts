import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	resolveModelServiceTier,
	serviceTierFamily,
	shouldSendServiceTier,
	type AssistantMessage,
	type ServiceTierByFamily,
} from "@oh-my-pi/pi-ai";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	DISCARDED_ENTRY_BRANCH_MARKER,
	PROVIDER_CACHE_IDENTITY_CHANGE_CUSTOM_TYPE,
	PROVIDER_REQUEST_CACHE_STATE_CUSTOM_TYPE,
	TTSR_CONTEXT_REMOVED_CUSTOM_TYPE,
	type SessionEntry,
	type SessionMessageEntry,
} from "../session-entries";

const CACHE_KEY_CHANGED = "Effective prompt cache key changed (accounting boundary)";

export class CacheResetTracker {
	#mode = "none";
	#systemPromptDigest: string | undefined;
	#thinkingConfigDigest: string | undefined;
	#effortConfigDigest: string | undefined;
	#cacheKeyDigest: string | undefined;
	#billedSystemPromptDigest: string | undefined;
	#billedThinkingConfigDigest: string | undefined;
	#billedEffortConfigDigest: string | undefined;
	#billedCacheKeyDigest: string | undefined;
	#hookOverride = false;
	#billedMode = "none";
	#anthropicSpeed: string | undefined;
	#openaiTier: string | null | undefined;
	#lastAssistantModel: string | undefined;
	#lastAssistant: AssistantMessage | undefined;
	#pendingReason: string | undefined;
	#tiers: ServiceTierByFamily | null = null;
	#lastTier: string | undefined;
	#lastSelectedTier: string | undefined;
	#lastTierSource: string | undefined;
	#billedCredentialHashes = new Map<string, string>();
	#assistantEntries: SessionMessageEntry[] = [];
	#entryReasons = new Map<string, string | undefined>();
	lastReason: string | undefined;
	#trackedCount = 0;
	#trackedEntryId: string | undefined;

	sync(branch: readonly SessionEntry[], resolveEntry?: (id: string) => SessionEntry | undefined): void {
		if (
			this.#trackedCount > branch.length ||
			(this.#trackedCount > 0 && branch[this.#trackedCount - 1].id !== this.#trackedEntryId)
		) {
			this.#mode = "none";
			this.#systemPromptDigest = undefined;
			this.#thinkingConfigDigest = undefined;
			this.#effortConfigDigest = undefined;
			this.#cacheKeyDigest = undefined;
			this.#billedSystemPromptDigest = undefined;
			this.#billedThinkingConfigDigest = undefined;
			this.#billedEffortConfigDigest = undefined;
			this.#billedCacheKeyDigest = undefined;
			this.#hookOverride = false;
			this.#billedMode = "none";
			this.#anthropicSpeed = undefined;
			this.#openaiTier = undefined;
			this.#lastAssistantModel = undefined;
			this.#lastAssistant = undefined;
			this.#pendingReason = undefined;
			this.#tiers = null;
			this.#lastTier = undefined;
			this.#lastSelectedTier = undefined;
			this.#lastTierSource = undefined;
			this.#billedCredentialHashes.clear();
			this.#assistantEntries.length = 0;
			this.#entryReasons.clear();
			this.lastReason = undefined;
			this.#trackedCount = 0;
		}
		for (let i = this.#trackedCount; i < branch.length; i++) {
			const entry = branch[i];
			if (
				entry.type === "branch_summary" &&
				isRecord(entry.details) &&
				entry.details.kind === DISCARDED_ENTRY_BRANCH_MARKER &&
				typeof entry.details.discardedEntryId === "string"
			) {
				const discarded = resolveEntry?.(entry.details.discardedEntryId);
				if (discarded?.type === "message") this.#trackEntry(discarded);
			}
			this.observeEntry(entry);
			if (entry.type === "message") this.#trackEntry(entry);
		}
		this.#trackedCount = branch.length;
		this.#trackedEntryId = branch.at(-1)?.id;
	}

	#trackEntry(entry: SessionMessageEntry): void {
		this.trackMessage(entry.message);
		if (entry.message.role === "assistant") {
			this.#assistantEntries.push(entry);
			this.#entryReasons.set(entry.id, this.lastReason);
		}
	}

	observeEntry(entry: SessionEntry): void {
		let reason: string | undefined;
		switch (entry.type) {
			case "compaction":
				reason = "History compacted";
				break;
			case "reset_boundary":
				reason = "Conversation history cleared";
				break;
			case "branch_summary":
				if (
					entry.cacheHistoryChanged === true &&
					!(isRecord(entry.details) && entry.details.kind === DISCARDED_ENTRY_BRANCH_MARKER)
				) {
					reason = "Branch history replaced";
				}
				break;
			case "mode_change": {
				const mode = entry.mode === "plan_paused" || entry.mode === "goal_paused" ? "none" : entry.mode;
				this.#mode = mode;
				break;
			}
			case "service_tier_change":
				this.#tiers = entry.serviceTier;
				break;
			case "custom":
				if (entry.customType === PROVIDER_CACHE_IDENTITY_CHANGE_CUSTOM_TYPE) {
					reason = CACHE_KEY_CHANGED;
				} else if (
					entry.customType === PROVIDER_REQUEST_CACHE_STATE_CUSTOM_TYPE &&
					isRecord(entry.data) &&
					(typeof entry.data.systemPromptDigest === "string" || entry.data.systemPromptDigest === null)
				) {
					this.#systemPromptDigest = entry.data.systemPromptDigest ?? undefined;
					this.#hookOverride = entry.data.hookOverride === true;
					if (typeof entry.data.thinkingConfigDigest === "string" || entry.data.thinkingConfigDigest === null) {
						this.#thinkingConfigDigest = entry.data.thinkingConfigDigest ?? undefined;
					}
					if (typeof entry.data.effortConfigDigest === "string" || entry.data.effortConfigDigest === null) {
						this.#effortConfigDigest = entry.data.effortConfigDigest ?? undefined;
					}
					if (typeof entry.data.cacheKeyDigest === "string") this.#cacheKeyDigest = entry.data.cacheKeyDigest;
					if (entry.data.anthropicSpeed === "fast" || entry.data.anthropicSpeed === "standard") {
						this.#anthropicSpeed = entry.data.anthropicSpeed;
					}
					if (typeof entry.data.openaiTier === "string" || entry.data.openaiTier === null) {
						this.#openaiTier = entry.data.openaiTier;
					}
				} else if (entry.customType === TTSR_CONTEXT_REMOVED_CUSTOM_TYPE) {
					reason = "Rule interrupt removed earlier messages";
				}
				break;
		}
		if (reason) {
			this.#pendingReason = reason;
		}
	}

	#selectedTier(message: AssistantMessage): string | undefined {
		if (message.api === "anthropic-messages") {
			return this.#anthropicSpeed === undefined ? undefined : `anthropic:${this.#anthropicSpeed}`;
		}
		if (message.api !== "openai-responses" && message.api !== "openai-codex-responses") return undefined;
		if (this.#openaiTier === null) return undefined;
		if (this.#openaiTier !== undefined) return `openai:${this.#openaiTier}`;
		const model = {
			provider: message.provider,
			api: message.api,
			identity: classifyModel(message.provider, message.upstreamModel ?? message.model, { lenient: true }),
		};
		if (serviceTierFamily(model) !== "openai") return undefined;
		const selected = resolveModelServiceTier(this.#tiers, model);
		return `openai:${shouldSendServiceTier(selected, model) ? selected : "auto"}`;
	}

	#tier(message: AssistantMessage, selected: string | undefined): string | undefined {
		if (message.api === "anthropic-messages") return selected;
		if (message.reportedServiceTier !== undefined) return `openai:${message.reportedServiceTier}`;
		if (selected === undefined) return undefined;
		return message.serviceTier === undefined ? selected : `openai:${message.serviceTier}`;
	}

	#tierSource(message: AssistantMessage): string {
		if (message.api === "anthropic-messages") return "speed";
		if (message.reportedServiceTier !== undefined) return "returned";
		return message.serviceTier === undefined ? "selected" : "recorded";
	}

	reasonFor(message: AgentMessage): string | undefined {
		if (message.role !== "assistant") return undefined;
		for (let i = this.#assistantEntries.length - 1; i >= 0; i--) {
			const entry = this.#assistantEntries[i];
			const recorded = entry.message;
			if (recorded.role !== "assistant") continue;
			if (
				recorded === message ||
				(recorded.sessionMessageId !== undefined && recorded.sessionMessageId === message.sessionMessageId) ||
				(recorded.timestamp === message.timestamp &&
					recorded.provider === message.provider &&
					recorded.model === message.model &&
					Bun.deepEquals(recorded, message))
			)
				return this.#entryReasons.get(entry.id);
		}
		if (
			this.#lastAssistant === message ||
			(message.responseId !== undefined &&
				message.responseId === this.#lastAssistant?.responseId &&
				message.provider === this.#lastAssistant.provider &&
				message.model === this.#lastAssistant.model)
		)
			return this.lastReason;
		return this.#reasonFor(message);
	}

	#reasonFor(message: AssistantMessage): string | undefined {
		const usage = message.usage;
		if (usage.input + usage.cacheRead + usage.cacheWrite + usage.output <= 0) return undefined;
		const model = `${message.provider}/${message.upstreamModel ?? message.model}`;
		const modelChanged = this.#lastAssistantModel !== undefined && this.#lastAssistantModel !== model;
		const selectedTier = this.#selectedTier(message);
		const tier = this.#tier(message, selectedTier);
		const tierSource = this.#tierSource(message);
		let reason = this.#pendingReason;
		if (this.#lastAssistant && this.#billedMode !== this.#mode) reason = "Prompt mode changed";
		// A prompt change waits for a history rewrite, so the rewrite is what lost the cache.
		if (
			(this.#pendingReason === undefined || this.#pendingReason === CACHE_KEY_CHANGED) &&
			this.#billedSystemPromptDigest !== undefined &&
			this.#systemPromptDigest !== undefined &&
			this.#billedSystemPromptDigest !== this.#systemPromptDigest
		)
			reason = this.#hookOverride ? "Effective hook system prompt changed" : "Base system prompt changed";
		if (
			(this.#billedThinkingConfigDigest !== undefined &&
				this.#thinkingConfigDigest !== undefined &&
				this.#billedThinkingConfigDigest !== this.#thinkingConfigDigest) ||
			(this.#billedEffortConfigDigest !== undefined &&
				this.#effortConfigDigest !== undefined &&
				this.#billedEffortConfigDigest !== this.#effortConfigDigest)
		)
			reason = "Top-level thinking configuration changed";
		if (this.#billedCacheKeyDigest !== undefined && this.#cacheKeyDigest !== undefined) {
			if (this.#billedCacheKeyDigest !== this.#cacheKeyDigest) {
				reason = CACHE_KEY_CHANGED;
			} else if (reason === CACHE_KEY_CHANGED) {
				reason = undefined;
			}
		}
		if (modelChanged) reason = "Model changed";
		const hash = message.servingCredentialHash;
		const billedHash = this.#billedCredentialHashes.get(message.provider);
		if (hash !== undefined && billedHash !== undefined && hash !== billedHash)
			reason = "Serving account or billing scope changed";
		if (!modelChanged && this.#lastTier !== undefined && tier !== undefined) {
			if (tierSource === this.#lastTierSource && tier !== this.#lastTier) {
				reason =
					tierSource === "speed"
						? "Anthropic speed changed (fast/standard)"
						: tierSource === "returned"
							? "Returned OpenAI service tier changed"
							: tierSource === "recorded"
								? "Recorded OpenAI service tier changed (returned tier unavailable)"
								: "Selected OpenAI service tier changed (returned tier unavailable)";
			} else if (
				tierSource !== this.#lastTierSource &&
				selectedTier !== undefined &&
				this.#lastSelectedTier !== undefined &&
				selectedTier !== this.#lastSelectedTier
			) {
				reason = "Selected OpenAI service tier changed (returned tier unavailable)";
			}
		}
		return reason;
	}

	trackMessage(message: AgentMessage): boolean {
		if (message.role !== "assistant") return false;
		const reason = this.#reasonFor(message);
		this.lastReason = undefined;
		const usage = message.usage;
		if (usage.input + usage.cacheRead + usage.cacheWrite + usage.output <= 0) return false;
		this.lastReason = reason;
		this.#lastAssistant = message;
		this.#lastAssistantModel = `${message.provider}/${message.upstreamModel ?? message.model}`;
		this.#lastSelectedTier = this.#selectedTier(message);
		this.#lastTier = this.#tier(message, this.#lastSelectedTier);
		this.#lastTierSource = this.#tierSource(message);
		if (message.servingCredentialHash === undefined) this.#billedCredentialHashes.delete(message.provider);
		else this.#billedCredentialHashes.set(message.provider, message.servingCredentialHash);
		this.#billedSystemPromptDigest = this.#systemPromptDigest;
		this.#billedThinkingConfigDigest = this.#thinkingConfigDigest;
		this.#billedEffortConfigDigest = this.#effortConfigDigest;
		this.#billedCacheKeyDigest = this.#cacheKeyDigest;
		this.#billedMode = this.#mode;
		this.#pendingReason = undefined;
		return reason !== undefined;
	}

	seed(entries: readonly SessionEntry[], end: number): void {
		for (let i = 0; i < end; i++) {
			const entry = entries[i];
			this.observeEntry(entry);
			if (entry.type === "message") this.trackMessage(entry.message);
		}
		this.#pendingReason = undefined;
	}
}
