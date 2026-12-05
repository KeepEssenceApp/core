-- M3 (writes and the queue): the jobs table. One row is one piece of background work: what to do, when, how often
-- it has failed, and who is doing it now. A row is inserted in the same transaction as the write that causes it and
-- deleted in the same transaction as the write that finishes it. Additive only.
--
-- Numbering: the platform's migrations start at 0100 and the product's go on from 0014. The two series never depend
-- on each other, so either order gives the same database.
--
--   lane          ingest | reader | model | deliver | maint. Each has its own limit of work at a time
--   kind          fetch | video.poll | video.cancel | triage.default | builtin.dispatch | builtin.analyse |
--                 builtin.digest | feedback.forward. A version leaves alone the kinds it does not know
--   user_id, ref  '' when there is none, never NULL: a unique index takes every NULL for a different value.
--                 A row with user_id '' belongs to no account: it is outside the per-account limits
--   priority      the lower number first
--   run_after     ms. A delay, a time of day and the wait after a failure are all this one time
--   attempts      failures so far: the handler threw or ran out of time, or its lease ran out and was taken over
--   max_attempts  the row is given up when attempts reaches it. 0: never given up, only put off
--   locked_by, locked_until, lease_seq
--                 the lease: who holds the row, until when (ms), and a number that goes up by one each time the row
--                 is taken. Every later write of the holder names locked_by and lease_seq, so a holder whose lease
--                 was taken over changes nothing
--   sent_at       ms, when the row was put on the stream. NULL: not sent, or to be sent again. Every write that
--                 changes run_after or gives the lease back sets it to NULL
--   dead_at       ms, when the row was given up. It stays for 14 days
--   payload       JSON. Never the content of an item, an address or a credential
CREATE TABLE IF NOT EXISTS jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  lane          TEXT NOT NULL,
  kind          TEXT NOT NULL,
  user_id       TEXT NOT NULL DEFAULT '',
  ref           TEXT NOT NULL DEFAULT '',
  priority      INTEGER NOT NULL DEFAULT 100,
  run_after     INTEGER NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL DEFAULT 3,
  locked_by     TEXT,
  locked_until  INTEGER,
  lease_seq     INTEGER NOT NULL DEFAULT 0,
  sent_at       INTEGER,
  last_error    TEXT,
  dead_at       INTEGER,
  payload       TEXT NOT NULL DEFAULT '{}',
  created_at    INTEGER NOT NULL
);

-- The same thing is queued once. A row that was given up does not stand in the way of a new one.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_dedupe ON jobs (kind, user_id, ref) WHERE dead_at IS NULL;
-- Taking work: what is due in a lane, the lower priority number first, then the older.
CREATE INDEX IF NOT EXISTS jobs_due ON jobs (lane, priority, run_after, id) WHERE dead_at IS NULL;
-- The relay: what is due and not on the stream.
CREATE INDEX IF NOT EXISTS jobs_unsent ON jobs (lane, priority, run_after, id) WHERE sent_at IS NULL AND dead_at IS NULL;
-- How much of one account is being done now.
CREATE INDEX IF NOT EXISTS jobs_user ON jobs (user_id, lane) WHERE dead_at IS NULL;
-- Leases that ran out.
CREATE INDEX IF NOT EXISTS jobs_leased ON jobs (locked_until) WHERE locked_until IS NOT NULL;
-- What was given up: counted for the operator, removed after 14 days.
CREATE INDEX IF NOT EXISTS jobs_dead ON jobs (dead_at) WHERE dead_at IS NOT NULL;
