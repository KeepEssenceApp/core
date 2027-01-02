// Notes: what stays. Written by an assistant after the user said so, or pasted back by the user.
import { now } from "../clock";
import type { Env } from "../env";
import { err } from "../errors";
import type { UserRow } from "../types";
import { iso, newId, parseJson, truncate } from "../util";
import { hasRoom, refStatement, storageOf } from "./assets";
import { countStatement, displayTitle, liveItem } from "./items";
import { likePattern } from "./work";

export interface NoteRow {
  id: string;
  user_id: string;
  title: string;
  body: string;
  item_id: string | null;
  item_title: string | null;
  item_url: string | null;
  digest_day: string | null;
  sources: string;
  asset_ids: string;
  assistant_id: string | null;
  assistant_name: string;
  submitted_by: "assistant" | "user";
  created_at: number;
  /** The question the note was kept from (an answer of a conversation about an item); null for every other note. */
  question: string | null;
}

export function noteView(n: NoteRow) {
  return {
    id: n.id,
    title: n.title,
    body: n.body,
    created_at: iso(n.created_at),
    assistant: { id: n.assistant_id ?? "", name: n.assistant_name, ...(n.submitted_by === "user" ? { submitted_by_user: true } : {}) },
    question: n.question ?? null,
    origin: n.item_title !== null || n.item_id ? { item_id: n.item_id, item_title: n.item_title ?? "", item_url: n.item_url, digest_day: n.digest_day } : null,
    sources: parseJson<{ title: string; url?: string | null }[]>(n.sources, []).map((s) => ({ title: s.title, url: s.url ?? null })),
    asset_ids: parseJson<string[]>(n.asset_ids, []),
  };
}

export function noteMarkdown(n: NoteRow): string {
  const sources = parseJson<{ title: string; url?: string | null }[]>(n.sources, []);
  let md = `# ${n.title}\n\n${n.body.trim()}\n`;
  if (sources.length > 0) {
    md += "\n---\n\n" + sources.map((s) => (s.url ? `- [${s.title}](${s.url})` : `- ${s.title}`)).join("\n") + "\n";
  }
  return md;
}

/** What SQLite says, on D1 and on Node alike, when a note is written without an owner. */
const NO_OWNER = "NOT NULL constraint failed: notes.user_id";

const fileMissing = () => err("bad_request", "有附件不存在或还没传完。", "An attachment does not exist or was not uploaded completely.");

/**
 * What a note hears when the storage quota has no room for the files it names (core#97). The web page shows it
 * as it is. The words are the draft given on core#97; the final ones come from there too.
 */
const noRoom = () =>
  err(
    "bad_request",
    "空间满了，这条笔记带的图片或文件放不下，所以还没存上。删掉一些带图片或文件的条目，再存一次。",
    "Your storage is full and the images or files with this note won’t fit, so the note hasn’t been saved. Delete some items with images or files, then save it again.",
  );

export interface NewNote {
  title: string;
  body: string;
  itemId?: string;
  sources?: { title: string; url?: string }[];
  assetIds?: string[];
  assistantId: string | null;
  assistantName: string;
  submittedBy: "assistant" | "user";
  /** Only for an answer of a conversation kept as a note: the question it answers, as the body's first line has it. */
  question?: string;
}

/**
 * Stores a note. If it came out of an item, the note remembers the item's title, address and
 * digest day (so it stands on its own after the item is gone), and the item leaves the queue.
 * `withNote` adds one statement to the batch that stores the note: the answer of the request's
 * Idempotency-Key, so that the note and the answer are stored together (core#39). `id` names the note
 * instead of a new id: an answer of a conversation kept as a note has an id that follows from its turn, so
 * that keeping it twice is one note (the second insert fails and writes nothing; handlers/thread.ts).
 */
export async function createNote(env: Env, user: UserRow, input: NewNote, withNote?: (note: NoteRow) => D1PreparedStatement, id?: string): Promise<NoteRow> {
  const t = now();
  const item = input.itemId ? await liveItem(env, user.id, input.itemId) : null;
  if (input.itemId && !item) throw err("not_found");
  const assetIds = [...new Set(input.assetIds ?? [])];
  const withFiles = assetIds.length > 0;
  // The user's stored files among the ones the note names. Asked twice: here, and again as the note is written.
  const storedFiles = `FROM assets WHERE user_id = ? AND status = 'stored' AND id IN (${assetIds.map(() => "?").join(",")})`;
  if (withFiles) {
    const rows = await env.DB.prepare(`SELECT id ${storedFiles}`)
      .bind(user.id, ...assetIds)
      .all<{ id: string }>();
    if (rows.results.length !== assetIds.length) throw fileMissing();
    // Every file here is stored, so its bytes were taken when it was uploaded. Those that stopped counting since
    // (left with archived items only) would count again with this note (core#97): their bytes are added up and
    // asked about once, and with no room for all of them the note is not saved at all, the way an item is not
    // (core#96). Nothing has been written yet, and idempotent() gives the key back. Files that count already are
    // not in the sum: a note with only such files is saved however full the storage is.
    if (!hasRoom(await storageOf(env, user.id, assetIds))) throw noRoom();
  }
  const note: NoteRow = {
    id: id ?? newId("note"),
    user_id: user.id,
    title: input.title.trim(),
    body: input.body,
    item_id: item?.id ?? null,
    item_title: item ? displayTitle(item, user.lang) : null,
    item_url: item?.url ?? null,
    digest_day: item?.digest_day ?? null,
    sources: JSON.stringify(input.sources ?? []),
    asset_ids: JSON.stringify(assetIds),
    assistant_id: input.assistantId,
    assistant_name: input.assistantName,
    submitted_by: input.submittedBy,
    created_at: t,
    question: input.question ?? null,
  };
  // The files were read above, and since then one of them may have been removed (the last item that held it was
  // deleted, or the hourly job took a file nothing referred to). The note must not be written naming a file that is
  // gone, and neither must its count, the references to the other files, the item's leaving the queue or the key's
  // answer. So a note that names files takes its owner from the files' rows as they are when this batch runs: unless
  // every one of them is stored the value is NULL, `notes.user_id` refuses it, and the batch as a whole writes
  // nothing. A removal looks at `refs` in its own batch (deleteIfUnreferenced), so either this batch sees the rows
  // and takes the references, or it does not see them all and fails. The same way as an item saved with a file
  // (handlers/items.ts, core#57).
  const owner = withFiles ? `(SELECT user_id ${storedFiles} GROUP BY user_id HAVING COUNT(*) = ?)` : "?";
  const statements = [
    env.DB.prepare(
      `INSERT INTO notes (id, user_id, title, body, item_id, item_title, item_url, digest_day, sources, asset_ids, assistant_id, assistant_name, submitted_by, created_at, question)
       VALUES (?, ${owner}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      note.id,
      ...(withFiles ? [user.id, ...assetIds, assetIds.length] : [user.id]),
      note.title,
      note.body,
      note.item_id,
      note.item_title,
      note.item_url,
      note.digest_day,
      note.sources,
      note.asset_ids,
      note.assistant_id,
      note.assistant_name,
      note.submitted_by,
      t,
      note.question,
    ),
    countStatement(env, user, "notes"),
    ...assetIds.map((id) => refStatement(env, user.id, id, 1)),
  ];
  if (item) statements.push(...leaveQueueStatements(env, user.id, item.id));
  if (withNote) statements.push(withNote(note));
  try {
    await env.DB.batch(statements);
  } catch (e) {
    // A file went between the read and this batch: nothing was written, and the answer is the one a note gets when
    // the file is already gone as it starts. The key is given back by idempotent(), so the client can send the note
    // again under it once the file is uploaded again.
    if (withFiles && String(e).includes(NO_OWNER)) throw fileMissing();
    throw e;
  }
  // The quick-find index is best effort: without it the lookup falls back to LIKE.
  try {
    await env.DB.prepare("INSERT INTO notes_fts (note_id, user_id, title, body) VALUES (?, ?, ?, ?)").bind(note.id, user.id, note.title, note.body).run();
  } catch {}
  return note;
}

/**
 * Statements that remove one note of the user's, and what names it (core#148). `?1` is the user, `?2` the note.
 * They go into one batch, in this order, and the last one removes the note's row: what it says it changed tells
 * whether this batch was the one that removed the note.
 *
 * 1. The note's references to its files come off. The files are the ones the note's row names as the batch runs,
 *    so they come off exactly when this batch is the one that removes the row: the same DELETE sent twice reads the
 *    note twice, and the second batch finds no row and takes nothing off (as for an item, core#69). The caller
 *    asks deleteIfUnreferenced about each file afterwards.
 * 2. The answer kept under the Idempotency-Key the note was saved with (`pasteNote`, `saveNote`) goes: the same key
 *    sent again is then not answered with the deleted note, it saves a new one. The answer is found by the note's
 *    id in its body; the two scopes are read by the table's own key (user, scope), so only the answers still kept
 *    for notes this user saved are opened.
 * 3. A turn of a conversation the note was kept from no longer names it, so that answer can be kept once more.
 * 4. Every answer of the user's conversations that lists the note among what was read for it (`read.notes`) has
 *    that whole entry taken out: id and title. Nothing else of the answer is touched. The list is written back in
 *    its order (the subquery with ORDER BY, as in keepHandledLines). An answer whose stored JSON cannot be read, or
 *    whose list is not a list of objects, is left alone: one odd row must not make every delete fail.
 *    item_thread_turns has no index on the note: 3 and 4 read the turns of this user, found by the user in
 *    `item_thread_turn_order`. They are the conversations of the items the user still has.
 * 5. The row of the quick-find index. It has no key of its own to be found by, so the index table is read through
 *    once, as it is when an account is deleted.
 * 6. The note.
 *
 * What is not touched: the item the note came out of (its analysis, its mark, its term, its place in the queue or
 * out of it), the day's counts (`daily_counts.notes` records that a note was kept that day), the digests, and the
 * words of every question and answer.
 */
export function deleteNoteStatements(env: Env, userId: string, noteId: string): D1PreparedStatement[] {
  const listed = "json_each(item_thread_turns.answer, '$.read.notes')";
  // The id of an entry is read from the answer itself, by the entry's path: on a valid answer that never fails,
  // whatever the entry is.
  const idOf = (e: string) => `json_extract(item_thread_turns.answer, ${e}.fullkey || '.id')`;
  return [
    env.DB.prepare(
      `UPDATE assets SET refs = MAX(0, refs - 1) WHERE user_id = ?1 AND id IN (
         SELECT f.value FROM notes n, json_each(CASE WHEN json_valid(n.asset_ids) THEN n.asset_ids ELSE '[]' END) f WHERE n.user_id = ?1 AND n.id = ?2)`,
    ).bind(userId, noteId),
    env.DB.prepare(
      `DELETE FROM idempotency WHERE user_id = ?1 AND (scope = 'pasteNote' OR (scope >= 'saveNote:' AND scope < 'saveNote;'))
         AND CASE WHEN json_valid(body) THEN json_extract(body, '$.id') = ?2 ELSE 0 END`,
    ).bind(userId, noteId),
    env.DB.prepare("UPDATE item_thread_turns SET note_id = NULL WHERE user_id = ?1 AND note_id = ?2").bind(userId, noteId),
    env.DB.prepare(
      `UPDATE item_thread_turns SET answer = json_set(answer, '$.read.notes', json((
         SELECT json_group_array(json(kept.value)) FROM (SELECT e.value FROM ${listed} e WHERE ${idOf("e")} IS NOT ?2 ORDER BY e.key) kept)))
       WHERE user_id = ?1 AND CASE WHEN json_valid(answer) THEN
         json_type(answer, '$.read.notes') = 'array'
         AND NOT EXISTS (SELECT 1 FROM ${listed} e WHERE e.type <> 'object')
         AND EXISTS (SELECT 1 FROM ${listed} e WHERE ${idOf("e")} = ?2)
       ELSE 0 END`,
    ).bind(userId, noteId),
    env.DB.prepare("DELETE FROM notes_fts WHERE user_id = ?1 AND note_id = ?2").bind(userId, noteId),
    env.DB.prepare("DELETE FROM notes WHERE user_id = ?1 AND id = ?2").bind(userId, noteId),
  ];
}

/** Statements that take an item out of the deep-read queue; its report goes with it. */
export function leaveQueueStatements(env: Env, userId: string, itemId: string): D1PreparedStatement[] {
  return [
    env.DB.prepare("DELETE FROM deep_read_queue WHERE user_id = ? AND item_id = ?").bind(userId, itemId),
    env.DB.prepare("DELETE FROM submissions WHERE user_id = ? AND kind = 'deep_read' AND ref = ?").bind(userId, itemId),
    env.DB.prepare("UPDATE items SET queue_holds = 0 WHERE user_id = ? AND id = ?").bind(userId, itemId),
  ];
}

/**
 * Quick find: notes whose title or body contain the words. FTS5 first, LIKE when that is not possible.
 * With `itemId`, only among the notes that came out of that item.
 *
 * Both reads order as the list without `q` does (`listNotes`): newest first, and notes created at the same
 * moment by id. The pages are cut by OFFSET, and one page may come from the index and the next from LIKE,
 * so the two must agree on every row's place: with `created_at` alone they gave same-moment notes in
 * opposite orders, and a reader lost one note and got another twice (core#45).
 */
export async function findNotes(env: Env, userId: string, q: string, limit: number, offset: number, itemId?: string): Promise<NoteRow[]> {
  const words = q.trim();
  const ofItem = itemId === undefined ? [] : [itemId];
  if ([...words].length >= 3) {
    try {
      const match = words
        .split(/\s+/)
        .filter((w) => [...w].length >= 3)
        .map((w) => '"' + w.replace(/"/g, '""') + '"')
        .join(" AND ");
      if (match && match.split(" AND ").length === words.split(/\s+/).length) {
        const rows = await env.DB.prepare(
          `SELECT n.* FROM notes_fts f JOIN notes n ON n.id = f.note_id AND n.user_id = f.user_id
           WHERE notes_fts MATCH ? AND f.user_id = ?${itemId === undefined ? "" : " AND n.item_id = ?"} ORDER BY n.created_at DESC, n.id LIMIT ? OFFSET ?`,
        )
          .bind(match, userId, ...ofItem, limit, offset)
          .all<NoteRow>();
        return rows.results;
      }
    } catch {
      // fall through to LIKE
    }
  }
  const like = likePattern(words);
  const rows = await env.DB.prepare(
    `SELECT * FROM notes WHERE user_id = ?${itemId === undefined ? "" : " AND item_id = ?"} AND (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\') ORDER BY created_at DESC, id LIMIT ? OFFSET ?`,
  )
    .bind(userId, ...ofItem, like, like, limit, offset)
    .all<NoteRow>();
  return rows.results;
}

export function noteSummary(n: NoteRow) {
  // `item_id` is always there, null when the note came out of no item: a client can then tell the note of the
  // item it asked for from a list a core without the `item_id` filter would have given it.
  // `question` comes from its own column and is never taken out of the body: a note that was not kept from a
  // conversation, or was kept before the column was there, has null.
  return { id: n.id, title: n.title, excerpt: truncate(n.body.replace(/\s+/g, " ").trim(), 160), created_at: iso(n.created_at), item_id: n.item_id, question: n.question ?? null };
}
