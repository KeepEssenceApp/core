// What a commit costs on a disk: `node dist/bench-commit.mjs [--dir <directory>] [--n <commits>] [--sync full|normal|both]`.
//
// Makes a new database in a directory of its own under --dir (default: $DATA_DIR, else the system's temporary
// directory), with the migrations applied, opened the way the server opens it (NodeD1Database). Then N times the
// commit a save of a text makes (src/handlers/items.ts): one transaction that inserts the item (a body of 2 KB), its
// source tag, the day's count, and writes the answer under the request's idempotency key. Each commit is timed
// alone; the p50, p95 and p99 are printed, once with `synchronous = FULL` (what the server runs with) and once with
// NORMAL, each on a fresh database. Before that, the same number of plain 4 KB appends each followed by an fsync, as
// the measure of the disk itself.
//
// The directory decides the result: it has to be on the disk the data is on (in the image, DATA_DIR is the mounted
// volume). A temporary directory in memory (tmpfs) syncs in no time and says nothing. The directory made is removed
// at the end; nothing else is touched. Not part of the server: nothing starts it.
//
// A run that is killed (SIGKILL, the container removed, the power) cannot remove its directory: `bench-commit-…`
// stays under --dir. The next run prints a line for each one it finds there and leaves it alone (it may belong to a
// run that is still going); removing it is done by hand.
//
// A whole save request is more than this one commit: the rate limit and the claim of the idempotency key are
// commits of their own before it (src/services/guard.ts). The claim is made here too, untimed.
import { closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { NodeD1Database } from "../d1";
import { applyMigrations, readMigrations } from "../migrate";

type Level = "FULL" | "NORMAL";

export interface Timing {
  n: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

/** Nearest rank: the smallest value that at least p percent of the values do not exceed. Milliseconds in and out. */
export function summarize(times: number[]): Timing {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
  return { n: sorted.length, p50: at(50), p95: at(95), p99: at(99), max: sorted[sorted.length - 1]!, mean: sorted.reduce((a, b) => a + b, 0) / sorted.length };
}

const BODY = "The quick brown fox jumps over the lazy dog. ".repeat(46).slice(0, 2048);
const DAY = 86_400_000;

/** N commits like a save's on a new database at `file`; the time of each, in milliseconds. */
export function measureCommits(file: string, migrationsDir: string, level: Level, n: number): { times: number[]; synchronous: number; journalMode: string } {
  const db = new NodeD1Database(file);
  try {
    applyMigrations(db, readMigrations(migrationsDir));
    if (level !== "FULL") db.execute(`PRAGMA synchronous = ${level}`, []);
    const { synchronous, journalMode } = db.durability();
    const t = Date.now();
    db.execute("INSERT INTO users (id, email, created_at) VALUES ('usr_bench', 'bench@example.com', ?)", [t]);
    const times: number[] = [];
    for (let i = 0; i < n; i++) {
      const id = `itm_bench_${i}`;
      const key = `key_${i}`;
      // The claim of the key: a commit of its own in the real request, before the save. Not timed.
      db.execute("INSERT OR IGNORE INTO idempotency (user_id, scope, key_hash, status, created_at) VALUES ('usr_bench', 'save', ?, 0, ?)", [key, t]);
      const statements = [
        db.prepare(
          `INSERT INTO items (id, user_id, kind, url, url_key, title, title_from, site, opening, body, asset_id, source, content_unavailable,
             fetch_state, expiry_days, expires_at, hard_expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(id, "usr_bench", "text", null, `text:${id}`, "A measured save", "derived", null, BODY.slice(0, 200), BODY, null, "web", 0, "none", 30, t + 30 * DAY, t + 365 * DAY, t),
        db.prepare("INSERT INTO item_tags (item_id, user_id, kind, value, set_by) VALUES (?, ?, 'source', ?, 'core')").bind(id, "usr_bench", "web"),
        db.prepare(
          `INSERT INTO daily_counts (user_id, day, source, saved) VALUES (?, ?, ?, 1)
           ON CONFLICT (user_id, day, source) DO UPDATE SET saved = saved + 1`,
        ).bind("usr_bench", "2026-12-05", "web"),
        db.prepare("UPDATE idempotency SET status = ?, body = ? WHERE user_id = ? AND scope = ? AND key_hash = ?").bind(201, `{"result":"saved","id":"${id}"}`, "usr_bench", "save", key),
      ];
      const started = process.hrtime.bigint();
      // Synchronous underneath (BEGIN IMMEDIATE … COMMIT run before batch() returns its promise).
      void db.batch(statements);
      times.push(Number(process.hrtime.bigint() - started) / 1e6);
    }
    const there = db.execute<{ n: number }>("SELECT count(*) AS n FROM items", []).results[0]!.n;
    if (there !== n) throw new Error(`${n} commits were made and ${there} items are there`);
    return { times, synchronous, journalMode };
  } finally {
    db.close();
  }
}

/** N appends of 4 KB to one file, each followed by an fsync: what the disk takes to make a write durable. */
export function measureFsync(file: string, n: number): number[] {
  const block = Buffer.alloc(4096, 1);
  const fd = openSync(file, "w", 0o600);
  try {
    const times: number[] = [];
    for (let i = 0; i < n; i++) {
      const started = process.hrtime.bigint();
      writeSync(fd, block);
      fsyncSync(fd);
      times.push(Number(process.hrtime.bigint() - started) / 1e6);
    }
    return times;
  } finally {
    closeSync(fd);
  }
}

const USAGE = "usage: node dist/bench-commit.mjs [--dir <directory>] [--n <commits, default 1000>] [--sync full|normal|both]";

export function main(argv: string[], print: (line: string) => void = console.log): number {
  let dir = process.env.DATA_DIR || tmpdir();
  let n = 1000;
  let levels: Level[] = ["FULL", "NORMAL"];
  for (let i = 0; i < argv.length; i++) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === "--dir" && value) dir = value;
    else if (flag === "--n" && value && /^[1-9]\d*$/.test(value)) n = Number(value);
    else if (flag === "--sync" && value && ["full", "normal", "both"].includes(value)) levels = value === "both" ? ["FULL", "NORMAL"] : [value.toUpperCase() as Level];
    else {
      console.error(USAGE);
      return 2;
    }
    i++;
  }
  dir = resolve(dir);
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(dir).filter((n) => n.startsWith("bench-commit-")).sort()) {
    print(`found ${join(dir, name)}: left by an earlier run that was killed, or by one still running. Not removed; remove it by hand`);
  }
  const work = mkdtempSync(join(dir, "bench-commit-"));
  const fmt = (ms: number) => ms.toFixed(3).padStart(9);
  const row = (name: string, t: Timing) => `${name.padEnd(28)}${fmt(t.p50)}${fmt(t.p95)}${fmt(t.p99)}${fmt(t.max)}${fmt(t.mean)}`;
  try {
    print(`directory: ${work} (removed at the end)`);
    print(`${n} commits each; milliseconds for one commit`);
    print(`${"".padEnd(28)}${"p50".padStart(9)}${"p95".padStart(9)}${"p99".padStart(9)}${"max".padStart(9)}${"mean".padStart(9)}`);
    print(row("fsync of 4 KB alone", summarize(measureFsync(join(work, "fsync.bin"), n))));
    for (const level of levels) {
      const made = measureCommits(join(work, `${level.toLowerCase()}.sqlite`), resolve(process.env.MIGRATIONS_DIR || "migrations"), level, n);
      print(row(`synchronous = ${level} (${made.synchronous})`, summarize(made.times)));
      if (made.journalMode !== "wal") print(`  journal_mode is ${made.journalMode}, not wal`);
    }
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// Run as a command (the bundle dist/bench-commit.mjs), not when a test imports the functions.
if (/bench-commit\.m?[jt]s$/.test(process.argv[1] ?? "")) process.exit(main(process.argv.slice(2)));
