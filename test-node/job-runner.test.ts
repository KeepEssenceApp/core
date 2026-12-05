// The worker of a process (src/node/job-runner.ts): how much it takes, when it writes, and how it stops. With the
// tests' own kinds and handlers: none is registered in the server yet. One run of one job is tested on both runtimes
// in test/job-runner.test.ts; a real process that is stopped or killed, in test-node/job-runner-process.test.ts.
import { appendFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { advance, MINUTE, now, SECOND } from "../src/clock";
import type { NodeD1Database } from "../src/node/d1";
import { JobRunner } from "../src/node/job-runner";
import { wakeJobs, type JobEnd, type JobHandlers, type JobResult, type LaneLimits } from "../src/services/job-runner";
import { LEASE_RAN_OUT, PUT_OFF, queueJob, WAIT_MAX, type JobKinds, type Lane, type Lease, type NewJob } from "../src/services/jobs";
import { ADMIN, call, db, makeEnv, signIn } from "../test/helpers";

const env = makeEnv();
const commits = () => (env.DB as unknown as NodeD1Database).commits();

const KINDS: JobKinds = {
  "t.page": { lane: "ingest", maxAttempts: 3, backoff: [MINUTE, 5 * MINUTE] },
  "t.read": { lane: "reader", maxAttempts: 3, backoff: [MINUTE] },
  "t.account": { lane: "model", ...PUT_OFF, jitter: 0 },
};
const LANES: Record<Lane, LaneLimits> = {
  ingest: { limit: 16, perUser: 4, leaseMs: 60 * SECOND },
  reader: { limit: 2, perUser: 1, leaseMs: 60 * SECOND },
  model: { limit: 2, perUser: 1, leaseMs: 180 * SECOND },
  deliver: { limit: 8, perUser: 1, leaseMs: 60 * SECOND },
  maint: { limit: 1, perUser: 1, leaseMs: 10 * MINUTE },
};

const queue = async (kind: string, jobs: NewJob[]) => void (await env.DB.batch(jobs.map((job) => queueJob(env, kind, job, KINDS))));
const rows = (where = "1") => db(env, `SELECT * FROM jobs WHERE ${where} ORDER BY id`);
const turn = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function until(what: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  for (const started = Date.now(); Date.now() - started < ms; await turn()) if (await what()) return;
  throw new Error("waited in vain");
}

/** Handlers that wait until the test lets each job end, and say what is running. */
function gated() {
  const open = new Map<number, { lease: Lease; end: (r: JobResult) => void; fail: (e: Error) => void; signal: AbortSignal }>();
  let most = 0;
  const started: Lease[] = [];
  const handler = {
    timeoutMs: 30_000,
    run: (job: { lease: Lease; signal: AbortSignal }) =>
      new Promise<JobResult>((end, fail) => {
        open.set(job.lease.id, { lease: job.lease, end, fail, signal: job.signal });
        started.push(job.lease);
        most = Math.max(most, open.size);
      }),
  };
  const handlers: JobHandlers = { "t.page": handler, "t.read": handler, "t.account": handler };
  return {
    handlers,
    started,
    running: () => [...open.values()].map((o) => o.lease),
    most: () => most,
    signalOf: (id: number) => open.get(id)!.signal,
    finish: (id: number, r?: JobResult) => {
      open.get(id)!.end(r);
      open.delete(id);
    },
  };
}

let runner: JobRunner | undefined;
const ends: [number, JobEnd][] = [];
/** A worker that looks only when the test says so, unless `lookMs` is given. */
function worker(handlers: JobHandlers, o: { lookMs?: number; holder?: string; lanes?: Record<Lane, LaneLimits> } = {}): JobRunner {
  runner = new JobRunner(env, { kinds: KINDS, handlers, lanes: o.lanes ?? LANES, lookMs: o.lookMs ?? 3_600_000, holder: o.holder ?? "w1", onEnd: (lease, end) => ends.push([lease.id, end]) });
  return runner;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await runner?.stop(0);
  runner = undefined;
  ends.length = 0;
});

describe("how much a worker takes", () => {
  it("never more of a lane at a time than the lane's limit, and the rest as room is made", async () => {
    await queue("t.read", Array.from({ length: 7 }, (_, i) => ({ ref: "r" + i })));
    const g = gated();
    const w = worker(g.handlers);
    await w.look();
    expect(w.running("reader")).toBe(2);
    await w.look();
    await w.look();
    expect(g.running().length).toBe(2);
    // Each job that ends makes room, and the worker takes the next by itself, without waiting for its next second.
    for (let done = 0; done < 7; done++) {
      await until(() => g.running().length > 0);
      g.finish(g.running()[0]!.id);
    }
    await until(async () => (await rows()).length === 0);
    expect(g.most()).toBe(2);
    expect(g.started.length).toBe(7);
    expect(ends.map(([, end]) => end)).toEqual(Array(7).fill("done"));
  });

  it("two lanes do not share a limit", async () => {
    await queue("t.read", Array.from({ length: 3 }, (_, i) => ({ ref: "r" + i })));
    await queue("t.page", Array.from({ length: 20 }, (_, i) => ({ ref: "p" + i })));
    const g = gated();
    const w = worker(g.handlers);
    await w.look();
    expect(w.running("reader")).toBe(2);
    expect(w.running("ingest")).toBe(16);
    expect(w.running("model")).toBe(0);
  });

  it("one account with ten due and one with two: four and two in the first look, and none of the first until one of its four is done", async () => {
    const ann = (await signIn(env, "ann@example.com")).userId;
    const bob = (await signIn(env, "bob@example.com")).userId;
    await queue("t.page", Array.from({ length: 10 }, (_, i) => ({ userId: ann, ref: "a" + i })));
    await queue("t.page", Array.from({ length: 2 }, (_, i) => ({ userId: bob, ref: "b" + i })));
    const g = gated();
    const w = worker(g.handlers);
    await w.look();
    const byUser = () => {
      const n: Record<string, number> = { [ann]: 0, [bob]: 0 };
      for (const lease of g.running()) n[lease.user_id]!++;
      return [n[ann], n[bob]];
    };
    expect(byUser()).toEqual([4, 2]);
    // There is room in the lane (6 of 16), and six of the first account's are due. They stay.
    await w.look();
    await w.look();
    expect(byUser()).toEqual([4, 2]);
    expect(g.started.length).toBe(6);
    // The second account's two end: nothing more of the first is taken for that.
    for (const lease of g.running().filter((l) => l.user_id === bob)) g.finish(lease.id);
    await until(() => ends.length === 2);
    await w.look();
    expect(byUser()).toEqual([4, 0]);
    // One of the first account's ends: exactly one more of its own is taken.
    g.finish(g.running()[0]!.id);
    await until(() => g.started.length === 7);
    await w.look();
    expect(byUser()).toEqual([4, 0]);
    expect(g.started.slice(6).map((l) => l.user_id)).toEqual([ann]);
  });

  it("ten rows due at once are taken with one commit", async () => {
    await queue("t.page", Array.from({ length: 10 }, (_, i) => ({ ref: "p" + i })));
    const g = gated();
    const w = worker(g.handlers);
    const before = commits();
    await w.look();
    expect(w.running("ingest")).toBe(10);
    expect(commits() - before).toBe(1);
    expect((await rows("locked_by = 'w1' AND lease_seq = 1")).length).toBe(10);
  });

  it("a handler past its hard limit: one failure, the lease given back, and the lane has its room again", async () => {
    await queue("t.read", [{ ref: "stuck" }]);
    const handlers: JobHandlers = { ...gated().handlers, "t.read": { timeoutMs: 50, run: () => new Promise<JobResult>(() => {}) } };
    const w = worker(handlers);
    await w.look();
    expect(w.running("reader")).toBe(1);
    await until(() => ends.length === 1);
    expect(ends[0]![1]).toBe("timed out");
    expect(w.running("reader")).toBe(0);
    expect(await rows()).toMatchObject([{ ref: "stuck", attempts: 1, last_error: "ran out of time (50 ms)", locked_by: null, locked_until: null, run_after: now() + MINUTE, dead_at: null }]);
  });

  it("a kind with no handler is refused when the worker is made, not when its first job comes", () => {
    expect(() => new JobRunner(env, { kinds: KINDS, handlers: {} })).toThrow("the kind of job t.page has no handler");
  });

  it("a kind whose table of waits or jitter is wrong is refused when the worker is made, and the message says which", () => {
    const g = gated();
    const made = (kind: Partial<JobKinds[string]>) => () => new JobRunner(env, { kinds: { ...KINDS, "t.page": { ...KINDS["t.page"]!, ...kind } }, handlers: g.handlers });
    for (const [kind, wait] of [[{ backoff: [0] }, "0"], [{ backoff: [MINUTE, 0] }, "0"], [{ backoff: [-1] }, "-1"], [{ backoff: [Number.NaN] }, "NaN"], [{ backoff: [Infinity] }, "Infinity"], [{ backoff: [1e300] }, "1e+300"], [{ backoff: [WAIT_MAX + 1] }, String(WAIT_MAX + 1)], [{ backoff: [MINUTE, undefined as unknown as number] }, "undefined"], [{ backoff: ["60000" as unknown as number] }, "60000"]] as const) {
      expect(made({ backoff: [...kind.backoff] }), JSON.stringify(kind)).toThrow(`the kind of job t.page has a wait of ${wait} after a failure: every wait must be a number of ms more than 0 and no more than 604800000 (7 days)`);
    }
    for (const jitter of [1, -0.1, Number.NaN]) {
      expect(made({ jitter }), String(jitter)).toThrow(`the kind of job t.page has a jitter of ${jitter}: it must be 0 or more and less than 1`);
    }
    // A small wait is a wait (what comes out of it is 1 ms at the least: test/jobs.test.ts), and so is the default when no wait is named.
    expect(made({ backoff: [1], jitter: 0.99 })).not.toThrow();
    expect(made({ backoff: [0.4] })).not.toThrow();
    expect(made({ backoff: [] })).not.toThrow();
    expect(made({ backoff: [WAIT_MAX] })).not.toThrow();
  });
});

describe("the numbers of the lanes are runtime settings", () => {
  const save = (body: unknown) => call(env, "PUT", "/admin/assistants/settings", { headers: { authorization: `Bearer ${ADMIN}` }, body });

  it("with nothing set they are the lanes' own; a change applies to the worker of the process that saved it at once", async () => {
    await queue("t.read", Array.from({ length: 6 }, (_, i) => ({ ref: "r" + i })));
    const g = gated();
    // No fixed numbers: this worker reads the ones in force.
    runner = new JobRunner(env, { kinds: KINDS, handlers: g.handlers, lookMs: 3_600_000, holder: "w1" });
    await runner.look();
    expect(runner.running("reader")).toBe(2);
    expect((await save({ jobs_reader_limit: 5 })).status).toBe(200);
    await runner.look();
    expect(runner.running("reader")).toBe(5);
    // Lowered under what is running: nothing is taken away, and nothing more is taken until there is room again.
    expect((await save({ jobs_reader_limit: 1 })).status).toBe(200);
    g.finish(g.running()[0]!.id);
    await until(() => g.running().length === 4);
    await runner.look();
    expect(runner.running("reader")).toBe(4);
    expect(g.started.length).toBe(5);
  });

  it("the limit per account as well, and a number out of its range is refused", async () => {
    const ann = (await signIn(env, "ann@example.com")).userId;
    await queue("t.page", Array.from({ length: 5 }, (_, i) => ({ userId: ann, ref: "a" + i })));
    expect((await save({ jobs_ingest_per_user: 2 })).status).toBe(200);
    expect((await save({ jobs_reader_limit: 7 })).status).toBe(400);
    expect((await save({ jobs_ingest_limit: 0 })).status).toBe(400);
    const g = gated();
    runner = new JobRunner(env, { kinds: KINDS, handlers: g.handlers, lookMs: 3_600_000, holder: "w1" });
    await runner.look();
    expect(runner.running("ingest")).toBe(2);
  });
});

describe("a worker with nothing to do writes nothing", () => {
  it("sixty looks a second apart, over rows that are not for it: not one commit", async () => {
    const ann = (await signIn(env, "ann@example.com")).userId;
    const sue = (await signIn(env, "sue@example.com")).userId;
    await call(env, "POST", `/admin/users/${sue}/suspend`, { headers: { authorization: `Bearer ${ADMIN}` } });
    expect((await db(env, "SELECT suspended_at FROM users WHERE id = ?", sue))[0].suspended_at).not.toBeNull();
    await queue("t.page", [
      { ref: "tomorrow", runAfter: now() + 24 * 60 * MINUTE },
      { userId: sue, ref: "suspended" },
      { userId: ann, ref: "held" },
      { userId: ann, ref: "second" },
      { ref: "given-up" },
    ]);
    // One row of the account is held by another worker, for longer than this test looks: with one at a time per
    // account, its second row is due and yet not to be taken.
    await db(env, "UPDATE jobs SET locked_by = 'other', locked_until = ?, lease_seq = 1 WHERE ref = 'held' RETURNING id", now() + 10 * MINUTE);
    await db(env, "UPDATE jobs SET dead_at = ? WHERE ref = 'given-up' RETURNING id", now());
    // A row of a kind this version does not know, due, and one whose lease ran out.
    await db(env, "INSERT INTO jobs (lane, kind, ref, run_after, created_at) VALUES ('ingest', 'x.newer', 'due', ?, ?) RETURNING id", now(), now());
    await db(env, "INSERT INTO jobs (lane, kind, ref, run_after, created_at, locked_by, locked_until, lease_seq) VALUES ('ingest', 'x.newer', 'ran-out', ?, ?, 'gone', ?, 1) RETURNING id", now(), now(), now() - 1);
    const before = await rows();
    const g = gated();
    const w = worker(g.handlers, { lanes: { ...LANES, ingest: { ...LANES.ingest, perUser: 1 } } });
    const committed = commits();
    for (let second = 0; second < 60; second++) {
      await w.look();
      advance(SECOND);
    }
    expect(commits() - committed).toBe(0);
    expect(g.started).toEqual([]);
    expect(await rows()).toEqual(before);
  });

  it("the same with the worker's own timer, looking every 5 ms for a while", async () => {
    await queue("t.page", [{ ref: "tomorrow", runAfter: now() + 24 * 60 * MINUTE }]);
    const g = gated();
    const looked = vi.spyOn(JobRunner.prototype, "look");
    const w = worker(g.handlers, { lookMs: 5 });
    const committed = commits();
    w.start();
    await turn(400);
    expect(looked.mock.calls.length).toBeGreaterThan(20);
    expect(commits() - committed).toBe(0);
    expect(g.started).toEqual([]);
  });

  it("a look over thousands of rows that wait behind their accounts' limits is short, and writes nothing", async () => {
    const ann = (await signIn(env, "ann@example.com")).userId;
    const bob = (await signIn(env, "bob@example.com")).userId;
    for (const [user, n] of [[ann, 6000], [bob, 3000]] as const) {
      for (let from = 0; from < n; from += 500) await queue("t.page", Array.from({ length: 500 }, (_, i) => ({ userId: user, ref: `${user}-${from + i}` })));
    }
    const g = gated();
    const w = worker(g.handlers);
    await w.look();
    // Four of each account are held, 8,992 wait, and the lane has room for eight more: every look goes through them.
    expect(w.running("ingest")).toBe(8);
    const committed = commits();
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      await w.look();
      times.push(performance.now() - started);
    }
    expect(commits() - committed).toBe(0);
    expect(g.started.length).toBe(8);
    if (process.env.KE_MEASURE) appendFileSync(process.env.KE_MEASURE, `a look over 8,992 rows waiting behind their accounts' limits: ${times.map((t) => t.toFixed(1)).join(", ")} ms\n`);
    expect(Math.max(...times)).toBeLessThan(1000);
  });

  it("and when there is something, the look that finds it is the one commit", async () => {
    await queue("t.page", [{ ref: "soon", runAfter: now() + 3 * SECOND }]);
    const g = gated();
    const w = worker(g.handlers);
    const committed = commits();
    for (let second = 0; second < 3; second++) {
      await w.look();
      advance(SECOND);
    }
    expect(commits() - committed).toBe(0);
    await w.look();
    expect(commits() - committed).toBe(1);
    expect(g.started.map((l) => l.ref)).toEqual(["soon"]);
  });
});

describe("a write in this process that queued a job", () => {
  it("wakes the worker: the job starts without waiting for the worker's next look", async () => {
    const g = gated();
    const w = worker(g.handlers);
    w.start();
    await turn(20);
    await queue("t.page", [{ ref: "now" }]);
    await turn(50);
    // The worker's next look of its own is an hour away.
    expect(g.started).toEqual([]);
    wakeJobs("ingest");
    await until(() => g.started.length === 1);
    expect(g.started[0]!.ref).toBe("now");
  });
});

describe("leases that ran out", () => {
  it("of a job that is never given up: put back and put off each time, further each time, up to 15 minutes; never run when the lease runs out", async () => {
    await queue("t.account", [{ ref: "killer" }]);
    const g = gated();
    let w = worker(g.handlers);
    const waits: number[] = [];
    for (let death = 1; death <= 7; death++) {
      // The job is taken, and its process dies with it: the worker here forgets it without a word.
      await w.look();
      expect(g.started.length).toBe(death);
      await w.stop(0);
      await db(env, "UPDATE jobs SET locked_by = 'dead', locked_until = ?, lease_seq = lease_seq + 1 RETURNING id", now() + LANES.model.leaseMs);
      w = worker(g.handlers);
      // Until the lease runs out nothing happens. When it has: the row is put back, not run.
      advance(LANES.model.leaseMs - 1);
      await w.look();
      expect((await rows())[0]).toMatchObject({ locked_by: "dead", attempts: death - 1 });
      advance(1);
      const at = now();
      await w.look();
      const row = (await rows())[0];
      expect(row).toMatchObject({ locked_by: null, locked_until: null, attempts: death, last_error: LEASE_RAN_OUT, dead_at: null, sent_at: null });
      expect(g.started.length).toBe(death);
      waits.push(row.run_after - at);
      // One second before it is due again: still nothing.
      advance(row.run_after - at - SECOND);
      await w.look();
      expect(g.started.length).toBe(death);
      advance(SECOND);
    }
    expect(waits.map((ms) => ms / MINUTE)).toEqual([1, 2, 5, 10, 15, 15, 15]);
  });

  it("are put back also by a worker whose lanes are full, in a batch of their own", async () => {
    await queue("t.read", [{ ref: "a" }, { ref: "b" }, { ref: "c" }]);
    await db(env, "UPDATE jobs SET locked_by = 'gone', locked_until = ?, lease_seq = 1 WHERE ref = 'c' RETURNING id", now() - 1);
    const g = gated();
    const w = worker(g.handlers);
    await w.look();
    // The first look took a and b, and put c back in the same batch.
    expect(g.started.map((l) => l.ref)).toEqual(["a", "b"]);
    expect((await rows("ref = 'c'"))[0]).toMatchObject({ locked_by: null, attempts: 1, last_error: LEASE_RAN_OUT });
    // Now the lane is full, and another lease runs out.
    await db(env, "INSERT INTO jobs (lane, kind, ref, run_after, created_at, max_attempts, locked_by, locked_until, lease_seq) VALUES ('reader', 't.read', 'd', ?, ?, 3, 'gone', ?, 1) RETURNING id", now(), now(), now() - 1);
    const before = commits();
    await w.look();
    expect(commits() - before).toBe(1);
    expect((await rows("ref = 'd'"))[0]).toMatchObject({ locked_by: null, attempts: 1, last_error: LEASE_RAN_OUT, run_after: now() + MINUTE });
    await w.look();
    expect(commits() - before).toBe(1);
  });
});

describe("stopping", () => {
  it("nothing more is taken; a job that ends in time is done; one that does not is given back, not failed, due when it was", async () => {
    await queue("t.page", [{ ref: "quick" }, { ref: "hangs" }]);
    await queue("t.read", [{ ref: "r1" }, { ref: "r2" }, { ref: "waiting" }]);
    await db(env, "UPDATE jobs SET sent_at = 1 RETURNING id");
    const g = gated();
    const w = worker(g.handlers);
    await w.look();
    expect(g.started.map((l) => l.ref).sort()).toEqual(["hangs", "quick", "r1", "r2"]);
    const due = Object.fromEntries((await rows()).map((r) => [r.ref, r.run_after]));
    const hanging = g.running().find((l) => l.ref === "hangs")!;

    const started = Date.now();
    const stopped = w.stop(300);
    // Stopping: the job that ends now is written as done, and the room it leaves is not filled.
    g.finish(g.running().find((l) => l.ref === "quick")!.id);
    g.finish(g.running().find((l) => l.ref === "r1")!.id);
    await until(() => ends.length === 2);
    await w.look();
    wakeJobs("reader");
    await turn(30);
    expect(g.started.length).toBe(4);
    expect(g.signalOf(hanging.id).aborted).toBe(false);

    expect(await stopped).toEqual({ ended: 2, givenBack: 2 });
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(290);
    expect(took).toBeLessThan(2000);
    expect(g.signalOf(hanging.id).aborted).toBe(true);
    const after = Object.fromEntries((await rows()).map((r) => [r.ref, r]));
    expect(Object.keys(after).sort()).toEqual(["hangs", "r2", "waiting"]);
    for (const ref of ["hangs", "r2"]) {
      expect(after[ref], ref).toMatchObject({ locked_by: null, locked_until: null, attempts: 0, last_error: null, sent_at: null, run_after: due[ref], lease_seq: 1, dead_at: null });
    }
    // The one that was never taken is as it was.
    expect(after.waiting).toMatchObject({ locked_by: null, attempts: 0, sent_at: 1, lease_seq: 0 });
    expect(ends.map(([, end]) => end).sort()).toEqual(["done", "done", "let go", "let go"]);
  });

  it("the jobs given back cost one commit together, and the next worker goes on with them at once", async () => {
    await queue("t.page", Array.from({ length: 5 }, (_, i) => ({ ref: "p" + i })));
    const g = gated();
    const w = worker(g.handlers);
    await w.look();
    const before = commits();
    expect(await w.stop(0)).toEqual({ ended: 0, givenBack: 5 });
    expect(commits() - before).toBe(1);
    const next = worker(g.handlers, { holder: "w2" });
    await next.look();
    expect((await rows("locked_by = 'w2' AND lease_seq = 2 AND attempts = 0")).length).toBe(5);
  });

  it("when giving back fails, the log does not say given back, and the rows stay held", async () => {
    await queue("t.page", [{ ref: "p0" }, { ref: "p1" }]);
    const g = gated();
    const w = worker(g.handlers);
    await w.look();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.DB, "batch").mockRejectedValueOnce(new Error("database is locked"));
    expect(await w.stop(0)).toEqual({ ended: 0, givenBack: 0 });
    expect(log.mock.calls.flat().join("\n")).not.toContain("given back");
    expect(error.mock.calls.map((c) => c[0])).toEqual([expect.stringMatching(/^2 job\(s\) still running after 0 ms could not be given back: they stay held until their leases run out \(\d+ t\.page, \d+ t\.page\)$/)]);
    expect(g.running().every((l) => g.signalOf(l.id).aborted)).toBe(true);
    expect((await rows("locked_by = 'w1' AND locked_until IS NOT NULL AND lease_seq = 1")).length).toBe(2);
  });

  it("a handler that ends after its job was given back and taken by the next worker changes nothing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await queue("t.page", [{ ref: "p" }]);
    const first = gated();
    const w = worker(first.handlers);
    await w.look();
    const lease = first.running()[0]!;
    await w.stop(0);
    const second = gated();
    const next = worker(second.handlers, { holder: "w2" });
    await next.look();
    expect(second.running().map((l) => l.lease_seq)).toEqual([2]);
    first.finish(lease.id);
    await turn(30);
    expect(await rows()).toMatchObject([{ ref: "p", locked_by: "w2", lease_seq: 2, attempts: 0 }]);
  });

  it("with nothing running, stopping is at once and writes nothing", async () => {
    const w = worker(gated().handlers);
    w.start();
    const before = commits();
    const started = Date.now();
    expect(await w.stop(5000)).toEqual({ ended: 0, givenBack: 0 });
    expect(Date.now() - started).toBeLessThan(100);
    expect(commits() - before).toBe(0);
  });
});
