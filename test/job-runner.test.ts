// One run of one leased job (src/services/job-runner.ts): the handler, its hard limit, the lease kept meanwhile, the
// signal to stop, and the row's last write. The kinds and handlers here are the tests' own: none is registered in
// the server yet. Runs on both runtimes.
import { afterEach, describe, expect, it, vi } from "vitest";
import { MINUTE, now, SECOND } from "../src/clock";
import { JOB_HANDLERS, jobsOn, LANES, runJob, setJobWaker, wakeJobs, type JobHandlers, type JobResult } from "../src/services/job-runner";
import { JOB_KINDS, leaseHolds, queueJob, takeJobs, type JobKinds, type Lease, type NewJob } from "../src/services/jobs";
import { db, makeEnv } from "./helpers";

const env = makeEnv();
const LEASE = 60 * SECOND;
const KINDS: JobKinds = {
  "t.work": {
    lane: "ingest",
    maxAttempts: 2,
    backoff: [MINUTE],
    onDead: (e, job, when) => [e.DB.prepare(`INSERT INTO core_state (key, value, updated_at) SELECT ?, 'given up', ? WHERE ${when.sql}`).bind("dead:" + job.ref, now(), ...when.binds)],
  },
};

const queue = async (job: NewJob = {}) => void (await env.DB.batch([queueJob(env, "t.work", job, KINDS)]));
const takeOne = async (holder = "w1"): Promise<Lease> => (await takeJobs(env, { lane: "ingest", holder, leaseMs: LEASE, limit: 1, perUser: 4 }, KINDS))[0]!;
const row = async (id: number) => (await db(env, "SELECT * FROM jobs WHERE id = ?", id))[0];
const state = async (key: string) => (await db(env, "SELECT value FROM core_state WHERE key = ?", key))[0]?.value ?? null;
/** A handler's result that writes one row, under the fence. */
const result = (lease: Lease, key: string): JobResult => {
  const holds = leaseHolds(lease);
  return { writes: [env.DB.prepare(`INSERT INTO core_state (key, value, updated_at) SELECT ?, 'result', ? WHERE ${holds.sql}`).bind(key, now(), ...holds.binds)] };
};
const run = (lease: Lease, handlers: JobHandlers, o: { leaseMs?: number; letGo?: AbortSignal } = {}) => runJob(env, lease, { leaseMs: LEASE, kinds: KINDS, handlers, ...o });
/** Never comes back, and does not listen to the signal either. */
const hangs = () => new Promise<JobResult>(() => {});
/** What `takeJobs` of someone else does to a row whose lease it found run out and then took: another holder, the next lease. */
const takenBy = (id: number, holder: string) => db(env, "UPDATE jobs SET locked_by = ?, lease_seq = lease_seq + 1 WHERE id = ? RETURNING id", holder, id);

afterEach(() => vi.restoreAllMocks());

describe("what is registered", () => {
  it("no kind of job and no handler yet, and the switch is off unless JOBS is 1", () => {
    expect(Object.keys(JOB_KINDS)).toEqual([]);
    expect(Object.keys(JOB_HANDLERS)).toEqual([]);
    expect(jobsOn(makeEnv())).toBe(false);
    expect(jobsOn(makeEnv({ JOBS: "0" }))).toBe(false);
    expect(jobsOn(makeEnv({ JOBS: "true" }))).toBe(false);
    expect(jobsOn(makeEnv({ JOBS: "1" }))).toBe(true);
  });

  it("the lanes start with the numbers of the work order, and every handler's limit has to fit its lane's lease", () => {
    expect(LANES).toEqual({
      ingest: { limit: 16, perUser: 4, leaseMs: 60_000 },
      reader: { limit: 2, perUser: 1, leaseMs: 60_000 },
      model: { limit: 2, perUser: 1, leaseMs: 180_000 },
      deliver: { limit: 8, perUser: 1, leaseMs: 60_000 },
      maint: { limit: 1, perUser: 1, leaseMs: 600_000 },
    });
    // Holds for whatever is registered later: a kind has a handler, and the handler's hard limit is shorter than the lease.
    for (const [kind, def] of Object.entries(JOB_KINDS)) {
      expect(JOB_HANDLERS[kind], kind).toBeDefined();
      expect(JOB_HANDLERS[kind]!.timeoutMs, kind).toBeLessThan(LANES[def.lane].leaseMs);
    }
    expect(Object.keys(JOB_HANDLERS).filter((kind) => !JOB_KINDS[kind])).toEqual([]);
  });
});

describe("one run", () => {
  it("a handler that returns: the row is gone, and its result was written in the same batch", async () => {
    await queue({ ref: "a" });
    const lease = await takeOne();
    let given: { ref: string; aborted: boolean } | undefined;
    const end = await run(lease, { "t.work": { timeoutMs: 5000, run: async (job) => ((given = { ref: job.lease.ref, aborted: job.signal.aborted }), result(job.lease, "result:a")) } });
    expect(end).toBe("done");
    expect(given).toEqual({ ref: "a", aborted: false });
    expect(await row(lease.id)).toBeUndefined();
    expect(await state("result:a")).toBe("result");
  });

  it("a handler that returns nothing: done as well", async () => {
    await queue();
    const lease = await takeOne();
    expect(await run(lease, { "t.work": { timeoutMs: 5000, run: async () => {} } })).toBe("done");
    expect(await row(lease.id)).toBeUndefined();
  });

  it("a handler that says `later`: the row is put off by that much, free again, and it is no failure", async () => {
    await queue();
    const lease = await takeOne();
    await db(env, "UPDATE jobs SET sent_at = 1 WHERE id = ? RETURNING id", lease.id);
    expect(await run(lease, { "t.work": { timeoutMs: 5000, run: async () => ({ later: 90 * SECOND }) } })).toBe("later");
    expect(await row(lease.id)).toMatchObject({ attempts: 0, run_after: now() + 90 * SECOND, locked_by: null, locked_until: null, sent_at: null, dead_at: null });
  });

  it("a handler that throws: one failure, the error kept, put off by the kind's wait, the lease given back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await queue();
    const lease = await takeOne();
    const end = await run(lease, { "t.work": { timeoutMs: 5000, run: async () => Promise.reject(new Error("the page is gone")) } });
    expect(end).toBe("failed");
    expect(await row(lease.id)).toMatchObject({ attempts: 1, last_error: "the page is gone", run_after: now() + MINUTE, locked_by: null, locked_until: null, dead_at: null });
  });

  it("a handler that throws at once, not in a promise, is a failure too", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await queue();
    const lease = await takeOne();
    const thrower = (): Promise<JobResult> => {
      throw new Error("at once");
    };
    expect(await run(lease, { "t.work": { timeoutMs: 5000, run: thrower } })).toBe("failed");
    expect(await row(lease.id)).toMatchObject({ attempts: 1, last_error: "at once" });
  });

  it("a kind with no handler is a failure of the row, not of the worker", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await queue();
    const lease = await takeOne();
    expect(await run(lease, {})).toBe("failed");
    expect(await row(lease.id)).toMatchObject({ attempts: 1, last_error: "no handler for the kind of job t.work", locked_by: null });
  });

  it("past its hard limit: a failure, the lease given back, the handler told to stop and not waited for", async () => {
    await queue({ ref: "slow" });
    const lease = await takeOne();
    let signal: AbortSignal | undefined;
    const started = Date.now();
    const end = await run(lease, { "t.work": { timeoutMs: 40, run: (job) => ((signal = job.signal), hangs()) } });
    expect(end).toBe("timed out");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(signal!.aborted).toBe(true);
    expect(String(signal!.reason)).toContain("ran out of time (40 ms)");
    expect(await row(lease.id)).toMatchObject({ attempts: 1, last_error: "ran out of time (40 ms)", run_after: now() + MINUTE, locked_by: null, locked_until: null, dead_at: null });
  });

  it("the failure that reaches the kind's limit gives the row up, and what the kind registered for that is done in the same batch", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await queue({ ref: "b" });
    const failing: JobHandlers = { "t.work": { timeoutMs: 5000, run: async () => Promise.reject(new Error("again")) } };
    const first = await takeOne();
    expect(await run(first, failing)).toBe("failed");
    expect(await state("dead:b")).toBeNull();
    await db(env, "UPDATE jobs SET run_after = ? WHERE id = ? RETURNING id", now(), first.id);
    const second = await takeOne();
    expect(second).toMatchObject({ id: first.id, attempts: 1, lease_seq: 2 });
    expect(await run(second, failing)).toBe("failed");
    expect(await row(first.id)).toMatchObject({ attempts: 2, dead_at: now(), locked_by: null });
    expect(await state("dead:b")).toBe("given up");
  });
});

describe("the lease while a handler runs", () => {
  it("is renewed, by the length of a lease from the moment of the renewal", async () => {
    await queue();
    const lease = await takeOne();
    const before = (await row(lease.id)).locked_until as number;
    let renewedTo: number | undefined;
    // A lease of a day, renewed every 20 ms: the handler waits until it sees the row's lease moved.
    const day = 24 * 60 * MINUTE;
    const end = await runJob(env, lease, {
      leaseMs: day,
      kinds: KINDS,
      handlers: {
        "t.work": {
          timeoutMs: 5000,
          run: async () => {
            for (let i = 0; i < 200 && renewedTo === undefined; i++) {
              await new Promise((r) => setTimeout(r, 10));
              const until = (await row(lease.id)).locked_until as number;
              if (until !== before) renewedTo = until;
            }
          },
        },
      },
      renewMs: 20,
    });
    expect(end).toBe("done");
    expect(renewedTo).toBe(now() + day);
  });

  it("taken over meanwhile: the handler is told to stop, and nothing is written for the row, not even its result", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await queue({ ref: "lost" });
    const lease = await takeOne("w1");
    let signal: AbortSignal | undefined;
    let finish: ((r: JobResult) => void) | undefined;
    const running = runJob(env, lease, {
      leaseMs: LEASE,
      kinds: KINDS,
      handlers: { "t.work": { timeoutMs: 5000, run: (job) => ((signal = job.signal), new Promise<JobResult>((r) => (finish = r))) } },
      renewMs: 20,
    });
    await takenBy(lease.id, "w2");
    expect(await running).toBe("lost");
    expect(signal!.aborted).toBe(true);
    expect(String(signal!.reason)).toContain("taken over");
    expect(await row(lease.id)).toMatchObject({ locked_by: "w2", lease_seq: 2, attempts: 0, last_error: null });
    // The handler that goes on regardless and ends: its result has nowhere to go.
    finish!(result(lease, "result:lost"));
    await new Promise((r) => setTimeout(r, 30));
    expect(await state("result:lost")).toBeNull();
    expect(await row(lease.id)).toMatchObject({ locked_by: "w2", lease_seq: 2 });
  });

  it("taken over, and the handler ends before any renewal noticed: its result is not written, the row is the other holder's", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    await queue({ ref: "late" });
    const lease = await takeOne("w1");
    await takenBy(lease.id, "w2");
    const end = await run(lease, { "t.work": { timeoutMs: 5000, run: async (job) => result(job.lease, "result:late") } });
    expect(end).toBe("lost");
    expect(await state("result:late")).toBeNull();
    expect(await row(lease.id)).toMatchObject({ locked_by: "w2", lease_seq: 2, attempts: 0 });
    expect(warned.mock.calls.map((c) => String(c[0]))).toEqual([`job ${lease.id} (t.work): done changed nothing, the lease is no longer this holder's`]);
  });

  it("the same for a failure and for the hard limit after the lease was taken over: the other holder's row is not touched", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await queue({ ref: "x" });
    const first = await takeOne("w1");
    await takenBy(first.id, "w2");
    expect(await run(first, { "t.work": { timeoutMs: 5000, run: async () => Promise.reject(new Error("late failure")) } })).toBe("lost");
    expect(await run(first, { "t.work": { timeoutMs: 30, run: hangs } })).toBe("lost");
    expect(await row(first.id)).toMatchObject({ locked_by: "w2", lease_seq: 2, attempts: 0, last_error: null, dead_at: null });
  });
});

describe("the process lets its jobs go", () => {
  it("the handler is told to stop, the run ends at once, and nothing is written for the row", async () => {
    await queue({ ref: "go" });
    const lease = await takeOne();
    const before = await row(lease.id);
    const letGo = new AbortController();
    let signal: AbortSignal | undefined;
    const running = run(lease, { "t.work": { timeoutMs: 5000, run: (job) => ((signal = job.signal), hangs()) } }, { letGo: letGo.signal });
    await new Promise((r) => setTimeout(r, 20));
    expect(signal!.aborted).toBe(false);
    letGo.abort();
    expect(await running).toBe("let go");
    expect(signal!.aborted).toBe(true);
    // Giving the lease back is for whoever let go (the worker does it for all its jobs in one batch).
    expect(await row(lease.id)).toEqual(before);
  });

  it("already let go when the run starts: the handler is not called", async () => {
    await queue();
    const lease = await takeOne();
    const letGo = new AbortController();
    letGo.abort();
    let called = false;
    expect(await run(lease, { "t.work": { timeoutMs: 5000, run: async () => void (called = true) } }, { letGo: letGo.signal })).toBe("let go");
    expect(called).toBe(false);
  });
});

describe("the wake", () => {
  it("reaches the worker that registered, with the lane", () => {
    const woken: string[] = [];
    setJobWaker((lane) => woken.push(lane));
    wakeJobs("ingest");
    wakeJobs("model");
    expect(woken).toEqual(["ingest", "model"]);
    setJobWaker(null);
    wakeJobs("ingest");
    expect(woken).toEqual(["ingest", "model"]);
  });

  it("does nothing when there is no worker, and a worker that throws does not reach the caller", () => {
    expect(() => wakeJobs("ingest")).not.toThrow();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    setJobWaker(() => {
      throw new Error("the worker is broken");
    });
    expect(() => wakeJobs("ingest")).not.toThrow();
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("the worker of one test is not there in the next (test/setup.ts takes it away)", () => {
    const woken: string[] = [];
    // Registered by the test above, if it were still there, this would throw into the log.
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    wakeJobs("ingest");
    expect(logged).not.toHaveBeenCalled();
    expect(woken).toEqual([]);
  });
});
