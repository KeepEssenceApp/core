// The server as it is (src/node/server.ts), with kinds of jobs and handlers of the tests' own registered first: the
// server has none yet. Bundled and started by test-node/job-runner-process.test.ts. Not part of the service.
//
//   TEST_LEASE_MS    the lease of the `ingest` lane (default: the lane's own)
//   TEST_BACKOFF_MS  the wait after a failure of these kinds (default 60000)
import { JOB_HANDLERS, LANES, type Job, type JobResult } from "../../src/services/job-runner";
import { JOB_KINDS, leaseHolds, type JobKind } from "../../src/services/jobs";

const backoff = Number(process.env.TEST_BACKOFF_MS || 60_000);
if (process.env.TEST_LEASE_MS) LANES.ingest.leaseMs = Number(process.env.TEST_LEASE_MS);

// Given up: one row in core_state says so, written in the batch that gives the job up.
const kind: JobKind = {
  lane: "ingest",
  maxAttempts: 3,
  backoff: [backoff],
  onDead: (env, job, when) => [env.DB.prepare(`INSERT INTO core_state (key, value, updated_at) SELECT ?, 'given up', ? WHERE ${when.sql}`).bind("dead:" + job.ref, Date.now(), ...when.binds)],
};
const said = (job: Job) => console.log(`job-started ${job.lease.kind} ${job.lease.ref} seq=${job.lease.lease_seq} attempts=${job.lease.attempts} at=${Date.now()}`);
/** The job's result: one row per run that got to write it, so that a second result would show. */
const result = (job: Job): JobResult => {
  const holds = leaseHolds(job.lease);
  return {
    writes: [
      job.env.DB.prepare(`INSERT INTO core_state (key, value, updated_at) SELECT ?, 'result', ? WHERE ${holds.sql}`).bind(`result:${job.lease.ref}:${job.lease.lease_seq}`, Date.now(), ...holds.binds),
    ],
  };
};

JOB_KINDS["t.slow"] = kind;
JOB_KINDS["t.hang"] = kind;
JOB_KINDS["t.kill"] = kind;
// Takes as long as its payload says ({"ms": 300}), then writes its result.
JOB_HANDLERS["t.slow"] = {
  timeoutMs: 20_000,
  run: async (job) => {
    said(job);
    await new Promise((r) => setTimeout(r, Number(JSON.parse(job.lease.payload).ms ?? 0)));
    return result(job);
  },
};
// Never comes back, and does not listen to the signal.
JOB_HANDLERS["t.hang"] = { timeoutMs: 3_600_000, run: (job) => (said(job), new Promise<JobResult>(() => {})) };
// Kills its own process, every time.
JOB_HANDLERS["t.kill"] = {
  timeoutMs: 20_000,
  run: async (job) => {
    said(job);
    await new Promise((r) => setTimeout(r, 30));
    process.kill(process.pid, "SIGKILL");
    return new Promise<JobResult>(() => {});
  },
};

await import("../../src/node/server");
