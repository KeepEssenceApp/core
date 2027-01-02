// Reading: digests, the deep-read queue, deep-dive requests, notes, status, calendar, counts, usage.
import { DAY, now } from "../clock";
import { err, type Lang } from "../errors";
import { addDays, addMonths, daysInMonth, localDay, localParts } from "../time";
import { NO_CONTENT, ok, type AssistantRow, type Cx, type Handler, type ItemRow, type UserRow } from "../types";
import { decodeCursor, encodeCursor, iso, parseJson } from "../util";
import { listAssistants } from "../services/accounts";
import { deleteIfUnreferenced } from "../services/assets";
import { DIGEST_HOUR, digestParts, underWorth, type DigestRow } from "../services/digests";
import { idempotent } from "../services/guard";
import { claimHeld, displayTitle, liveItem, namesOf, signature } from "../services/items";
import { createNote, deleteNoteStatements, findNotes, leaveQueueStatements, noteMarkdown, noteSummary, noteView, type NoteRow } from "../services/notes";
import { setting } from "../services/settings";
import { entryOrNull, openingLine, recordDeepDive, usageCounted } from "../services/work";
import type { Env } from "../env";

// ---------------------------------------------------------------- digests

export const listDigests: Handler = async (cx) => {
  const limit: number = cx.query.limit ?? 20;
  const offset = decodeCursor(cx.query.cursor);
  const rows = await cx.env.DB.prepare("SELECT day, read_at FROM digests WHERE user_id = ? AND status = 'done' ORDER BY day DESC LIMIT ? OFFSET ?")
    .bind(cx.user!.id, limit + 1, offset)
    .all<{ day: string; read_at: number | null }>();
  return ok({
    digests: rows.results.slice(0, limit).map((r) => ({ day: r.day, read: r.read_at !== null })),
    next_cursor: rows.results.length > limit ? encodeCursor(offset + limit) : null,
  });
};

async function loadDigest(cx: Cx, day: string): Promise<DigestRow> {
  const row =
    day === "latest"
      ? await cx.env.DB.prepare("SELECT * FROM digests WHERE user_id = ? AND status = 'done' ORDER BY day DESC LIMIT 1").bind(cx.user!.id).first<DigestRow>()
      : await cx.env.DB.prepare("SELECT * FROM digests WHERE user_id = ? AND day = ? AND status = 'done'").bind(cx.user!.id, day).first<DigestRow>();
  if (!row) throw err("not_found");
  return row;
}

/**
 * One digest. The core stores what the assistant handed in and arranges the two lists now,
 * from what the user did since: a "worth" line the user marked or queued, or whose item a note
 * came out of, moves to the rest. Starting a deep dive moves nothing: it only says the user went.
 * A line whose item is gone is in the rest, whatever the user had done with it by then (core#148); which lines are
 * under worth is said in one place, `underWorth` (services/digests.ts).
 * A line also says where its item came from (core#166): the item's own `site` as it is now, read from the same
 * column `Item.site` is, and null once the item is gone or when it has no source.
 */
export const getDigest: Handler = async (cx) => {
  const row = await loadDigest(cx, cx.path.day);
  const { worth: lines, entries } = digestParts(row);
  const ids = entries.map((e) => e.item_id);
  const live = new Map<string, { signal: string | null; in_queue: boolean; site: string | null }>();
  // An archived row still carries the mark it had when it was archived.
  const archived = new Map<string, string>();
  // Items a note of this user came out of. A note stands on its own, so it still counts when its item is gone.
  const noted = new Set<string>();
  for (let i = 0; i < ids.length; i += 80) {
    const chunk = ids.slice(i, i + 80);
    const marks = chunk.map(() => "?").join(",");
    // One batch, so both answers are of the same moment: storing a note also takes the item out of the queue.
    const [items, notes] = await cx.env.DB.batch<{ id: string; signal: string | null; site: string | null; archived_at: number | null; q: string | null }>([
      cx.env.DB.prepare(
        `SELECT i.id, i.signal, i.site, i.archived_at, q.item_id AS q FROM items i LEFT JOIN deep_read_queue q ON q.item_id = i.id AND q.user_id = i.user_id
         WHERE i.user_id = ? AND i.id IN (${marks})`,
      ).bind(cx.user!.id, ...chunk),
      cx.env.DB.prepare(`SELECT DISTINCT item_id AS id FROM notes WHERE user_id = ? AND item_id IN (${marks})`).bind(cx.user!.id, ...chunk),
    ]);
    for (const r of items.results) {
      if (r.archived_at === null) live.set(r.id, { signal: r.signal, in_queue: r.q !== null, site: r.site });
      else if (r.signal !== null) archived.set(r.id, r.signal);
    }
    for (const r of notes.results) noted.add(r.id);
  }
  const lineOf = new Map(lines.map((l) => [l.item_id, l.line]));
  const worth: unknown[] = [];
  const rest: unknown[] = [];
  for (const e of entries) {
    const state = live.get(e.item_id);
    const line = lineOf.get(e.item_id);
    // What the user can take back: a mark, or a place in the queue.
    const marked = state ? state.signal !== null || state.in_queue : false;
    const hasNote = noted.has(e.item_id);
    // An item that is gone can be neither marked nor queued any more. Its worth line says the mark that was written
    // down when it went, or the one still on its archived row. Only the mark: where the line is listed does not
    // depend on it (core#148, `underWorth`).
    const mark = archived.get(e.item_id);
    const before = state || line === undefined ? undefined : (e.handled ?? (mark ? { signal: mark } : undefined));
    // Only an item that is still there says its site; an archived row keeps the column, and the line does not give it.
    const site = state?.site ?? null;
    if (underWorth({ line: line !== undefined, there: state !== undefined, marked, noted: hasNote })) {
      // Every line here can be opened: the line of an item that is gone is in the rest.
      worth.push({ item_id: e.item_id, title: e.title, site, line: line!, verdict: e.verdict ?? undefined, available: true, in_queue: false });
    } else {
      rest.push({
        item_id: e.item_id,
        title: e.title,
        site,
        signal: state?.signal ?? before?.signal ?? null,
        // As on a worth line: what the digest wrote down then, so it stays when the item is gone.
        verdict: e.verdict ?? undefined,
        in_queue: state?.in_queue ?? false,
        available: state !== undefined,
        // A line a note keeps here would not move when the mark or the queue place is taken back.
        can_restore: line !== undefined && marked && !hasNote,
      });
    }
  }
  const [prev, next] = await cx.env.DB.batch<{ day: string }>([
    cx.env.DB.prepare("SELECT day FROM digests WHERE user_id = ? AND status = 'done' AND day < ? ORDER BY day DESC LIMIT 1").bind(cx.user!.id, row.day),
    cx.env.DB.prepare("SELECT day FROM digests WHERE user_id = ? AND status = 'done' AND day > ? ORDER BY day LIMIT 1").bind(cx.user!.id, row.day),
  ]);
  const names = namesOf(await listAssistants(cx.env, cx.user!.id, true));
  return ok({
    day: row.day,
    read: row.read_at !== null,
    counts: { saved: entries.length, worth: worth.length },
    summary: row.summary ?? "",
    worth,
    rest,
    question: row.question ?? "",
    assistant: signature(names, row.assistant_id),
    previous_day: prev.results[0]?.day ?? null,
    next_day: next.results[0]?.day ?? null,
  });
};

/** "Read" is a mark and nothing else. */
export const markDigestRead: Handler = async (cx) => {
  const row = await loadDigest(cx, cx.path.day);
  await cx.env.DB.prepare("UPDATE digests SET read_at = COALESCE(read_at, ?) WHERE user_id = ? AND day = ?").bind(now(), cx.user!.id, row.day).run();
  return NO_CONTENT;
};

// ---------------------------------------------------------------- deep-read queue

interface QueueJoined {
  item_id: string;
  added_at: number;
  status: string;
  report: string | null;
  assistant_id: string | null;
  entry: string | null;
  went_at: number | null;
  went_to: string | null;
  fetched_at: number | null;
  claim_expires_at: number | null;
  claim_id: string | null;
  title: string;
  kind: string;
  content_unavailable: number;
}

const QUEUE_SQL = `SELECT q.*, i.title, i.kind, i.content_unavailable FROM deep_read_queue q
  JOIN items i ON i.id = q.item_id AND i.user_id = q.user_id WHERE q.user_id = ? AND i.archived_at IS NULL`;

/**
 * `lang` is the language of the request (`cx.lang`): an item with no title of its own is given its title in it, here
 * as in the list of items (core#229). It was the account's language, which a request that names another does not ask for.
 */
function queueView(q: QueueJoined, user: UserRow, names: Map<string, string>, lang: Lang) {
  // Only what the core can see: waiting, being read, ready. `none` when nobody is set to read.
  const state =
    q.status === "ready" ? "ready" : !user.role_deep_read ? "none" : claimHeld(q) ? "reading" : "waiting";
  const report = q.status === "ready" ? parseJson<any>(q.report, null) : null;
  return {
    item_id: q.item_id,
    title: displayTitle(q, lang),
    added_at: iso(q.added_at),
    deep_read: state,
    report: report ? { ...report, assistant: signature(names, q.assistant_id) } : null,
    went_at: iso(q.went_at),
    went_to: q.went_to ? signature(names, q.went_to) : null,
    fetched_at: iso(q.fetched_at),
    // Null when it is empty, by the one rule there is (`entryOrNull`, core#260): a row from before that rule may hold "".
    entry: entryOrNull(q.entry),
  };
}

export const listQueue: Handler = async (cx) => {
  const rows = await cx.env.DB.prepare(`${QUEUE_SQL} ORDER BY q.added_at DESC LIMIT 200`).bind(cx.user!.id).all<QueueJoined>();
  const names = namesOf(await listAssistants(cx.env, cx.user!.id, true));
  return ok({ entries: rows.results.map((q) => queueView(q, cx.user!, names, cx.lang)) });
};

/** The queue row of one item with what the list joins to it, or nothing when the item is not in this user's queue. */
function queueRow(cx: Cx, itemId: string): Promise<QueueJoined | null> {
  return cx.env.DB.prepare(`${QUEUE_SQL} AND q.item_id = ?`).bind(cx.user!.id, itemId).first<QueueJoined>();
}

/**
 * One item's entry: the row the list would give, made by the same code, so `deep_read` is what it is now
 * (a claim that ran out reads as waiting). The list stops at the 200 newest; this reads an entry wherever it
 * stands. It only reads. PUT is no way to read: it adds an item that is not in the queue (core#46).
 */
export const getQueueEntry: Handler = async (cx) => {
  const row = await queueRow(cx, cx.path.item_id);
  // Never added, taken out, another user's, or no such item: one answer for all four, so it tells nothing more.
  if (!row) throw err("not_found", "这一条不在深挖队列里。", "This item is not in the deep-dive queue.");
  return ok(queueView(row, cx.user!, namesOf(await listAssistants(cx.env, cx.user!.id, true)), cx.lang));
};

export const addToQueue: Handler = async (cx) => {
  const item = await liveItem(cx.env, cx.user!.id, cx.path.item_id);
  if (!item) throw err("not_found");
  const t = now();
  await cx.env.DB.batch([
    cx.env.DB.prepare("INSERT OR IGNORE INTO deep_read_queue (item_id, user_id, added_at, status, last_activity_at) VALUES (?, ?, ?, 'waiting', ?)").bind(item.id, cx.user!.id, t, t),
    // While it is in the queue the item is not archived (never past its hard limit of one year).
    cx.env.DB.prepare("UPDATE items SET queue_holds = 1 WHERE id = ? AND user_id = ?").bind(item.id, cx.user!.id),
  ]);
  const row = await queueRow(cx, item.id);
  return ok(queueView(row!, cx.user!, namesOf(await listAssistants(cx.env, cx.user!.id, true)), cx.lang));
};

export const removeFromQueue: Handler = async (cx) => {
  await cx.env.DB.batch(leaveQueueStatements(cx.env, cx.user!.id, cx.path.item_id));
  return NO_CONTENT;
};

// ---------------------------------------------------------------- deep dive

/**
 * The item and the assistant a deep dive is between, for `startDeepDive` and for `previewDeepDive` alike (core#260).
 * What the one refuses the other refuses, in the same order and with the same codes, because both ask here. The item
 * first: 404 when it is not a live item of this user (no such item, another user's, expired or deleted). Then the
 * assistant, the one that is named or else the account's default: 409 when it is not a live assistant of this user
 * that has the step `deep_dive`, and when none is named and no default is set. It only reads.
 */
async function deepDiveParties(cx: Cx, itemId: string, assistantId: string | undefined): Promise<{ item: ItemRow; assistant: AssistantRow }> {
  const user = cx.user!;
  const item = await liveItem(cx.env, user.id, itemId);
  if (!item) throw err("not_found");
  const wanted = assistantId ?? user.role_deep_dive;
  const assistant = wanted ? (await listAssistants(cx.env, user.id)).find((a) => a.id === wanted) : undefined;
  if (!assistant || !parseJson<string[]>(assistant.steps, []).includes("deep_dive")) {
    throw err("conflict", "还没有可以深挖的助手：先接入一只，或在助手设置里选一只缺省的。", "There is no assistant to deep dive with yet: connect one, or choose a default in the assistant settings.");
  }
  return { item, assistant };
}

/**
 * How to start a deep dive on this item with this assistant: the four fields of `DeepDiveEntry`. This is the one place
 * they are made (core#260): `startDeepDive` and `previewDeepDive` both answer with what it returns, so the two answers
 * cannot come apart. It only reads, and nothing in it depends on whether the user has gone before.
 *  - The line is read now, by the user on the device that asked: the sentence and the title in it are one piece of
 *    words, in the language of the request (core#232). What is kept with a record of a deep dive is not this line.
 *  - An entry exists only when this very assistant attached one to its deep-read report: the `entry` of the item's
 *    row in the queue, when the report of that row was handed in by this assistant.
 *  - An entry with nothing in it is no entry: null. What "nothing in it" means is said in one place, `entryOrNull`
 *    (src/services/work.ts), which is also asked where a report is stored and where the queue gives its entries
 *    (`queueView`), so the three cannot judge differently (cto on spec PR 115 and on the PR of core#260).
 *  - `open_url` follows `entry`: null when that is null; the entry without the blanks at its ends when that is one
 *    http(s) address and nothing else; null for any other text. That rule is as it was: the zero-width characters
 *    count only in judging whether an entry is empty, and nothing is taken out of one that is not.
 */
async function deepDiveEntry(cx: Cx, item: ItemRow, assistant: AssistantRow) {
  const queue = await cx.env.DB.prepare("SELECT entry, assistant_id FROM deep_read_queue WHERE user_id = ? AND item_id = ?")
    .bind(cx.user!.id, item.id)
    .first<{ entry: string | null; assistant_id: string | null }>();
  const entry = entryOrNull(queue && queue.assistant_id === assistant.id ? queue.entry : null);
  return {
    assistant: { id: assistant.id, name: assistant.name },
    opening_line: openingLine(displayTitle(item, cx.lang), cx.lang),
    open_url: entry && /^https?:\/\/\S+$/i.test(entry.trim()) ? entry.trim() : null,
    entry,
  };
}

/**
 * The user goes to an assistant. The opening line carries no content; the assistant fetches it. This is the call
 * that records that the user went: the deep-dive request, and on the item's row in the queue the activity,
 * `went_at` and `went_to`. The answer is made after that, by the code `previewDeepDive` answers with.
 */
export const startDeepDive: Handler = async (cx) => {
  const user = cx.user!;
  const { item, assistant } = await deepDiveParties(cx, cx.body.item_id, cx.body.assistant_id);
  await recordDeepDive(cx.env, user, item, assistant.id);
  await cx.env.DB.prepare("UPDATE deep_read_queue SET went_at = ?, went_to = ? WHERE user_id = ? AND item_id = ?").bind(now(), assistant.id, user.id, item.id).run();
  return ok(await deepDiveEntry(cx, item, assistant), 201);
};

/**
 * What `startDeepDive` would answer for this item and this assistant, without recording that the user went (core#260).
 * Nothing on this path writes: no deep-dive request, nothing on the item's row in the queue (`went_at`, `went_to`,
 * `last_activity_at`). It may be called any number of times, for one assistant after another.
 */
export const previewDeepDive: Handler = async (cx) => {
  const { item, assistant } = await deepDiveParties(cx, cx.query.item_id, cx.query.assistant_id);
  return ok(await deepDiveEntry(cx, item, assistant));
};

// ---------------------------------------------------------------- notes

export const listNotes: Handler = async (cx) => {
  const limit: number = cx.query.limit ?? 20;
  const offset = decodeCursor(cx.query.cursor);
  const q = (cx.query.q ?? "").trim();
  // With `item_id`, only the notes that came out of that item (core#45). The match is made among this user's
  // own notes and the item is never looked up, so another user's item and an id that names nothing both give
  // an empty list. A note keeps its item id after the item is gone, so its notes are still found.
  const itemId: string | undefined = cx.query.item_id;
  const rows = q
    ? await findNotes(cx.env, cx.user!.id, q, limit + 1, offset, itemId)
    : (
        await cx.env.DB.prepare(`SELECT * FROM notes WHERE user_id = ?${itemId === undefined ? "" : " AND item_id = ?"} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`)
          .bind(cx.user!.id, ...(itemId === undefined ? [] : [itemId]), limit + 1, offset)
          .all<NoteRow>()
      ).results;
  return ok({ notes: rows.slice(0, limit).map(noteSummary), next_cursor: rows.length > limit ? encodeCursor(offset + limit) : null });
};

/** The user pastes back what came out of a deep dive. The signature is still the assistant they talked to. */
export const pasteNote: Handler = async (cx) =>
  idempotent(cx.env, cx.user!.id, "pasteNote", cx.idemKey, async (answer) => {
    const user = cx.user!;
    const assistants = await listAssistants(cx.env, user.id);
    let assistant: AssistantRow | undefined;
    if (cx.body.assistant_id) {
      assistant = assistants.find((a) => a.id === cx.body.assistant_id);
      if (!assistant) throw err("bad_request", "助手清单里没有这只助手。", "There is no such assistant in your list.");
    } else {
      const last = cx.body.item_id
        ? await cx.env.DB.prepare("SELECT assistant_id FROM deep_dive_requests WHERE user_id = ? AND item_id = ? ORDER BY last_activity_at DESC LIMIT 1")
            .bind(user.id, cx.body.item_id)
            .first<{ assistant_id: string }>()
        : null;
      assistant = assistants.find((a) => a.id === (last?.assistant_id ?? user.role_deep_dive));
    }
    const created = (n: NoteRow) => ok(noteView(n), 201);
    const note = await createNote(cx.env, user, {
      title: cx.body.title,
      body: cx.body.body,
      itemId: cx.body.item_id,
      assetIds: cx.body.asset_ids,
      assistantId: assistant?.id ?? null,
      assistantName: assistant?.name ?? "",
      submittedBy: "user",
    }, (n) => answer(created(n)));
    return created(note);
  });

export const getNote: Handler = async (cx) => {
  const note = await cx.env.DB.prepare("SELECT * FROM notes WHERE id = ? AND user_id = ?").bind(cx.path.id, cx.user!.id).first<NoteRow>();
  if (!note) throw err("not_found");
  const accept = cx.request?.headers.get("accept") ?? "";
  if (accept.includes("text/markdown") && !accept.includes("application/json")) {
    return new Response(noteMarkdown(note), { headers: { "content-type": "text/markdown; charset=utf-8" } });
  }
  return ok(noteView(note));
};

/**
 * Deleting a note takes effect at once and cannot be undone (core#148). Only the user's own note: one that is not
 * there (it never was, it is another user's, it was deleted before) is 404, so the same DELETE sent again is 404.
 * What goes and what is cleared is in deleteNoteStatements, one batch. A file that nothing refers to any more is
 * removed now, row and object: left for the hourly job it would count towards the quota until then, and
 * `GET /v1/assets/{id}` would still answer for it.
 */
export const deleteNote: Handler = async (cx) => {
  const user = cx.user!;
  const note = await cx.env.DB.prepare("SELECT id, asset_ids FROM notes WHERE id = ? AND user_id = ?").bind(cx.path.id, user.id).first<Pick<NoteRow, "id" | "asset_ids">>();
  if (!note) throw err("not_found");
  const removed = (await cx.env.DB.batch(deleteNoteStatements(cx.env, user.id, note.id))).at(-1);
  // Another request removed it between the read and the batch: this one removed nothing, and says what a later one hears.
  if (!removed?.meta.changes) throw err("not_found");
  try {
    for (const file of parseJson<string[]>(note.asset_ids, [])) await deleteIfUnreferenced(cx.env, user.id, file);
  } finally {
    // As after the delete of an item (handlers/items.ts, core#141): the rows are overwritten in the file, and the
    // pages they were first written to are still in the log beside it. This only asks; the answer does not wait.
    cx.env.EMPTY_LOG?.();
  }
  return NO_CONTENT;
};

// ---------------------------------------------------------------- status

export const getStatus: Handler = async (cx) => {
  const user = cx.user!;
  const t = now();
  const local = localParts(t, user.timezone);
  const [working, saved, waiting, digest, analysed, ever] = await cx.env.DB.batch<any>([
    cx.env.DB.prepare("SELECT DISTINCT assistant_id FROM claims WHERE user_id = ? AND status = 'active' AND expires_at > ?").bind(user.id, t),
    cx.env.DB.prepare("SELECT COALESCE(SUM(saved), 0) AS n FROM daily_counts WHERE user_id = ? AND day = ?").bind(user.id, local.day),
    cx.env.DB.prepare("SELECT COUNT(*) AS n, MIN(CASE WHEN pinned = 0 THEN expires_at END) AS oldest FROM items WHERE user_id = ? AND archived_at IS NULL AND analysed_at IS NULL").bind(user.id),
    cx.env.DB.prepare("SELECT 1 AS x FROM digests WHERE user_id = ? AND day = ? AND status = 'done'").bind(user.id, local.day),
    cx.env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE user_id = ? AND archived_at IS NULL AND analysed_at IS NOT NULL AND digest_day IS NULL").bind(user.id),
    // Whether this user has ever saved anything. The day's count is written with each save and is never lowered (a deletion,
    // an expiry, a new month leave it), so one day with a save is the proof; the items themselves may all be gone.
    cx.env.DB.prepare("SELECT EXISTS (SELECT 1 FROM daily_counts WHERE user_id = ? AND saved > 0) AS x").bind(user.id),
  ]);
  const busy = new Set(working.results.map((r: any) => r.assistant_id));
  const assistants = (await listAssistants(cx.env, user.id)).filter((a) => a.built_in !== "dispatch");
  let reason: string | null = null;
  if (digest.results.length === 0) {
    if (local.hour < DIGEST_HOUR) reason = "not_yet_time";
    else if (!user.role_digest) reason = "no_assistant";
    else if ((analysed.results[0]?.n ?? 0) === 0) reason = "nothing_analysed";
    // The built-in assistant has the digest and is turned off for it (`digest_per_user_per_day` is 0): nobody is
    // going to write one, and the page must not say one is on its way (core#122).
    else if (assistants.some((a) => a.id === user.role_digest && a.built_in === "worker") && (await setting(cx.env, "digest_per_user_per_day")) === 0) reason = "no_assistant";
    else reason = "waiting_for_assistant";
  }
  const oldest: number | null = waiting.results[0]?.oldest ?? null;
  return ok({
    assistants: assistants.map((a) => ({
      id: a.id,
      name: a.name,
      state: busy.has(a.id) ? "working" : a.last_seen_at === null ? "never" : t - a.last_seen_at <= DAY ? "recent" : "quiet",
      last_seen_at: iso(a.last_seen_at),
    })),
    saved_today: saved.results[0]?.n ?? 0,
    ever_saved: !!ever.results[0]?.x,
    waiting: waiting.results[0]?.n ?? 0,
    oldest_waiting_deleted_on: oldest ? localDay(oldest, user.timezone) : null,
    no_digest_reason: reason,
  });
};

// ---------------------------------------------------------------- calendar and counts

export type Mark = "empty" | "saved" | "digest_unread" | "digest_read" | "note" | "future";

export interface CalendarMonth {
  month: string;
  today: string;
  days: { day: string; mark: Mark; has_digest: boolean }[];
  counts: { saved: number; digests: number; read: number; notes: number };
}

/** One month, one mark per day. It records what happened; deleting items later does not change it. */
export async function calendarMonth(env: Env, user: UserRow, month: string): Promise<CalendarMonth> {
  const today = localDay(now(), user.timezone);
  const first = `${month}-01`;
  const last = `${month}-31`;
  const [counts, digests] = await env.DB.batch<any>([
    env.DB.prepare("SELECT day, SUM(saved) AS saved, SUM(notes) AS notes FROM daily_counts WHERE user_id = ? AND day BETWEEN ? AND ? GROUP BY day").bind(user.id, first, last),
    env.DB.prepare("SELECT day, read_at FROM digests WHERE user_id = ? AND status = 'done' AND day BETWEEN ? AND ?").bind(user.id, first, last),
  ]);
  const byDay = new Map<string, { saved: number; notes: number }>(counts.results.map((r: any) => [r.day, r]));
  const digestBy = new Map<string, number | null>(digests.results.map((r: any) => [r.day, r.read_at]));
  const total = { saved: 0, digests: 0, read: 0, notes: 0 };
  const days = daysInMonth(month).map((day) => {
    const c = byDay.get(day);
    const hasDigest = digestBy.has(day);
    const read = hasDigest && digestBy.get(day) !== null;
    total.saved += c?.saved ?? 0;
    total.notes += c?.notes ?? 0;
    if (hasDigest) total.digests++;
    if (read) total.read++;
    const mark: Mark =
      day > today ? "future" : (c?.notes ?? 0) > 0 ? "note" : read ? "digest_read" : hasDigest ? "digest_unread" : (c?.saved ?? 0) > 0 ? "saved" : "empty";
    return { day, mark, has_digest: hasDigest };
  });
  return { month, today, days, counts: total };
}

export const getCalendar: Handler = async (cx) => {
  const user = cx.user!;
  const current = localDay(now(), user.timezone).slice(0, 7);
  const month: string = cx.query.month ?? current;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw err("bad_request", "月份写成 YYYY-MM。", "Write the month as YYYY-MM.");
  const cal = await calendarMonth(cx.env, user, month);
  const firstMonth = localDay(user.created_at, user.timezone).slice(0, 7);
  return ok({
    ...cal,
    previous_month: month > firstMonth ? addMonths(month, -1) : null,
    next_month: month < current ? addMonths(month, 1) : null,
  });
};

export const getStats: Handler = async (cx) => {
  const user = cx.user!;
  const n: number = cx.query.days ?? 30;
  const today = localDay(now(), user.timezone);
  const from = addDays(today, -(n - 1));
  const rows = await cx.env.DB.prepare("SELECT * FROM daily_counts WHERE user_id = ? AND day BETWEEN ? AND ? ORDER BY day").bind(user.id, from, today).all<any>();
  const days = new Map<string, { day: string; saved: number; analysed: number; digests: number; notes: number; by_source: Record<string, number> }>();
  for (let i = 0; i < n; i++) {
    const day = addDays(today, -i);
    days.set(day, { day, saved: 0, analysed: 0, digests: 0, notes: 0, by_source: {} });
  }
  for (const r of rows.results) {
    const d = days.get(r.day);
    if (!d) continue;
    d.saved += r.saved;
    d.analysed += r.analysed;
    d.digests += r.digests;
    d.notes += r.notes;
    if (r.source && r.saved > 0) d.by_source[r.source] = (d.by_source[r.source] ?? 0) + r.saved;
  }
  return ok({ days: [...days.values()] });
};

export const getUsage: Handler = async (cx) => {
  const since = now() - (cx.query.days ?? 30) * DAY;
  const rows = await cx.env.DB.prepare(
    `SELECT u.assistant_id, a.name, SUM(u.calls) AS calls, SUM(u.input_tokens) AS input_tokens, SUM(u.output_tokens) AS output_tokens,
            SUM(u.items) AS items, MAX(u.self_reported) AS self_reported
     FROM usage_records u LEFT JOIN assistants a ON a.id = u.assistant_id AND a.user_id = u.user_id
     WHERE u.user_id = ? AND u.created_at >= ? AND ${usageCounted("u")} GROUP BY u.assistant_id ORDER BY a.connected_at`,
  )
    .bind(cx.user!.id, since)
    .all<any>();
  return ok({
    assistants: rows.results.map((r) => ({
      assistant_id: r.assistant_id,
      name: r.name ?? "",
      calls: r.calls,
      input_tokens: r.input_tokens,
      output_tokens: r.output_tokens,
      items: r.items,
      self_reported: r.self_reported === 1,
    })),
  });
};
