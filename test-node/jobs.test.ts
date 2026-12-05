// Leases of the jobs table (src/services/jobs.ts) across connections and processes on one database file: a row goes
// to one side only. The statements themselves are tested on both runtimes in test/jobs.test.ts.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { advance, now } from "../src/clock";
import type { Env } from "../src/env";
import { NodeD1Database } from "../src/node/d1";
import { applyMigrations, readMigrations } from "../src/node/migrate";
import { doneStatement, holderWrite, queueJob, renewStatement, takeJobs, type JobKinds, type Lease } from "../src/services/jobs";

const KINDS: JobKinds = { "t.work": { lane: "ingest", maxAttempts: 3, backoff: [60_000] } };
const LEASE = 60_000;

let dir: string;
let file: string;
// What is tested here is who gets a row, not that a commit reaches the disk: these connections (and the two processes
// below) turn `synchronous` off for themselves, so that the hundreds of commits take the same time on a disk as in
// memory. The server's own setting is not touched.
const UNSYNCED = "PRAGMA synchronous = OFF";
const open = () => {
  const db = new NodeD1Database(file);
  db.execute(UNSYNCED, []);
  return db;
};
const envOf = (db: NodeD1Database) => ({ DB: db }) as unknown as Env;
const take = (db: NodeD1Database, holder: string, limit: number) => takeJobs(envOf(db), { lane: "ingest", holder, leaseMs: LEASE, limit, perUser: 4 }, KINDS);
const fill = async (db: NodeD1Database, n: number) => void (await db.batch(Array.from({ length: n }, (_, i) => queueJob(envOf(db), "t.work", { ref: "r" + i }, KINDS) as never)));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ke-jobs-"));
  file = join(dir, "core.sqlite");
  const db = open();
  applyMigrations(db, readMigrations("migrations"));
  db.close();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("two connections to one database file", () => {
  it("taking at the same time: each row goes to one of them, and all of them are taken", async () => {
    const a = open();
    const b = open();
    try {
      await fill(a, 200);
      const got: Record<string, Lease[]> = { a: [], b: [] };
      for (let round = 0; round < 200; round++) {
        // Both ask in the same turn of the event loop, in either order, for different amounts.
        const pair = round % 2 === 0 ? [["a", a, 3], ["b", b, 2]] as const : [["b", b, 3], ["a", a, 1]] as const;
        const taken = await Promise.all(pair.map(([who, db, limit]) => take(db, who, limit).then((leases) => got[who]!.push(...leases) && leases.length)));
        if (taken.every((n) => !n)) break;
      }
      const ids = [...got.a!, ...got.b!].map((l) => l.id);
      expect(ids.length).toBe(200);
      expect(new Set(ids).size).toBe(200);
      expect(got.a!.length).toBeGreaterThan(0);
      expect(got.b!.length).toBeGreaterThan(0);
      // What the table says agrees with what each side was told.
      const held = a.execute<{ locked_by: string; n: number }>("SELECT locked_by, count(*) AS n FROM jobs WHERE lease_seq = 1 GROUP BY locked_by ORDER BY locked_by", []).results;
      expect(held).toEqual([{ locked_by: "a", n: got.a!.length }, { locked_by: "b", n: got.b!.length }]);
    } finally {
      a.close();
      b.close();
    }
  });

  it("a lease renewed on one connection is not taken over on the other; one that ran out is", async () => {
    const a = open();
    const b = open();
    try {
      await fill(a, 2);
      const [kept, lost] = await take(a, "a", 2);
      advance(LEASE - 1);
      expect(await holderWrite(envOf(a), kept!, "renew", [renewStatement(envOf(a), kept!, now() + 10 * LEASE)])).toBe(true);
      advance(1);
      expect(await take(b, "b", 5)).toEqual([]);
      const row = (id: number) => b.execute<Record<string, unknown>>("SELECT locked_by, lease_seq, attempts FROM jobs WHERE id = ?", [id]).results[0];
      expect(row(kept!.id)).toEqual({ locked_by: "a", lease_seq: 1, attempts: 0 });
      expect(row(lost!.id)).toEqual({ locked_by: null, lease_seq: 1, attempts: 1 });
      advance(60_000);
      expect((await take(b, "b", 5)).map((l) => [l.id, l.lease_seq])).toEqual([[lost!.id, 2]]);
      // a still finishes the one it kept, and cannot finish the one b now holds.
      expect(await holderWrite(envOf(a), kept!, "done", [doneStatement(envOf(a), kept!)])).toBe(true);
      expect(await holderWrite(envOf(a), lost!, "done", [doneStatement(envOf(a), lost!)])).toBe(false);
      expect(row(lost!.id)).toEqual({ locked_by: "b", lease_seq: 2, attempts: 1 });
    } finally {
      a.close();
      b.close();
    }
  });

  it("the statements that take work read the indexes made for them", async () => {
    const db = open();
    try {
      // The statements as takeJobs prepares them, with a lease that ran out so that all of them are prepared.
      await fill(db, 3);
      await take(db, "a", 1);
      advance(LEASE);
      const seen: string[] = [];
      const spied = { prepare: (sql: string) => (seen.push(sql), db.prepare(sql)), batch: (list: never[]) => db.batch(list) } as unknown as D1Database;
      await takeJobs({ DB: spied } as unknown as Env, { lane: "ingest", holder: "b", leaseMs: LEASE, limit: 5, perUser: 4 }, KINDS);
      const plan = (sql: string) => db.execute<{ detail: string }>("EXPLAIN QUERY PLAN " + sql.replace(/\?\d*/g, "NULL"), []).results.map((r) => r.detail).join(" | ");
      const [ranOut, putBack, taking] = [seen[0]!, seen[1]!, seen[seen.length - 1]!];
      expect(seen.length).toBe(3);
      // Leases that ran out: only the rows that have a lease are read.
      expect(ranOut).toMatch(/^SELECT /);
      expect(plan(ranOut)).toMatch(/^SEARCH jobs USING INDEX jobs_leased \(locked_until>\? AND locked_until<\?\)/);
      expect(plan(ranOut)).not.toMatch(/TEMP B-TREE/); // and they come in the order of the index
      expect(plan(putBack)).toMatch(/SEARCH jobs USING INTEGER PRIMARY KEY/);
      // What is due in the lane, and how much of each account is held.
      expect(taking).toMatch(/^UPDATE jobs SET locked_by/);
      expect(plan(taking)).toMatch(/SEARCH j USING INDEX jobs_due \(lane=\?\)/);
      expect(plan(taking)).toMatch(/SEARCH o USING INDEX jobs_user \(user_id=\? AND lane=\?\)/);
      expect(plan(taking)).not.toMatch(/SCAN (jobs|j|o|u)\b/);
      // Queueing finds the row that is already there through the index that makes it one.
      expect(plan("SELECT 1 FROM jobs WHERE kind = 'a' AND user_id = 'b' AND ref = 'c' AND dead_at IS NULL")).toMatch(/jobs_dedupe/);
    } finally {
      db.close();
    }
  });
});

describe("two processes on one database file", () => {
  // A process that does what a worker will do: takes up to five rows, writes down which it got, and finishes each in
  // the same batch, until the table is empty.
  let dist: string;
  beforeAll(async () => {
    dist = mkdtempSync(join(import.meta.dirname, "..", "node_modules", ".ke-test-jobs-"));
    await build({
      stdin: {
        resolveDir: join(import.meta.dirname, "..", "src", "node"),
        loader: "ts",
        contents: `
          import { NodeD1Database } from "./d1";
          import { doneStatement, holderWrite, leaseHolds, takeJobs } from "../services/jobs";
          const [file, startAt] = [process.argv[2]!, Number(process.argv[3])];
          const KINDS = ${JSON.stringify(KINDS)};
          const db = new NodeD1Database(file);
          db.execute(${JSON.stringify(UNSYNCED)}, []);
          const env = { DB: db } as any;
          const wait = startAt - Date.now();
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          let done = 0;
          let refused = 0;
          while (Number(db.execute("SELECT count(*) AS n FROM jobs", []).results[0]!.n) > 0) {
            const leases = await takeJobs(env, { lane: "ingest", holder: "pid-" + process.pid, leaseMs: 60000, limit: 5, perUser: 4 }, KINDS);
            for (const lease of leases) {
              const holds = leaseHolds(lease);
              const ok = await holderWrite(env, lease, "done", [
                db.prepare("INSERT INTO ran (job, pid) SELECT ?, ? WHERE " + holds.sql).bind(lease.id, process.pid, ...holds.binds) as any,
                doneStatement(env, lease),
              ]);
              if (ok) done++; else refused++;
            }
            await new Promise((r) => setImmediate(r));
          }
          db.close();
          console.log(JSON.stringify({ done, refused }));
        `,
      },
      outfile: join(dist, "worker.mjs"), bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
    });
  });
  afterAll(() => rmSync(dist, { recursive: true, force: true }));

  it("every row is done once, by one of them", async () => {
    const db = open();
    db.script("CREATE TABLE ran (job INTEGER, pid INTEGER)");
    const jobs = 400;
    // The rows are due on the real clock the two processes read: this test's own clock stands still in the past.
    await fill(db, jobs);
    const startAt = Date.now() + 1500;
    const run = () =>
      new Promise<{ status: number | null; done: number; refused: number }>((finish) => {
        const child = spawn(process.execPath, [join(dist, "worker.mjs"), file, String(startAt)], { stdio: ["ignore", "pipe", "inherit"] });
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
        child.on("close", (status) => finish({ status, ...(status === 0 ? (JSON.parse(out) as { done: number; refused: number }) : { done: 0, refused: 0 }) }));
      });
    try {
      const [one, two] = await Promise.all([run(), run()]);
      expect([one.status, two.status]).toEqual([0, 0]);
      expect([one.refused, two.refused]).toEqual([0, 0]);
      expect(one.done + two.done).toBe(jobs);
      const ran = db.execute<{ job: number; n: number }>("SELECT job, count(*) AS n FROM ran GROUP BY job", []).results;
      expect(ran.length).toBe(jobs);
      expect(ran.filter((r) => r.n !== 1)).toEqual([]);
      expect(db.execute<{ n: number }>("SELECT count(*) AS n FROM jobs", []).results[0]!.n).toBe(0);
    } finally {
      db.close();
    }
  });
});
