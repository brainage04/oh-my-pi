/** Worker entry (`__omp_worker_wal_checkpoint`): checkpoints each store path it receives, then replies `null` or the error text. */
import { Database } from "bun:sqlite";
import { parentPort } from "node:worker_threads";
import { checkpointWal } from "@oh-my-pi/pi-utils/sqlite";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";

if (!parentPort) throw new Error("WAL checkpoint worker: missing parent port");
const port = parentPort;

function checkpointStore(path: string): void {
	using db = new Database(path, { readwrite: true, create: false });
	db.run("PRAGMA busy_timeout = 1000; PRAGMA synchronous = NORMAL");
	const commits = () => db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
	const before = commits();
	checkpointWal(db);
	// Emptying the log locks writers out, so it must have nothing left to sync, and it needs every reader out of
	// the log. A commit since, or a reader that stays, leaves it for a later round.
	if (commits() !== before) return;
	db.run("PRAGMA busy_timeout = 0");
	const { busy } = db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()!;
	if (busy) return;
	// The next commit starts the log again and syncs its header. Rewriting the version makes that commit happen
	// here instead of on the UI thread.
	db.run("PRAGMA busy_timeout = 1000");
	db.transaction(() => {
		const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
		db.run(`PRAGMA user_version = ${user_version}`);
	}).immediate();
}

function checkpointStores(paths: unknown): void {
	try {
		for (const path of paths as string[]) checkpointStore(path);
		port.postMessage(null);
	} catch (error) {
		port.postMessage(String(error));
	}
}
const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(checkpointStores);
else port.on("message", checkpointStores);
