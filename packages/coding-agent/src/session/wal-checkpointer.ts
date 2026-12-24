/** Checkpoints the stores this process writes on a worker, so a busy disk never holds up the thread that draws the UI. */
import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { logger } from "@oh-my-pi/pi-utils";
import { setWalCheckpointer } from "@oh-my-pi/pi-utils/sqlite";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { WAL_CHECKPOINT_WORKER_ARG } from "../cli/worker-selectors";

/** A log of this size gets checkpointed, whatever the store's page size: about SQLite's default of 1000 pages. */
const CHECKPOINT_BYTES = 1000 * 4096;
const CHECK_INTERVAL_MS = 15_000;

/** Watches every store opened from now on. The returned function stops watching. */
export function startWalCheckpointer(intervalMs = CHECK_INTERVAL_MS): () => void {
	const stores = new Set<string>();
	let running = false;
	setWalCheckpointer(dbPath => stores.add(dbPath));
	const timer = setInterval(() => {
		if (running) return;
		const due = [...stores].filter(
			store => (statSync(`${store}-wal`, { throwIfNoEntry: false })?.size ?? 0) >= CHECKPOINT_BYTES,
		);
		if (due.length === 0) return;
		running = true;
		checkpoint(due)
			.catch(error => logger.warn("WAL checkpoint failed", { stores: due, error: String(error) }))
			.finally(() => {
				running = false;
			});
	}, intervalMs);
	timer.unref();
	return () => {
		clearInterval(timer);
		setWalCheckpointer(undefined);
	};
}

async function checkpoint(stores: string[]): Promise<void> {
	const host = workerHostEntry();
	const worker = host
		? new Worker(host, { type: "module", argv: [WAL_CHECKPOINT_WORKER_ARG] })
		: new Worker(new URL("./wal-checkpoint-worker.ts", import.meta.url).href, { type: "module" });
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	worker.addEventListener("message", (event: MessageEvent<string | null>) =>
		event.data === null ? resolve() : reject(new Error(event.data)),
	);
	worker.addEventListener("error", (event: ErrorEvent) => reject(event.error ?? new Error(event.message)));
	worker.addEventListener("close", () => reject(new Error("WAL checkpoint worker exited early")));
	try {
		worker.postMessage(stores);
		await promise;
	} finally {
		worker.terminate();
	}
}

/** Bundle probe: the worker empties the WAL of a private store into its database. */
export async function smokeTestWalCheckpointWorker(): Promise<void> {
	await using temp = await TempDir.create("omp-wal-checkpoint-");
	const path = temp.join("store.db");
	using db = new Database(path);
	db.run("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE rows(payload)");
	db.run("INSERT INTO rows VALUES (zeroblob(1048576))");
	await checkpoint([path]);
	if (statSync(path).size < 1048576) throw new Error("WAL checkpoint worker left the rows in the WAL");
}
