// The jobs table and its statements (src/services/jobs.ts, migrations/0100_jobs.sql). Nothing in the server calls
// them yet: the kinds here are the tests' own. Runs on both runtimes.
import { applyD1Migrations, env as testEnv } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { advance, HOUR, MINUTE, now, SECOND, setNow } from "../src/clock";
import {
  backoffMs,
  WAIT_MAX,
  doneStatement,
  failStatements,
  holderWrite,
  laterStatement,
  LEASE_RAN_OUT,
  leaseHolds,
  PUT_OFF,
  queueJob,
  releaseStatement,
  renewStatement,
  requeueStatement,
  takeJobs,
  type HolderWrite,
  type JobKinds,
  type Lease,
  type NewJob,
  type Take,
} from "../src/services/jobs";
import { ADMIN, call, db, makeEnv, runDueJobs, signIn } from "./helpers";

const env = makeEnv();
const LEASE = 60 * SECOND;

// What stands for "the item is put into the state its owner sees": one row in core_state, named after the job's ref.
const KINDS: JobKinds = {
  "t.fetch": {
    lane: "ingest",
    maxAttempts: 3,
    backoff: [MINUTE, 5 * MINUTE],
    onDead: (e, job, when) => [e.DB.prepare(`INSERT INTO core_state (key, value, updated_at) SELECT ?, 'given up', ? WHERE ${when.sql}`).bind("dead:" + job.ref, now(), ...when.binds)],
  },
  "t.account": { lane: "ingest", ...PUT_OFF },
  "t.mail": { lane: "deliver", maxAttempts: 5, backoff: [MINUTE] },
};

const queue = async (kind: string, job: NewJob = {}) => void (await env.DB.batch([queueJob(env, kind, job, KINDS)]));
const take = (holder: string, o: Partial<Take> = {}) => takeJobs(env, { lane: "ingest", holder, leaseMs: LEASE, limit: 16, perUser: 4, ...o }, KINDS);
const rows = () => db(env, "SELECT * FROM jobs ORDER BY id");
const row = async (id: number) => (await db(env, "SELECT * FROM jobs WHERE id = ?", id))[0];
const state = async (key: string) => (await db(env, "SELECT value FROM core_state WHERE key = ?", key))[0]?.value ?? null;
const write = (lease: Lease, what: HolderWrite, statements: D1PreparedStatement[]) => holderWrite(env, lease, what, statements);
/** The six writes of a holder, each as the batch it would run. */
const sixWrites = (lease: Lease): [HolderWrite, D1PreparedStatement[]][] => [
  ["renew", [renewStatement(env, lease, now() + HOUR)]],
  ["later", [laterStatement(env, lease, now() + HOUR)]],
  ["fail", failStatements(env, lease, new Error("late"), KINDS)],
  ["release", [releaseStatement(env, lease)]],
  ["requeue", [requeueStatement(env, lease)]],
  ["done", [doneStatement(env, lease)]],
];
/** A write to another table that goes with "done", carrying the fence. */
const result = (lease: Lease, key: string) => {
  const holds = leaseHolds(lease);
  return env.DB.prepare(`INSERT INTO core_state (key, value, updated_at) SELECT ?, 'result', ? WHERE ${holds.sql}`).bind(key, now(), ...holds.binds);
};

afterEach(() => vi.restoreAllMocks());

describe("migrations: a file with a smaller number that appears later", () => {
  it("is still applied, and both are recorded", async () => {
    const real = (testEnv as any).TEST_MIGRATIONS as { name: string; queries: string[] }[];
    // The repository's own files have run (test/setup.ts), 0100_jobs.sql among them.
    expect(real.some((m) => m.name === "0100_jobs.sql")).toBe(true);
    const names = async () => (await db(env, "SELECT name FROM d1_migrations ORDER BY id")).map((r) => r.name as string);
    const made = async () => (await db(env, "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'later_%' ORDER BY name")).map((r) => r.name as string);
    const file = (name: string, table: string) => ({ name, queries: [`CREATE TABLE ${table} (id TEXT PRIMARY KEY)`] });
    const sorted = (list: { name: string; queries: string[] }[]) => [...list].sort((a, b) => (a.name < b.name ? -1 : 1));

    // One more of the platform's series first.
    await applyD1Migrations((testEnv as any).DB, sorted([...real, file("0190_later_platform.sql", "later_platform")]));
    expect(await made()).toEqual(["later_platform"]);
    // Then the same files plus one of the product's series (0014) and one of the platform's with a smaller number.
    await applyD1Migrations((testEnv as any).DB, sorted([...real, file("0190_later_platform.sql", "later_platform"), file("0014_later_product.sql", "later_product"), file("0101_later_between.sql", "later_between")]));
    expect(await made()).toEqual(["later_between", "later_platform", "later_product"]);
    const recorded = await names();
    expect(recorded.slice(0, real.length)).toEqual(real.map((m) => m.name));
    expect(recorded.slice(real.length)).toEqual(["0190_later_platform.sql", "0014_later_product.sql", "0101_later_between.sql"]);
    // Nothing runs twice.
    await applyD1Migrations((testEnv as any).DB, sorted([...real, file("0190_later_platform.sql", "later_platform"), file("0014_later_product.sql", "later_product"), file("0101_later_between.sql", "later_between")]));
    expect(await names()).toEqual(recorded);
  });
});

describe("queueing", () => {
  it("the same thing is queued once; another ref, another account or another kind is another row", async () => {
    await queue("t.fetch", { userId: "u1", ref: "i1" });
    await queue("t.fetch", { userId: "u1", ref: "i1", payload: { second: true } });
    expect(await rows()).toMatchObject([{ lane: "ingest", kind: "t.fetch", user_id: "u1", ref: "i1", priority: 100, run_after: now(), attempts: 0, max_attempts: 3, locked_by: null, locked_until: null, lease_seq: 0, sent_at: null, dead_at: null, payload: "{}", created_at: now() }]);
    await queue("t.fetch", { userId: "u1", ref: "i2" });
    await queue("t.fetch", { userId: "u2", ref: "i1" });
    await queue("t.account", { userId: "u1" });
    await queue("t.account", { userId: "u1" });
    await queue("t.mail", { ref: "f1" });
    await queue("t.mail", { ref: "f1" });
    expect((await rows()).map((r) => [r.kind, r.user_id, r.ref, r.max_attempts])).toEqual([
      ["t.fetch", "u1", "i1", 3],
      ["t.fetch", "u1", "i2", 3],
      ["t.fetch", "u2", "i1", 3],
      ["t.account", "u1", "", 0],
      ["t.mail", "", "f1", 5],
    ]);
  });

  it("a row that was given up does not stand in the way of a new one", async () => {
    await queue("t.fetch", { userId: "u1", ref: "i1" });
    await db(env, "UPDATE jobs SET dead_at = ?", now());
    await queue("t.fetch", { userId: "u1", ref: "i1" });
    await queue("t.fetch", { userId: "u1", ref: "i1" });
    expect((await rows()).map((r) => r.dead_at)).toEqual([now(), null]);
  });

  it("queues only when its condition holds at that moment, in the caller's batch", async () => {
    const ann = await signIn(env);
    const exists = (id: string) => ({ sql: "EXISTS (SELECT 1 FROM users WHERE id = ? AND suspended_at IS NULL)", binds: [id] });
    await env.DB.batch([
      queueJob(env, "t.account", { userId: "nobody", when: exists("nobody") }, KINDS),
      queueJob(env, "t.account", { userId: ann.userId, when: exists(ann.userId), runAfter: now() + HOUR, priority: 200, payload: { n: 1 } }, KINDS),
      env.DB.prepare("UPDATE users SET suspended_at = ? WHERE id = ?").bind(now(), ann.userId),
      queueJob(env, "t.fetch", { userId: ann.userId, ref: "i1", when: exists(ann.userId) }, KINDS),
    ]);
    expect(await rows()).toMatchObject([{ kind: "t.account", user_id: ann.userId, run_after: now() + HOUR, priority: 200, payload: '{"n":1}' }]);
    expect((await rows()).length).toBe(1);
  });

  it("a kind that is not registered cannot be queued", () => {
    expect(() => queueJob(env, "t.unknown", {}, KINDS)).toThrow(/unknown kind of job/);
  });
});

describe("taking", () => {
  it("what is due, the lower priority number first, then the older; each take adds one to lease_seq", async () => {
    await queue("t.fetch", { ref: "low", priority: 200, runAfter: now() - 3000 });
    await queue("t.fetch", { ref: "newer", runAfter: now() - 1000 });
    await queue("t.fetch", { ref: "older", runAfter: now() - 2000 });
    await queue("t.fetch", { ref: "not yet", runAfter: now() + 1 });
    await queue("t.mail", { ref: "another lane" });
    const first = await take("a", { limit: 2 });
    expect(first.map((l) => l.ref)).toEqual(["older", "newer"]);
    expect(first[0]).toEqual({ id: 3, kind: "t.fetch", user_id: "", ref: "older", attempts: 0, lease_seq: 1, payload: "{}", holder: "a" });
    expect(await row(3)).toMatchObject({ locked_by: "a", locked_until: now() + LEASE, lease_seq: 1 });
    expect((await take("b")).map((l) => l.ref)).toEqual(["low"]);
    expect(await take("b")).toEqual([]);
    advance(1);
    expect((await take("b")).map((l) => l.ref)).toEqual(["not yet"]);
    expect((await take("b", { lane: "deliver" })).map((l) => l.ref)).toEqual(["another lane"]);
    expect((await rows()).map((r) => [r.ref, r.locked_by, r.lease_seq])).toEqual([["low", "b", 1], ["newer", "a", 1], ["older", "a", 1], ["not yet", "b", 1], ["another lane", "b", 1]]);
  });

  it("an account has at most so many rows held at a time, counting the ones it already holds", async () => {
    for (let i = 0; i < 10; i++) await queue("t.fetch", { userId: "ann", ref: "a" + i });
    for (let i = 0; i < 2; i++) await queue("t.fetch", { userId: "bob", ref: "b" + i });
    const first = await take("w");
    expect(first.map((l) => l.ref)).toEqual(["a0", "a1", "a2", "a3", "b0", "b1"]);
    expect(await take("w")).toEqual([]);
    expect(await take("another worker")).toEqual([]);
    await write(first[0]!, "done", [doneStatement(env, first[0]!)]);
    await write(first[4]!, "done", [doneStatement(env, first[4]!)]);
    expect((await take("w")).map((l) => l.ref)).toEqual(["a4"]);
    // The limit is the lane's: the same account's rows in another lane are not counted.
    await queue("t.mail", { userId: "ann", ref: "m" });
    expect((await take("w", { lane: "deliver", perUser: 1 })).map((l) => l.ref)).toEqual(["m"]);
  });

  // The count of what an account already holds was once worked out for every waiting row, so one take grew with the
  // square of the rows waiting: 5,000 rows of one account took seconds, inside a write transaction. It is worked out
  // for the first `perUser` places of each account only. The limits here are far above what it takes now (some tens
  // of milliseconds) and far below what it took then.
  it("one take stays short with thousands of rows waiting, and takes the same rows", async () => {
    const WAITING = 6000;
    const t0 = now();
    const fill = (user: string, n: number) =>
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
         INSERT INTO jobs (lane, kind, user_id, ref, priority, run_after, max_attempts, payload, created_at)
         SELECT 'ingest', 't.fetch', ?2, 'r' || i, 100, ?3 + i, 3, '{}', ?3 FROM n`,
      ).bind(n, user, t0);
    await env.DB.batch([fill("u_many", WAITING), fill("u_more", WAITING / 2), fill("", 3)]);
    setNow(t0 + WAITING + 1);
    const timed = async <T>(work: () => Promise<T>): Promise<[T, number]> => {
      const began = performance.now();
      const out = await work();
      return [out, performance.now() - began];
    };

    // Each account's four oldest and the three with no account, the oldest first whichever account they are of.
    const [first, firstMs] = await timed(() => take("w1", { limit: 50 }));
    expect(first.map((l) => `${l.user_id}:${l.ref}`)).toEqual(["u_many:r1", "u_more:r1", ":r1", "u_many:r2", "u_more:r2", ":r2", "u_many:r3", "u_more:r3", ":r3", "u_many:r4", "u_more:r4"]);
    expect(firstMs).toBeLessThan(1500);

    // Both accounts hold their four: nothing more of theirs is taken, with every one of their rows still waiting.
    const [second, secondMs] = await timed(() => take("w2", { limit: 50 }));
    expect(second).toEqual([]);
    expect(secondMs).toBeLessThan(1500);

    // One of them finishes one: its next oldest is taken, and only that.
    expect(await write(first[0]!, "done", [doneStatement(env, first[0]!)])).toBe(true);
    const [third, thirdMs] = await timed(() => take("w3", { limit: 50 }));
    expect(third.map((l) => `${l.user_id}:${l.ref}`)).toEqual(["u_many:r5"]);
    expect(thirdMs).toBeLessThan(1500);
  });

  it("rows with no account are outside the per-account limit: ten due at once are all taken", async () => {
    for (let i = 0; i < 10; i++) await queue("t.mail", { ref: "f" + i });
    await queue("t.mail", { userId: "ann", ref: "a0" });
    await queue("t.mail", { userId: "ann", ref: "a1" });
    const got = await take("w", { lane: "deliver", perUser: 1 });
    expect(got.map((l) => l.ref)).toEqual(["f0", "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "a0"]);
    // ... and they do not count against one another afterwards either.
    for (let i = 10; i < 13; i++) await queue("t.mail", { ref: "f" + i });
    expect((await take("w", { lane: "deliver", perUser: 1 })).map((l) => l.ref)).toEqual(["f10", "f11", "f12"]);
  });

  it("the rows of a suspended account stay where they are until it is no longer suspended", async () => {
    const ann = await signIn(env, "ann@example.com");
    const bob = await signIn(env, "bob@example.com");
    await queue("t.fetch", { userId: ann.userId, ref: "a" });
    await queue("t.fetch", { userId: bob.userId, ref: "b" });
    await db(env, "UPDATE users SET suspended_at = ? WHERE id = ?", now(), ann.userId);
    const before = await row(1);
    expect((await take("w")).map((l) => l.ref)).toEqual(["b"]);
    expect(await row(1)).toEqual(before);
    await db(env, "UPDATE users SET suspended_at = NULL WHERE id = ?", ann.userId);
    expect((await take("w")).map((l) => l.ref)).toEqual(["a"]);
  });

  it("a kind this version does not know is not taken and not changed, due or with a lease that ran out", async () => {
    await db(env, "INSERT INTO jobs (lane, kind, ref, run_after, created_at) VALUES ('ingest', 'future.kind', 'due', ?, ?)", now() - 1000, now());
    await db(env, "INSERT INTO jobs (lane, kind, ref, run_after, created_at, locked_by, locked_until, lease_seq) VALUES ('ingest', 'future.kind', 'held', ?, ?, 'newer version', ?, 4)", now() - 1000, now(), now() - 1);
    await queue("t.fetch", { ref: "known" });
    const before = await rows();
    expect((await take("w")).map((l) => l.ref)).toEqual(["known"]);
    advance(HOUR);
    expect(await take("w2")).toEqual([]); // "known" ran out and was put back, the two others stay
    expect((await rows()).slice(0, 2)).toEqual(before.slice(0, 2));
    // With no kind registered at all, nothing is read or written.
    expect(await takeJobs(env, { lane: "ingest", holder: "w", leaseMs: LEASE, limit: 16, perUser: 4 }, {})).toEqual([]);
    expect(await takeJobs(env, { lane: "ingest", holder: "w", leaseMs: LEASE, limit: 16, perUser: 4 })).toEqual([]);
  });
});

describe("the fence", () => {
  it("a holder whose lease was taken over changes nothing with any of its six writes, and each says so", async () => {
    await queue("t.fetch", { ref: "x" });
    const [a] = await take("a");
    advance(LEASE);
    // b finds the lease run out: the row is put back and put off, not handed to b.
    expect(await take("b")).toEqual([]);
    advance(MINUTE);
    const [b] = await take("b");
    expect(b).toMatchObject({ id: a!.id, attempts: 1, lease_seq: 2, holder: "b" });
    await db(env, "UPDATE jobs SET sent_at = 123");

    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = await row(a!.id);
    for (const [what, statements] of sixWrites(a!)) {
      expect(await write(a!, what, statements), what).toBe(false);
      expect(await row(a!.id), what).toEqual(before);
    }
    expect(warned.mock.calls.map((c) => String(c[0]))).toEqual(["renew", "later", "fail", "release", "requeue", "done"].map((what) => `job ${a!.id} (t.fetch): ${what} changed nothing, the lease is no longer this holder's`));
    expect(before).toMatchObject({ locked_by: "b", lease_seq: 2, attempts: 1, sent_at: 123 });

    // b's own writes go through.
    expect(await write(b!, "renew", [renewStatement(env, b!, now() + HOUR)])).toBe(true);
    expect(await row(b!.id)).toMatchObject({ locked_until: now() + HOUR, sent_at: 123 });
    expect(await write(b!, "done", [doneStatement(env, b!)])).toBe(true);
    expect(await rows()).toEqual([]);
    // The row is gone: the same again changes nothing.
    expect(await write(b!, "done", [doneStatement(env, b!)])).toBe(false);
    expect(warned).toHaveBeenCalledTimes(7);
  });

  it("the same process taking the same row twice under one name: a write with the first lease_seq changes nothing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await queue("t.fetch", { ref: "x" });
    const [first] = await take("w");
    expect(await write(first!, "release", [releaseStatement(env, first!)])).toBe(true);
    const [second] = await take("w");
    expect([first!.holder, first!.lease_seq, second!.holder, second!.lease_seq]).toEqual(["w", 1, "w", 2]);
    const before = await row(first!.id);
    for (const [what, statements] of sixWrites(first!)) {
      expect(await write(first!, what, statements), what).toBe(false);
      expect(await row(first!.id), what).toEqual(before);
    }
    expect(before).toMatchObject({ locked_by: "w", lease_seq: 2 });
  });

  it("a write to another table in the batch of 'done' takes effect while the lease holds, and not once it is lost", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await queue("t.fetch", { ref: "x" });
    const [a] = await take("a");
    advance(LEASE);
    await take("b");
    advance(MINUTE);
    const [b] = await take("b");
    expect(await write(a!, "done", [result(a!, "result:a"), doneStatement(env, a!)])).toBe(false);
    expect(await state("result:a")).toBe(null);
    expect((await rows()).length).toBe(1);
    expect(await write(b!, "done", [result(b!, "result:b"), doneStatement(env, b!)])).toBe(true);
    expect(await state("result:b")).toBe("result");
    expect(await rows()).toEqual([]);
  });

  it("a renewed lease is not taken over", async () => {
    await queue("t.fetch", { ref: "x" });
    const [a] = await take("a");
    advance(LEASE - 1);
    expect(await write(a!, "renew", [renewStatement(env, a!, now() + LEASE)])).toBe(true);
    advance(LEASE - 1);
    expect(await take("b")).toEqual([]);
    expect(await row(a!.id)).toMatchObject({ locked_by: "a", lease_seq: 1, attempts: 0, last_error: null });
    expect(await write(a!, "done", [doneStatement(env, a!)])).toBe(true);
  });

  it("a holder who lost the lease and fails at the limit does not put the item into its last state", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await queue("t.fetch", { ref: "x" });
    await db(env, "UPDATE jobs SET attempts = 1");
    const [a] = await take("a");
    advance(LEASE);
    await take("b"); // taken over: the second failure
    advance(5 * MINUTE);
    const [b] = await take("b");
    expect(b).toMatchObject({ attempts: 2, lease_seq: 2 });
    expect(await write(a!, "fail", failStatements(env, a!, new Error("late"), KINDS))).toBe(false);
    expect(await state("dead:x")).toBe(null);
    expect(await row(b!.id)).toMatchObject({ attempts: 2, dead_at: null, locked_by: "b" });
    expect(await write(b!, "fail", failStatements(env, b!, new Error("third"), KINDS))).toBe(true);
    expect(await state("dead:x")).toBe("given up");
    expect(await row(b!.id)).toMatchObject({ attempts: 3, dead_at: now(), last_error: "third" });
  });
});

describe("a lease that ran out", () => {
  it("is not taken and done at once: one more failure, put off, and the reason written down", async () => {
    await queue("t.fetch", { ref: "x" });
    const [a] = await take("a");
    advance(LEASE - 1);
    expect(await take("b")).toEqual([]);
    expect(await row(a!.id)).toMatchObject({ locked_by: "a", attempts: 0 }); // not yet run out
    advance(1);
    expect(await take("b")).toEqual([]);
    expect(await row(a!.id)).toMatchObject({ locked_by: null, locked_until: null, lease_seq: 1, attempts: 1, run_after: now() + MINUTE, last_error: LEASE_RAN_OUT, dead_at: null });
    advance(MINUTE - 1);
    expect(await take("b")).toEqual([]);
    advance(1);
    expect(await take("b")).toMatchObject([{ id: a!.id, attempts: 1, lease_seq: 2 }]);
  });

  it("a job that is given up reaches its limit this way too, and its last-state statement takes effect in the same batch", async () => {
    await queue("t.fetch", { userId: "u1", ref: "x" });
    const waits: number[] = [];
    for (let n = 1; n <= 3; n++) {
      const [lease] = await take("w" + n);
      expect(lease).toMatchObject({ attempts: n - 1, lease_seq: n });
      advance(LEASE);
      expect(await state("dead:x")).toBe(null);
      expect(await take("someone else")).toEqual([]);
      const r = await row(lease!.id);
      expect(r).toMatchObject({ attempts: n, locked_by: null, last_error: LEASE_RAN_OUT, dead_at: n === 3 ? now() : null });
      waits.push(r.run_after - now());
      advance(r.run_after - now());
    }
    expect(waits).toEqual([MINUTE, 5 * MINUTE, 5 * MINUTE]);
    expect(await state("dead:x")).toBe("given up");
    advance(HOUR);
    expect(await take("w")).toEqual([]); // given up: never taken again
    // ... and a new one for the same thing can be queued.
    await queue("t.fetch", { userId: "u1", ref: "x" });
    expect((await take("w")).map((l) => [l.ref, l.attempts])).toEqual([["x", 0]]);
  });

  it("a job that is never given up is put off by 1, 2, 5, 10, 15, 15 minutes (20% either way) and stays", async () => {
    await queue("t.account", { userId: "u1" });
    const waits: number[] = [];
    for (let n = 1; n <= 7; n++) {
      const [lease] = await take("w");
      expect(lease).toMatchObject({ attempts: n - 1 });
      advance(3 * MINUTE); // the lease (60 s) ran out long ago
      expect(await take("other")).toEqual([]);
      const r = await row(lease!.id);
      expect(r).toMatchObject({ attempts: n, dead_at: null, max_attempts: 0, locked_by: null });
      waits.push(r.run_after - now());
      setNow(r.run_after);
    }
    const expected = [1, 2, 5, 10, 15, 15, 15].map((m) => m * MINUTE);
    waits.forEach((w, i) => {
      expect(w, `wait ${i + 1}`).toBeGreaterThanOrEqual(expected[i]! * 0.8);
      expect(w, `wait ${i + 1}`).toBeLessThanOrEqual(expected[i]! * 1.2);
    });
    // The waits themselves: the table, the last one repeating, and the share either way.
    expect([1, 2, 5, 6, 60].map((n) => backoffMs(PUT_OFF, n, () => 0.5))).toEqual([MINUTE, 2 * MINUTE, 15 * MINUTE, 15 * MINUTE, 15 * MINUTE]);
    expect([backoffMs(PUT_OFF, 1, () => 0), backoffMs(PUT_OFF, 1, () => 1)]).toEqual([48 * SECOND, 72 * SECOND]);
    // Never 0, with or without a worker to refuse the table: a wait that would round down to 0 is 1 ms.
    expect([0, 0.25, 0.5, 1].map((r) => backoffMs({ backoff: [1], jitter: 0.99 }, 1, () => r))).toEqual([1, 1, 1, 2]);
    for (const backoff of [[0.4], [0], [-5], [Number.NaN]]) expect(backoffMs({ backoff }, 1), String(backoff)).toBe(1);
    // Nor as good as never: no wait is longer than WAIT_MAX, whatever the table says and whichever way the share goes.
    for (const backoff of [[Infinity], [1e300], [WAIT_MAX + 1]]) expect(backoffMs({ backoff }, 1), String(backoff)).toBe(WAIT_MAX);
    expect([0, 0.5, 1].map((r) => backoffMs({ backoff: [WAIT_MAX], jitter: 0.5 }, 1, () => r))).toEqual([WAIT_MAX / 2, WAIT_MAX, WAIT_MAX]);
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 100_000; i++) if (backoffMs({ backoff: [1], jitter: 0.99 }, 1, random) < 1) throw new Error(`a wait of 0 at draw ${i}`);
  });
});

describe("the holder's writes", () => {
  it("failing puts the row off by the kind's waits and adds a failure; at the limit the row is given up", async () => {
    await queue("t.fetch", { ref: "x" });
    const waits: number[] = [];
    for (let n = 1; n <= 3; n++) {
      const [lease] = await take("w");
      expect(await state("dead:x")).toBe(null);
      expect(await write(lease!, "fail", failStatements(env, lease!, new Error("boom " + n), KINDS))).toBe(true);
      const r = await row(lease!.id);
      expect(r).toMatchObject({ attempts: n, last_error: "boom " + n, locked_by: null, locked_until: null, dead_at: n === 3 ? now() : null });
      waits.push(r.run_after - now());
      expect(await take("w")).toEqual([]);
      advance(r.run_after - now());
    }
    expect(waits).toEqual([MINUTE, 5 * MINUTE, 5 * MINUTE]);
    expect(await state("dead:x")).toBe("given up");
    expect(await take("w")).toEqual([]);
  });

  it("an error's text is kept short, and what is thrown need not be an Error", async () => {
    await queue("t.account", { userId: "u" });
    const [lease] = await take("w");
    await write(lease!, "fail", failStatements(env, lease!, "x".repeat(5000), KINDS));
    expect((await row(lease!.id)).last_error).toBe("x".repeat(500));
  });

  it("'come back later' and giving the lease back add no failure; giving it back leaves the time as it was", async () => {
    await queue("t.fetch", { ref: "x", runAfter: now() - 5000 });
    const due = now() - 5000;
    const [first] = await take("w");
    expect(await write(first!, "release", [releaseStatement(env, first!)])).toBe(true);
    expect(await row(first!.id)).toMatchObject({ attempts: 0, run_after: due, locked_by: null, locked_until: null, lease_seq: 1, last_error: null });
    const [second] = await take("w"); // due at once: a new process carries on
    expect(await write(second!, "later", [laterStatement(env, second!, now() + 90 * SECOND)])).toBe(true);
    expect(await row(first!.id)).toMatchObject({ attempts: 0, run_after: now() + 90 * SECOND, locked_by: null, locked_until: null, lease_seq: 2 });
    expect(await take("w")).toEqual([]);
    advance(90 * SECOND);
    expect((await take("w")).map((l) => [l.attempts, l.lease_seq])).toEqual([[0, 3]]);
  });

  it("back to the end of the line: the row comes after the ones that were already due", async () => {
    await queue("t.account", { userId: "ann", runAfter: now() - 3000 });
    await queue("t.account", { userId: "bob", runAfter: now() - 2000 });
    const [ann] = await take("w", { limit: 1 });
    expect(ann!.user_id).toBe("ann");
    expect(await write(ann!, "requeue", [requeueStatement(env, ann!)])).toBe(true);
    expect(await row(ann!.id)).toMatchObject({ attempts: 0, run_after: now(), locked_by: null });
    expect((await take("w", { limit: 1 })).map((l) => l.user_id)).toEqual(["bob"]);
    expect((await take("w", { limit: 1 })).map((l) => l.user_id)).toEqual(["ann"]);
  });

  it("sent_at is emptied by every write that changes the time or gives the lease back, and by a take-over", async () => {
    const ways: [string, (lease: Lease) => Promise<unknown>][] = [
      ["later", (l) => write(l, "later", [laterStatement(env, l, now() + MINUTE)])],
      ["fail", (l) => write(l, "fail", failStatements(env, l, new Error("x"), KINDS))],
      ["release", (l) => write(l, "release", [releaseStatement(env, l)])],
      ["requeue", (l) => write(l, "requeue", [requeueStatement(env, l)])],
      ["taken over", async () => (advance(LEASE), take("someone else"))],
    ];
    for (const [name, way] of ways) {
      await queue("t.account", { userId: "u-" + name });
      const lease = (await take("w")).find((l) => l.user_id === "u-" + name)!;
      await db(env, "UPDATE jobs SET sent_at = ? WHERE id = ?", now() - 10, lease.id);
      expect((await row(lease.id)).sent_at, name).toBe(now() - 10);
      await way(lease);
      const after = await row(lease.id);
      expect(after.sent_at, name).toBe(null);
      expect(after.locked_by, name).toBe(null);
      await db(env, "DELETE FROM jobs WHERE id = ?", lease.id);
    }
  });
});

describe("removing an account", () => {
  it("leaves none of its jobs, in any state; the others stay", async () => {
    const ann = await signIn(env, "ann@example.com");
    await queue("t.fetch", { userId: ann.userId, ref: "due" });
    await queue("t.fetch", { userId: ann.userId, ref: "held" });
    await queue("t.fetch", { userId: ann.userId, ref: "dead" });
    await queue("t.account", { userId: ann.userId });
    await queue("t.fetch", { userId: "someone else", ref: "due" });
    await queue("t.mail", { ref: "no account" });
    await db(env, "UPDATE jobs SET dead_at = ? WHERE ref = 'dead'", now());
    await db(env, "UPDATE jobs SET locked_by = 'w', locked_until = ?, lease_seq = 1 WHERE ref = 'held'", now() + LEASE);
    const r = await call(env, "DELETE", `/admin/users/${ann.userId}`, { token: ADMIN, body: { confirm_email: ann.email } });
    expect(r.status).toBe(204);
    expect((await rows()).map((j) => [j.kind, j.user_id, j.ref])).toEqual([["t.fetch", "someone else", "due"], ["t.mail", "", "no account"]]);
  });
});

describe("the tests' helper that does the jobs that are due", () => {
  it("finishes, puts off and fails by what the handler answers or throws, and stops when nothing is due", async () => {
    await queue("t.fetch", { ref: "page" });
    await queue("t.account", { userId: "ann" });
    await queue("t.mail", { ref: "f1" });
    let fetches = 0;
    let rounds = 0;
    const handlers = {
      "t.fetch": async (lease: Lease) => {
        if (++fetches === 1) throw new Error("timeout");
        return { writes: [result(lease, "page:read")] };
      },
      "t.account": () => (++rounds < 3 ? { later: 10 * SECOND } : undefined),
      "t.mail": () => undefined,
    };
    expect((await runDueJobs(env, KINDS, handlers)).map((l) => l.kind)).toEqual(["t.fetch", "t.account", "t.mail"]);
    expect((await rows()).map((j) => [j.kind, j.attempts, j.run_after - now(), j.last_error])).toEqual([["t.fetch", 1, MINUTE, "timeout"], ["t.account", 0, 10 * SECOND, null]]);
    expect(await runDueJobs(env, KINDS, handlers)).toEqual([]);
    advance(10 * SECOND);
    expect((await runDueJobs(env, KINDS, handlers)).map((l) => l.kind)).toEqual(["t.account"]);
    advance(MINUTE);
    expect((await runDueJobs(env, KINDS, handlers)).map((l) => [l.kind, l.attempts])).toEqual([["t.account", 0], ["t.fetch", 1]]);
    expect(await rows()).toEqual([]);
    expect(await state("page:read")).toBe("result");
  });
});
