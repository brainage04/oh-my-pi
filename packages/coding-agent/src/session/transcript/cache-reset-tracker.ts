import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	DISCARDED_ENTRY_BRANCH_MARKER,
	PROVIDER_CACHE_IDENTITY_CHANGE_CUSTOM_TYPE,
	PROVIDER_REQUEST_CACHE_STATE_CUSTOM_TYPE,
	TTSR_CONTEXT_REMOVED_CUSTOM_TYPE,
	type SessionEntry,
} from "../session-entries";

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
	#lastAssistantModel: string | undefined;
	#lastAssistant: AssistantMessage | undefined;
	#pendingReason: string | undefined;
	#tiers: ServiceTierByFamily | null = null;
	#lastTier: string | undefined;
	#credentialPins = new Map<string, string>();
	#billedCredentialPins = new Map<string, string>();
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
			this.#lastAssistantModel = undefined;
			this.#lastAssistant = undefined;
			this.#pendingReason = undefined;
			this.#tiers = null;
			this.#lastTier = undefined;
			this.#credentialPins.clear();
			this.#billedCredentialPins.clear();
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
				if (discarded?.type === "message") this.trackMessage(discarded.message);
			}
			this.observeEntry(entry);
			if (entry.type === "message") this.trackMessage(entry.message);
		}
		this.#trackedCount = branch.length;
		this.#trackedEntryId = branch.at(-1)?.id;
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
			case "credential_pin":
				this.#credentialPins.set(entry.provider, entry.hash);
				break;
			case "custom":
				if (entry.customType === PROVIDER_CACHE_IDENTITY_CHANGE_CUSTOM_TYPE) {
					reason = "Effective prompt cache key changed (accounting boundary)";
				} else if (
					entry.customType === PROVIDER_REQUEST_CACHE_STATE_CUSTOM_TYPE &&
					isRecord(entry.data) &&
					typeof entry.data.systemPromptDigest === "string"
				) {
					this.#systemPromptDigest = entry.data.systemPromptDigest;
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
				} else if (entry.customType === TTSR_CONTEXT_REMOVED_CUSTOM_TYPE) {
					reason = "Rule interrupt removed earlier messages";
				}
				break;
		}
		if (reason) {
			this.#pendingReason = reason;
		}
	}

	#tier(message: AssistantMessage): string | undefined {
		if (message.api === "anthropic-messages") {
			return this.#anthropicSpeed === undefined ? undefined : `anthropic:${this.#anthropicSpeed}`;
		}
		if (message.api !== "openai-responses" && message.api !== "openai-codex-responses") return undefined;
		const tier = message.reportedServiceTier ?? message.serviceTier ?? this.#tiers?.openai;
		return `openai:${tier === undefined || tier === "auto" ? "default" : tier}`;
	}

	reasonFor(message: AgentMessage): string | undefined {
		if (message.role !== "assistant") return undefined;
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
		const tier = this.#tier(message);
		let reason = this.#pendingReason;
		if (this.#lastAssistant && this.#billedMode !== this.#mode) reason = "Prompt mode changed";
		if (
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
				reason = "Effective prompt cache key changed (accounting boundary)";
			} else if (reason === "Effective prompt cache key changed (accounting boundary)") {
				reason = undefined;
			}
		}
		if (modelChanged) reason = "Model changed";
		const pin = this.#credentialPins.get(message.provider);
		const billedPin = this.#billedCredentialPins.get(message.provider);
		if (pin !== undefined && billedPin !== undefined && pin !== billedPin)
			reason = "Serving account or billing scope changed";
		if (!modelChanged && this.#lastTier !== undefined && tier !== undefined && tier !== this.#lastTier) {
			reason =
				message.api === "anthropic-messages"
					? "Anthropic speed changed (fast/standard)"
					: message.reportedServiceTier !== undefined
						? "Returned OpenAI service tier changed"
						: message.serviceTier !== undefined
							? "Recorded OpenAI service tier changed"
							: "Selected OpenAI service tier changed (returned tier unavailable)";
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
		this.#lastTier = this.#tier(message);
		const pin = this.#credentialPins.get(message.provider);
		if (pin !== undefined) this.#billedCredentialPins.set(message.provider, pin);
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
