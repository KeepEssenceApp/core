// Saving, and everything a reading client does with items.
import { DAY, MINUTE, now } from "../clock";
import { CONTRACT } from "../generated/contract";
import { LIMITS, num, type Env } from "../env";
import { err } from "../errors";
import { NO_CONTENT, ok, type Cx, type Handler, type ItemRow, type Result } from "../types";
import { charLen, decodeCursor, encodeCursor, firstSentence, iso, newId, parseJson, sha256Hex, truncate } from "../util";
import { listAssistants } from "../services/accounts";
import { assetText, deleteIfUnreferenced, hasRoom, isTextType, refStatement, storageOf, type AssetRow } from "../services/assets";
import { keepHandledLines } from "../services/digests";
import { because, noteLastSave, reasonOf, type RefusedReason } from "../services/last-save";
import { cancelJob } from "../services/fetchers";
import { idempotent, rateLimit, type Answer } from "../services/guard";
import { lookupView } from "../services/lookup";
import { withoutSiteTag } from "../services/pagerules";
import {
  bodyMaxChars,
  cleanTitle,
  countStatement,
  defaultSite,
  endsAt,
  fetchAfterHold,
  ITEM_FROM,
  ITEM_SELECT,
  itemView,
  liveItem,
  maxExpiryDays,
  filesOfItem,
  picturesOf,
  namesOf,
  OPENING_CHARS,
  sharedText,
  urlKey,
  type ItemJoined,
} from "../services/items";
import { likePattern } from "../services/work";
import { questionsADay } from "../ask";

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

/** The four types a picture of an item may have: the image types among those a file may have at all. */
const PICTURE_TYPES: readonly string[] = (CONTRACT.enums.AssetType as readonly string[]).filter((type) => type.startsWith("image/"));

/**
 * What is heard for a file that was sent as a picture and is not an image. Two sentences, because the two requests
 * leave different things behind. `added` is POST /v1/items/{id}/attachments: the item was saved before and this
 * request touched nothing of it, so the sentence says it is still there and what to do next (the words are given,
 * not written here: core#126, the comment that replaces 7510251757; it has no "try again", which Today's line for
 * an unsupported file says changes nothing). `saved` is a save that carries pictures (`attachment_ids`): the
 * whole save is refused and no item exists, so it must not say one is still there; it says that the same save goes
 * through with only images left (given too: core#126, comment 7510448123, which replaces 7510346268). No "it": only
 * the first file at fault is looked at, and "keep only images" takes them all out at once. No "nothing was saved":
 * whoever shows this says so in front of it ("Not saved: "). An entry where the person cannot take a file out is to
 * get the short one of the same comment, 「带的文件里有不是图片的。」 / "One of the attached files isn’t an image.";
 * no entry sends pictures with a save yet, so there is no such branch.
 */
const NOT_A_PICTURE = {
  added: { zh: "这张不是图片，没加进去。原来那条还在，可以换一张图片来加。", en: "That isn’t an image, so it wasn’t added. Your saved item is still there — you can add an image instead." },
  saved: { zh: "带的文件里有不是图片的。只留图片，就能存进去。", en: "One of the attached files isn’t an image. Keep only images and it will save." },
};
const notAPicture = (sent: keyof typeof NOT_A_PICTURE) => because("wrong_type", err("bad_request", NOT_A_PICTURE[sent].zh, NOT_A_PICTURE[sent].en));

/** What SQLite says when a picture's row is written for a file, or for an item, that went a moment before. */
const NO_PICTURE_FILE = "NOT NULL constraint failed: item_attachments.user_id";
const NO_PICTURE_ITEM = "NOT NULL constraint failed: item_attachments.item_id";
/** And when a fingerprint's row is written for an item that did not take the text. */
const NO_CLIP_ITEM = "NOT NULL constraint failed: clip_keys.item_id";

interface SaveBody {
  kind: ItemRow["kind"];
  url?: string;
  title?: string;
  text?: string;
  asset_id?: string;
  entry?: string;
  clip_key?: string;
  attachment_ids?: string[];
}

function saveResult(cx: Cx, status: "saved" | "duplicate", itemId: string, key: string, more: { imageStored?: boolean; clip?: "wanted" | "already"; attachTo?: string } = {}) {
  return {
    status,
    item_id: itemId,
    message_key: key,
    message: sharedText(`save_messages.${key}`, cx.lang),
    ...(more.imageStored === undefined ? {} : { image_stored: more.imageStored }),
    ...(more.clip ? { clip: more.clip } : {}),
    ...(more.attachTo ? { attach_to: more.attachTo } : {}),
  };
}

/** The key under which the same words are the same text: a text item has it in `url_key`, a copied text in `clip_text_key`. */
async function wordsKey(text: string): Promise<string> {
  return `text:${await sha256Hex(text.trim().replace(/\s+/g, " "))}`;
}

/**
 * Statement: the fingerprint of a text (`x-shared-rules.clip_key`, over the string as it was received) is remembered
 * with the item that holds the text. Neither the fingerprint nor the text goes anywhere else: not into a log, not
 * into the sentence of an error.
 */
async function rememberClip(env: Env, userId: string, text: string, itemId: string, t: number): Promise<D1PreparedStatement> {
  return env.DB.prepare(
    `INSERT INTO clip_keys (user_id, clip_key, item_id, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, clip_key) DO UPDATE SET item_id = excluded.item_id, created_at = excluded.created_at`,
  ).bind(userId, await sha256Hex(text), itemId, t);
}

/** Has the core seen this fingerprint, and is the item it was remembered with still living? */
async function clipSeen(env: Env, userId: string, clipKey: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS seen FROM clip_keys c JOIN items i ON i.id = c.item_id AND i.user_id = c.user_id
     WHERE c.user_id = ? AND c.clip_key = ? AND i.archived_at IS NULL`,
  )
    .bind(userId, clipKey)
    .first();
  return !!row;
}

/** Is this the item the last final answer to the calling device named, and is that answer inside the window? */
function namedLast(cx: Cx, itemId: string, t: number): boolean {
  const d = cx.device!;
  return d.last_save_item_id === itemId && d.last_save_at != null && t - d.last_save_at <= LIMITS.attach_window_minutes * MINUTE;
}

/**
 * A file that is to be a picture of an item, read as it is now. What is wrong with the file itself is told here, in
 * this order (spec#44): not there, its bytes not arrived, not an image. The first two are the 400 a save gives for
 * the same fault of its own file, with the same short reason. Whether there is room for it comes after all of that
 * and is the caller's to ask (`fits`): a file that is not an image gets the same answer however often it is sent, so
 * that is said first, and several pictures are asked about at once. `sent` says which request brought the file: it
 * chooses the sentence for a file that is not an image, and nothing else.
 */
async function pictureFile(env: Env, userId: string, assetId: string, sent: "added" | "saved"): Promise<AssetRow> {
  const asset = await env.DB.prepare("SELECT * FROM assets WHERE id = ? AND user_id = ?").bind(assetId, userId).first<AssetRow>();
  if (!asset) throw refused("gone");
  if (asset.status === "pending") throw refused("pending");
  if (!PICTURE_TYPES.includes(asset.content_type)) throw notAPicture(sent);
  return asset;
}

/** Whether the storage has room for these pictures together. One whose bytes were never taken (over quota) has none. */
async function fits(env: Env, userId: string, files: AssetRow[]): Promise<boolean> {
  if (files.some((f) => f.status === "over_quota")) return false;
  return hasRoom(await storageOf(env, userId, files.map((f) => f.id)));
}

/**
 * Statements: one picture of an item, and its reference to the file. The row takes its owner from the file's row and
 * its item from the item's row as they are when the batch runs: a file that is gone, or an item that is no longer
 * living or already has all the pictures it can take, gives NULL, the column refuses it, and the batch as a whole writes nothing (as for an item's own file, above).
 */
function pictureStatements(env: Env, userId: string, itemId: string, assetId: string, t: number, itemIsNew = false): D1PreparedStatement[] {
  // An item saved before takes the picture only while it has fewer than it can take. That is counted here, in the
  // statement that writes, not read beforehand: two requests at the same moment each see the other's row or do not
  // write. An item being saved now has its pictures counted in the request.
  const item = itemIsNew
    ? "?"
    : `(SELECT id FROM items WHERE id = ? AND user_id = ? AND archived_at IS NULL
          AND (SELECT COUNT(*) FROM item_attachments WHERE item_id = items.id) < ${LIMITS.item_attachments_max})`;
  return [
    env.DB.prepare(
      `INSERT INTO item_attachments (item_id, user_id, asset_id, created_at)
       VALUES (${item}, (SELECT user_id FROM assets WHERE id = ? AND user_id = ? AND status = 'stored'), ?, ?)`,
    ).bind(...(itemIsNew ? [itemId] : [itemId, userId]), assetId, userId, assetId, t),
    refStatement(env, userId, assetId, 1),
  ];
}

/** Statements: a new item's row, its source tag and its count. `owner` is SQL for the row's `user_id`, with its binds. */
function itemStatements(
  cx: Cx,
  row: { id: string; kind: ItemRow["kind"]; url: string | null; key: string | null; title: string; titleFrom: "client" | "derived"; text: string; assetId: string | null; entry?: string; fetch: boolean },
  t: number,
  owner: { sql: string; binds: unknown[] } = { sql: "?", binds: [cx.user!.id] },
): D1PreparedStatement[] {
  const env = cx.env;
  const user = cx.user!;
  const source = cx.device!.client + (row.entry ? "/" + row.entry.replace(/[^\w.-]/g, "").slice(0, 40) : "");
  const days = LIMITS.item_expiry_default_days;
  return [
    env.DB.prepare(
      `INSERT INTO items (id, user_id, kind, url, url_key, title, title_from, site, opening, body, asset_id, source, content_unavailable,
         fetch_state, expiry_days, expires_at, hard_expires_at, created_at)
       VALUES (?, ${owner.sql}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      row.id,
      ...owner.binds,
      row.kind,
      row.url,
      row.key,
      row.title,
      row.titleFrom,
      defaultSite(row.url),
      truncate(row.text, OPENING_CHARS),
      row.text || null,
      row.assetId,
      source,
      0,
      row.fetch ? "pending" : "none",
      days,
      t + days * DAY,
      t + LIMITS.item_expiry_max_days * DAY,
      t,
    ),
    env.DB.prepare("INSERT INTO item_tags (item_id, user_id, kind, value, set_by) VALUES (?, ?, 'source', ?, 'core')").bind(row.id, user.id, source),
    countStatement(env, user, "saved", source, t),
  ];
}

async function save(cx: Cx, answer: Answer): Promise<Result> {
  const env = cx.env;
  const user = cx.user!;
  const b = cx.body as SaveBody;
  const t = now();
  // A field sent with a kind it does not go with: nothing is written (r7.7). Neither sentence carries the value.
  if (b.clip_key !== undefined && b.kind !== "link") {
    throw err("bad_request", "clip_key 只能和 kind: link 一起发。", "`clip_key` goes only with `kind: link`.");
  }
  if (b.attachment_ids !== undefined && b.kind !== "link" && b.kind !== "text") {
    throw err("bad_request", "attachment_ids 只能和 kind: link 或 text 一起发。", "`attachment_ids` goes only with `kind: link` or `kind: text`.");
  }
  // What can be told from the request alone is answered first, whether or not the link or the text is a duplicate
  // (spec#44). The contract's schema says the same two things and is checked before this runs.
  const pictures = b.attachment_ids ?? [];
  if (new Set(pictures).size !== pictures.length) throw err("bad_request", "attachment_ids 里同一个 id 写了两遍。", "`attachment_ids` names the same id twice.");
  if (pictures.length > LIMITS.item_attachments_max) throw err("bad_request", `attachment_ids 最多 ${LIMITS.item_attachments_max} 个。`, `\`attachment_ids\` takes at most ${LIMITS.item_attachments_max} ids.`);
  if (b.url !== undefined && !/^https?:\/\//i.test(b.url)) {
    throw because("bad_address", err("bad_request", "网址必须以 http:// 或 https:// 开头。", "The address must start with http:// or https://."));
  }
  // The same thing saved again: nothing is added, the pictures of the request neither. What the answer says besides:
  // whether the copied text is wanted, and, for a press that repeats the device's last one and has nothing new to
  // save, that a picture of the screen may be added to the item (`attach_to`). A text's fingerprint is remembered
  // with the item that holds its words, here too.
  const duplicate = async (itemId: string): Promise<Result> => {
    const clip = b.clip_key === undefined ? undefined : (await clipSeen(env, user.id, b.clip_key)) ? "already" : "wanted";
    const result = ok(saveResult(cx, "duplicate", itemId, "duplicate", { clip, attachTo: clip !== "wanted" && namedLast(cx, itemId, t) ? itemId : undefined }));
    if (b.kind === "text") await env.DB.batch([await rememberClip(env, user.id, b.text ?? "", itemId, t), answer(result)]);
    return result;
  };
  const living = (column: "url_key" | "clip_text_key", value: string) =>
    env.DB.prepare(`SELECT id FROM items WHERE user_id = ? AND ${column} = ? AND archived_at IS NULL`).bind(user.id, value).first<{ id: string }>();
  let key: string | null = null;
  if (b.kind === "link") {
    if (!b.url) throw err("bad_request", "存入链接需要 url。", "Saving a link needs `url`.");
    try {
      key = urlKey(b.url);
    } catch {
      throw refused("address");
    }
    const existing = await living("url_key", key);
    if (existing) return duplicate(existing.id);
  }
  let text = (b.text ?? "").trim();
  if (b.kind === "text" && !text) throw err("bad_request", "存入文字需要 text。", "Saving text needs `text`.");
  if (b.kind === "text") {
    // The same text saved again while the first one still exists is swallowed, like a repeated link (rule B3). So is
    // a text whose words a living item carries as the text that was copied when it was saved (r7.7).
    key = await wordsKey(text);
    const existing = (await living("url_key", key)) ?? (await living("clip_text_key", key));
    if (existing) return duplicate(existing.id);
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
  // Pictures saved with a link or a text (r7.7). They are looked at only here, when a new item is to be stored: a
  // duplicate above has looked at none of them. One by one in the order of the request, each for what is wrong with
  // the file itself; the first at fault refuses the whole save and those after it are not looked at. Only when none
  // is at fault is the room asked about, once for all of them. Nothing has been written yet: the link or the text is
  // not saved either.
  const files: AssetRow[] = [];
  for (const id of pictures) files.push(await pictureFile(env, user.id, id, "saved"));
  if (files.length > 0 && !(await fits(env, user.id, files))) throw noRoom("image");

  const id = newId("itm");
  // A browser sends the page's title, and Xiaohongshu's ends in its own name: not part of what the note is called.
  const clientTitle = withoutSiteTag(cleanTitle(b.title), b.url);
  const site = defaultSite(b.url);
  const title = clientTitle || firstSentence(text) || (b.kind === "link" ? (site ?? "") : "");
  const fetchNeeded = b.kind === "link" && (!text || !clientTitle);
  // A link saved with the fingerprint of a copied text: the text itself comes after this answer when the core has
  // not seen it (`wanted`), with POST /v1/items/{id}/attachments.
  const clip = b.clip_key === undefined ? undefined : (await clipSeen(env, user.id, b.clip_key)) ? "already" : "wanted";
  // `image_stored` is there for an image and for a file, and is true: an item is only saved with its bytes.
  const saved = ok(saveResult(cx, "saved", id, "saved", { imageStored, clip }), 201);
  // The file's row was read above, and since then the file may have been removed (the last item that held it was
  // deleted, or the hourly job took a file nothing referred to). The item must not be written with a file that is
  // gone, and neither must its tag, its count, the key's answer or the reference. So an item that comes with a file
  // takes its owner from the file's row as it is when this batch runs: with no stored row the value is NULL,
  // `items.user_id` refuses it, and the batch as a whole writes nothing. A removal looks at `refs` in its own batch
  // (deleteIfUnreferenced), so either this batch sees the row and takes the reference, or it sees no row and fails.
  const owner = imageStored
    ? { sql: "(SELECT user_id FROM assets WHERE id = ? AND user_id = ? AND status = 'stored')", binds: [asset!.id, user.id] }
    : { sql: "?", binds: [user.id] };
  const statements = [
    ...itemStatements(
      cx,
      { id, kind: b.kind, url: b.url ?? null, key, title, titleFrom: clientTitle ? "client" : "derived", text, assetId: imageStored ? asset!.id : null, entry: b.entry, fetch: fetchNeeded },
      t,
      owner,
    ),
    // The key's answer goes in with the item: a retry under the same key finds both or neither (core#39).
    answer(saved),
  ];
  if (imageStored) statements.push(refStatement(env, user.id, asset!.id, 1));
  // The pictures go in after the item, in the order of the request: that order is the order they are listed in.
  for (const picture of pictures) statements.push(...pictureStatements(env, user.id, id, picture, t, true));
  if (b.kind === "text") statements.push(await rememberClip(env, user.id, b.text ?? "", id, t));
  try {
    await env.DB.batch(statements);
  } catch (e) {
    // Two saves of the same address at the same moment: the second one is the duplicate.
    if (key && String(e).includes("UNIQUE")) {
      const existing = await living("url_key", key);
      if (existing) return duplicate(existing.id);
    }
    // The file went between the read and this batch: nothing was written, and the answer is the one a save gets
    // when the file is already gone as it starts. The key is given back by idempotent(), so the client can save
    // again under it once the file is uploaded again.
    if ((imageStored && String(e).includes(NO_OWNER)) || String(e).includes(NO_PICTURE_FILE)) throw refused("gone");
    throw e;
  }
  if (fetchNeeded) {
    // The answer does not wait for the page, and the page is not asked for until the hold is over: an item deleted
    // before that never had its address sent anywhere (core#141). Cron picks the item up if this never finishes.
    const job = fetchAfterHold(env, { id, user_id: user.id, url: b.url!, title, title_from: clientTitle ? "client" : "derived", body: text || null }, t).catch(() => {});
    if (cx.exec) cx.exec.waitUntil(job);
  }
  return saved;
}

/**
 * The save, and what became of it on the device's row (`last_save`, core#102). Written when the save itself ran and
 * ended in saved, duplicate or a 400: a repeat under a key that has its answer runs nothing and writes nothing (the
 * time stays the first answer's), and neither does a 429, a 409 (the key is still at work) or a failure of the core.
 * The kind written is always the kind of the request, also when what failed is one of its pictures: what was
 * refused is this save.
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

// ---------------------------------------------------------------- a picture or the copied text, for the item just saved

/**
 * The one gate of POST /v1/items/{id}/attachments: the item is the one the last final answer to this device named,
 * that answer is inside the window, the item is still living, and it is of a kind that takes what was sent (a
 * picture: a link or a text; the copied text: a link). Anything else is one 403 with one sentence, which does not
 * tell whether the item exists. Whether the answer carried `attach_to` is not asked.
 */
async function attachable(cx: Cx, picture: boolean, t: number): Promise<ItemRow> {
  const item = namedLast(cx, cx.path.id, t) ? await liveItem(cx.env, cx.user!.id, cx.path.id) : null;
  if (!item || !(item.kind === "link" || (picture && item.kind === "text"))) throw err("forbidden");
  return item;
}

async function addPicture(cx: Cx, item: ItemRow, assetId: string, answer: Answer, t: number): Promise<Result> {
  const env = cx.env;
  const user = cx.user!;
  const result = (status: "added" | "already" | "full", ids: string[]) => ({ item_id: item.id, status, asset_id: assetId, attachment_ids: ids });
  const had = await picturesOf(env, user.id, item.id);
  // A picture the item has is `already`, also when the item has all it can take: `already` comes before `full`.
  if (had.includes(assetId)) return ok(result("already", had));
  // The file itself first (not there, bytes not arrived, not an image), the room last (spec#44).
  const file = await pictureFile(env, user.id, assetId, "added");
  // Not an error: nothing is added and nothing is written on the device's row. The same file can be saved as an
  // item of its own as it is. It comes before the room: nothing would be added here, so no room is not the reason.
  if (had.length >= LIMITS.item_attachments_max) return ok(result("full", had));
  if (!(await fits(env, user.id, [file]))) throw noRoom("image");
  const added = ok(result("added", [...had, assetId]), 201);
  try {
    await env.DB.batch([...pictureStatements(env, user.id, item.id, assetId, t), answer(added)]);
  } catch (e) {
    // The same picture sent twice at the same moment: the second one finds it there.
    if (String(e).includes("UNIQUE")) return ok(result("already", await picturesOf(env, user.id, item.id)));
    if (String(e).includes(NO_PICTURE_FILE)) throw refused("gone");
    if (String(e).includes(NO_PICTURE_ITEM)) {
      // The statement found no item to write to. Either others filled it between the read above and this batch
      // (read again: `already` before `full`, as above), or it went: what the gate says for an item not living.
      const has = await picturesOf(env, user.id, item.id);
      if (has.includes(assetId)) return ok(result("already", has));
      if (has.length >= LIMITS.item_attachments_max) return ok(result("full", has));
      throw err("forbidden");
    }
    throw e;
  }
  await noteLastSave(cx, { result: "attached", kind: "image", itemId: item.id });
  return added;
}

/**
 * The copied text whose fingerprint a save answered `wanted`. It is the second half of that save: whatever becomes of
 * it, the device's `last_save` stays what the save wrote. The fingerprint is computed again here, over the string as
 * it was received, and remembered with the item that holds the words.
 */
async function addClip(cx: Cx, item: ItemRow, clipText: string, answer: Answer, t: number): Promise<Result> {
  const env = cx.env;
  const user = cx.user!;
  if (!clipText.trim()) throw err("bad_request", "补上的文字是空的。", "The text to add is empty.");
  if (charLen(clipText) > LIMITS.clip_text_max_chars) {
    throw err("bad_request", `补上的文字最多 ${LIMITS.clip_text_max_chars} 个字。`, `The text to add must be at most ${LIMITS.clip_text_max_chars} characters.`);
  }
  const key = await wordsKey(clipText);
  const holder = async () =>
    (await env.DB.prepare("SELECT id FROM items WHERE user_id = ? AND url_key = ? AND archived_at IS NULL").bind(user.id, key).first<{ id: string }>()) ??
    (await env.DB.prepare("SELECT id FROM items WHERE user_id = ? AND clip_text_key = ? AND archived_at IS NULL").bind(user.id, key).first<{ id: string }>());
  // A living item holds these words already, as its text or as its copied text: nothing is stored.
  const already = async (holderId: string): Promise<Result> => {
    const result = ok({ item_id: item.id, status: "already" });
    await env.DB.batch([await rememberClip(env, user.id, clipText, holderId, t), answer(result)]);
    return result;
  };
  const held = await holder();
  if (held) return already(held.id);
  if (item.clip_text == null && t - item.created_at < LIMITS.attach_window_minutes * MINUTE) {
    // Into the item just saved. The fingerprint's row takes its item from the item's row as it is once the text is
    // in: an item that got another text, or went, a moment before gives NULL, the column refuses it, and the batch
    // as a whole writes nothing, the key's answer neither.
    const added = ok({ item_id: item.id, status: "added" }, 201);
    try {
      await env.DB.batch([
        env.DB.prepare("UPDATE items SET clip_text = ?, clip_text_key = ? WHERE id = ? AND user_id = ? AND archived_at IS NULL AND clip_text IS NULL").bind(clipText, key, item.id, user.id),
        env.DB.prepare(
          `INSERT INTO clip_keys (user_id, clip_key, item_id, created_at)
           VALUES (?, ?, (SELECT id FROM items WHERE id = ? AND user_id = ? AND archived_at IS NULL AND clip_text_key = ?), ?)
           ON CONFLICT (user_id, clip_key) DO UPDATE SET item_id = excluded.item_id, created_at = excluded.created_at`,
        ).bind(user.id, await sha256Hex(clipText), item.id, user.id, key, t),
        answer(added),
      ]);
    } catch (e) {
      if (!String(e).includes(NO_CLIP_ITEM)) throw e;
      // The same text sent twice at once (the other request put it in), or the item went: what the gate says then.
      const other = await holder();
      if (other) return already(other.id);
      throw err("forbidden");
    }
    return added;
  }
  // The item is older than the window, or has a copied text of its own: the words become a text item, saved as
  // POST /v1/items saves a text.
  const text = clipText.trim();
  const id = newId("itm");
  const added = ok({ item_id: item.id, status: "added", clip_item_id: id }, 201);
  try {
    await env.DB.batch([
      ...itemStatements(cx, { id, kind: "text", url: null, key, title: firstSentence(text), titleFrom: "derived", text, assetId: null, fetch: false }, t),
      await rememberClip(env, user.id, clipText, id, t),
      answer(added),
    ]);
  } catch (e) {
    if (String(e).includes("UNIQUE")) {
      const other = await holder();
      if (other) return already(other.id);
    }
    throw e;
  }
  return added;
}

/**
 * `POST /v1/items/{id}/attachments`: one picture, or the copied text, for the item this device has just saved. The
 * body holds exactly one of the two (the contract's schema; both or neither is a 400 answered before this runs, so
 * before the gate, which has to know whether a picture or a text was sent; it reads the body alone, tells nothing
 * about the item and writes nothing). The gate is judged first, inside the key: a repeat under a key that has its answer gets that answer
 * whatever the gate says by then, and a 400 or a 403 is not kept under the key.
 *
 * On the device's row (`last_save`): a picture that went in is `attached`; a picture refused with a 400 after the
 * gate is `refused` and still names the item, so the device can add to it again; `already`, `full`, a 403 and
 * everything about the copied text write nothing.
 */
export const addItemAttachment: Handler = async (cx) => {
  await rateLimit(cx.env, `save:${cx.device!.id}`, num(cx.env.SAVE_RATE_PER_MINUTE, 120), MINUTE);
  const b = cx.body as { asset_id?: string; clip_text?: string };
  const picture = b.asset_id !== undefined;
  let passed: string | null = null;
  try {
    return await idempotent(cx.env, cx.user!.id, "addItemAttachment", cx.idemKey, async (answer) => {
      const t = now();
      const item = await attachable(cx, picture, t);
      passed = item.id;
      return picture ? addPicture(cx, item, b.asset_id!, answer, t) : addClip(cx, item, b.clip_text ?? "", answer, t);
    });
  } catch (e) {
    const reason = picture && passed ? reasonOf(e) : null;
    if (reason) await noteLastSave(cx, { result: "refused", kind: "image", reason, itemId: passed! });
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
    cx.env.DB.prepare(`SELECT ${ITEM_SELECT}, i.body, i.recognized_text, i.clip_text, i.auto_lookup ${ITEM_FROM} WHERE i.user_id = ? AND i.id = ? AND i.archived_at IS NULL`).bind(cx.user!.id, id),
    cx.env.DB.prepare("SELECT kind, value, set_by FROM item_tags WHERE user_id = ? AND item_id = ? ORDER BY kind").bind(cx.user!.id, id),
  ]);
  const item = row.results[0] as (ItemJoined & { body: string | null; recognized_text: string | null; clip_text: string | null; auto_lookup: string | null }) | undefined;
  if (!item) throw err("not_found");
  // What an automatic lookup found about the post (core#142): not the item's content, given apart from `body` and
  // `recognized_text`, and not named at all when there is nothing.
  const lookup = lookupView(item.auto_lookup);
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
    // The text that was copied when the link was saved: not the page's words, shown apart from the body.
    clip_text: item.clip_text ?? null,
    ...(lookup ? { auto_lookup: lookup } : {}),
    // A kept item has no end date, so its expiry tag does not apply and is not listed (QA #7).
    tags: (tags.results as { kind: string; value: string; set_by: string }[])
      .filter((t) => !(item.pinned && t.kind === "expiry"))
      .map((t) => `${t.kind}:${t.kind === "assistant" ? (n.get(t.value) ?? t.value) : t.value}`),
    expiry_days: item.pinned ? null : item.expiry_days,
    expires_at: iso(endsAt(item)),
    // Whether the conversation about an item is on (handlers/thread.ts): the questions a day are not 0. Whether a
    // question can be asked about this very item now is `unavailable` of its conversation.
    can_chat: (await questionsADay(cx.env)) > 0,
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
           analysis_outage_attempts = CASE WHEN dispatch_to IS NOT ?1 THEN 0 ELSE analysis_outage_attempts END,
           analysis_retry_at = CASE WHEN dispatch_to IS NOT ?1 THEN NULL ELSE analysis_retry_at END,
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
    // The conversation about the item is part of it. An answer still awaited finds no turn, and no item, to be stored with.
    env.DB.prepare(`DELETE FROM item_thread_turns WHERE user_id = ? AND item_id = ?${active()}`).bind(userId, itemId),
    env.DB.prepare(`DELETE FROM submissions WHERE user_id = ? AND ref = ? AND kind <> 'digest'${active()}`).bind(userId, itemId),
    env.DB.prepare(`UPDATE assets SET refs = MAX(0, refs - 1) WHERE user_id = ? AND id = (SELECT asset_id FROM items WHERE user_id = ? AND id = ?)${active()}`).bind(
      userId,
      userId,
      itemId,
    ),
    // The item's pictures (r7.7): each row is one reference to its file, and the rows are there only while the item
    // is (this batch removes both), so the references come off exactly when this batch is the one that removes them.
    env.DB.prepare(`UPDATE assets SET refs = MAX(0, refs - 1) WHERE user_id = ?1 AND id IN (SELECT asset_id FROM item_attachments WHERE user_id = ?1 AND item_id = ?2)${active()}`).bind(userId, itemId),
    env.DB.prepare(`DELETE FROM item_attachments WHERE user_id = ? AND item_id = ?${active()}`).bind(userId, itemId),
    // The fingerprints remembered with the item: a copied text is "seen" only while its item is.
    env.DB.prepare(`DELETE FROM clip_keys WHERE user_id = ? AND item_id = ?${active()}`).bind(userId, itemId),
    env.DB.prepare(`DELETE FROM items WHERE user_id = ? AND id = ?${active()}`).bind(userId, itemId),
  ];
}

/** Deleting takes effect at once and cannot be undone. */
export const deleteItem: Handler = async (cx) => {
  const item = await liveItem(cx.env, cx.user!.id, cx.path.id);
  if (!item) throw err("not_found");
  if ((cx.env.DELETE_COPIES_ON_USER_DELETE ?? "true") !== "false") {
    const files = await filesOfItem(cx.env, item);
    await cx.env.DB.batch(purgeItemStatements(cx.env, cx.user!.id, item.id));
    try {
      for (const file of files) await deleteIfUnreferenced(cx.env, cx.user!.id, file);
      // The row is gone, so the minute job could never find the job again: the runner is told now.
      if (item.fetch_job) {
        const cancel = cancelJob(cx.env, item.fetch_job);
        if (cx.exec) cx.exec.waitUntil(cancel);
        else await cancel;
      }
    } finally {
      // The row is deleted and overwritten, but the pages it was first written to are still in the database's log.
      // Last, and whatever became of the files: this only asks, and the answer is not kept waiting (core#141).
      cx.env.EMPTY_LOG?.();
    }
  } else {
    // The copy is kept out of sight and cleaned up later by archive_retention_days.
    await cx.env.DB.batch([
      keepHandledLines(cx.env, "i.id = ?1 AND i.user_id = ?2", item.id, cx.user!.id),
      cx.env.DB.prepare("UPDATE items SET archived_at = ?, queue_holds = 0, claim_id = NULL, claim_expires_at = NULL WHERE id = ? AND user_id = ?").bind(now(), item.id, cx.user!.id),
      cx.env.DB.prepare("DELETE FROM deep_read_queue WHERE user_id = ? AND item_id = ?").bind(cx.user!.id, item.id),
      cx.env.DB.prepare("DELETE FROM deep_dive_requests WHERE user_id = ? AND item_id = ?").bind(cx.user!.id, item.id),
      cx.env.DB.prepare("DELETE FROM item_thread_turns WHERE user_id = ? AND item_id = ?").bind(cx.user!.id, item.id),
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
