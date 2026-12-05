// The worker of this process: it takes the jobs that are due, lane by lane, runs them (services/job-runner.ts), and
// gives up what it holds when the process stops.
//
// How a job reaches it: a write in this process that queued one wakes it (wakeJobs), and it looks at the table once
// a second besides, for what another process queued, what became due, and the leases that ran out. A look only
// reads. Only when it sees something to take, or a lease to put back, does it write: one batch per lane, however
// many rows. A worker with nothing to do commits nothing.
//
// Nothing here keeps a job to one worker: that is the lease in the database (services/jobs.ts). Two processes on one
// database each run this, and a row goes to one of them.
import type { Env } from "../env";
import { JOB_HANDLERS, LANES, laneLimits, runJob, setJobWaker, type JobEnd, type JobHandlers, type LaneLimits } from "../services/job-runner";
import { JOB_KINDS, jobsDue, leasesRanOut, releaseStatement, takeJobs, takeOverJobs, WAIT_MAX, type JobKinds, type Lane, type Lease } from "../services/jobs";

export interface JobRunnerOptions {
  /** Written to `locked_by`. Default: this process and the moment it started, so that no two workers share a name. */
  holder?: string;
  /** ms between two looks at the table. Default 1000. */
  lookMs?: number;
  kinds?: JobKinds;
  handlers?: JobHandlers;
  /** Tests: fixed numbers for the lanes, in place of the ones in force (the runtime settings). */
  lanes?: Record<Lane, LaneLimits>;
  /** Tests: called when a run has ended and its row is written. */
  onEnd?: (lease: Lease, end: JobEnd) => void;
}

export class JobRunner {
  readonly holder: string;
  readonly #env: Env;
  readonly #kinds: JobKinds;
  readonly #handlers: JobHandlers;
  readonly #limits: (lane: Lane) => Promise<LaneLimits>;
  readonly #lookMs: number;
  readonly #onEnd: ((lease: Lease, end: JobEnd) => void) | undefined;
  /** What is being run, by lane: the lease and the run's promise. */
  readonly #running = new Map<Lane, Map<Lease, Promise<void>>>();
  /** The lanes some known kind of job is in. The others are never looked at. */
  readonly #inUse: Lane[];
  readonly #letGo = new AbortController();
  #timer: NodeJS.Timeout | undefined;
  #looking = false;
  #again = false;
  #stopping = false;

  constructor(env: Env, options: JobRunnerOptions = {}) {
    this.#env = env;
    this.holder = options.holder ?? `worker-${process.pid}-${Date.now()}`;
    this.#kinds = options.kinds ?? JOB_KINDS;
    this.#handlers = options.handlers ?? JOB_HANDLERS;
    const fixed = options.lanes;
    this.#limits = fixed ? async (lane) => fixed[lane] : (lane) => laneLimits(env, lane);
    this.#lookMs = options.lookMs ?? 1000;
    this.#onEnd = options.onEnd;
    for (const lane of Object.keys(LANES) as Lane[]) this.#running.set(lane, new Map());
    this.#inUse = (Object.keys(LANES) as Lane[]).filter((lane) => Object.values(this.#kinds).some((kind) => kind.lane === lane));
    for (const [kind, def] of Object.entries(this.#kinds)) {
      if (!this.#handlers[kind]) throw new Error(`the kind of job ${kind} has no handler`);
      // A wait of 0 after a failure: a lease that ran out would be put back and taken again in one round of taking,
      // and a kind that always fails and is never given up would run without a pause, one commit each time.
      // (`backoffMs` gives 1 ms at the least whatever it is handed; and no more than `WAIT_MAX`, which is as
      // good as never; these are refused here so that a table written wrong is seen when the process starts.)
      // `findIndex`, not `find`: a wait that is `undefined` is a wrong one too, and `find` could not tell it from none found.
      const wrong = def.backoff.findIndex((ms) => !(typeof ms === "number" && ms > 0 && ms <= WAIT_MAX));
      if (wrong !== -1) {
        throw new Error(
          `the kind of job ${kind} has a wait of ${String(def.backoff[wrong])} after a failure: every wait must be a number of ms more than 0 and no more than ${WAIT_MAX} (7 days)`,
        );
      }
      const jitter = def.jitter ?? 0;
      if (!(jitter >= 0 && jitter < 1)) {
        throw new Error(`the kind of job ${kind} has a jitter of ${jitter}: it must be 0 or more and less than 1`);
      }
    }
  }

  /** Looks once a second from now on, and at once when a write in this process queued a job. */
  start(): void {
    if (this.#timer || this.#stopping) return;
    setJobWaker(() => this.wake());
    this.#timer = setInterval(() => void this.look(), this.#lookMs);
    void this.look();
  }

  /** A look soon, not within the caller's turn: the request that queued the job answers first. */
  wake(): void {
    if (this.#stopping) return;
    setImmediate(() => void this.look());
  }

  /** How many jobs of the lane this worker is running now. */
  running(lane: Lane): number {
    return this.#running.get(lane)!.size;
  }

  /**
   * One look at the table, and what follows from it. While one is at work a second one does not start: it is noted,
   * and the first goes round once more.
   */
  async look(): Promise<void> {
    if (this.#looking) {
      this.#again = true;
      return;
    }
    this.#looking = true;
    try {
      do {
        this.#again = false;
        if (this.#stopping) return;
        // Taking puts the leases that ran out back first, in its own batch. When nothing is taken in this look, they
        // are put back on their own.
        let toPutBack = await leasesRanOut(this.#env, this.#kinds);
        for (const lane of this.#inUse) {
          const { limit, perUser, leaseMs } = await this.#limits(lane);
          const room = limit - this.running(lane);
          if (room <= 0) continue;
          if (!(await jobsDue(this.#env, { lane, perUser }, this.#kinds))) continue;
          const leases = await takeJobs(this.#env, { lane, holder: this.holder, leaseMs, limit: room, perUser }, this.#kinds);
          toPutBack = false;
          for (const lease of leases) this.#run(lane, lease, leaseMs);
        }
        if (toPutBack) await takeOverJobs(this.#env, this.#kinds);
      } while (this.#again);
    } catch (e) {
      console.error("the worker's look at the jobs table failed", e);
    } finally {
      this.#looking = false;
    }
  }

  #run(lane: Lane, lease: Lease, leaseMs: number): void {
    const running = this.#running.get(lane)!;
    const run = runJob(this.#env, lease, { leaseMs, letGo: this.#letGo.signal, handlers: this.#handlers, kinds: this.#kinds })
      .then(
        (end) => this.#onEnd?.(lease, end),
        (e) => console.error(`job ${lease.id} (${lease.kind}): running it failed`, e),
      )
      .finally(() => {
        running.delete(lease);
        // Room again in the lane: what is waiting there does not wait for the next second.
        this.wake();
      });
    running.set(lease, run);
  }

  /**
   * The process is stopping. Nothing more is taken. What is being run has `ms` to end by itself. Then the handlers
   * are told to stop and the leases still held are given back in one batch, under the fence: not a failure, due
   * when they were, so the next process goes on with them. A handler that does not listen is not waited for.
   * When that batch fails (another process holds the write lock for too long), nothing is given back and the log
   * says so: the leases run out and are counted as failures.
   */
  async stop(ms: number): Promise<{ ended: number; givenBack: number }> {
    this.#stopping = true;
    clearInterval(this.#timer);
    setJobWaker(null);
    const all = () => [...this.#running.values()].flatMap((lane) => [...lane.entries()]);
    const held = all();
    if (held.length === 0) return { ended: 0, givenBack: 0 };
    let time: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled(held.map(([, run]) => run)), new Promise((over) => (time = setTimeout(over, ms)))]);
    clearTimeout(time);
    const left = all().map(([lease]) => lease);
    if (left.length > 0) {
      this.#letGo.abort();
      const which = left.map((l) => `${l.id} ${l.kind}`).join(", ");
      try {
        await this.#env.DB.batch(left.map((lease) => releaseStatement(this.#env, lease)));
      } catch (e) {
        // The leases stay and run out: the next taking counts each as a failure.
        console.error(`${left.length} job(s) still running after ${ms} ms could not be given back: they stay held until their leases run out (${which})`, e);
        return { ended: held.length - left.length, givenBack: 0 };
      }
      console.log(`${left.length} job(s) still running after ${ms} ms: given back (${which})`);
    }
    return { ended: held.length - left.length, givenBack: left.length };
  }
}
