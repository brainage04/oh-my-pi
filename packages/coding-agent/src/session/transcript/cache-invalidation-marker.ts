import type { Usage } from "@oh-my-pi/pi-ai";

const MIN_CACHE_FOOTPRINT = 2048;
const IMPLICIT_CACHE_IDLE_GAP_MS = 30 * 60 * 1000;
const MIN_IMPLICIT_CACHE_READ_FRACTION = 0.1;
const MIN_EXPLICIT_CACHE_READ_FRACTION = 1 / 2;

/** A prompt-cache invalidation detected from a turn's usage. */
export interface CacheInvalidation {
	/** Prompt tokens the cold turn had to (re)process instead of reading from cache. */
	reprocessedTokens: number;
	reason?: string;
}

export function detectCacheInvalidation(
	prev: Usage | undefined,
	current: Usage,
	elapsedMs: number | undefined,
	reason?: string,
): CacheInvalidation | undefined {
	if (!prev) return undefined;
	if (current.cacheWrite === 0) {
		if (prev.cacheRead <= 0) return undefined;
		if (reason === undefined && (elapsedMs === undefined || elapsedMs <= IMPLICIT_CACHE_IDLE_GAP_MS))
			return undefined;
		const previousFootprint = prev.input + prev.cacheRead + prev.cacheWrite;
		if (previousFootprint < MIN_CACHE_FOOTPRINT || current.input < MIN_CACHE_FOOTPRINT) return undefined;
		if (current.cacheRead >= previousFootprint * MIN_IMPLICIT_CACHE_READ_FRACTION) return undefined;
		return { reprocessedTokens: current.input, ...(reason === undefined ? {} : { reason }) };
	}
	if (prev.cacheRead < MIN_CACHE_FOOTPRINT) return undefined;
	if (current.cacheRead >= prev.cacheRead * MIN_EXPLICIT_CACHE_READ_FRACTION) return undefined;
	if (current.cacheWrite <= 0) return undefined;
	const reprocessedTokens = current.cacheWrite + current.input;
	if (reprocessedTokens < MIN_CACHE_FOOTPRINT) return undefined;
	return { reprocessedTokens, ...(reason === undefined ? {} : { reason }) };
}
