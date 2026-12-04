// One run of the scheduled work per minute and per hour, however many server processes share the database.
//
// During an upgrade two processes serve side by side for a while (deploy/README.md): the old one until the proxy
// has moved to the new one. Each has its own timer, and both timers fire at the start of the same minute. Before a
// process runs the minute's or the hour's work it claims that minute or hour in `core_state`: one conditional write
// that succeeds for exactly one of them. SQLite takes its write lock for the statement, so two processes cannot both
// see "not claimed yet".
//
// Two rows, ever: `cron.minute_claimed` and `cron.hourly_claimed`, each holding the latest minute or hour claimed.
// A claim replaces the value; nothing is added per run, so nothing grows.
//
// A process without this code (an image from before it) claims nothing and runs regardless: next to one, the work
// still runs twice. The claim only holds between processes that both make it.

/** The rows of `core_state` that hold the claims. */
export const CLAIM_KEYS = { minute: "cron.minute_claimed", hourly: "cron.hourly_claimed" } as const;

/** The minute `at` is in, as `2026-12-04T11:37Z`. Later minutes sort after earlier ones as text. */
export function minuteOf(at: number): string {
  return `${new Date(at).toISOString().slice(0, 16)}Z`;
}

/** The hour `at` is in, as `2026-12-04T11Z`. */
export function hourOf(at: number): string {
  return `${new Date(at).toISOString().slice(0, 13)}Z`;
}

/**
 * Claims `slot` under `key`. True for the one caller that got it; false when it was claimed already, or a later one
 * was (a timer that fired late does not run work for a minute that has passed to someone else).
 */
export async function claim(db: D1Database, key: string, slot: string, at: number): Promise<boolean> {
  const done = await db
    .prepare(
      `INSERT INTO core_state (key, value, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (key) DO UPDATE SET value = ?2, updated_at = ?3 WHERE core_state.value < ?2`,
    )
    .bind(key, slot, at)
    .run();
  return (done.meta.changes ?? 0) > 0;
}

export interface ScheduledWork {
  minute: () => Promise<unknown>;
  hourly: () => Promise<unknown>;
}

/**
 * What one tick of the timer starts at `at`: the minute's work, and in the first minute of an hour the hour's work
 * as well, each only if this process claimed it. The two run side by side, as Workers' two cron triggers do.
 */
export function tickWork(db: D1Database, at: number, work: ScheduledWork): Promise<unknown>[] {
  const started: Promise<unknown>[] = [
    claim(db, CLAIM_KEYS.minute, minuteOf(at), at).then((mine) => (mine ? work.minute() : undefined)),
  ];
  if (new Date(at).getUTCMinutes() === 0) {
    started.push(claim(db, CLAIM_KEYS.hourly, hourOf(at), at).then((mine) => (mine ? work.hourly() : undefined)));
  }
  return started;
}
