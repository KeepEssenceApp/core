// The jobs table (migrations/0100_jobs.sql): queueing a job, taking leases, and what the holder of a lease may write.
// Shared code: it only writes the jobs table, and runs on both runtimes. Nothing calls it yet.
//
// Two rules hold for everything here.
// - A job is queued in the same batch as the write that causes it, and finished in the same batch as the write that
//   finishes it. So the functions that queue and finish hand back statements for the caller's batch.
// - A lease can run out without its holder knowing (the driver is synchronous: a statement can wait five seconds for
//   the write lock, and no timer runs meanwhile). So every write of a holder names `locked_by` and `lease_seq`, the
//   fence. A holder whose lease was taken over changes no row, and says so in one line of the log.
import { DAY, MINUTE, now } from "../clock";
import type { Env } from "../env";

export type Lane = "ingest" | "reader" | "model" | "deliver" | "maint";

/** A condition for a WHERE clause, with what it binds, in the order of its question marks. */
export interface Condition {
  sql: string;
  binds: unknown[];
}

/** What a kind of job is: registered once per kind, by the change that brings the kind in. */
export interface JobKind {
  lane: Lane;
  /** The row is given up when its failures reach this. 0: never given up, only put off. */
  maxAttempts: number;
  /** The wait after the first, second, ... failure, in ms. The last one repeats. Each more than 0: the worker refuses a kind with a wait of 0, and no wait comes out under 1 ms. */
  backoff: number[];
  /** Each wait is moved up or down by at most this share of itself (0.2: 20%). Default 0. */
  jitter?: number;
  /** The lower number first. Default 100. */
  priority?: number;
  /**
   * What happens to the thing the job was for when the job is given up: the statements that put it into the state
   * its owner sees. They run in the same batch as the write that gives the row up, before it, and every one of them
   * must carry `when` in its WHERE clause: it is true only if that write, in this batch, is about to give the row up.
   */
  onDead?: (env: Env, job: DeadJob, when: Condition) => D1PreparedStatement[];
}
export type JobKinds = Record<string, JobKind>;

/** The row as far as `onDead` may use it. */
export interface DeadJob {
  id: number;
  kind: string;
  user_id: string;
  ref: string;
  payload: string;
}

/**
 * The kinds this version knows. A row of any other kind is left alone: not taken, not counted as failed, not changed
 * (after going back one version, the rows the newer version queued are of this sort).
 * Each change that brings in a kind adds its line here. To change the shape of a kind's payload, use a new name:
 * an older process would take the old name and read the payload the old way.
 */
export const JOB_KINDS: JobKinds = {};

/** The waits of the jobs that are never given up: 1, 2, 5, 10, 15 minutes, then 15 minutes each time, 20% either way. */
export const PUT_OFF: Pick<JobKind, "maxAttempts" | "backoff" | "jitter"> = {
  maxAttempts: 0,
  backoff: [1 * MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE],
  jitter: 0.2,
};

/** A lease: one row, taken once. `holder` and `lease_seq` are the fence. */
export interface Lease {
  id: number;
  kind: string;
  user_id: string;
  ref: string;
  /** Failures before this lease. */
  attempts: number;
  lease_seq: number;
  payload: string;
  holder: string;
}

export const LEASE_RAN_OUT = "the lease ran out";
/** How many leases that ran out are put back in one round of taking. The rest wait for the next round. */
const TAKE_OVER_MAX = 50;
const ERROR_MAX = 500;

function kindOf(kinds: JobKinds, kind: string): JobKind {
  const def = kinds[kind];
  if (!def) throw new Error(`unknown kind of job: ${kind}`);
  return def;
}

/**
 * The longest wait after a failure, in ms. A wait written as 1e300 or Infinity would pass for a number more than 0
 * and leave the row never to be run again without it being given up: the worker refuses such a table when it is
 * made, and `backoffMs` gives no more than this whoever calls it.
 */
export const WAIT_MAX = 7 * DAY;

/** How long to wait after the `failures`-th failure (1 for the first), in ms: a whole number, 1 at the least, `WAIT_MAX` at the most. */
export function backoffMs(def: Pick<JobKind, "backoff" | "jitter">, failures: number, random: () => number = Math.random): number {
  const base = def.backoff[Math.min(Math.max(failures, 1), def.backoff.length) - 1] ?? MINUTE;
  const jitter = def.jitter ?? 0;
  const ms = Math.round(base * (1 + jitter * (2 * random() - 1)));
  // Never 0, whoever calls: a small wait with jitter rounds down to 0 (1 ms with 0.99 does, one time in four),
  // and a row put off by 0 is taken again in the same round of taking. Not a number counts as too small.
  if (!(ms >= 1)) return 1;
  return ms > WAIT_MAX ? WAIT_MAX : ms;
}

// ---------------------------------------------------------------------------------------------- queueing

export interface NewJob {
  /** '' (the default) when the job belongs to no account: it is then outside the per-account limit. */
  userId?: string;
  ref?: string;
  /** ms. Default: now. */
  runAfter?: number;
  priority?: number;
  /** Never the content of an item, an address or a credential. */
  payload?: unknown;
  /**
   * Queue only if this holds, in the caller's batch, at the moment of the insert. It is written on the state of the
   * item or the account as it is then, never on how many rows the statement before it changed.
   */
  when?: Condition;
}

/**
 * The statement that queues one job, for the caller's batch. The same thing (kind, account, ref) is queued once:
 * while a row for it is there and not given up, this inserts nothing.
 */
export function queueJob(env: Env, kind: string, job: NewJob = {}, kinds: JobKinds = JOB_KINDS): D1PreparedStatement {
  const def = kindOf(kinds, kind);
  const t = now();
  const when = job.when ?? { sql: "1", binds: [] };
  return env.DB.prepare(
    `INSERT INTO jobs (lane, kind, user_id, ref, priority, run_after, max_attempts, payload, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${when.sql}
     ON CONFLICT (kind, user_id, ref) WHERE dead_at IS NULL DO NOTHING`,
  ).bind(def.lane, kind, job.userId ?? "", job.ref ?? "", job.priority ?? def.priority ?? 100, job.runAfter ?? t, def.maxAttempts, JSON.stringify(job.payload ?? {}), t, ...when.binds);
}

// ---------------------------------------------------------------------------------------------- taking

export interface Take {
  lane: Lane;
  /** Who takes: the name of this process's worker. Written to `locked_by`. */
  holder: string;
  leaseMs: number;
  /** At most this many rows. */
  limit: number;
  /** At most this many rows of one account held at a time in this lane, counting the ones already held. */
  perUser: number;
}

interface Expired {
  id: number;
  kind: string;
  user_id: string;
  ref: string;
  attempts: number;
  max_attempts: number;
  locked_by: string;
  lease_seq: number;
  payload: string;
}

/**
 * The statements that put back the leases that ran out, each row counted as one failure and put off: a row is never
 * taken over and done at once (a job that kills its process comes back only this way). A row at its limit is given
 * up here, and its kind's `onDead` statements run in the same batch. Rows of a kind this version does not know stay
 * as they are.
 */
async function takeOverStatements(env: Env, kinds: JobKinds, t: number): Promise<D1PreparedStatement[]> {
  const known = Object.keys(kinds);
  if (known.length === 0) return [];
  const expired = await env.DB.prepare(
    // The index is named: left to itself SQLite reads every row of the known kinds (through jobs_dedupe) to find them.
    `SELECT id, kind, user_id, ref, attempts, max_attempts, locked_by, lease_seq, payload FROM jobs INDEXED BY jobs_leased
     WHERE locked_until IS NOT NULL AND locked_until <= ? AND dead_at IS NULL AND kind IN (SELECT value FROM json_each(?))
     ORDER BY locked_until LIMIT ?`,
  )
    .bind(t, JSON.stringify(known), TAKE_OVER_MAX)
    .all<Expired>();
  const out: D1PreparedStatement[] = [];
  for (const row of expired.results) {
    const def = kinds[row.kind]!;
    // The row is still the one that was read: held by the same holder, on the same lease, and that lease has run out.
    const same: Condition = { sql: "id = ? AND locked_by = ? AND lease_seq = ? AND locked_until <= ?", binds: [row.id, row.locked_by, row.lease_seq, t] };
    if (def.onDead) {
      out.push(...def.onDead(env, row, { sql: `EXISTS (SELECT 1 FROM jobs WHERE ${same.sql} AND dead_at IS NULL AND max_attempts > 0 AND attempts + 1 >= max_attempts)`, binds: same.binds }));
    }
    out.push(
      env.DB.prepare(
        `UPDATE jobs SET attempts = attempts + 1, last_error = ?, run_after = ?, locked_by = NULL, locked_until = NULL, sent_at = NULL,
                dead_at = CASE WHEN max_attempts > 0 AND attempts + 1 >= max_attempts THEN ? ELSE NULL END
         WHERE ${same.sql} AND dead_at IS NULL`,
      ).bind(LEASE_RAN_OUT, t + backoffMs(def, row.attempts + 1), t, ...same.binds),
    );
  }
  return out;
}

/**
 * The rows `takeJobs` would take: one text for the taking and for the look before it, so that the two never differ.
 * ?1 holder, ?2 the lease's end, ?3 lane, ?4 now, ?5 limit, ?6 the known kinds, ?7 the limit per account.
 */
const DUE = `SELECT id FROM (
           SELECT j.id, j.user_id, j.priority, j.run_after,
                  row_number() OVER (PARTITION BY j.user_id ORDER BY j.priority, j.run_after, j.id) AS place
             FROM jobs j
            WHERE j.lane = ?3 AND j.dead_at IS NULL AND j.run_after <= ?4 AND j.locked_until IS NULL
              AND j.kind IN (SELECT value FROM json_each(?6))
              AND (j.user_id = '' OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = j.user_id AND u.suspended_at IS NOT NULL))) c
          WHERE user_id = '' OR (place <= ?7 AND place + (SELECT count(*) FROM jobs o
                    WHERE o.user_id = c.user_id AND o.lane = ?3 AND o.locked_until IS NOT NULL AND o.dead_at IS NULL) <= ?7)
          ORDER BY priority, run_after, id LIMIT ?5`;

/**
 * Takes work in one lane: one batch, so one commit however many rows. First the leases that ran out are put back
 * (see above), then the rows that are due and free are taken, the lower priority number first, then the older.
 * - An account has at most `perUser` rows held in the lane: the ones already held plus its place among the ones due.
 *   What it already holds is counted outside the numbering, for its first `perUser` places only: counted for
 *   every row that waits, one take grew with the square of the rows waiting.
 * - The rows of a suspended account stay where they are.
 * - Rows with no account ('') are outside both: they share no limit and no account is looked up for them.
 * - Only kinds this version knows.
 * SQLite has one writer at a time, so two processes never get the same row.
 */
export async function takeJobs(env: Env, take: Take, kinds: JobKinds = JOB_KINDS): Promise<Lease[]> {
  const known = Object.keys(kinds);
  if (known.length === 0 || take.limit <= 0) return [];
  const t = now();
  const statements = await takeOverStatements(env, kinds, t);
  statements.push(
    env.DB.prepare(
      `UPDATE jobs SET locked_by = ?1, locked_until = ?2, lease_seq = lease_seq + 1
       WHERE id IN (${DUE})
       RETURNING id, kind, user_id, ref, attempts, lease_seq, payload, priority, run_after`,
    ).bind(take.holder, t + take.leaseMs, take.lane, t, take.limit, JSON.stringify(known), take.perUser),
  );
  const results = await env.DB.batch<Lease & { priority: number; run_after: number }>(statements);
  // RETURNING promises no order.
  return results[results.length - 1]!.results
    .sort((a, b) => a.priority - b.priority || a.run_after - b.run_after || a.id - b.id)
    .map((r) => ({ id: r.id, kind: r.kind, user_id: r.user_id, ref: r.ref, attempts: r.attempts, lease_seq: r.lease_seq, payload: r.payload, holder: take.holder }));
}

// The looks before taking. They only read: a worker that looks every second and finds nothing writes nothing, and a
// commit is a sync to the disk.

/** Is there a row `takeJobs` would take in this lane now? The same conditions, read only. */
export async function jobsDue(env: Env, take: Pick<Take, "lane" | "perUser">, kinds: JobKinds = JOB_KINDS): Promise<boolean> {
  const known = Object.keys(kinds);
  if (known.length === 0) return false;
  const row = await env.DB.prepare(`SELECT ?1 AS holder, ?2 AS until, id FROM (${DUE})`).bind("", 0, take.lane, now(), 1, JSON.stringify(known), take.perUser).first();
  return row !== null;
}

/** Is there a lease that ran out, in any lane? Read only. */
export async function leasesRanOut(env: Env, kinds: JobKinds = JOB_KINDS): Promise<boolean> {
  const known = Object.keys(kinds);
  if (known.length === 0) return false;
  const row = await env.DB.prepare(
    `SELECT id FROM jobs INDEXED BY jobs_leased
     WHERE locked_until IS NOT NULL AND locked_until <= ? AND dead_at IS NULL AND kind IN (SELECT value FROM json_each(?)) LIMIT 1`,
  )
    .bind(now(), JSON.stringify(known))
    .first();
  return row !== null;
}

/**
 * Puts back the leases that ran out and takes nothing: what `takeJobs` does first, for a worker that has no room to
 * take anything now. One batch. Answers how many rows it put back.
 */
export async function takeOverJobs(env: Env, kinds: JobKinds = JOB_KINDS): Promise<number> {
  const statements = await takeOverStatements(env, kinds, now());
  if (statements.length === 0) return 0;
  const results = await env.DB.batch(statements);
  return results.filter((r) => (r.meta.changes ?? 0) > 0).length;
}

// ---------------------------------------------------------------------------------------------- the holder's writes

const FENCE = "id = ? AND locked_by = ? AND lease_seq = ?";
const fenceBinds = (lease: Lease): unknown[] => [lease.id, lease.holder, lease.lease_seq];

/**
 * "This lease still holds", for the writes to other tables a handler makes when it finishes. They go into the same
 * batch as the write that finishes the job, before it, each with this in its WHERE clause: a batch is one
 * transaction, so all of them see the same state. It must be on every one of them: a later statement that changes no
 * row does not undo the earlier ones.
 */
export function leaseHolds(lease: Lease): Condition {
  return { sql: `EXISTS (SELECT 1 FROM jobs WHERE ${FENCE})`, binds: fenceBinds(lease) };
}

/** Renewing: the lease lasts until `until` (ms). */
export function renewStatement(env: Env, lease: Lease, until: number): D1PreparedStatement {
  return env.DB.prepare(`UPDATE jobs SET locked_until = ? WHERE ${FENCE}`).bind(until, ...fenceBinds(lease));
}

/** Done: the row goes. The last statement of the batch that writes the result. */
export function doneStatement(env: Env, lease: Lease): D1PreparedStatement {
  return env.DB.prepare(`DELETE FROM jobs WHERE ${FENCE}`).bind(...fenceBinds(lease));
}

// Every write that changes run_after or gives the lease back also empties sent_at: the relay sends only rows that are
// due and not sent, so a row left marked as sent would wait for the reconciliation minutes later.
function backStatement(env: Env, lease: Lease, runAfter: number | null): D1PreparedStatement {
  return runAfter === null
    ? env.DB.prepare(`UPDATE jobs SET locked_by = NULL, locked_until = NULL, sent_at = NULL WHERE ${FENCE}`).bind(...fenceBinds(lease))
    : env.DB.prepare(`UPDATE jobs SET run_after = ?, locked_by = NULL, locked_until = NULL, sent_at = NULL WHERE ${FENCE}`).bind(runAfter, ...fenceBinds(lease));
}

/** Come back later: the handler asked for it. Not a failure. */
export function laterStatement(env: Env, lease: Lease, runAfter: number): D1PreparedStatement {
  return backStatement(env, lease, runAfter);
}

/** Given back: only the lease goes (the process is stopping). Not a failure, and due when it was. */
export function releaseStatement(env: Env, lease: Lease): D1PreparedStatement {
  return backStatement(env, lease, null);
}

/** Back to the end of the line: a job that stands for "this account has work" and has more of it. */
export function requeueStatement(env: Env, lease: Lease): D1PreparedStatement {
  return backStatement(env, lease, now());
}

/**
 * Failed: the handler threw or ran out of time. One more failure, the error, a later time, the lease given back. At
 * the limit the row is given up, and the kind's `onDead` statements run before it in the same batch. The write to
 * the jobs row is the last statement.
 */
export function failStatements(env: Env, lease: Lease, error: unknown, kinds: JobKinds = JOB_KINDS): D1PreparedStatement[] {
  const def = kindOf(kinds, lease.kind);
  const t = now();
  const text = (error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX);
  const out: D1PreparedStatement[] = [];
  if (def.onDead) {
    out.push(...def.onDead(env, lease, { sql: `EXISTS (SELECT 1 FROM jobs WHERE ${FENCE} AND max_attempts > 0 AND attempts + 1 >= max_attempts)`, binds: fenceBinds(lease) }));
  }
  out.push(
    env.DB.prepare(
      `UPDATE jobs SET attempts = attempts + 1, last_error = ?, run_after = ?, locked_by = NULL, locked_until = NULL, sent_at = NULL,
              dead_at = CASE WHEN max_attempts > 0 AND attempts + 1 >= max_attempts THEN ? ELSE NULL END
       WHERE ${FENCE}`,
    ).bind(text, t + backoffMs(def, lease.attempts + 1), t, ...fenceBinds(lease)),
  );
  return out;
}

export type HolderWrite = "renew" | "done" | "later" | "fail" | "release" | "requeue";

/**
 * Runs a holder's batch. `statements` ends with the write to the jobs row (one of the six above); whatever comes
 * before it carries the fence itself. False when the row was not changed: the lease was taken over, or the row is
 * gone. Then nothing was done, and one line says which job, which kind and which write.
 */
export async function holderWrite(env: Env, lease: Lease, what: HolderWrite, statements: D1PreparedStatement[]): Promise<boolean> {
  const results = await env.DB.batch(statements);
  const held = (results[results.length - 1]!.meta.changes ?? 0) > 0;
  if (!held) console.warn(`job ${lease.id} (${lease.kind}): ${what} changed nothing, the lease is no longer this holder's`);
  return held;
}
