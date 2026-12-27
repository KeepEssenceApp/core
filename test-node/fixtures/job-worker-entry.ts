// The server as it is (src/node/server.ts), with kinds of jobs and handlers of the tests' own registered first: the
// server has none yet. Bundled and started by test-node/job-runner-process.test.ts. Not part of the service.
//
//   TEST_LEASE_MS            the lease of the `ingest` lane (default: the lane's own)
//   TEST_BACKOFF_MS          the wait after a failure of these kinds (default 60000)
//   TEST_SIGTERM_AT_UP_LINE  1: the process sends itself SIGTERM at the moment it has written the line that says
//                            that it is up ("… listening on http…" or, as a worker, "… worker: no port …"), and
//                            says on stderr that it does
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

// SIGTERM at the moment the line that says "up" has been written, sent by the process to itself. Nobody who reads
// that line can send a signal sooner than this. So a start that says "up" before it listens to SIGTERM ends by the
// signal every time here, and not only when the process happens to be held up between the two (core#258).
// It says on stderr that it sends the signal, before it does: a case that wants status 0 wants that line as well,
// so that a line worded another way, which this would no longer find, is not taken for a process that stopped well.
if (process.env.TEST_SIGTERM_AT_UP_LINE === "1") {
  const write = process.stdout.write.bind(process.stdout) as (...args: unknown[]) => boolean;
  let sent = false;
  process.stdout.write = ((...args: unknown[]) => {
    const taken = write(...args);
    if (!sent && /listening on http|keepessence core worker: no port/.test(String(args[0]))) {
      sent = true;
      process.stderr.write("job-worker-entry: the line that says it is up is written, SIGTERM to this process now\n");
      process.kill(process.pid, "SIGTERM");
    }
    return taken;
  }) as typeof process.stdout.write;
}

await import("../../src/node/server");
