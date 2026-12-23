import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { Effort } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";

const USAGE = {
	input: 900,
	output: 40,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 940,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Counts whole-file publishes and entry-sized appends handed to a file backend. */
class CountingStorage extends FileSessionStorage {
	/** Bytes handed to an atomic (async) whole-file publish. */
	publishBytes = 0;
	/** Bytes handed to a synchronous whole-file rewrite. */
	syncBytes = 0;
	/** Bytes handed to an entry-by-entry append. */
	appendBytes = 0;
	/** Whole-file publishes started, sync and async. */
	publishes = 0;
	/** When set, every writer flush waits for it, as a backend that confirms a publish later does. */
	flushGate: Promise<void> | undefined;
	/** Called when a writer flush starts, before it waits for {@link flushGate}. */
	onFlush: (() => void) | undefined;

	#countLines(lines: readonly string[]): number {
		let bytes = 0;
		for (const line of lines) bytes += Buffer.byteLength(line, "utf8");
		return bytes;
	}

	// Count in the line variants only: the base class routes an overridden
	// `writeText*` through itself, so counting both would count each publish twice.
	override writeLinesSync(fpath: string, lines: readonly string[], options?: SessionStorageWriteOptions): void {
		this.syncBytes += this.#countLines(lines);
		this.publishes++;
		super.writeLinesSync(fpath, lines, options);
	}

	override async writeLinesAtomic(
		fpath: string,
		lines: readonly string[],
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		this.publishBytes += this.#countLines(lines);
		this.publishes++;
		await super.writeLinesAtomic(fpath, lines, options);
	}

	override openWriter(
		fpath: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		const writer = super.openWriter(fpath, options);
		const count = (line: string) => {
			this.appendBytes += Buffer.byteLength(line, "utf8");
		};
		const appendSync = writer.appendSync?.bind(writer);
		const append = writer.append.bind(writer);
		return {
			append: (line: string) => {
				count(line);
				return append(line);
			},
			appendSync: appendSync
				? (line: string) => {
						count(line);
						appendSync(line);
					}
				: undefined,
			flush: async () => {
				this.onFlush?.();
				await this.flushGate;
				await writer.flush();
			},
			flushSync: writer.flushSync?.bind(writer),
			isOpen: () => writer.isOpen(),
			close: () => writer.close(),
			getError: () => writer.getError(),
		};
	}
}

describe("discarding a failed turn on a long session", () => {
	let tempDir: TempDir;
	let storage: CountingStorage;
	let manager: SessionManager;
	let sessionFile: string;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-discard-no-rewrite-");
		storage = new CountingStorage();
		manager = SessionManager.create(tempDir.path(), tempDir.path(), storage);
		manager.appendMessage({ role: "user", content: "Seed the session.", timestamp: Date.now() - 2 });
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Seeded." }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: USAGE,
			timestamp: Date.now() - 1,
		});
		// About 8 MB, the size the subagent sessions that rewrote themselves
		// every failed turn reached in the field.
		const chunk = "x".repeat(200_000);
		for (let i = 0; i < 40; i++) manager.appendCustomEntry("bulk", { index: i, blob: chunk });
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		sessionFile = file;
	});

	afterEach(async () => {
		try {
			await manager?.close();
		} finally {
			await tempDir?.remove();
		}
	});

	function appendFailedTurn(): string {
		return manager.appendMessage({
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "deepseek-v4.1-flash",
			stopReason: "error",
			errorMessage: "Injected provider error",
			usage: USAGE,
			timestamp: Date.now(),
		});
	}

	/** Moves the leaf to the failed turn's parent, as turn-recovery's `discardAssistantTurn` does before discarding. */
	function branchToParentOf(entryId: string): string {
		const parentId = manager.getEntries().find(entry => entry.id === entryId)?.parentId;
		if (!parentId) throw new Error("Expected the failed turn to hang off a parent");
		manager.branch(parentId);
		return parentId;
	}

	function resetCounts(): void {
		storage.publishBytes = 0;
		storage.syncBytes = 0;
		storage.appendBytes = 0;
		storage.publishes = 0;
	}

	it("appends the branch marker instead of rewriting the journal", async () => {
		const failedId = appendFailedTurn();
		await manager.flush();
		const usageBefore = manager.getUsageStatistics();
		const branchBefore = manager.getBranch().map(entry => entry.id);
		const sizeBefore = fs.statSync(sessionFile).size;
		const parentId = branchToParentOf(failedId);

		resetCounts();
		await manager.discardEntryDurably(failedId);

		// No whole-file publish; the file grew by the appended marker only.
		expect(storage.syncBytes).toBe(0);
		expect(storage.publishBytes).toBe(0);
		expect(storage.publishes).toBe(0);
		expect(storage.appendBytes).toBeGreaterThan(0);
		expect(storage.appendBytes).toBeLessThan(4096);
		expect(fs.statSync(sessionFile).size).toBe(sizeBefore + storage.appendBytes);

		// A reload rebuilds exactly the live branch, which no longer holds the
		// failed reply, and the journal still keeps it off-branch.
		const reloaded = await SessionManager.open(sessionFile, tempDir.path());
		try {
			const live = manager.getBranch().map(entry => entry.id);
			expect(reloaded.getBranch().map(entry => entry.id)).toEqual(live);
			expect(live.slice(0, -1)).toEqual(branchBefore.filter(id => id !== failedId));
			expect(reloaded.getBranch().at(-1)).toMatchObject({
				type: "branch_summary",
				details: { kind: "discarded-entry-branch", discardedEntryId: failedId },
				parentId,
			});
			expect(reloaded.getEntries()).toContainEqual(expect.objectContaining({ id: failedId }));
			expect(reloaded.getEntries().some(entry => entry.type === "model_usage")).toBe(false);

			// The loaded context has no failed reply, and its usage is counted once.
			const loadedContext = reloaded.buildSessionContext();
			expect(
				loadedContext.messages.some(
					message => message.role === "assistant" && "stopReason" in message && message.stopReason === "error",
				),
			).toBe(false);
			expect(reloaded.getUsageStatistics()).toEqual(usageBefore);
		} finally {
			await reloaded.close();
		}
	});

	it.each([false, true])("re-appends metadata without overriding a newer sampling snapshot (%s)", async superseded => {
		const failedId = appendFailedTurn();
		// A metadata child of the failed turn, as a tier change during a retried
		// turn would be: it must stay on the chain without touching the failed
		// entry's persisted parent links.
		const sampling = { temperature: 0.5 };
		manager.appendSamplingChange(sampling);
		const samplingId = manager.getEntries().at(-1)?.id;
		const tierId = manager.appendServiceTierChange(null);
		const latestSampling = superseded ? { temperature: 0.75 } : sampling;
		if (superseded) manager.appendSamplingChange(latestSampling);
		const latestSamplingId = manager.getEntries().at(-1)?.id;
		await manager.flush();
		const parentId = branchToParentOf(failedId);

		await manager.discardEntryDurably(failedId);

		const reloaded = await SessionManager.open(sessionFile, tempDir.path());
		try {
			const branch = reloaded.getBranch();
			expect(branch.some(entry => entry.id === failedId || entry.id === tierId)).toBe(false);
			const tiers = branch.filter(entry => entry.type === "service_tier_change");
			expect(tiers).toHaveLength(1);
			expect(tiers[0]?.parentId).toBe(parentId);
			expect(branch.at(-1)).toMatchObject({
				type: "branch_summary",
				details: { kind: "discarded-entry-branch", discardedEntryId: failedId },
				parentId: tiers[0]?.id,
			});
			// The original entries stay in the journal, off the branch.
			expect(reloaded.getEntries()).toContainEqual(expect.objectContaining({ id: failedId }));
			expect(reloaded.getEntries()).toContainEqual(expect.objectContaining({ id: tierId }));
			expect(manager.getSamplingOverrides()).toEqual(latestSampling);
			expect(reloaded.getSamplingOverrides()).toEqual(latestSampling);
			expect(reloaded.getEntries().find(entry => entry.id === samplingId)).toMatchObject({
				type: "sampling_change",
				activeLeafId: failedId,
			});
			if (superseded) {
				expect(reloaded.getEntries().find(entry => entry.id === latestSamplingId)).toMatchObject({
					type: "sampling_change",
					activeLeafId: tierId,
					sampling: latestSampling,
				});
			} else {
				expect(
					reloaded
						.getEntries()
						.filter(entry => entry.type === "sampling_change")
						.at(-1),
				).toMatchObject({
					activeLeafId: parentId,
					parentId,
					sampling,
				});
			}
		} finally {
			await reloaded.close();
		}
	});

	it("preserves model_preset set and clear children across discard, reload, and partial fork", async () => {
		const initialPreset = {
			preset: "fast",
			roles: { default: "anthropic/claude-sonnet-4-5", plan: null },
			defaultThinkingLevel: Effort.Low,
		};
		const updatedPreset = {
			preset: "deep",
			roles: { default: "anthropic/claude-opus-4-5", quick: null },
			defaultThinkingLevel: Effort.High,
		};
		manager.appendModelPreset(initialPreset);
		const failedSetId = appendFailedTurn();
		manager.appendModelPreset(updatedPreset);
		await manager.flush();
		branchToParentOf(failedSetId);
		await manager.discardEntryDurably(failedSetId);

		expect(manager.getModelPreset()).toEqual(updatedPreset);
		const reloadedAfterSet = await SessionManager.open(sessionFile, tempDir.path());
		try {
			expect(reloadedAfterSet.getModelPreset()).toEqual(updatedPreset);
			const setForkFile = reloadedAfterSet.createBranchedSession(reloadedAfterSet.getLeafId()!);
			if (!setForkFile) throw new Error("Expected persisted fork after preset set");
			const setFork = await SessionManager.open(setForkFile, tempDir.path());
			try {
				expect(setFork.getModelPreset()).toEqual(updatedPreset);
			} finally {
				await setFork.close();
			}
		} finally {
			await reloadedAfterSet.close();
		}

		// Explicit clear (`null`) on a discarded turn must also survive discard, reload, and partial fork.
		const failedClearId = appendFailedTurn();
		manager.appendModelPreset(null);
		await manager.flush();
		branchToParentOf(failedClearId);
		await manager.discardEntryDurably(failedClearId);

		expect(manager.getModelPreset()).toBeNull();
		const reloadedAfterClear = await SessionManager.open(sessionFile, tempDir.path());
		try {
			expect(reloadedAfterClear.getModelPreset()).toBeNull();
			const clearForkFile = reloadedAfterClear.createBranchedSession(reloadedAfterClear.getLeafId()!);
			if (!clearForkFile) throw new Error("Expected persisted fork after preset clear");
			const clearFork = await SessionManager.open(clearForkFile, tempDir.path());
			try {
				expect(clearFork.getModelPreset()).toBeNull();
			} finally {
				await clearFork.close();
			}
		} finally {
			await reloadedAfterClear.close();
		}
	});

	it("preserves a re-appended sampling_change across discard and partial fork", async () => {
		const sampling = { temperature: 0.4, topP: 0.9 };
		const failedId = appendFailedTurn();
		manager.appendSamplingChange(sampling);
		await manager.flush();
		branchToParentOf(failedId);
		await manager.discardEntryDurably(failedId);

		const forkLeaf = manager.getLeafId();
		if (!forkLeaf) throw new Error("Expected leaf after discard");
		const forkFile = manager.createBranchedSession(forkLeaf);
		if (!forkFile) throw new Error("Expected persisted fork after sampling discard");
		const reloadedFork = await SessionManager.open(forkFile, tempDir.path());
		try {
			expect(manager.getSamplingOverrides()).toEqual(sampling);
			expect(reloadedFork.getSamplingOverrides()).toEqual(sampling);
			expect(reloadedFork.getBranch().some(entry => entry.type === "sampling_change")).toBe(false);
		} finally {
			await reloadedFork.close();
		}
	});

	it("keeps premium-only billed attempts in the transcript after discard and reload", async () => {
		const failedId = manager.appendMessage({
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "error",
			errorMessage: "Provider stopped",
			timestamp: Date.now(),
			usage: { ...USAGE, input: 0, output: 0, totalTokens: 0, premiumRequests: 1 },
		});
		branchToParentOf(failedId);
		await manager.discardEntryDurably(failedId);
		const reloaded = await SessionManager.open(sessionFile, tempDir.path());
		try {
			const attempt = expect.objectContaining({
				role: "assistant",
				usage: expect.objectContaining({ premiumRequests: 1 }),
			});
			expect(reloaded.buildSessionContext({ transcript: true }).messages).toContainEqual(attempt);
			expect(reloaded.buildSessionContext().messages).not.toContainEqual(attempt);
		} finally {
			await reloaded.close();
		}
	});

	it("does not resolve before the writer confirms the marker", async () => {
		const failedId = appendFailedTurn();
		await manager.flush();
		branchToParentOf(failedId);
		const gate = Promise.withResolvers<void>();
		const flushStarted = Promise.withResolvers<void>();
		storage.flushGate = gate.promise;
		storage.onFlush = flushStarted.resolve;

		let settled = false;
		const discard = manager.discardEntryDurably(failedId).then(() => {
			settled = true;
		});
		// Resolves when the writer's flush starts; a discard that returns without flushing wins the race.
		await Promise.race([flushStarted.promise, discard]);
		expect(settled).toBe(false);

		// A second discard of the same entry finds the marker in memory and must still wait.
		let secondSettled = false;
		const second = manager.discardEntryDurably(failedId).then(() => {
			secondSettled = true;
		});
		// One macrotask: enough for a second discard that returns early to have settled.
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		expect(secondSettled).toBe(false);

		gate.resolve();
		await Promise.all([discard, second]);
		expect(settled).toBe(true);
		expect(secondSettled).toBe(true);
	});

	it("is a no-op when the entry already has a discard marker", async () => {
		const failedId = appendFailedTurn();
		await manager.flush();
		await manager.discardEntryDurably(failedId);
		manager.appendMessage({ role: "user", content: "A later turn.", timestamp: Date.now() });
		await manager.flush();
		const branchAfter = manager.getBranch().map(entry => entry.id);
		const sizeAfter = fs.statSync(sessionFile).size;

		resetCounts();
		// A second discard must not branch back to the failed entry's parent and
		// drop the marker and the turn that came after it.
		await manager.discardEntryDurably(failedId);

		expect(manager.getBranch().map(entry => entry.id)).toEqual(branchAfter);
		expect(fs.statSync(sessionFile).size).toBe(sizeAfter);
		expect(storage.appendBytes).toBe(0);
		expect(storage.publishes).toBe(0);
	});

	it("keeps a content subtree off-branch without rewriting the journal", async () => {
		const failedId = appendFailedTurn();
		const childId = manager.appendMessage({ role: "user", content: "Preserved off branch.", timestamp: Date.now() });
		await manager.flush();
		branchToParentOf(failedId);

		resetCounts();
		await manager.discardEntryDurably(failedId);

		expect(storage.publishes).toBe(0);
		expect(storage.appendBytes).toBeLessThan(4096);

		const reloaded = await SessionManager.open(sessionFile, tempDir.path());
		try {
			const branch = reloaded.getBranch();
			expect(branch.some(entry => entry.id === failedId || entry.id === childId)).toBe(false);
			expect(reloaded.getEntries()).toContainEqual(expect.objectContaining({ id: failedId }));
			expect(reloaded.getEntries()).toContainEqual(expect.objectContaining({ id: childId }));
		} finally {
			await reloaded.close();
		}
	});
});

describe("partial forks of discarded billed turns", () => {
	it.each([false, true])("retains off-branch attempts and their billing once (inherited: %s)", async inherited => {
		using tempDir = TempDir.createSync("@pi-discard-fork-");
		const source = SessionManager.create(tempDir.path(), tempDir.path());
		let fork: SessionManager | undefined;
		try {
			const userId = source.appendMessage({ role: "user", content: "Try again.", timestamp: 1 });
			const failedId = source.appendMessage({
				role: "assistant",
				content: [],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				stopReason: "error",
				errorMessage: "Provider stopped",
				usage: { ...USAGE, cost: { ...USAGE.cost, total: 0.25 }, premiumRequests: 1 },
				timestamp: 2,
			});
			source.branch(userId);
			await source.discardEntryDurably(failedId);
			const leafId = source.appendMessage({ role: "user", content: "Continue.", timestamp: 3 });
			await source.flush();
			const sourceFile = source.getSessionFile();
			if (!sourceFile) throw new Error("Expected a persisted source");
			fork = await SessionManager.forkFrom(sourceFile, tempDir.path(), tempDir.path(), undefined, {
				resetInheritedCost: inherited,
				suppressBreadcrumb: true,
			});
			const expectedUsage = fork.getUsageStatistics();
			const expectedBranch = fork.getBranch().map(entry => entry.id);
			const expectedOrder = fork.getEntries().map(entry => entry.id);
			const forkFile = fork.createBranchedSession(leafId, { trigger: "rewind", subagentTree: { cost: 0 } });
			if (!forkFile) throw new Error("Expected a persisted partial fork");
			await fork.flush();
			const reloaded = await SessionManager.open(forkFile, tempDir.path());
			try {
				expect(reloaded.getEntries().map(entry => entry.id)).toEqual(expectedOrder);
				expect(reloaded.getBranch().map(entry => entry.id)).toEqual(expectedBranch);
				const attempt = expect.objectContaining({ role: "assistant", errorMessage: "Provider stopped" });
				expect(
					reloaded
						.buildSessionContext({ transcript: true })
						.messages.filter(message => message.role === "assistant"),
				).toEqual([attempt]);
				expect(reloaded.buildSessionContext().messages).not.toContainEqual(attempt);
				expect(reloaded.getUsageStatistics()).toEqual(expectedUsage);
				expect(reloaded.getForkBaseline()?.own ?? 0).toBe(inherited ? 0 : 0.25);
			} finally {
				await reloaded.close();
			}
		} finally {
			await fork?.close();
			await source.close();
		}
	});

	it.each([false, true])("keeps the logical fork leaf in an out-of-order journal (discarded: %s)", async discarded => {
		using tempDir = TempDir.createSync("@pi-discard-unordered-");
		const timestamp = "2026-01-01T00:00:00.000Z";
		const user = (id: string, parentId: string | null) => ({
			type: "message",
			id,
			parentId,
			timestamp,
			message: { role: "user", content: id, timestamp: 1 },
		});
		const attempt = {
			type: "message",
			id: "attempt",
			parentId: "child",
			timestamp,
			message: {
				role: "assistant",
				content: [],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				stopReason: "error",
				errorMessage: "Provider stopped",
				usage: { ...USAGE, cost: { ...USAGE.cost, total: 0.25 } },
				timestamp: 2,
			},
		};
		const marker = {
			type: "branch_summary",
			id: "marker",
			parentId: "child",
			timestamp,
			fromId: "attempt",
			summary: "",
			details: { kind: "discarded-entry-branch", discardedEntryId: "attempt" },
		};
		const leafId = discarded ? "marker" : "child";
		const entries = [
			user("root", null),
			user("child", "parent"),
			...(discarded ? [attempt, marker] : []),
			user("parent", "root"),
			user("later", leafId),
		];
		const sourceFile = `${tempDir.path()}/source.jsonl`;
		fs.writeFileSync(
			sourceFile,
			[{ type: "session", version: 3, id: "unordered", timestamp, cwd: tempDir.path() }, ...entries]
				.map(entry => JSON.stringify(entry))
				.join("\n") + "\n",
		);
		const manager = await SessionManager.open(sourceFile, tempDir.path());
		try {
			const forkFile = manager.createBranchedSession(leafId);
			if (!forkFile) throw new Error("Expected a persisted fork");
			const expectedBranch = ["root", "parent", "child", ...(discarded ? ["marker"] : [])];
			expect(manager.getBranch().map(entry => entry.id)).toEqual(expectedBranch);
			await manager.flush();
			const reloaded = await SessionManager.open(forkFile, tempDir.path());
			try {
				expect(reloaded.getBranch().map(entry => entry.id)).toEqual(expectedBranch);
				expect(reloaded.getEntries().map(entry => entry.id)).toEqual(entries.slice(0, -1).map(entry => entry.id));
				expect(
					reloaded
						.buildSessionContext()
						.messages.filter(message => message.role === "user")
						.map(message => message.content),
				).toEqual(["root", "parent", "child"]);
				expect(
					reloaded
						.buildSessionContext({ transcript: true })
						.messages.filter(message => message.role === "assistant"),
				).toHaveLength(discarded ? 1 : 0);
				expect(reloaded.getUsageStatistics().cost).toBe(discarded ? 0.25 : 0);
			} finally {
				await reloaded.close();
			}
		} finally {
			await manager.close();
		}
	});
});
