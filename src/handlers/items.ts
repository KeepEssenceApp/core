// Saving, and everything a reading client does with items.
import { DAY, MINUTE, now } from "../clock";
import { LIMITS, num, type Env } from "../env";
import { err } from "../errors";
import { NO_CONTENT, ok, type Cx, type Handler, type ItemRow, type Result } from "../types";
import { decodeCursor, encodeCursor, firstSentence, iso, newId, parseJson, sha256Hex, truncate } from "../util";
import { listAssistants } from "../services/accounts";
import { assetText, deleteIfUnreferenced, hasRoom, isTextType, refStatement, storageOf, type AssetRow } from "../services/assets";
import { keepHandledLines } from "../services/digests";
import { because, noteLastSave, reasonOf, type RefusedReason } from "../services/last-save";
import { cancelJob } from "../services/fetchers";
import { idempotent, rateLimit, type Answer } from "../services/guard";
import { withoutSiteTag } from "../services/pagerules";
import {
  bodyMaxChars,
  cleanTitle,
  countStatement,
  defaultSite,
  endsAt,
  fetchItemContent,
  ITEM_FROM,
  ITEM_SELECT,
  itemView,
  liveItem,
  maxExpiryDays,
  namesOf,
  OPENING_CHARS,
  sharedText,
  urlKey,
  type ItemJoined,
} from "../services/items";
import { likePattern } from "../services/work";

/** What SQLite says, on D1 and on Node alike, when an item is written without an owner. */
const NO_OWNER = "NOT NULL constraint failed: items.user_id";

/**
 * What a save hears when the storage quota had no room for its attachment (core#96): the item is not saved. One
 * sentence for a picture, one for any other file (a PDF, a text file). The web page, the extension and the iOS app
 * show the sentence after their own "Not saved: ", so neither opens with those words. The words are given, not
 * written here: core#96, and after it, by the same hand for every sentence of this kind: 「一些…的条目」 / "some
 * items" (it was 「几条…的」 / "a few items").
 */
const NO_ROOM = {
  image: {
    zh: "空间满了，放不下这张图片。删掉一些带图片或文件的条目，再存一次。",
    en: "Your storage is full and this image won’t fit. Delete some items with images or files, then save it again.",
  },
  file: {
    zh: "空间满了，放不下这个文件。删掉一些带图片或文件的条目，再存一次。",
    en: "Your storage is full and this file won’t fit. Delete some items with images or files, then save it again.",
  },
};

/**
 * What a save hears when its address or its file is not one the core can take. Like NO_ROOM, the web page, the
 * extension and the iOS app show the sentence after their own "Not saved: ", so none opens with those words, and
 * each says what to do next. The words are given, not written here: QA #155 (comment 7434585888).
 */
const REFUSED = {
  // The address is not one `new URL` takes (a port above 65535, a host label that is not valid). Saved again as it
  // is, it is refused again.
  address: { zh: "这个网址认不出来，核对一下再存。", en: "This link doesn’t look right. Check it, then save it again." },
  // There is no row for the file: it went between the upload and the save. Saved again, the client uploads it again.
  gone: { zh: "刚才没传上来，再存一次就好。", en: "It didn’t come through. Just save it again." },
  // The row is there and its bytes are not yet: an upload that is still under way.
  pending: { zh: "还在上传，等几秒再存一次。", en: "It’s still uploading. Wait a few seconds, then save it again." },
};
/** The short reason each of them leaves in the device's `last_save` (core#102). The answer is the same as before. */
const REFUSED_REASON: Record<keyof typeof REFUSED, RefusedReason> = { address: "bad_address", gone: "file_gone", pending: "file_pending" };
const refused = (why: keyof typeof REFUSED) => because(REFUSED_REASON[why], err("bad_request", REFUSED[why].zh, REFUSED[why].en));
const noRoom = (kind: "image" | "file") => because("no_room", err("bad_request", NO_ROOM[kind].zh, NO_ROOM[kind].en));

function saveResult(cx: Cx, status: "saved" | "duplicate", itemId: string, key: string, imageStored?: boolean) {
  return {
    status,
    item_id: itemId,
    message_key: key,
    message: sharedText(`save_messages.${key}`, cx.lang),
    ...(imageStored === undefined ? {} : { image_stored: imageStored }),
  };
}

async function save(cx: Cx, answer: Answer): Promise<Result> {
  const env = cx.env;
  const user = cx.user!;
  const b = cx.body as { kind: ItemRow["kind"]; url?: string; title?: string; text?: string; asset_id?: string; entry?: string };
  const t = now();
  if (b.url !== undefined && !/^https?:\/\//i.test(b.url)) {
    throw because("bad_address", err("bad_request", "网址必须以 http:// 或 https:// 开头。", "The address must start with http:// or https://."));
  }
  let key: string | null = null;
  if (b.kind === "link") {
    if (!b.url) throw err("bad_request", "存入链接需要 url。", "Saving a link needs `url`.");
    try {
      key = urlKey(b.url);
    } catch {
      throw refused("address");
    }
    const existing = await env.DB.prepare("SELECT id FROM items WHERE user_id = ? AND url_key = ? AND archived_at IS NULL").bind(user.id, key).first<{ id: string }>();
    if (existing) return ok(saveResult(cx, "duplicate", existing.id, "duplicate"));
  }
  let text = (b.text ?? "").trim();
  if (b.kind === "text" && !text) throw err("bad_request", "存入文字需要 text。", "Saving text needs `text`.");
  if (b.kind === "text") {
    // The same text saved again while the first one still exists is swallowed, like a repeated link (rule B3).
    key = `text:${await sha256Hex(text.replace(/\s+/g, " "))}`;
    const existing = await env.DB.prepare("SELECT id FROM items WHERE user_id = ? AND url_key = ? AND archived_at IS NULL").bind(user.id, key).first<{ id: string }>();
    if (existing) return ok(saveResult(cx, "duplicate", existing.id, "duplicate"));
  }
  let asset: AssetRow | null = null;
  let imageStored: boolean | undefined;
  if (b.kind === "image" || b.kind === "file") {
    if (!b.asset_id) throw err("bad_request", "存入图片或文件需要 asset_id。", "Saving an image or a file needs `asset_id`.");
    asset = await env.DB.prepare("SELECT * FROM assets WHERE id = ? AND user_id = ?").bind(b.asset_id, user.id).first<AssetRow>();
    if (!asset) throw refused("gone");
    if (asset.status === "pending") throw refused("pending");
    // Over quota the bytes were never taken, and an item without them is not what was asked for (a picture saved
    // with no words would be an empty item): nothing is saved, whatever else the request carries (core#96). Nothing
    // has been written yet, and idempotent() gives the key back, so the same key saves once the bytes are stored.
    // The code is `bad_request` and no other: the clients already out end a save on it, and would send the save
    // again and again on another.
    if (asset.status === "over_quota") throw noRoom(b.kind);
    // Stored, but left with archived items only, its bytes stopped counting, and this save would make them count
    // again (core#97). POST /v1/assets answers `stored` for such a file without taking anything, so the room is
    // asked about here, with what counts now; no room, and the save is refused like the one above. A file that
    // counts already adds nothing and is saved however full the storage is.
    const storage = await storageOf(env, user.id, [asset.id]);
    if (!hasRoom(storage)) throw noRoom(b.kind);
    imageStored = true;
    // A text file is read here, once: its content is the item's body, so that triage and every
    // assistant get the text itself (QA #20). Images and PDFs stay files.
    if (isTextType(asset.content_type)) {
      const fileText = await assetText(env, asset, bodyMaxChars(env));
      if (fileText) text = truncate(text ? `${text}\n\n${fileText}` : fileText, bodyMaxChars(env));
    }
  }

  const id = newId("itm");
  // A browser sends the page's title, and Xiaohongshu's ends in its own name: not part of what the note is called.
  const clientTitle = withoutSiteTag(cleanTitle(b.title), b.url);
  const site = defaultSite(b.url);
  const title = clientTitle || firstSentence(text) || (b.kind === "link" ? (site ?? "") : "");
  const fetchNeeded = b.kind === "link" && (!text || !clientTitle);
  const source = cx.device!.client + (b.entry ? "/" + b.entry.replace(/[^\w.-]/g, "").slice(0, 40) : "");
  const days = LIMITS.item_expiry_default_days;
  // `image_stored` is there for an image and for a file, and is true: an item is only saved with its bytes.
  const saved = ok(saveResult(cx, "saved", id, "saved", imageStored), 201);
  // The file's row was read above, and since then the file may have been removed (the last item that held it was
  // deleted, or the hourly job took a file nothing referred to). The item must not be written with a file that is
  // gone, and neither must its tag, its count, the key's answer or the reference. So an item that comes with a file
  // takes its owner from the file's row as it is when this batch runs: with no stored row the value is NULL,
  // `items.user_id` refuses it, and the batch as a whole writes nothing. A removal looks at `refs` in its own batch
  // (deleteIfUnreferenced), so either this batch sees the row and takes the reference, or it sees no row and fails.
  const owner = imageStored ? "(SELECT user_id FROM assets WHERE id = ? AND user_id = ? AND status = 'stored')" : "?";
  const statements = [
    env.DB.prepare(
      `INSERT INTO items (id, user_id, kind, url, url_key, title, title_from, site, opening, body, asset_id, source, content_unavailable,
         fetch_state, expiry_days, expires_at, hard_expires_at, created_at)
       VALUES (?, ${owner}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      ...(imageStored ? [asset!.id, user.id] : [user.id]),
      b.kind,
      b.url ?? null,
      key,
      title,
      clientTitle ? "client" : "derived",
      site,
      truncate(text, OPENING_CHARS),
      text || null,
      imageStored ? asset!.id : null,
      source,
      0,
      fetchNeeded ? "pending" : "none",
      days,
      t + days * DAY,
      t + LIMITS.item_expiry_max_days * DAY,
      t,
    ),
    env.DB.prepare("INSERT INTO item_tags (item_id, user_id, kind, value, set_by) VALUES (?, ?, 'source', ?, 'core')").bind(id, user.id, source),
    countStatement(env, user, "saved", source, t),
    // The key's answer goes in with the item: a retry under the same key finds both or neither (core#39).
    answer(saved),
  ];
  if (imageStored) statements.push(refStatement(env, user.id, asset!.id, 1));
  try {
    await env.DB.batch(statements);
  } catch (e) {
    // Two saves of the same address at the same moment: the second one is the duplicate.
    if (key && String(e).includes("UNIQUE")) {
      const existing = await env.DB.prepare("SELECT id FROM items WHERE user_id = ? AND url_key = ? AND archived_at IS NULL").bind(user.id, key).first<{ id: string }>();
      if (existing) return ok(saveResult(cx, "duplicate", existing.id, "duplicate"));
    }
    // The file went between the read and this batch: nothing was written, and the answer is the one a save gets
    // when the file is already gone as it starts. The key is given back by idempotent(), so the client can save
    // again under it once the file is uploaded again.
    if (imageStored && String(e).includes(NO_OWNER)) throw refused("gone");
    throw e;
  }
  if (fetchNeeded) {
    // The answer does not wait for the page. Cron picks the item up if this never finishes.
    const job = fetchItemContent(env, { id, user_id: user.id, url: b.url!, title, title_from: clientTitle ? "client" : "derived", body: text || null }).catch(() => {});
    if (cx.exec) cx.exec.waitUntil(job);
  }
  return saved;
}

/**
 * The save, and what became of it on the device's row (`last_save`, core#102). Written when the save itself ran and
 * ended in saved, duplicate or a 400: a repeat under a key that has its answer runs nothing and writes nothing (the
 * time stays the first answer's), and neither does a 429, a 409 (the key is still at work) or a failure of the core.
 */
export const saveItem: Handler = async (cx) => {
  await rateLimit(cx.env, `save:${cx.device!.id}`, num(cx.env.SAVE_RATE_PER_MINUTE, 120), MINUTE);
  const kind = (cx.body as { kind: ItemRow["kind"] }).kind;
  try {
    return await idempotent(cx.env, cx.user!.id, "saveItem", cx.idemKey, async (answer) => {
      const result = await save(cx, answer);
      const body = result.body as { status: "saved" | "duplicate"; item_id: string };
      await noteLastSave(cx, { result: body.status, kind, itemId: body.item_id });
      return result;
    });
  } catch (e) {
    const reason = reasonOf(e);
    if (reason) await noteLastSave(cx, { result: "refused", kind, reason });
    throw e;
  }
};

async function names(cx: Cx) {
  return namesOf(await listAssistants(cx.env, cx.user!.id, true));
}

export const listItems: Handler = async (cx) => {
  const limit: number = cx.query.limit ?? 20;
  const offset = decodeCursor(cx.query.cursor);
  const state = cx.query.state as "today" | "digested" | "pinned";
  const where = { today: "i.digest_day IS NULL", digested: "i.digest_day IS NOT NULL", pinned: "i.pinned = 1" }[state];
  // Today: analyses first, newest first; items not analysed yet come after.
  const order = state === "today" ? "(i.analysed_at IS NULL), COALESCE(i.analysed_at, i.created_at) DESC, i.id" : "i.created_at DESC, i.id";
  const rows = await cx.env.DB.prepare(
    `SELECT ${ITEM_SELECT} ${ITEM_FROM} WHERE i.user_id = ? AND i.archived_at IS NULL AND ${where} ORDER BY ${order} LIMIT ? OFFSET ?`,
  )
    .bind(cx.user!.id, limit + 1, offset)
    .all<ItemJoined>();
  const n = await names(cx);
  return ok({
    items: rows.results.slice(0, limit).map((r) => itemView(r, n, cx.lang, cx.user!.timezone)),
    next_cursor: rows.results.length > limit ? encodeCursor(offset + limit) : null,
  });
};

/** Keyword lookup over items that still exist. Archived items never match. */
export const searchItems: Handler = async (cx) => {
  const like = likePattern(cx.query.q.trim());
  const rows = await cx.env.DB.prepare(
    `SELECT ${ITEM_SELECT} ${ITEM_FROM} WHERE i.user_id = ? AND i.archived_at IS NULL
     AND (i.title LIKE ? ESCAPE '\\' OR i.opening LIKE ? ESCAPE '\\' OR i.body LIKE ? ESCAPE '\\')
     ORDER BY i.created_at DESC LIMIT ?`,
  )
    .bind(cx.user!.id, like, like, like, cx.query.limit ?? 20)
    .all<ItemJoined>();
  const n = await names(cx);
  return ok({ items: rows.results.map((r) => itemView(r, n, cx.lang, cx.user!.timezone)) });
};

async function detail(cx: Cx, id: string) {
  const [row, tags] = await cx.env.DB.batch<any>([
    cx.env.DB.prepare(`SELECT ${ITEM_SELECT}, i.body, i.recognized_text ${ITEM_FROM} WHERE i.user_id = ? AND i.id = ? AND i.archived_at IS NULL`).bind(cx.user!.id, id),
    cx.env.DB.prepare("SELECT kind, value, set_by FROM item_tags WHERE user_id = ? AND item_id = ? ORDER BY kind").bind(cx.user!.id, id),
  ]);
  const item = row.results[0] as (ItemJoined & { body: string | null; recognized_text: string | null }) | undefined;
  if (!item) throw err("not_found");
  const n = await names(cx);
  // Who decided each value: the user, the sorting step, or nobody yet (the default stands).
  const setBy = (kind: string): "user" | "triage" | "default" => {
    const by = (tags.results as { kind: string; set_by: string }[]).find((t) => t.kind === kind)?.set_by;
    return by === "user" ? "user" : by === "triage" ? "triage" : "default";
  };
  return {
    ...itemView(item, n, cx.lang, cx.user!.timezone),
    retention_set_by: item.pinned ? "user" : setBy("expiry"),
    assistant_set_by: setBy("assistant"),
    body: item.body,
    // Recognized from the video's sound, never the author's words: shown apart from the body.
    recognized_text: item.recognized_text ?? null,
    asset_id: item.asset_id,
    // A kept item has no end date, so its expiry tag does not apply and is not listed (QA #7).
    tags: (tags.results as { kind: string; value: string; set_by: string }[])
      .filter((t) => !(item.pinned && t.kind === "expiry"))
      .map((t) => `${t.kind}:${t.kind === "assistant" ? (n.get(t.value) ?? t.value) : t.value}`),
    expiry_days: item.pinned ? null : item.expiry_days,
    expires_at: iso(endsAt(item)),
  };
}

export const getItem: Handler = async (cx) => {
  const view = await detail(cx, cx.path.id);
  if (view.analysis) {
    // Opening an analysed item counts as "the user has seen it" for notifications.
    await cx.env.DB.prepare("UPDATE items SET viewed_at = ? WHERE id = ? AND user_id = ? AND viewed_at IS NULL").bind(now(), view.id, cx.user!.id).run();
  }
  return ok(view);
};

function userTag(env: Env, userId: string, itemId: string, kind: string, value: string): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO item_tags (item_id, user_id, kind, value, set_by) VALUES (?, ?, ?, ?, 'user')
     ON CONFLICT (item_id, kind) DO UPDATE SET value = excluded.value, set_by = 'user'`,
  ).bind(itemId, userId, kind, value);
}

/**
 * Statements that record the item's retention, and its assistant when it has one, as set by the
 * user. Triage never overwrites a user-set tag, so after any edit by the user neither value moves.
 */
function userSetStatements(env: Env, userId: string, itemId: string, expiryDays: number, dispatchTo: string | null): D1PreparedStatement[] {
  const out = [userTag(env, userId, itemId, "expiry", String(expiryDays))];
  if (dispatchTo) out.push(userTag(env, userId, itemId, "assistant", dispatchTo));
  return out;
}

/**
 * The user changes who analyses the item and how long it is kept. Either edit protects both
 * values from a later triage. Days chosen on a kept item give it an end date again, counted from now.
 */
export const updateItem: Handler = async (cx) => {
  const item = await liveItem(cx.env, cx.user!.id, cx.path.id);
  if (!item) throw err("not_found");
  const statements: D1PreparedStatement[] = [];
  let days = item.expiry_days;
  let dispatchTo = item.dispatch_to;
  if (cx.body.expiry_days !== undefined) {
    days = maxExpiryDays(cx.body.expiry_days);
    if (item.pinned) {
      const expires = now() + days * DAY;
      statements.push(
        cx.env.DB.prepare("UPDATE items SET pinned = 0, expiry_days = ?, expires_at = ?, hard_expires_at = MAX(hard_expires_at, ?) WHERE id = ? AND user_id = ?").bind(
          days,
          expires,
          expires,
          item.id,
          cx.user!.id,
        ),
      );
    } else {
      statements.push(
        cx.env.DB.prepare("UPDATE items SET expiry_days = ?, expires_at = ? WHERE id = ? AND user_id = ?").bind(
          days,
          // Counted from now, not from when it was saved: choosing "7 days" on an older item
          // must not delete it within the hour.
          Math.min(now() + days * DAY, item.created_at + LIMITS.item_expiry_max_days * DAY),
          item.id,
          cx.user!.id,
        ),
      );
    }
  }
  if (cx.body.dispatch_to !== undefined) {
    const target = (await listAssistants(cx.env, cx.user!.id)).find((a) => a.id === cx.body.dispatch_to);
    if (!target || target.built_in === "dispatch" || !parseJson<string[]>(target.steps, []).includes("analysis")) {
      throw err("bad_request", "只能交给助手清单里能解读的助手。", "The item can only go to an assistant in your list that may analyse.");
    }
    dispatchTo = target.id;
    statements.push(
      // Whoever held the item for analysis loses it; the new assistant picks it up on its next visit.
      cx.env.DB.prepare(
        `UPDATE items SET dispatch_to = ?1,
           analysis_attempts = CASE WHEN dispatch_to IS NOT ?1 THEN 0 ELSE analysis_attempts END,
           claim_id = CASE WHEN triaged_at IS NOT NULL AND analysed_at IS NULL AND dispatch_to IS NOT ?1 THEN NULL ELSE claim_id END,
           claim_expires_at = CASE WHEN triaged_at IS NOT NULL AND analysed_at IS NULL AND dispatch_to IS NOT ?1 THEN NULL ELSE claim_expires_at END
         WHERE id = ?2 AND user_id = ?3`,
      ).bind(target.id, item.id, cx.user!.id),
    );
  }
  if (statements.length > 0) {
    statements.push(...userSetStatements(cx.env, cx.user!.id, item.id, days, dispatchTo));
    await cx.env.DB.batch(statements);
  }
  return ok(await detail(cx, item.id));
};

/**
 * Statements that remove an item and everything that hangs on it. Its digest line first keeps what the user had done with it.
 *
 * The item's reference to its file comes off here too, in the statement before the one that deletes the item's row:
 * the file is the one that row names as the batch runs, so the reference comes off exactly when this batch is the
 * one that removes the row. Whoever calls this has read the item earlier, and another removal of the same item (the
 * same DELETE sent twice, or the hourly clean-up) may have run since: then there is no row any more, this batch
 * deletes nothing, and it takes nothing off the file either. Taken off by what the caller had read, the reference
 * of another item that shares the file went with it, and the file was removed from under that item (core#69).
 * The caller still asks deleteIfUnreferenced about the file afterwards, which looks at `refs` itself.
 *
 * `unlessSuspended` is for the hourly clean-up (core#72): every statement then also asks that the account is not
 * suspended, as the batch runs. The clean-up picked the item a moment ago, and an administrator may have suspended
 * the account since; a batch is one transaction, so either all of it finds the account active and the copy goes, or
 * none of it does and the copy, what hangs on it and the file's reference stay exactly as they were.
 */
export function purgeItemStatements(env: Env, userId: string, itemId: string, options: { unlessSuspended?: boolean } = {}): D1PreparedStatement[] {
  // No bind of its own: each of these tables has the owner in `user_id`.
  const active = (column = "user_id") => (options.unlessSuspended ? ` AND ${column} NOT IN (SELECT id FROM users WHERE suspended_at IS NOT NULL)` : "");
  return [
    keepHandledLines(env, `i.id = ?1 AND i.user_id = ?2${active("i.user_id")}`, itemId, userId),
    env.DB.prepare(`DELETE FROM analyses WHERE user_id = ? AND item_id = ?${active()}`).bind(userId, itemId),
    env.DB.prepare(`DELETE FROM item_tags WHERE user_id = ? AND item_id = ?${active()}`).bind(userId, itemId),
    env.DB.prepare(`DELETE FROM deep_read_queue WHERE user_id = ? AND item_id = ?${active()}`).bind(userId, itemId),
    env.DB.prepare(`DELETE FROM deep_dive_requests WHERE user_id = ? AND item_id = ?${active()}`).bind(userId, itemId),
    env.DB.prepare(`DELETE FROM submissions WHERE user_id = ? AND ref = ? AND kind <> 'digest'${active()}`).bind(userId, itemId),
    env.DB.prepare(`UPDATE assets SET refs = MAX(0, refs - 1) WHERE user_id = ? AND id = (SELECT asset_id FROM items WHERE user_id = ? AND id = ?)${active()}`).bind(
      userId,
      userId,
      itemId,
    ),
    env.DB.prepare(`DELETE FROM items WHERE user_id = ? AND id = ?${active()}`).bind(userId, itemId),
  ];
}

/** Deleting takes effect at once and cannot be undone. */
export const deleteItem: Handler = async (cx) => {
  const item = await liveItem(cx.env, cx.user!.id, cx.path.id);
  if (!item) throw err("not_found");
  if ((cx.env.DELETE_COPIES_ON_USER_DELETE ?? "true") !== "false") {
    await cx.env.DB.batch(purgeItemStatements(cx.env, cx.user!.id, item.id));
    if (item.asset_id) await deleteIfUnreferenced(cx.env, cx.user!.id, item.asset_id);
    // The row is gone, so the minute job could never find the job again: the runner is told now.
    if (item.fetch_job) {
      const cancel = cancelJob(cx.env, item.fetch_job);
      if (cx.exec) cx.exec.waitUntil(cancel);
      else await cancel;
    }
  } else {
    // The copy is kept out of sight and cleaned up later by archive_retention_days.
    await cx.env.DB.batch([
      keepHandledLines(cx.env, "i.id = ?1 AND i.user_id = ?2", item.id, cx.user!.id),
      cx.env.DB.prepare("UPDATE items SET archived_at = ?, queue_holds = 0, claim_id = NULL, claim_expires_at = NULL WHERE id = ? AND user_id = ?").bind(now(), item.id, cx.user!.id),
      cx.env.DB.prepare("DELETE FROM deep_read_queue WHERE user_id = ? AND item_id = ?").bind(cx.user!.id, item.id),
      cx.env.DB.prepare("DELETE FROM deep_dive_requests WHERE user_id = ? AND item_id = ?").bind(cx.user!.id, item.id),
    ]);
  }
  return NO_CONTENT;
};

async function mustExist(cx: Cx): Promise<ItemRow> {
  const item = await liveItem(cx.env, cx.user!.id, cx.path.id);
  if (!item) throw err("not_found");
  return item;
}

export const pinItem: Handler = async (cx) => {
  const item = await mustExist(cx);
  // Keeping is the user's own decision about retention: a later triage does not change the term
  // the item returns to when it gets an end date again.
  await cx.env.DB.batch([
    cx.env.DB.prepare("UPDATE items SET pinned = 1 WHERE id = ? AND user_id = ?").bind(item.id, cx.user!.id),
    userTag(cx.env, cx.user!.id, item.id, "expiry", String(item.expiry_days)),
  ]);
  return NO_CONTENT;
};

/** The item gets an expiry again: a fresh term of its own length, counted from now. */
export const unpinItem: Handler = async (cx) => {
  const item = await mustExist(cx);
  if (item.pinned) {
    const expires = now() + item.expiry_days * DAY;
    await cx.env.DB.batch([
      cx.env.DB.prepare("UPDATE items SET pinned = 0, expires_at = ?, hard_expires_at = MAX(hard_expires_at, ?) WHERE id = ? AND user_id = ?").bind(expires, expires, item.id, cx.user!.id),
      userTag(cx.env, cx.user!.id, item.id, "expiry", String(item.expiry_days)),
    ]);
  }
  return NO_CONTENT;
};

export const setSignal: Handler = async (cx) => {
  const item = await mustExist(cx);
  await cx.env.DB.prepare("UPDATE items SET signal = ? WHERE id = ? AND user_id = ?").bind(cx.body.signal, item.id, cx.user!.id).run();
  return NO_CONTENT;
};

export const clearSignal: Handler = async (cx) => {
  const item = await mustExist(cx);
  await cx.env.DB.prepare("UPDATE items SET signal = NULL WHERE id = ? AND user_id = ?").bind(item.id, cx.user!.id).run();
  return NO_CONTENT;
};
