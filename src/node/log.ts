// The log beside the database file is emptied after a user's delete (core#141).
//
// `PRAGMA secure_delete` (d1.ts) overwrites what a DELETE takes out, in the pages as they are written now. The
// pages the item was first written to are another matter: they are in `core.sqlite-wal`, and they stay there, with
// the item's words in them, until the log is folded into the file and something later is written over them. On a
// quiet service that can be a long time, and the log is there for as long as the service runs. A user's delete is
// also the "undo" of a save, and what was saved may be a copied password. So after such a delete the log is folded
// into the file and cut to nothing (NodeD1Database.emptyLog): one more sync to the disk for each delete.
//
// When. After the delete's transaction, never inside it, and the answer does not wait for it: `afterDelete` only
// queues the work and returns. The work runs when the event loop comes round (`setImmediate`), which is after the
// handler has returned and its answer has been written.
//
// When it cannot be done. Another connection is reading or writing at that moment (a backup, the other process of
// an upgrade): nothing fails and nobody waits. One row of `core_state` says that the emptying is owed, and the
// scheduled work tries at the start of every minute (`again`, called by the server's timer) until it is done. The
// row is in the database and not in the memory of the process, because the process that owes it may have no timer
// of its own (ROLE=api), or may be gone by the next minute (the old one of an upgrade): whichever process runs the
// scheduled work on this database does it. With no such process (CRON=0 everywhere) the row stays until there is one.
//
// What is left: from the delete until the log is emptied (normally a few milliseconds; with a reader in the way,
// until the next minute after it has finished), a copy of the whole data directory taken past the service still
// has the words (docs/pitfalls.md). A process that is killed in exactly that time, before it could write the row,
// leaves nothing owed; the log is then emptied by the process started after it, which asks for it once as it
// starts (server.ts), and failing that by the next delete, or when the last process stops.
import { randomBytes } from "node:crypto";
import type { NodeD1Database } from "./d1";

/** The row of `core_state` that says the log still has to be emptied: its value is since when, and a mark of its own. */
export const LOG_OWED_KEY = "log.empty_owed";

export interface LogEmptier {
  /** After a user's delete has been committed, and once as the server starts. Returns at once; the log is emptied once the caller has answered. */
  afterDelete(): void;
  /** The scheduled work's part: empties the log if that is owed. False while it is still owed. */
  again(): boolean;
}

export function logEmptier(
  db: Pick<NodeD1Database, "emptyLog" | "execute">,
  options: { later?: (work: () => void) => void; say?: (line: string) => void } = {},
): LogEmptier {
  const later = options.later ?? ((work: () => void) => void setImmediate(work));
  const say = options.say ?? ((line: string) => console.log(line));
  const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
  // Nothing here may throw: it runs from a timer, where an error would end the process or the timer.
  const emptied = (): boolean => {
    try {
      return db.emptyLog();
    } catch (e) {
      say(`the log beside the database could not be emptied: ${why(e)}`);
      return false;
    }
  };
  return {
    afterDelete() {
      later(() => {
        if (emptied()) return;
        try {
          // A value no other row has had: `again` takes off only the row it read (see there).
          const since = `${new Date().toISOString()} ${randomBytes(4).toString("hex")}`;
          db.execute("INSERT INTO core_state (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT (key) DO UPDATE SET value = ?2, updated_at = ?3", [LOG_OWED_KEY, since, Date.now()]);
          say("the log beside the database is not emptied after a delete (another connection is using the database): the scheduled work tries again every minute");
        } catch (e) {
          say(`the log beside the database is not emptied after a delete, and that could not be written down: ${why(e)}`);
        }
      });
    },
    again() {
      try {
        const owed = db.execute<{ value: string }>("SELECT value FROM core_state WHERE key = ?", [LOG_OWED_KEY]).results[0];
        if (!owed) return true;
        if (!emptied()) return false;
        // Only the row that was read. Another process may have written a new one since the log was emptied a line
        // above (a delete of its own, with a reader in the way of its attempt): that one is not covered, and stays
        // for the next minute. One written before the log was emptied is covered: its delete was in the log.
        const taken = db.execute("DELETE FROM core_state WHERE key = ? AND value = ?", [LOG_OWED_KEY, owed.value]);
        if (taken.meta.changes > 0) say(`the log beside the database is emptied (owed since ${owed.value.slice(0, 24)})`);
        return taken.meta.changes > 0;
      } catch (e) {
        say(`the log beside the database, owed after a delete: ${why(e)}`);
        return false;
      }
    },
  };
}
