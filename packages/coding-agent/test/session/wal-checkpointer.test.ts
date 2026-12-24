import { Database } from "bun:sqlite";
import { afterEach, expect, it } from "bun:test";
import { statSync } from "node:fs";
import { openSqliteDatabaseSync } from "@oh-my-pi/pi-utils/sqlite";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { startWalCheckpointer } from "../../src/session/wal-checkpointer";

let stop: (() => void) | undefined;
afterEach(() => stop?.());

const ROW_BYTES = 1024 * 1024;
const ROWS = 6; // past SQLite's own limit of 1000 pages
// https://www.sqlite.org/fileformat2.html#walformat: the log's header and one frame header.
const WAL_HEADERS_BYTES = 32 + 24;

function openStore(path: string): Database {
	return openSqliteDatabaseSync(path, db => {
		db.run(
			"PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA user_version = 7; CREATE TABLE rows(payload)",
		);
		return db;
	});
}

it("commits past the WAL limit leave the checkpoint to the worker, which keeps every row", async () => {
	await using temp = await TempDir.create("wal-checkpointer-");
	const path = temp.join("store.db");
	stop = startWalCheckpointer(20);
	using db = openStore(path);
	for (let i = 0; i < ROWS; i++) db.run("INSERT INTO rows VALUES (zeroblob(?))", [ROW_BYTES]);
	expect(statSync(path).size).toBeLessThan(ROW_BYTES);

	while (statSync(path).size < ROWS * ROW_BYTES) await Bun.sleep(20);
	db.run("INSERT INTO rows VALUES ('after')");
	expect(db.query("SELECT count(*) AS rows FROM rows").get()).toEqual({ rows: ROWS + 1 });
	expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 7 });
});

it("a checkpointed store is left alone until it is written again", async () => {
	await using temp = await TempDir.create("wal-checkpointer-");
	const path = temp.join("store.db");
	stop = startWalCheckpointer(20);
	using db = openStore(path);
	for (let i = 0; i < ROWS; i++) db.run("INSERT INTO rows VALUES (zeroblob(?))", [ROW_BYTES]);
	// The worker empties the log, then writes one page into it.
	const { page_size } = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!;
	while (statSync(`${path}-wal`).size !== WAL_HEADERS_BYTES + page_size) await Bun.sleep(20);
	const { mtimeMs } = statSync(`${path}-wal`);
	await Bun.sleep(500);
	expect(statSync(`${path}-wal`).mtimeMs).toBe(mtimeMs);
});

it("a reader that stays in the log does not make it grow, and the log is emptied once it leaves", async () => {
	await using temp = await TempDir.create("wal-checkpointer-");
	const path = temp.join("store.db");
	using db = openStore(path);
	using reader = new Database(path, { readonly: true });
	for (let i = 0; i < ROWS; i++) db.run("INSERT INTO rows VALUES (zeroblob(?))", [ROW_BYTES]);
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	stop = startWalCheckpointer(20);
	using writer = openSqliteDatabaseSync(path, opened => opened);
	for (let i = 0; i < ROWS; i++) writer.run("INSERT INTO rows VALUES (zeroblob(?))", [ROW_BYTES]);
	reader.run("BEGIN");
	reader.query("SELECT count(*) FROM rows").get();
	const { mtimeMs, size } = statSync(`${path}-wal`);
	await Bun.sleep(600);
	expect(statSync(`${path}-wal`)).toMatchObject({ mtimeMs, size });

	reader.run("COMMIT");
	while (statSync(`${path}-wal`).size >= size) await Bun.sleep(20);
	expect(writer.query("SELECT count(*) AS rows FROM rows").get()).toEqual({ rows: 2 * ROWS });
});

it("a store opened without a checkpointer still checkpoints itself", async () => {
	await using temp = await TempDir.create("wal-checkpointer-");
	const path = temp.join("store.db");
	using db = openStore(path);
	for (let i = 0; i < ROWS; i++) db.run("INSERT INTO rows VALUES (zeroblob(?))", [ROW_BYTES]);
	expect(statSync(path).size).toBeGreaterThan(ROW_BYTES);
});
