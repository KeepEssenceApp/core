// The pictures of an item (`item_attachments`): those a client sends (saved with the item, or added by a second
// press), and the cover picture the reading service gives for a post of a source in the list (core#167). Both are
// kept in the one place, each row one reference to its file; `source` says which of the two a row is.
//
// A picture that arrives after the item was saved is content the analysis has not seen: the item is analysed again
// with it, and an analysis that was under way when it came is not taken as the item's (`arrivedStatements`).
import { now } from "../clock";
import { CONTRACT } from "../generated/contract";
import { LIMITS, type Env } from "../env";
import { newId, sha256Hex } from "../util";
import { errorCode, hasRoom, headerMatches, r2Key, refStatement, storageOf, type AssetRow } from "./assets";

/** The four types a picture of an item may have: the image types among those a file may have at all. */
export const PICTURE_TYPES: readonly string[] = (CONTRACT.enums.AssetType as readonly string[]).filter((type) => type.startsWith("image/"));

/** `item_attachments.source` of the cover the reading service gave. A client's picture has none (NULL). */
export const COVER = "cover";

/**
 * Statements: one picture of an item, and its reference to the file. The row takes its owner from the file's row and
 * its item from the item's row as they are when the batch runs: a file that is gone, or an item that is no longer
 * living or already has all the pictures it can take, gives NULL, the column refuses it, and the batch as a whole
 * writes nothing (as for an item's own file). A cover is written only for an item that has none yet: two reads of
 * the same post leave one.
 */
export function pictureStatements(env: Env, userId: string, itemId: string, assetId: string, t: number, how: { itemIsNew?: boolean; cover?: boolean } = {}): D1PreparedStatement[] {
  // An item saved before takes the picture only while it has fewer than it can take. That is counted here, in the
  // statement that writes, not read beforehand: two requests at the same moment each see the other's row or do not
  // write. An item being saved now has its pictures counted in the request.
  const item = how.itemIsNew
    ? "?"
    : `(SELECT id FROM items WHERE id = ? AND user_id = ? AND archived_at IS NULL
          AND (SELECT COUNT(*) FROM item_attachments WHERE item_id = items.id) < ${LIMITS.item_attachments_max}${
            how.cover ? ` AND NOT EXISTS (SELECT 1 FROM item_attachments c WHERE c.item_id = items.id AND c.source = '${COVER}')` : ""
          })`;
  return [
    env.DB.prepare(
      `INSERT INTO item_attachments (item_id, user_id, asset_id, created_at, source)
       VALUES (${item}, (SELECT user_id FROM assets WHERE id = ? AND user_id = ? AND status = 'stored'), ?, ?, ?)`,
    ).bind(...(how.itemIsNew ? [itemId] : [itemId, userId]), assetId, userId, assetId, t, how.cover ? COVER : null),
    refStatement(env, userId, assetId, 1),
  ];
}

/**
 * Statements for the batch that adds a picture to an item saved before: what else changes with the picture.
 *
 * The item has content now. One that was "content could not be fetched" because nothing of it was had (it then
 * has a reason, services/sources.ts) no longer is, and its reason goes.
 *
 * The item is analysed again, with the picture. An analysis that was handed in is given up as the item's last
 * word: its hand-in is forgotten, the item waits for an analysis as one that never had any (its failures are
 * counted from nothing), and a claim that holds it for analysis lets it go. The analysis already written stays
 * where it is and is shown until the new one takes its place; nothing of the item is removed. An item that was
 * not sorted yet is left as it is: its first analysis will see the picture. So is one that is still "content could
 * not be fetched" with the picture (its source is not in the list): the built-in assistant hands such an item in
 * without looking at anything, and would say the same again.
 *
 * An analysis that is under way at this moment may have read the item before the picture was there. The claim
 * that holds the item for it no longer names the item (its `refs`), so what it hands in for the item is refused
 * as not part of the claim, or, when its hand-in is being written at this very moment, written without making
 * the item analysed (`submitResults` asks the claim again as it writes). Which of the two came first is settled
 * by the order the two batches run in, not by anybody's clock.
 *
 * The four run in this order, after the picture's own row in the same batch: each sees what those before it wrote.
 */
export function arrivedStatements(env: Env, userId: string, itemId: string): D1PreparedStatement[] {
  return [
    env.DB.prepare("UPDATE items SET content_unavailable = 0, unavailable_reason = NULL WHERE id = ? AND user_id = ? AND archived_at IS NULL AND unavailable_reason IS NOT NULL").bind(itemId, userId),
    env.DB.prepare(
      `UPDATE claims SET refs = (SELECT json_group_array(j.value) FROM json_each(claims.refs) j WHERE j.value <> ?2)
       WHERE user_id = ?1 AND kind = 'analysis'
         AND id = (SELECT claim_id FROM items WHERE id = ?2 AND user_id = ?1 AND archived_at IS NULL AND triaged_at IS NOT NULL AND analysed_at IS NULL AND content_unavailable = 0)`,
    ).bind(userId, itemId),
    env.DB.prepare(
      `DELETE FROM submissions WHERE user_id = ?1 AND kind = 'analysis' AND ref = ?2
         AND EXISTS (SELECT 1 FROM items WHERE id = ?2 AND user_id = ?1 AND archived_at IS NULL AND triaged_at IS NOT NULL AND content_unavailable = 0)`,
    ).bind(userId, itemId),
    env.DB.prepare(
      `UPDATE items SET analysed_at = NULL, analysis_attempts = 0, analysis_outage_attempts = 0, analysis_retry_at = NULL, claim_id = NULL, claim_expires_at = NULL
       WHERE id = ? AND user_id = ? AND archived_at IS NULL AND triaged_at IS NOT NULL AND content_unavailable = 0`,
    ).bind(itemId, userId),
  ];
}

/** The pictures of an item that are stored, in their order, each with whether it is the reading service's cover. */
export async function itemPictures(env: Env, userId: string, itemId: string): Promise<{ asset_id: string; content_type: string; cover: boolean }[]> {
  const rows = await env.DB.prepare(
    `SELECT p.asset_id, f.content_type, p.source FROM item_attachments p JOIN assets f ON f.id = p.asset_id AND f.user_id = p.user_id AND f.status = 'stored'
     WHERE p.user_id = ? AND p.item_id = ? ORDER BY p.seq`,
  )
    .bind(userId, itemId)
    .all<{ asset_id: string; content_type: string; source: string | null }>();
  return rows.results.map((r) => ({ asset_id: r.asset_id, content_type: r.content_type, cover: r.source === COVER }));
}

// ---------------------------------------------------------------- the cover the reading service gives

/** A cover picture as the core took it from the reading service's answer: the bytes, and what they are. */
export interface Cover {
  type: string;
  bytes: Uint8Array;
}

/**
 * The cover in the reading service's answer for a post (`cover`, beside `data`), or null when there is no picture
 * to keep. Only `state: "ok"` is a picture; every other state, one this core does not know, and no `cover` at all
 * are no picture. The picture is held to what the core holds any picture a client sends to: one of the four image
 * types, bytes that begin as that type does (the core looks itself, whatever the service says), and no more than a
 * file may weigh (`asset_max_bytes`; the service sends up to 4 MiB, so a cover between the two is not kept). A
 * length that is not the one the service names is a picture that did not arrive whole. The address of the cover is
 * never in the answer, and nothing here asks for one.
 */
export function parseCover(raw: unknown): Cover | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as { state?: unknown; type?: unknown; bytes?: unknown; base64?: unknown };
  if (c.state !== "ok" || typeof c.type !== "string" || typeof c.base64 !== "string" || !PICTURE_TYPES.includes(c.type)) return null;
  // Four characters of base64 are three bytes: a text longer than this cannot be a file the core takes.
  if (c.base64.length === 0 || c.base64.length > Math.ceil(LIMITS.asset_max_bytes / 3) * 4) return null;
  let bytes: Uint8Array;
  try {
    const binary = atob(c.base64);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  } catch {
    return null;
  }
  if (bytes.byteLength === 0 || bytes.byteLength > LIMITS.asset_max_bytes) return null;
  if (typeof c.bytes === "number" && c.bytes !== bytes.byteLength) return null;
  if (!headerMatches(bytes, c.type)) return null;
  return { type: c.type, bytes };
}

/**
 * The file of a cover, stored as the account's own: the row of the same bytes when the account has them stored
 * already, else a new one. Null when it is not kept: there is no room for it within the quota, or the same bytes
 * are being uploaded by a client at this moment (that upload is the client's to finish). The bytes go in first and
 * the row after, as an upload does; a file left without a picture is taken by the hourly job like any file nothing
 * refers to.
 */
async function coverFile(env: Env, userId: string, cover: Cover): Promise<AssetRow | null> {
  const sha256 = await sha256Hex(cover.bytes);
  const read = () => env.DB.prepare("SELECT * FROM assets WHERE user_id = ? AND sha256 = ?").bind(userId, sha256).first<AssetRow>();
  const had = await read();
  if (had) return had.status === "stored" && hasRoom(await storageOf(env, userId, [had.id])) ? had : null;
  if ((await storageOf(env, userId)).used + cover.bytes.byteLength > LIMITS.storage_quota_bytes) return null;
  const key = r2Key(userId, sha256);
  const fixed = new FixedLengthStream(cover.bytes.byteLength);
  const writer = fixed.writable.getWriter();
  const pump = writer.write(cover.bytes).then(() => writer.close());
  pump.catch(() => {});
  await Promise.all([env.FILES.put(key, fixed.readable, { httpMetadata: { contentType: cover.type } }), pump]);
  // The row is written only when the account still has none for these bytes, and the bytes are counted only when
  // this statement wrote the row: a row that another request made in between is that request's.
  const id = newId("fil");
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO assets (id, user_id, sha256, r2_key, bytes, content_type, refs, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, 'stored', ?)
       ON CONFLICT (user_id, sha256) DO NOTHING`,
    ).bind(id, userId, sha256, key, cover.bytes.byteLength, cover.type, now()),
    env.DB.prepare("UPDATE users SET storage_bytes = storage_bytes + ? WHERE id = ? AND EXISTS (SELECT 1 FROM assets WHERE id = ? AND user_id = ?)").bind(cover.bytes.byteLength, userId, id, userId),
  ]);
  const row = await read();
  return row && row.status === "stored" ? row : null;
}

/**
 * Keeps the cover the reading service gave with the item, where the pictures the phone adds are: a file of the
 * account's, and a row of `item_attachments` that says it is the cover. Returns whether the item got it.
 *
 * Never throws: a cover that cannot be kept is no cover, and the item goes on as one without. It is not kept for
 * an item that is no longer living, that has a cover, or that has all the pictures it can take; nor when the
 * account has no room for it. What is logged names the item and the error's code, never an address or a file.
 */
export async function keepCover(env: Env, item: { id: string; user_id: string }, cover: Cover): Promise<boolean> {
  try {
    const takes = await env.DB.prepare(
      `SELECT 1 AS yes FROM items WHERE id = ?1 AND user_id = ?2 AND archived_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM item_attachments c WHERE c.item_id = ?1 AND c.source = '${COVER}')`,
    )
      .bind(item.id, item.user_id)
      .first<{ yes: number }>();
    if (!takes) return false;
    const file = await coverFile(env, item.user_id, cover);
    if (!file) {
      console.warn(`cover of ${item.id} not kept: no room for it, or the same file is being uploaded`);
      return false;
    }
    await env.DB.batch([...pictureStatements(env, item.user_id, item.id, file.id, now(), { cover: true }), ...arrivedStatements(env, item.user_id, item.id)]);
    return true;
  } catch (e) {
    // The item went, got a cover or its last free place a moment before (the picture's row is refused, and the
    // batch writes nothing), the account already has this file on the item, or the file store failed.
    console.warn(`cover of ${item.id} not kept: ${errorCode(e)}`);
    return false;
  }
}
