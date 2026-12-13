// Files in R2. Upload and download addresses point at the core itself and are signed with
// SIGNING_KEY (HMAC-SHA-256); an upload address is locked to its byte count and type. There are two download
// addresses: the account's own (it names the account) and a file's (it does not: for the model and assistants).
import { HOUR, MINUTE, now } from "../clock";
import { LIMITS, signingKey, type Env } from "../env";
import { hmacHex, safeEqual, truncate } from "../util";

export const UPLOAD_MINUTES = 10;
export const DOWNLOAD_MINUTES = 5;

export interface AssetRow {
  id: string;
  user_id: string;
  sha256: string;
  r2_key: string;
  bytes: number;
  content_type: string;
  refs: number;
  status: "pending" | "stored" | "over_quota";
  created_at: number;
}

export function r2Key(userId: string, sha256: string): string {
  return `u/${userId}/${sha256}`;
}

function uploadMessage(a: Pick<AssetRow, "id" | "user_id" | "bytes" | "content_type">, exp: number): string {
  return `up|${a.user_id}|${a.id}|${a.bytes}|${a.content_type}|${exp}`;
}

export async function signedUploadUrl(env: Env, origin: string, asset: AssetRow): Promise<{ url: string; expires: number }> {
  const expires = now() + UPLOAD_MINUTES * MINUTE;
  const sig = await hmacHex(signingKey(env), uploadMessage(asset, expires));
  return { url: `${origin}/v1/uploads/${asset.id}?u=${asset.user_id}&exp=${expires}&sig=${sig}`, expires };
}

export async function verifyUpload(env: Env, asset: AssetRow, exp: string | null, sig: string | null): Promise<boolean> {
  const e = Number(exp);
  if (!sig || !Number.isFinite(e) || e <= now()) return false;
  return safeEqual(sig, await hmacHex(signingKey(env), uploadMessage(asset, e)));
}

/**
 * The download address the account's own client gets (GET /v1/assets/{id}): it names the account (`u`), and the
 * signature is over the account, the file and the time. Only ever handed to a client signed in to that account:
 * never to the model or to an assistant (signedFileUrl is for those).
 */
export async function signedDownloadUrl(env: Env, origin: string, userId: string, assetId: string): Promise<string> {
  const expires = now() + DOWNLOAD_MINUTES * MINUTE;
  const sig = await hmacHex(signingKey(env), `dl|${userId}|${assetId}|${expires}`);
  return `${origin}/v1/downloads/${assetId}?u=${userId}&exp=${expires}&sig=${sig}`;
}

export async function verifyDownload(env: Env, userId: string, assetId: string, exp: string | null, sig: string | null): Promise<boolean> {
  const e = Number(exp);
  if (!sig || !Number.isFinite(e) || e <= now()) return false;
  return safeEqual(sig, await hmacHex(signingKey(env), `dl|${userId}|${assetId}|${e}`));
}

/**
 * What a file address is signed over: the file and the time it ends, and nothing of the account. It starts with a
 * word of its own, so it is never the message of the account's address (`dl|…`) or of an upload (`up|…`): a
 * signature made for one kind of address does not pass for another.
 */
function fileMessage(assetId: string, exp: number): string {
  return `dlf|${assetId}|${exp}`;
}

/**
 * The download address of one file for someone outside the account's own clients (core#146): the model that is
 * shown an image or a PDF, and an assistant that asks for an item's context. Nothing in it names the account: the
 * file's id, when it ends, and a signature over those two. It is good for that one file and for the same five
 * minutes as the account's own address; a file's id belongs to one account for good, so it cannot reach a file of
 * anyone else.
 */
export async function signedFileUrl(env: Env, origin: string, assetId: string): Promise<string> {
  const expires = now() + DOWNLOAD_MINUTES * MINUTE;
  const sig = await hmacHex(signingKey(env), fileMessage(assetId, expires));
  return `${origin}/v1/downloads/${assetId}?exp=${expires}&sig=${sig}`;
}

export async function verifyFileDownload(env: Env, assetId: string, exp: string | null, sig: string | null): Promise<boolean> {
  const e = Number(exp);
  if (!sig || !Number.isFinite(e) || e <= now()) return false;
  return safeEqual(sig, await hmacHex(signingKey(env), fileMessage(assetId, e)));
}

/** File types the core reads itself: their text becomes the item's body. */
export function isTextType(type: string | null | undefined): boolean {
  return type === "text/plain" || type === "text/markdown";
}

/** Bytes of a text file as text: UTF-8, a byte-order mark dropped, invalid bytes replaced, never throws. */
export function decodeText(bytes: ArrayBuffer | Uint8Array, maxChars: number): string {
  const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(bytes);
  return truncate(text.replace(/\u0000/g, "").replace(/\r\n?/g, "\n").trim(), maxChars);
}

/** The text of a stored text file, at most `maxChars` characters; null when the file is not there. */
export async function assetText(env: Env, asset: Pick<AssetRow, "r2_key">, maxChars: number): Promise<string | null> {
  const object = await env.FILES.get(asset.r2_key);
  return object ? decodeText(await object.arrayBuffer(), maxChars) : null;
}

function startsWith(bytes: Uint8Array, ...sig: number[]): boolean {
  return sig.every((b, i) => bytes[i] === b);
}

/** Does the file header match the declared type? Text types must be text (no NUL bytes, valid UTF-8). */
export function headerMatches(bytes: Uint8Array, type: string): boolean {
  switch (type) {
    case "image/png":
      return startsWith(bytes, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case "image/jpeg":
      return startsWith(bytes, 0xff, 0xd8, 0xff);
    case "image/gif":
      return startsWith(bytes, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61;
    case "image/webp":
      return startsWith(bytes, 0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    case "application/pdf":
      return startsWith(bytes, 0x25, 0x50, 0x44, 0x46, 0x2d);
    case "text/plain":
    case "text/markdown": {
      const head = bytes.subarray(0, 4096);
      if (head.includes(0)) return false;
      try {
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(head.length === bytes.length ? head : head.subarray(0, head.length - 4));
        return true;
      } catch {
        return false;
      }
    }
    default:
      return false;
  }
}

/** Statement: one more reference to a stored asset. */
export function refStatement(env: Env, userId: string, assetId: string, delta: 1 | -1): D1PreparedStatement {
  return env.DB.prepare("UPDATE assets SET refs = MAX(0, refs + ?) WHERE id = ? AND user_id = ?").bind(delta, assetId, userId);
}

/**
 * Does the stored file `a` count towards the quota (core#97)? It does when the user can still see it: an item the
 * user still has refers to it, or a note does, or nothing refers to it yet (uploaded, waiting for its item; a day
 * later the hourly job takes it). A file left with archived items only does not count: the user cannot see those
 * items and cannot delete them, so deleting everything in sight would otherwise leave the storage full. Nothing is
 * removed for it: the row, the object and `users.storage_bytes` (what is on disk) stay as they are until the
 * archived copies go (cleanArchive).
 *
 * `?1` is the user. The two lists are made once per statement, each out of an index that holds the user and the
 * column asked for (`items_live_asset`, `notes_user_assets`, migration 0102), so the item's body and the note's
 * text are not read; `assets` is read by its own (`user_id`, `sha256`). No table is read whole. Notes keep their
 * files as a JSON list; the ones with none are not in the index.
 *
 * The conditions after `user_id = ?1` in the two lists (`archived_at IS NULL AND asset_id IS NOT NULL`, and
 * `asset_ids <> '[]'`) must stay, word for word, the WHERE of those two indexes: SQLite uses a partial index only
 * when the query's condition implies the index's, and it does not see through a rewording. With a condition that no
 * longer matches, the count still comes out right but opens every row of the user again, bodies and all. A test
 * (test/quota-seen.test.ts) holds the plan to both index names and holds these words to the migration's.
 *
 * The third list is the pictures of the items the user still has (r7.7): a picture counts while its item is living,
 * once however many refer to it. The pictures come from `item_attachments_user` alone, and whether the item of each
 * is living from `items_live_id` alone (migration 0104), one look-up for each picture: the item's row is not opened.
 */
const COUNTS = `(a.refs = 0
  OR a.id IN (SELECT asset_id FROM items WHERE user_id = ?1 AND archived_at IS NULL AND asset_id IS NOT NULL)
  OR a.id IN (SELECT j.value FROM notes n, json_each(n.asset_ids) j WHERE n.user_id = ?1 AND n.asset_ids <> '[]')
  OR a.id IN (SELECT p.asset_id FROM item_attachments p CROSS JOIN items li ON li.id = p.item_id AND li.user_id = p.user_id AND li.archived_at IS NULL WHERE p.user_id = ?1))`;

export interface Storage {
  /** Bytes that count towards the quota now. */
  used: number;
  /** Bytes of the files asked about that are stored and do not count now: what using them would add. */
  more: number;
}

/** The statement of storageOf for `files` files asked about: `?1` is the user, the files follow. */
export function storageSql(files: number): string {
  const asked = files ? `a.id IN (${Array.from({ length: files }, (_, i) => `?${i + 2}`).join(",")})` : "0";
  // The inner SELECT is kept as it is written (MATERIALIZED): folded into the outer one, the two lists of COUNTS
  // would be made once for each of the two sums.
  return `WITH f AS MATERIALIZED (SELECT a.bytes AS bytes, ${COUNTS} AS c, ${asked} AS asked FROM assets a WHERE a.user_id = ?1 AND a.status = 'stored')
     SELECT COALESCE(SUM(CASE WHEN c THEN bytes ELSE 0 END), 0) AS used, COALESCE(SUM(CASE WHEN NOT c AND asked THEN bytes ELSE 0 END), 0) AS more FROM f`;
}

/**
 * The bytes that count towards the user's quota, read now, and what the stored files `assetIds` would add to them
 * (those among them that count already add nothing). The quota check and the number shown to the user both come
 * from here, so they cannot disagree. Read each time: the number moves when an item expires, with no request of
 * the user's in between.
 */
export async function storageOf(env: Env, userId: string, assetIds: string[] = []): Promise<Storage> {
  const row = await env.DB.prepare(storageSql(assetIds.length))
    .bind(userId, ...assetIds)
    .first<Storage>();
  return { used: row?.used ?? 0, more: row?.more ?? 0 };
}

/**
 * Is there room for what the files asked about would add? Files that count already add nothing and always have
 * room, also when what counts is over the quota (it can be: nothing is locked between the check and the write).
 */
export function hasRoom(storage: Storage): boolean {
  return storage.more === 0 || storage.used + storage.more <= LIMITS.storage_quota_bytes;
}

/**
 * Removes an asset that nothing refers to any more: its row and its bytes from the quota, then the object.
 *
 * The row goes first, in one batch that looks at `refs` again as it writes; the object goes only when that batch
 * removed the row. So a reference that arrives after the read below keeps both the row and the object, and of two
 * removals of one asset only the one that removed the row takes its bytes off the quota. The other order (object
 * first) cannot be made safe here: the object is not in the database, and D1 has no transaction that stays open
 * across a call to the file store. Stopped between the two steps, this order leaves an object no row names, which
 * costs disk and is written over by the next upload of the same bytes; the other order left a row whose file was gone.
 * Nothing collects such an object afterwards: cleanAssets goes by the rows, and this one has none. When the file
 * store refuses the delete, ObjectNotDeleted is thrown, so the caller can say that an object was left. When the row
 * is gone and the question "is there a new row for the same bytes?" fails, the object is not deleted and
 * SuccessorUnknown is thrown: the caller can say that the row went and the object was kept on purpose.
 */
export async function deleteIfUnreferenced(env: Env, userId: string, assetId: string): Promise<void> {
  const asset = await env.DB.prepare("SELECT * FROM assets WHERE id = ? AND user_id = ?").bind(assetId, userId).first<AssetRow>();
  if (!asset || asset.refs > 0) return;
  // Both statements see the row as it is now, not as it was read: the bytes are those of a stored row that is still
  // unreferenced, and nothing when there is no such row (the DELETE then removes nothing either, or a row that
  // never counted).
  const [, removed] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE users SET storage_bytes = MAX(0, storage_bytes - COALESCE(
         (SELECT bytes FROM assets WHERE id = ? AND user_id = ? AND refs = 0 AND status = 'stored'), 0)) WHERE id = ?`,
    ).bind(assetId, userId, userId),
    env.DB.prepare("DELETE FROM assets WHERE id = ? AND user_id = ? AND refs = 0").bind(assetId, userId),
  ]);
  if (!removed.meta.changes) return;
  // The key is made of the user and the SHA-256, so the same bytes asked for again since the row went have a new
  // row and the same object: it is that row's now.
  // When that cannot be asked, the object is kept: deleting it could take the file of a row made a moment ago, and
  // an object left over costs only disk.
  let successor: unknown;
  try {
    successor = await env.DB.prepare("SELECT id FROM assets WHERE user_id = ? AND sha256 = ?").bind(userId, asset.sha256).first();
  } catch (e) {
    throw new SuccessorUnknown(errorCode(e), e);
  }
  if (successor) return;
  try {
    await env.FILES.delete(asset.r2_key);
  } catch (e) {
    throw new ObjectNotDeleted(errorCode(e), e);
  }
}

/**
 * What can be printed of an error: its code when it has one (`EACCES`, `D1_ERROR`), otherwise the name of its class.
 * Never its message: the file store's names the path, and the path has the account's id in it.
 */
export function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code;
  const name = e instanceof Error ? e.name : "";
  return /^[A-Za-z0-9_]{1,40}$/.test(name) ? name : "unknown";
}

/**
 * The asset's row and its bytes in the quota are gone, and the file store did not delete the object. The message
 * has the error's code only (errorCode); the error itself is in `cause`.
 */
export class ObjectNotDeleted extends Error {
  constructor(
    readonly code: string,
    cause: unknown,
  ) {
    super(`stored object not deleted: ${code}`, { cause });
    this.name = "ObjectNotDeleted";
  }
}

/**
 * The asset's row and its bytes in the quota are gone, and whether the same bytes have a new row since could not be
 * read, so the object was left where it is. The message has the error's code only (errorCode); the error itself is
 * in `cause`.
 */
export class SuccessorUnknown extends Error {
  constructor(
    readonly code: string,
    cause: unknown,
  ) {
    super(`stored object kept, new row for the same bytes not known: ${code}`, { cause });
    this.name = "SuccessorUnknown";
  }
}

/** Cron: uploads never finished within an hour, and stored files nothing referred to for a day. */
export async function cleanAssets(env: Env): Promise<number> {
  const t = now();
  const rows = await env.DB.prepare(
    `SELECT id, user_id FROM assets WHERE refs = 0 AND ((status <> 'stored' AND created_at < ?) OR (status = 'stored' AND created_at < ?)) LIMIT 20`,
  )
    .bind(t - HOUR, t - 24 * HOUR)
    .all<{ id: string; user_id: string }>();
  for (const row of rows.results) await deleteIfUnreferenced(env, row.user_id, row.id);
  return rows.results.length;
}
