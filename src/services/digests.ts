// When a daily digest is due, and what it covers.
import { now } from "../clock";
import type { Env } from "../env";
import { addDays, localDay, localParts, localToUtc } from "../time";
import type { UserRow } from "../types";
import { parseJson } from "../util";

export const DIGEST_HOUR = 21;

export interface DigestDue {
  day: string;
  dueAt: number;
  /** Analyses made before this instant belong to this digest (end of `day` in the user's zone). */
  cutoff: number;
}

/** The most recent day whose 21:00 has passed in the user's time zone. */
export function digestDay(user: UserRow, t = now()): DigestDue {
  const p = localParts(t, user.timezone);
  const day = p.hour >= DIGEST_HOUR ? p.day : addDays(p.day, -1);
  return { day, dueAt: localToUtc(day, DIGEST_HOUR, user.timezone), cutoff: localToUtc(addDays(day, 1), 0, user.timezone) };
}

export interface CoveredRow {
  id: string;
  title: string;
  kind: string;
  content_unavailable: number;
  site: string | null;
  url: string | null;
  signal: string | null;
  analysed_at: number;
  unavailable: number;
  summary: string;
  key_fact: string | null;
  points: string;
  verdict: string | null;
  in_queue: number;
}

/** Analyses that no digest has covered yet: the day's, plus any from days that were missed. */
export async function coveredItems(env: Env, user: UserRow, cutoff: number): Promise<CoveredRow[]> {
  const rows = await env.DB.prepare(
    `SELECT i.id, i.title, i.kind, i.content_unavailable, i.site, i.url, i.signal, i.analysed_at,
            a.unavailable, a.summary, a.key_fact, a.points, a.verdict,
            (SELECT COUNT(*) FROM deep_read_queue q WHERE q.item_id = i.id AND q.user_id = i.user_id) AS in_queue
     FROM items i JOIN analyses a ON a.item_id = i.id AND a.user_id = i.user_id
     WHERE i.user_id = ? AND i.archived_at IS NULL AND i.digest_day IS NULL AND i.analysed_at IS NOT NULL AND i.analysed_at < ?
     ORDER BY i.analysed_at LIMIT 200`,
  )
    .bind(user.id, cutoff)
    .all<CoveredRow>();
  return rows.results;
}

/** The digest that should be written now, or null: its day needs analyses and must not have a digest yet. */
export async function digestDue(env: Env, user: UserRow): Promise<DigestDue | null> {
  const due = digestDay(user);
  const [done, waiting] = await env.DB.batch<{ n: number }>([
    env.DB.prepare("SELECT COUNT(*) AS n FROM digests WHERE user_id = ? AND day >= ? AND status = 'done'").bind(user.id, due.day),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM items WHERE user_id = ? AND archived_at IS NULL AND digest_day IS NULL
       AND analysed_at IS NOT NULL AND analysed_at < ?`,
    ).bind(user.id, due.cutoff),
  ]);
  if ((done.results[0]?.n ?? 0) > 0 || (waiting.results[0]?.n ?? 0) === 0) return null;
  return due;
}

export function coversOf(rows: CoveredRow[], user: UserRow, day: string): string[] {
  const days = new Set(rows.map((r) => localDay(r.analysed_at, user.timezone)));
  days.add(day);
  return [...days].filter((d) => d <= day).sort();
}

export interface DigestEntry {
  item_id: string;
  title: string;
  verdict: string | null;
  /** On a "worth" line whose item went away after the user had dealt with it: the mark it had then, null for a place in the queue. */
  handled?: { signal: string | null };
}

export interface DigestRow {
  user_id: string;
  day: string;
  status: string;
  summary: string | null;
  question: string | null;
  worth: string | null;
  entries: string | null;
  covers: string | null;
  assistant_id: string | null;
  due_at: number | null;
  created_at: number | null;
  read_at: number | null;
  claim_id: string | null;
  claim_expires_at: number | null;
}

export function digestParts(row: DigestRow) {
  return {
    worth: parseJson<{ item_id: string; line: string }[]>(row.worth, []),
    entries: parseJson<DigestEntry[]>(row.entries, []),
  };
}

/**
 * Is a line of a digest under "worth a deep dive" as the digest is read now? Every other line is in the rest.
 * This is the one place that says so: `getDigest` asks here and nowhere else, and `counts.worth` is the number of
 * lines this says yes to.
 * - `line`: the digest itself listed the item as worth a deep dive when it was written;
 * - `marked`: the user marked the item or put it in the deep-read queue (what they can take back);
 * - `noted`: a note of the user's came out of the item;
 * - `there`: the item is still there. A line whose item is gone (deleted, or its term ended) is in the rest whatever
 *   the user had done with it by then, and also when they had done nothing (core#148, acceptance K44): it cannot be
 *   opened, so it is not offered for a deep dive. Before, a line nobody had handled stayed under worth with
 *   `available: false` and was counted, and deleting the last note of an item that was gone brought its line back.
 *   Items end their term by themselves, so in an older digest the lines under worth move to the rest as their items
 *   go, and `counts.worth` of that day drops with them.
 */
export function underWorth(l: { line: boolean; there: boolean; marked: boolean; noted: boolean }): boolean {
  return l.line && l.there && !l.marked && !l.noted;
}

/**
 * Items are about to go: deleted, or archived at the end of their term. A "worth" line whose item
 * the user had marked or queued by then has been dealt with for good, but the row and its place in
 * the queue will not be there to say so. So the digest writes it on its own entry, with the mark.
 * `leaving` is a condition on `items i` with numbered parameters. It runs first in the batch that
 * removes or archives the items, so that it reads them as they are at that moment.
 */
export function keepHandledLines(env: Env, leaving: string, ...binds: unknown[]): D1PreparedStatement {
  const handled = `(${leaving}) AND (i.signal IS NOT NULL OR EXISTS (SELECT 1 FROM deep_read_queue q WHERE q.item_id = i.id AND q.user_id = i.user_id))`;
  const id = "json_extract(e.value, '$.item_id')";
  return env.DB.prepare(
    // The entries are written back in their order. A digest whose stored JSON cannot be read is left alone, as when it is read.
    `UPDATE digests SET entries = (
       SELECT json_group_array(json(entry)) FROM (
         SELECT CASE
             WHEN EXISTS (SELECT 1 FROM json_each(digests.worth) w WHERE json_extract(w.value, '$.item_id') = ${id})
              AND EXISTS (SELECT 1 FROM items i WHERE i.id = ${id} AND i.user_id = digests.user_id AND ${handled})
             THEN json_set(e.value, '$.handled', json_object('signal', (SELECT i.signal FROM items i WHERE i.id = ${id} AND i.user_id = digests.user_id)))
             ELSE e.value
           END AS entry
         FROM json_each(digests.entries) e ORDER BY e.key))
     WHERE (user_id, day) IN (SELECT i.user_id, i.digest_day FROM items i WHERE ${handled}) AND json_valid(entries) AND json_valid(worth)`,
  ).bind(...binds);
}
