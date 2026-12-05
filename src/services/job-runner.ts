// Running the jobs of the jobs table (services/jobs.ts): which handler does a kind of job, how much of a lane is
// done at a time, and what happens to one leased row from the moment it is taken to its last write.
// Shared code: it runs on both runtimes. The loop that looks for work and the stop of the process are the Node
// entry's (src/node/job-runner.ts).
//
// Nothing is registered here yet: no kind of job exists, so a worker that is switched on (JOBS=1) has nothing to do.
import { MINUTE, SECOND, now } from "../clock";
import type { Env } from "../env";
import { SETTINGS, setting, type SettingName } from "./settings";
import { JOB_KINDS, doneStatement, failStatements, holderWrite, laterStatement, renewStatement, type JobKinds, type Lane, type Lease } from "./jobs";

/** The switch. Off unless it is "1": then nothing is queued, no worker runs, and the scheduled work is as before. */
export function jobsOn(env: Env): boolean {
  return env.JOBS === "1";
}

/** What a handler is given. */
export interface Job {
  env: Env;
  lease: Lease;
  /**
   * "Stop now": the job ran out of time, its lease is no longer this worker's, or the process is stopping. Every
   * request a handler makes to the outside (a page, the model, a forward) is given this signal.
   */
  signal: AbortSignal;
}

/**
 * How a handler ends.
 * - nothing: done. The row is deleted.
 * - `writes`: done, and these statements are its result. They run in one batch with the delete, before it. Each of
 *   them must carry `leaseHolds(lease)` in its WHERE clause (services/jobs.ts says why).
 * - `later`: come back in that many ms. Not a failure.
 * Throwing is a failure: one more attempt, a later time, and at the kind's limit the row is given up.
 */
export type JobResult = void | { writes: D1PreparedStatement[] } | { later: number };

export interface JobHandler {
  /** ms. The hard limit of one run: past it the run is a failure, whatever the handler does then. Shorter than its lane's lease. */
  timeoutMs: number;
  run(job: Job): Promise<JobResult>;
}
export type JobHandlers = Record<string, JobHandler>;

/** The handler of each kind in JOB_KINDS. The change that brings a kind in adds its line here as well. */
export const JOB_HANDLERS: JobHandlers = {};

export interface LaneLimits {
  /** Jobs of this lane run at a time by one worker. */
  limit: number;
  /** Jobs of one account held at a time in this lane, in all processes together. Jobs with no account are outside it. */
  perUser: number;
  /** ms: how long a lease lasts. It is renewed while its job runs. */
  leaseMs: number;
}

/**
 * The lanes and their starting numbers. The ones the operator can change while the server runs are lines of the
 * runtime settings (services/settings.ts), and their defaults there are the numbers here.
 * - `model` is 2 jobs, one per account, until the model's slots exist: then it follows the slots, and that change
 *   registers its number.
 * - `maint` has no job yet. `deliver` and `maint` have no jobs of accounts, so their `perUser` limits nothing.
 * - The leases are not settings.
 */
export const LANES: Record<Lane, LaneLimits> = {
  ingest: { limit: SETTINGS.jobs_ingest_limit.fallback, perUser: SETTINGS.jobs_ingest_per_user.fallback, leaseMs: 60 * SECOND },
  reader: { limit: SETTINGS.jobs_reader_limit.fallback, perUser: SETTINGS.jobs_reader_per_user.fallback, leaseMs: 60 * SECOND },
  model: { limit: 2, perUser: 1, leaseMs: 180 * SECOND },
  deliver: { limit: SETTINGS.jobs_deliver_limit.fallback, perUser: 1, leaseMs: 60 * SECOND },
  maint: { limit: 1, perUser: 1, leaseMs: 10 * MINUTE },
};

/** Which runtime setting gives which number of a lane. */
const LANE_SETTINGS: Partial<Record<Lane, { limit?: SettingName; perUser?: SettingName }>> = {
  ingest: { limit: "jobs_ingest_limit", perUser: "jobs_ingest_per_user" },
  reader: { limit: "jobs_reader_limit", perUser: "jobs_reader_per_user" },
  deliver: { limit: "jobs_deliver_limit" },
};

/**
 * The numbers of one lane as they are in force now: the runtime setting where there is one (read at most once in 30
 * seconds, as every setting), the lane's own number otherwise.
 */
export async function laneLimits(env: Env, lane: Lane): Promise<LaneLimits> {
  const own = LANES[lane];
  const names = LANE_SETTINGS[lane];
  return {
    limit: names?.limit ? await setting(env, names.limit) : own.limit,
    perUser: names?.perUser ? await setting(env, names.perUser) : own.perUser,
    leaseMs: own.leaseMs,
  };
}

// The wake: a write that queued a job says so after its commit, and the worker of this process looks at once instead
// of at its next second. The worker registers itself here; on a runtime with no worker this does nothing. It never
// waits and never throws: the request that queued the job is not held up by it.
let waker: ((lane: Lane) => void) | null = null;

/** The worker of this process, or null for none. */
export function setJobWaker(wake: ((lane: Lane) => void) | null): void {
  waker = wake;
}

/** Call after the commit that queued a job in `lane`. */
export function wakeJobs(lane: Lane): void {
  try {
    waker?.(lane);
  } catch (e) {
    console.error("waking the worker failed", e);
  }
}

export const RAN_OUT_OF_TIME = "ran out of time";

/** How one run ended. `lost`: the lease was taken over meanwhile. `let go`: the process is stopping. */
export type JobEnd = "done" | "later" | "failed" | "timed out" | "lost" | "let go";

export interface RunJob {
  /** The lease's length: each renewal makes the lease last this long from then. */
  leaseMs: number;
  /** ms between two renewals while the handler runs. Default: a third of the lease. */
  renewMs?: number;
  /**
   * Fires when the process gives its jobs up (the stop's time is over). The handler is told to stop, and nothing is
   * written for the job here: whoever fired it gives the lease back.
   */
  letGo?: AbortSignal;
  handlers?: JobHandlers;
  kinds?: JobKinds;
}

type Ended = { result: JobResult } | { error: unknown } | { timedOut: true } | { lost: true } | { letGo: true };

/**
 * Runs the handler of one leased row and makes the row's last write, under the fence. It always comes back, also
 * when the handler never does: at the hard limit the run is a failure and the lease is given back, the handler is
 * told to stop and is not waited for.
 */
export async function runJob(env: Env, lease: Lease, o: RunJob): Promise<JobEnd> {
  const handlers = o.handlers ?? JOB_HANDLERS;
  const kinds = o.kinds ?? JOB_KINDS;
  const handler = handlers[lease.kind];
  const stop = new AbortController();
  let limit: ReturnType<typeof setTimeout> | undefined;
  let renewal: ReturnType<typeof setInterval> | undefined;
  let onLetGo: (() => void) | undefined;

  const ended = await new Promise<Ended>((end) => {
    if (!handler) return end({ error: new Error(`no handler for the kind of job ${lease.kind}`) });
    if (o.letGo?.aborted) return end({ letGo: true });
    onLetGo = () => end({ letGo: true });
    o.letGo?.addEventListener("abort", onLetGo, { once: true });
    limit = setTimeout(() => end({ timedOut: true }), handler.timeoutMs);
    // The lease is kept while the handler runs. A renewal that changes no row says the lease is someone else's now:
    // the handler is told to stop, and whatever it still writes changes nothing.
    renewal = setInterval(() => {
      holderWrite(env, lease, "renew", [renewStatement(env, lease, now() + o.leaseMs)]).then(
        (held) => {
          if (!held) end({ lost: true });
        },
        (e) => console.error(`job ${lease.id} (${lease.kind}): the lease could not be renewed`, e),
      );
    }, o.renewMs ?? Math.max(1, Math.floor(o.leaseMs / 3)));
    Promise.resolve()
      .then(() => handler.run({ env, lease, signal: stop.signal }))
      .then(
        (result) => end({ result }),
        (error) => end({ error }),
      );
  });
  if (limit !== undefined) clearTimeout(limit);
  if (renewal !== undefined) clearInterval(renewal);
  if (onLetGo) o.letGo?.removeEventListener("abort", onLetGo);

  try {
    if ("letGo" in ended) {
      stop.abort(new Error("the process is stopping"));
      return "let go";
    }
    if ("lost" in ended) {
      stop.abort(new Error("the lease was taken over"));
      return "lost";
    }
    if ("timedOut" in ended) {
      const error = new Error(`${RAN_OUT_OF_TIME} (${handler!.timeoutMs} ms)`);
      stop.abort(error);
      return (await holderWrite(env, lease, "fail", failStatements(env, lease, error, kinds))) ? "timed out" : "lost";
    }
    if ("error" in ended) {
      console.error(`job ${lease.id} (${lease.kind}) failed`, ended.error);
      return (await holderWrite(env, lease, "fail", failStatements(env, lease, ended.error, kinds))) ? "failed" : "lost";
    }
    const result = ended.result;
    if (result && "later" in result) {
      return (await holderWrite(env, lease, "later", [laterStatement(env, lease, now() + result.later)])) ? "later" : "lost";
    }
    const held = await holderWrite(env, lease, "done", [...(result ? result.writes : []), doneStatement(env, lease)]);
    // M4: the job's result is committed here. This is where its event goes onto the event stream.
    return held ? "done" : "lost";
  } catch (e) {
    // The last write itself failed (the database is busy past its limit, or closed): the row keeps its lease, the
    // lease runs out, and the taking over counts it as a failure.
    console.error(`job ${lease.id} (${lease.kind}): its last write failed`, e);
    return "failed";
  }
}
