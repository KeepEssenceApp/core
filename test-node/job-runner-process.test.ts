// The worker inside the real server process (src/node/server.ts), stopped, killed and switched off: what the stop
// does to the jobs it is running, how long the stop takes, what the next process does with a job whose process died,
// which settings keep the worker and the scheduled work from starting, and that a process which has said that it
// is up can be stopped.
//
// The server is bundled as `npm run build:node` bundles it, through an entry that first registers kinds of jobs of
// the tests' own (fixtures/job-worker-entry.ts): the server has none yet. Rows are put into the jobs table from
// here, on a second connection to the same file, as another process would.
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NodeD1Database } from "../src/node/d1";

let dist: string;
let top: string;
const children: ChildProcess[] = [];
beforeAll(async () => {
  dist = mkdtempSync(join(import.meta.dirname, "..", "node_modules", ".ke-test-jobs-"));
  await build({
    entryPoints: { server: join(import.meta.dirname, "fixtures", "job-worker-entry.ts") },
    outdir: dist, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
  });
});
afterAll(() => rmSync(dist, { recursive: true, force: true }));
beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "ke-jobs-process-"));
});
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  rmSync(top, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: () => T | undefined | null | false, ms: number, name: string): Promise<T> {
  for (const started = Date.now(); Date.now() - started < ms; await sleep(20)) {
    const got = what();
    if (got) return got;
  }
  throw new Error(`waited ${ms} ms in vain for ${name}`);
}

interface Started {
  child: ChildProcess;
  out: () => string;
  exited: Promise<{ status: number | null; signal: string | null; at: number }>;
  /** The lines the tests' handlers print when they start: kind, ref, the lease's number, the failures before, when. */
  runs: () => { kind: string; ref: string; seq: number; attempts: number; at: number }[];
}

/**
 * A server on `data` (default: this test's own directory), up when it says that it listens or, as a worker, that it has no port.
 * By then it listens to SIGTERM, a worker too since core#258: the last case of this file holds that.
 */
async function start(settings: Record<string, string> = {}, data = join(top, "data")): Promise<Started> {
  const child = spawn(process.execPath, [join(dist, "server.mjs")], {
    env: {
      PATH: process.env.PATH ?? "", DATA_DIR: data, PORT: "0", JOBS: "1",
      MIGRATIONS_DIR: join(import.meta.dirname, "..", "migrations"), ALLOW_HTTP: "1", APP_ORIGIN: "http://127.0.0.1",
      ADMIN_SECRET: "jobs-test-admin-secret", SIGNING_KEY: "jobs-test-signing-key-0123456789abcdef0123456789abcdef", ...settings,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let out = "";
  child.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString()));
  child.stderr!.on("data", (chunk: Buffer) => (out += chunk.toString()));
  let gone = false;
  const exited = new Promise<{ status: number | null; signal: string | null; at: number }>((done) =>
    child.on("close", (status, signal) => ((gone = true), done({ status, signal, at: Date.now() }))),
  );
  const started: Started = {
    child,
    out: () => out,
    exited,
    runs: () =>
      [...out.matchAll(/^job-started (\S+) (\S+) seq=(\d+) attempts=(\d+) at=(\d+)$/gm)].map((m) => ({ kind: m[1]!, ref: m[2]!, seq: Number(m[3]), attempts: Number(m[4]), at: Number(m[5]) })),
  };
  await until(() => gone || /listening on http|keepessence core worker: no port/.test(out), 15_000, `the server to start:\n${out}`);
  return started;
}

/** Another connection to the database of `data`: what another process sees and writes. */
function database(data = join(top, "data")) {
  const db = new NodeD1Database(join(data, "core.sqlite"));
  return {
    all: (sql: string, ...values: unknown[]) => db.execute<Record<string, any>>(sql, values).results,
    job: (ref: string) => db.execute<Record<string, any>>("SELECT * FROM jobs WHERE ref = ?", [ref]).results[0],
    state: (prefix: string) => db.execute<{ key: string }>("SELECT key FROM core_state WHERE key LIKE ? ORDER BY key", [prefix + "%"]).results.map((r) => r.key),
    /** A job that is due now, queued as its kind would queue it. `sent_at` is filled, to see who empties it. */
    queue: (kind: string, ref: string, payload: unknown = {}) =>
      db.execute("INSERT INTO jobs (lane, kind, ref, run_after, max_attempts, sent_at, payload, created_at) VALUES ('ingest', ?, ?, ?, 3, 1, ?, ?)", [kind, ref, Date.now(), JSON.stringify(payload), Date.now()]),
    close: () => db.close(),
  };
}

describe("SIGTERM with jobs running", () => {
  it("nothing more is taken; a job that ends in time is done; one that hangs is given back after STOP_JOBS_MS (5 s), and the process exits 0 well inside STOP_REQUESTS_MS", async () => {
    const s = await start();
    const db = database();
    try {
      db.queue("t.hang", "hangs");
      db.queue("t.slow", "ends-in-time", { ms: 1500 });
      await until(() => s.runs().length === 2, 5000, "both jobs to start");
      const before = db.job("hangs")!;
      expect(before).toMatchObject({ lease_seq: 1, attempts: 0 });
      expect(before.locked_by).toMatch(/^worker-\d+-\d+$/);

      const signalled = Date.now();
      s.child.kill("SIGTERM");
      await sleep(200);
      // Queued after the signal, due at once, with seconds of the process's life left: it is not taken.
      db.queue("t.slow", "after-the-signal", { ms: 0 });
      const exit = await s.exited;
      const took = exit.at - signalled;
      // For the record of a run: KE_MEASURE names a file, and the time from the signal to the exit is added to it.
      if (process.env.KE_MEASURE) appendFileSync(process.env.KE_MEASURE, `SIGTERM with a job that hangs: exit ${took} ms after the signal (STOP_JOBS_MS 5000, STOP_REQUESTS_MS 10000)\n`);

      expect(exit).toMatchObject({ status: 0, signal: null });
      expect(took).toBeGreaterThanOrEqual(4900);
      expect(took).toBeLessThan(7000);
      expect(s.out()).toContain(`1 job(s) still running after 5000 ms: given back (${before.id} t.hang)`);
      // The one that ended in time, 1.5 s into the stop: done, with its one result.
      expect(db.job("ends-in-time")).toBeUndefined();
      expect(db.state("result:ends-in-time")).toEqual(["result:ends-in-time:1"]);
      // The one that hung: given back. Not a failure, due when it was, and marked as not sent.
      expect(db.job("hangs")).toMatchObject({ locked_by: null, locked_until: null, attempts: 0, last_error: null, sent_at: null, run_after: before.run_after, lease_seq: 1, dead_at: null });
      expect(db.job("after-the-signal")).toMatchObject({ locked_by: null, lease_seq: 0, attempts: 0, sent_at: 1 });
      expect(s.runs().map((r) => r.ref).sort()).toEqual(["ends-in-time", "hangs"]);

      // The next process goes on with both at once: neither waited for a lease to run out.
      const next = await start();
      await until(() => next.runs().length === 2, 5000, "the next process to take both");
      expect(next.runs().map((r) => `${r.ref} seq=${r.seq} attempts=${r.attempts}`).sort()).toEqual(["after-the-signal seq=1 attempts=0", "hangs seq=2 attempts=0"]);
    } finally {
      db.close();
    }
  }, 40_000);

  it("STOP_JOBS_MS not less than STOP_REQUESTS_MS: half of STOP_REQUESTS_MS is used, and a line at the start says so", async () => {
    const s = await start({ STOP_REQUESTS_MS: "2000", STOP_JOBS_MS: "9000" });
    const db = database();
    try {
      expect(s.out()).toContain("STOP_JOBS_MS (9000) is not less than STOP_REQUESTS_MS (2000): 1000 is used");
      db.queue("t.hang", "hangs");
      await until(() => s.runs().length === 1, 5000, "the job to start");
      const signalled = Date.now();
      s.child.kill("SIGTERM");
      const exit = await s.exited;
      expect(exit).toMatchObject({ status: 0, signal: null });
      expect(exit.at - signalled).toBeGreaterThanOrEqual(900);
      expect(exit.at - signalled).toBeLessThan(2000);
      expect(s.out()).toContain("1 job(s) still running after 1000 ms: given back");
      expect(db.job("hangs")).toMatchObject({ locked_by: null, attempts: 0, sent_at: null });
    } finally {
      db.close();
    }
  });

  it("with no job running the stop is as quick as before", async () => {
    const s = await start();
    const signalled = Date.now();
    s.child.kill("SIGTERM");
    const exit = await s.exited;
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(exit.at - signalled).toBeLessThan(1500);
  });
});

describe("a process killed with a job in its hands", () => {
  it("the next process takes the job over when its lease has run out: one failure, done only after the wait, one result", async () => {
    const LEASE = 1500;
    const WAIT = 1000;
    const settings = { TEST_LEASE_MS: String(LEASE), TEST_BACKOFF_MS: String(WAIT) };
    const first = await start(settings);
    const db = database();
    try {
      db.queue("t.slow", "half-done", { ms: 600 });
      await until(() => first.runs().length === 1, 5000, "the job to start");
      const held = db.job("half-done")!;
      first.child.kill("SIGKILL");
      expect(await first.exited).toMatchObject({ status: null, signal: "SIGKILL" });
      expect(db.job("half-done")).toMatchObject({ locked_by: held.locked_by, lease_seq: 1, attempts: 0 });
      expect(db.state("result:")).toEqual([]);

      const second = await start(settings);
      // Taken over: put back with one failure, and not run yet.
      const putBack = await until(() => {
        const row = db.job("half-done");
        return row && row.attempts === 1 ? row : undefined;
      }, 6000, "the lease to be taken over");
      expect(putBack).toMatchObject({ locked_by: null, locked_until: null, last_error: "the lease ran out", sent_at: null, dead_at: null, lease_seq: 1 });
      expect(putBack.run_after).toBeGreaterThanOrEqual(held.locked_until + WAIT);
      expect(second.runs()).toEqual([]);

      await until(() => db.job("half-done") === undefined, 8000, "the job to be done");
      const runs = second.runs();
      expect(runs).toMatchObject([{ ref: "half-done", seq: 2, attempts: 1 }]);
      // Not when the lease ran out: after the wait that follows a failure.
      expect(runs[0]!.at).toBeGreaterThanOrEqual(putBack.run_after);
      expect(db.state("result:")).toEqual(["result:half-done:2"]);
    } finally {
      db.close();
    }
  }, 40_000);

  it("a job that kills its process every time is given up after the third time, in the batch that says so, and never comes again", async () => {
    const LEASE = 800;
    const WAIT = 300;
    const settings = { TEST_LEASE_MS: String(LEASE), TEST_BACKOFF_MS: String(WAIT) };
    // What the container does: the process is started again each time it dies.
    let server = await start(settings);
    const db = database();
    const deaths: { seq: number; attempts: number }[] = [];
    try {
      db.queue("t.kill", "killer");
      for (let death = 1; death <= 3; death++) {
        const exit = await Promise.race([server.exited, sleep(15_000).then(() => null)]);
        expect(exit, `death ${death}:\n${server.out()}`).toMatchObject({ status: null, signal: "SIGKILL" });
        const runs = server.runs();
        expect(runs.length).toBe(1);
        deaths.push({ seq: runs[0]!.seq, attempts: runs[0]!.attempts });
        expect(db.job("killer")).toMatchObject({ lease_seq: death, attempts: death - 1, dead_at: null });
        expect(db.state("dead:")).toEqual([]);
        server = await start(settings);
      }
      expect(deaths).toEqual([{ seq: 1, attempts: 0 }, { seq: 2, attempts: 1 }, { seq: 3, attempts: 2 }]);
      // The fourth process finds the lease run out for the third time: the limit. It gives the job up without running it.
      const dead = await until(() => {
        const row = db.job("killer");
        return row && row.dead_at !== null ? row : undefined;
      }, 6000, "the job to be given up");
      expect(dead).toMatchObject({ attempts: 3, lease_seq: 3, locked_by: null, last_error: "the lease ran out" });
      expect(db.state("dead:")).toEqual(["dead:killer"]);
      // And it stays that way, for longer than a lease and a wait together.
      await sleep(2 * (LEASE + WAIT));
      expect(server.runs()).toEqual([]);
      expect(server.child.exitCode).toBeNull();
      expect(db.job("killer")).toMatchObject({ attempts: 3, lease_seq: 3, dead_at: dead.dead_at });
    } finally {
      db.close();
    }
  }, 60_000);
});

describe("what keeps the worker from starting", () => {
  it("JOBS not 1, CRON=0, ROLE=api: a job that is due is not taken; with none of these it is", async () => {
    const cases: [string, Record<string, string>, boolean][] = [
      ["as set", {}, true],
      ["JOBS=0", { JOBS: "0" }, false],
      ["JOBS unset", { JOBS: "" }, false],
      ["CRON=0", { CRON: "0" }, false],
      ["ROLE=api", { ROLE: "api" }, false],
      ["ROLE=worker, CRON=0", { ROLE: "worker", CRON: "0" }, false],
      ["ROLE=worker", { ROLE: "worker" }, true],
    ];
    const servers = await Promise.all(cases.map(([name, settings], i) => start(settings, join(top, `data-${i}`)).then((s) => ({ name, s, db: database(join(top, `data-${i}`)) }))));
    try {
      for (const { db } of servers) db.queue("t.slow", "due", { ms: 0 });
      // More than three of the worker's looks.
      await sleep(3500);
      for (const [i, { name, s, db }] of servers.entries()) {
        const taken = cases[i]![2];
        expect(s.child.exitCode, name).toBeNull();
        expect(s.runs().length, name).toBe(taken ? 1 : 0);
        if (taken) expect(db.job("due"), name).toBeUndefined();
        else expect(db.job("due"), name).toMatchObject({ locked_by: null, lease_seq: 0, attempts: 0 });
      }
    } finally {
      for (const { db } of servers) db.close();
    }
  }, 40_000);

  it("ROLE=worker listens on no port, says so, and stops with status 0; any other word for ROLE stops the start", async () => {
    // A port that is free now: the worker is told to use it, and must not.
    const port = await new Promise<number>((found) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => found(port));
      });
    });
    const s = await start({ ROLE: "worker", PORT: String(port) });
    expect(s.out()).toContain("keepessence core worker: no port (ROLE=worker), scheduled work on, jobs on");
    expect(s.out()).not.toContain("listening on");
    const refused = await new Promise<boolean>((done) => {
      const socket = connect(port, "127.0.0.1");
      socket.on("connect", () => (socket.destroy(), done(false)));
      socket.on("error", () => done(true));
    });
    expect(refused).toBe(true);
    // The worker used to write the line above in the middle of its start, before the two lines that listen to
    // SIGTERM and SIGINT (src/node/server.ts). A signal that came in between ended the process by the signal, with
    // no status: seen once on CI, where the process was held up right there (core#255). Since core#258 the line is
    // the last thing of the start, which the last case of this file holds. This case still waits, as it has since
    // core#255, for something that happens only once the start has run to its end: a job that is due is taken and
    // its handler starts. It does not wait for a length of time: on a machine that is busy enough no number of
    // milliseconds is long enough.
    const db = database();
    try {
      db.queue("t.slow", "after-the-start", { ms: 0 });
      await until(() => s.runs().length === 1, 5000, "the worker to take a job, which it does only after its start has run to its end");
    } finally {
      db.close();
    }
    s.child.kill("SIGTERM");
    expect(await s.exited).toMatchObject({ status: 0, signal: null });

    const wrong = await start({ ROLE: "wroker" });
    expect(await wrong.exited).toMatchObject({ status: 1 });
    expect(wrong.out()).toContain('ROLE is "wroker": it has to be all, api or worker');
  });

  it("each ROLE writes with synchronous FULL (2) and secure_delete on; the scheduled work runs for all and worker, not for api", async () => {
    const roles = ["all", "api", "worker"];
    const servers = await Promise.all(roles.map((role) => start({ ROLE: role }, join(top, role))));
    for (const [i, s] of servers.entries()) expect(s.out(), roles[i]).toMatch(/database \S+: journal_mode wal, synchronous 2, secure_delete 1\n/);
    // The scheduled work claims its minute in core_state when the minute begins.
    const wait = 60_000 - (Date.now() % 60_000) + 2500;
    await sleep(wait);
    const claimed = roles.map((role) => {
      const db = database(join(top, role));
      try {
        return db.all("SELECT key FROM core_state WHERE key LIKE 'cron.%' ORDER BY key").map((r) => r.key as string);
      } finally {
        db.close();
      }
    });
    expect(claimed[0]!.length).toBeGreaterThan(0);
    expect(claimed[1]).toEqual([]);
    expect(claimed[2]).toEqual(claimed[0]);
  }, 90_000);
});

describe("the line that says the process is up", () => {
  it("is written once the process listens to SIGTERM: sent that signal at the moment it has written the line, each ROLE stops with status 0", async () => {
    // The process sends the signal to itself, at the moment it has written the line, and says on stderr that it
    // does (TEST_SIGTERM_AT_UP_LINE in fixtures/job-worker-entry.ts). A test that reads the line and then sends
    // the signal is always later than that: it sees a start that says "up" too early only when the process
    // happens to be held up in between, which was once in hundreds of runs (core#258).
    const roles = ["worker", "all", "api"];
    const servers = await Promise.all(roles.map((role) => start({ ROLE: role, TEST_SIGTERM_AT_UP_LINE: "1" }, join(top, role))));
    const read = await Promise.all(
      servers.map(async (s, i) => {
        const { status, signal } = await s.exited;
        const up = s.out().search(/listening on http|keepessence core worker: no port/);
        return {
          role: roles[i],
          saidUp: up !== -1,
          sentItselfTheSignal: s.out().includes("job-worker-entry: the line that says it is up is written, SIGTERM to this process now\n"),
          thenSaidStopping: up !== -1 && s.out().includes("SIGTERM: stopping", up),
          status,
          signal,
        };
      }),
    );
    expect(read).toEqual(roles.map((role) => ({ role, saidUp: true, sentItselfTheSignal: true, thenSaidStopping: true, status: 0, signal: null })));
  });
});
