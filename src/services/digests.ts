// When a daily digest is due, what it covers, and the short version the core writes itself.
import { MINUTE, now } from "../clock";
import { LIMITS, type Env } from "../env";
import type { Lang } from "../errors";
import { addDays, localDay, localParts, localToUtc } from "../time";
import type { UserRow } from "../types";
import { newId, parseJson } from "../util";
import { countStatement, displayTitle, sharedText } from "./items";

export const DIGEST_HOUR = 21;

export interface DigestDue {
  day: string;
  dueAt: number;
  /** Analyses made before this instant belong to this digest (end of `day` in the user's zone). */
  cutoff: number;
  /**
   * `digest_short_hour`:`digest_short_minute` of `day` in the user's zone (23:30): a digest of the built-in assistant
   * that is not written by then is written by the core itself, as a short version (core#181).
   */
  shortAt: number;
}

/** The instant from which the core writes the digest of `day` itself: 23:30 of that day in the user's zone (the contract's two numbers). */
export const digestShortAt = (user: UserRow, day: string): number => localToUtc(day, LIMITS.digest_short_hour, user.timezone, LIMITS.digest_short_minute);

/** The most recent day whose 21:00 has passed in the user's time zone. */
export function digestDay(user: UserRow, t = now()): DigestDue {
  const p = localParts(t, user.timezone);
  const day = p.hour >= DIGEST_HOUR ? p.day : addDays(p.day, -1);
  return { day, dueAt: localToUtc(day, DIGEST_HOUR, user.timezone), cutoff: localToUtc(addDays(day, 1), 0, user.timezone), shortAt: digestShortAt(user, day) };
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

/** A digest that should be written now: what `digestDay` says of its day, and when the first of what it will cover was analysed. */
export interface DigestWaiting extends DigestDue {
  /** When the earliest analysis this digest will cover was handed in. Before then there was nothing to write. */
  firstAnalysedAt: number;
}

/** The digest that should be written now, or null: its day needs analyses and must not have a digest yet. */
export async function digestDue(env: Env, user: UserRow): Promise<DigestWaiting | null> {
  const due = digestDay(user);
  const [done, waiting] = await env.DB.batch<{ n: number; first?: number | null }>([
    env.DB.prepare("SELECT COUNT(*) AS n FROM digests WHERE user_id = ? AND day >= ? AND status = 'done'").bind(user.id, due.day),
    env.DB.prepare(
      `SELECT COUNT(*) AS n, MIN(analysed_at) AS first FROM items WHERE user_id = ? AND archived_at IS NULL AND digest_day IS NULL
       AND analysed_at IS NOT NULL AND analysed_at < ?`,
    ).bind(user.id, due.cutoff),
  ]);
  const first = waiting.results[0]?.first;
  if ((done.results[0]?.n ?? 0) > 0 || (waiting.results[0]?.n ?? 0) === 0 || typeof first !== "number") return null;
  return { ...due, firstAnalysedAt: first };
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

/** What a digest writes down of every item it covers, by the title the item has then: the same for a hand-in and for a short version. */
export const digestEntries = (covered: CoveredRow[], lang: Lang): DigestEntry[] => covered.map((c) => ({ item_id: c.id, title: displayTitle(c, lang), verdict: c.verdict }));

/**
 * Whether a written digest is a short version (core#181, `Digest.short`): one the core wrote itself. It is told by the
 * one thing that is true of no other digest: it is written and no assistant wrote it. Every hand-in stores the
 * assistant that made it (services/work.ts), and nothing ever takes that away, so no column was added for it.
 * In SQL, on a row whose status is `done`: `assistant_id IS NULL`.
 */
export const isShortDigest = (row: Pick<DigestRow, "assistant_id">): boolean => row.assistant_id === null;

/** How long the short version holds its day while it writes: the two steps below are a moment apart. */
const SHORT_HOLD_MS = 2 * MINUTE;

/**
 * Writes the short version of the digest of `day` (core#181): the digest the core writes itself, asking nobody,
 * when the built-in assistant's digest did not come (builtin.ts, `digestForUser`, says when). It is that day's digest
 * like any other: the one row of the day, covering what a hand-in would have covered at this moment (the same
 * `coveredItems`, the same entries, the same days), counted as one digest, and its items go into it. What differs:
 *  - `summary` is the contract's one sentence (`x-shared-rules.digest_short.summary`), in the language the digest
 *    would have been written in (`langOf`, given the analyses it covers);
 *  - `worth` is every item whose analysis judged it worth a deep dive and that the owner has neither marked nor
 *    queued, with the analysis's key fact as its line, whole (`""` when it has none: the line is then the title alone);
 *  - `question` is `""`;
 *  - no assistant is stored with it, which is what marks it (isShortDigest).
 * The rest is what it always is: every other entry, arranged when the digest is read.
 *
 * The day is held while this writes, the way a claim holds it, with an id of its own and no row in `claims`: a run
 * that is asking the model for this day at this moment keeps it, and two of these cannot both write. Null when
 * nothing was written: nothing is waiting to be covered, the day has a digest, or something else holds it.
 *
 * The hold can be gone by the time the digest is written: every claim of an account is put back when it is suspended
 * (`releaseAllClaimsStatements`), and a hold that ran out is anyone's to take. Then the digest is not written, and
 * nothing else of the batch is done either: the day is not counted and no item is put into a digest that is not there
 * (such an item would never be in any digest again). So the hold stays on the row until the end of the batch, and
 * the count and the items go only by a row that is written and still has this very hold; null then, as above.
 */
export async function writeShortDigest(env: Env, user: UserRow, day: string, langOf: (covered: CoveredRow[]) => Lang): Promise<{ items: number; worth: number } | null> {
  const t = now();
  const covered = await coveredItems(env, user, localToUtc(addDays(day, 1), 0, user.timezone));
  if (covered.length === 0) return null;
  const hold = newId("clm");
  const [, held] = await env.DB.batch<{ day: string }>([
    env.DB.prepare("INSERT OR IGNORE INTO digests (user_id, day, status, due_at) VALUES (?, ?, 'due', ?)").bind(user.id, day, localToUtc(day, DIGEST_HOUR, user.timezone)),
    env.DB.prepare(
      `UPDATE digests SET claim_id = ?, claim_expires_at = ? WHERE user_id = ? AND day = ? AND status = 'due'
       AND (claim_id IS NULL OR claim_expires_at <= ?) RETURNING day`,
    ).bind(hold, t + SHORT_HOLD_MS, user.id, day, t),
  ]);
  if (held.results.length === 0) return null;
  try {
    // What an assistant is told to list, read off the analyses: judged worth a deep dive, not marked, not queued. An
    // analysis that says its item could not be read has no verdict to go by (the assistant is not shown one either).
    const worth = covered
      .filter((c) => c.unavailable === 0 && c.verdict === "worth_deep_dive" && c.signal === null && c.in_queue === 0)
      .map((c) => ({ item_id: c.id, line: (c.key_fact ?? "").trim() }));
    // One batch, so all of it or none. The first statement writes the digest only while the day is still held by this
    // call; the ones after it go by `written`, which is true only of a row that statement has just written (the hold
    // is this call's alone, and stays on the row until the last statement lets go of it).
    const written = { sql: "EXISTS (SELECT 1 FROM digests d WHERE d.user_id = ? AND d.day = ? AND d.status = 'done' AND d.claim_id = ?)", binds: [user.id, day, hold] };
    const statements: D1PreparedStatement[] = [
      env.DB.prepare(
        `UPDATE digests SET status = 'done', summary = ?, question = '', worth = ?, entries = ?, covers = ?, assistant_id = NULL, created_at = ?
         WHERE user_id = ? AND day = ? AND status = 'due' AND claim_id = ? RETURNING day`,
      ).bind(sharedText("digest_short.summary", langOf(covered)), JSON.stringify(worth), JSON.stringify(digestEntries(covered, user.lang)), JSON.stringify(coversOf(covered, user, day)), t, user.id, day, hold),
      countStatement(env, user, "digests", "", now(), written),
    ];
    const ids = covered.map((c) => c.id);
    for (let i = 0; i < ids.length; i += 80) {
      const chunk = ids.slice(i, i + 80);
      statements.push(
        env.DB.prepare(`UPDATE items SET digest_day = ? WHERE user_id = ? AND digest_day IS NULL AND id IN (${chunk.map(() => "?").join(",")}) AND ${written.sql}`).bind(day, user.id, ...chunk, ...written.binds),
      );
    }
    statements.push(env.DB.prepare("UPDATE digests SET claim_id = NULL, claim_expires_at = NULL WHERE user_id = ? AND day = ? AND claim_id = ?").bind(user.id, day, hold));
    const [wrote] = await env.DB.batch<{ day: string }>(statements);
    // The hold was gone: nothing was written, counted or put into a digest. The day is as it was, for the next run.
    if (wrote.results.length === 0) return null;
    return { items: covered.length, worth: worth.length };
  } catch (e) {
    // Whatever stopped it, the day is not left held: the next run tries again.
    await env.DB.prepare("UPDATE digests SET claim_id = NULL, claim_expires_at = NULL WHERE user_id = ? AND day = ? AND claim_id = ?").bind(user.id, day, hold).run().catch(() => {});
    throw e;
  }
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
