// Attachments: ask to upload, upload to the core's own signed address, complete, download.
import { MINUTE, now } from "../clock";
import { LIMITS, type Env } from "../env";
import { ApiError, err } from "../errors";
import { NO_CONTENT, ok, type Handler } from "../types";
import { iso, newId, sha256Hex } from "../util";
import {
  DOWNLOAD_MINUTES,
  headerMatches,
  r2Key,
  signedDownloadUrl,
  hasRoom,
  signedUploadUrl,
  storageOf,
  verifyDownload,
  verifyFileDownload,
  verifyUpload,
  type AssetRow,
} from "../services/assets";
import { kindOfType, noteLastSave, type RefusedReason } from "../services/last-save";

/**
 * A file that was refused, on the device's row (`last_save`, core#102). The kind is all the content type says: a
 * picture or a file. Whether it was for an item or for a note is not known here, and both are written.
 */
async function noteRefusedFile(cx: Parameters<Handler>[0], contentType: string, reason: RefusedReason): Promise<void> {
  const kind = kindOfType(contentType);
  if (kind) await noteLastSave(cx, { result: "refused", kind, reason });
}

/** `over_quota`: a 200, and for the client that asked the end of this save. */
async function refusedOverQuota(cx: Parameters<Handler>[0], asset: AssetRow) {
  await noteRefusedFile(cx, asset.content_type, "no_room");
  return ok({ asset_id: asset.id, status: "over_quota" });
}

export const requestUpload: Handler = async (cx) => {
  const { sha256, bytes, content_type } = cx.body as { sha256: string; bytes: number; content_type: string };
  const user = cx.user!;
  const read = await cx.env.DB.prepare("SELECT * FROM assets WHERE user_id = ? AND sha256 = ?").bind(user.id, sha256).first<AssetRow>();
  // What counts towards the quota is read now, not taken from the user's row as it was read at sign-in: it is not
  // `storage_bytes` (that is what is on disk, archived copies included), and it moves when an item expires (core#97).
  const storage = await storageOf(cx.env, user.id, read?.status === "stored" ? [read.id] : []);
  // The usual case of a file that is there already: answered from these reads, nothing is written. Its bytes
  // count already, or (`more`: the file was left with archived items only) they start counting again once
  // something is saved with it, and then they have to fit like new ones: the size is the row's, not the one
  // announced now. With no room the answer is the one a new file gets, and the row stays as it is: stored, with
  // its archived items still pointing at it. A save with this id is refused in its own right (saveItem, createNote).
  if (read?.status === "stored") return hasRoom(storage) ? ok({ asset_id: read.id, status: "stored" }) : refusedOverQuota(cx, read);
  const overQuota = storage.used + bytes > LIMITS.storage_quota_bytes;
  // What was read may be gone or different by now: another ask for the same bytes may have made the row, a complete
  // may have stored it, the hourly job or a refused complete may have removed it. So the row is written by one
  // statement that looks at it as it is at that moment, and the answer is the row as that statement left it:
  //   - no row: a new one (two asks for one new file at once share it; the second finds the first one's row);
  //   - a row that is not stored: the same row, with the size, the type and the status asked for now;
  //   - a stored row: left as it is. Its bytes are counted and items may point at it, so turning it back to
  //     "pending" (or to "over_quota") would count the same bytes again at the next complete and hide the file
  //     meanwhile.
  // The id in the answer is therefore always the id of a row that is there.
  const asset = (await cx.env.DB.prepare(
    `INSERT INTO assets (id, user_id, sha256, r2_key, bytes, content_type, refs, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT (user_id, sha256) DO UPDATE SET
       bytes = CASE WHEN assets.status = 'stored' THEN assets.bytes ELSE excluded.bytes END,
       content_type = CASE WHEN assets.status = 'stored' THEN assets.content_type ELSE excluded.content_type END,
       status = CASE WHEN assets.status = 'stored' THEN assets.status ELSE excluded.status END,
       created_at = CASE WHEN assets.status = 'stored' THEN assets.created_at ELSE excluded.created_at END
     RETURNING *`,
  )
    .bind(newId("fil"), user.id, sha256, r2Key(user.id, sha256), bytes, content_type, overQuota ? "over_quota" : "pending", now())
    .first<AssetRow>())!;
  // Stored since the read above (another ask and its complete got in between): those bytes were new a moment ago
  // and count.
  if (asset.status === "stored") return ok({ asset_id: asset.id, status: "stored" });
  // Over quota: nothing is uploaded, and this is still a 200 (clients already out repeat this step for as long as it
  // fails). A save with this id is refused (saveItem): nothing is saved without its bytes.
  if (asset.status === "over_quota") return refusedOverQuota(cx, asset);
  const { url, expires } = await signedUploadUrl(cx.env, cx.origin, asset);
  return ok({ asset_id: asset.id, status: "upload", upload_url: url, expires_at: iso(expires) });
};

/** The upload is done: the core checks the size, the SHA-256 and the file header before it counts. */
export const completeUpload: Handler = async (cx) => {
  const user = cx.user!;
  const asset = await cx.env.DB.prepare("SELECT * FROM assets WHERE id = ? AND user_id = ?").bind(cx.path.id, user.id).first<AssetRow>();
  if (!asset) throw err("not_found");
  if (asset.status === "stored") return NO_CONTENT;
  if (asset.status === "over_quota") throw err("conflict", "超出存储配额，这个文件没有上传。", "Storage quota exceeded; this file was not uploaded.");
  const object = await cx.env.FILES.get(asset.r2_key);
  if (!object) throw err("conflict", "还没有收到上传的文件。", "The uploaded bytes have not arrived.");
  const bytes = new Uint8Array(await object.arrayBuffer());
  const discard = async (e: ApiError) => {
    await cx.env.FILES.delete(asset.r2_key);
    await cx.env.DB.prepare("DELETE FROM assets WHERE id = ? AND user_id = ? AND status = 'pending'").bind(asset.id, user.id).run();
    // The two of them that end a save for good. The others (a size or a hash that differs) are a 409 and not written.
    if (e.code === "too_large") await noteRefusedFile(cx, asset.content_type, "too_large");
    if (e.code === "unsupported_type") await noteRefusedFile(cx, asset.content_type, "wrong_type");
    return e;
  };
  if (bytes.byteLength > LIMITS.asset_max_bytes) throw await discard(err("too_large"));
  if (bytes.byteLength !== asset.bytes) throw await discard(err("conflict", "收到的大小和申请时说的不一样。", "The size received differs from the size announced."));
  if ((await sha256Hex(bytes)) !== asset.sha256) throw await discard(err("conflict", "收到的内容和申请时给的 SHA-256 不一致。", "The bytes received do not match the SHA-256 announced."));
  if (!headerMatches(bytes, asset.content_type)) throw await discard(err("unsupported_type"));
  // The row was read before the file was fetched and hashed, and it may have changed since: completed by another
  // request, removed, or announced again as something else. Both statements look at it as it is now, in one batch:
  // the bytes are those of a row that is still pending and still what was checked above, and nothing when there is
  // no such row (the second statement then marks nothing either). So of two completes of one file only the one that
  // turns the row to "stored" counts it, and a row that is gone is not counted at all.
  const checked = "id = ? AND user_id = ? AND status = 'pending' AND bytes = ? AND content_type = ?";
  const row = [asset.id, user.id, asset.bytes, asset.content_type];
  const [, marked] = await cx.env.DB.batch([
    cx.env.DB.prepare(`UPDATE users SET storage_bytes = storage_bytes + COALESCE((SELECT bytes FROM assets WHERE ${checked}), 0) WHERE id = ?`).bind(...row, user.id),
    cx.env.DB.prepare(`UPDATE assets SET status = 'stored' WHERE ${checked}`).bind(...row),
  ]);
  if (marked.meta.changes) return NO_CONTENT;
  // Nothing was marked, so nothing was counted. The answer follows what the row is now.
  const current = await cx.env.DB.prepare("SELECT status FROM assets WHERE id = ? AND user_id = ?").bind(asset.id, user.id).first<Pick<AssetRow, "status">>();
  if (!current) throw err("not_found");
  if (current.status === "stored") return NO_CONTENT;
  if (current.status === "over_quota") throw err("conflict", "超出存储配额，这个文件没有上传。", "Storage quota exceeded; this file was not uploaded.");
  throw err("conflict", "这个文件在核对期间被重新申请了上传，请再完成一次。", "This file was announced again while it was being checked; complete it again.");
};

export const getAsset: Handler = async (cx) => {
  const asset = await cx.env.DB.prepare("SELECT * FROM assets WHERE id = ? AND user_id = ? AND status = 'stored'").bind(cx.path.id, cx.user!.id).first<AssetRow>();
  if (!asset) throw err("not_found");
  return ok({
    download_url: await signedDownloadUrl(cx.env, cx.origin, cx.user!.id, asset.id),
    expires_at: iso(now() + DOWNLOAD_MINUTES * MINUTE),
    content_type: asset.content_type,
    bytes: asset.bytes,
  });
};

// ---------------------------------------------------------------- the signed addresses themselves

/** PUT /v1/uploads/{id}?exp&sig. The signature is the credential; it locks the byte count and the type. */
export async function handleUpload(env: Env, request: Request, id: string): Promise<Response> {
  const url = new URL(request.url);
  // A signed address of a suspended account stops working like its other credentials.
  const asset = await env.DB.prepare(`SELECT a.* FROM assets a JOIN users u ON u.id = a.user_id AND u.suspended_at IS NULL WHERE a.id = ? AND a.user_id = ?`)
    .bind(id, url.searchParams.get("u") ?? "")
    .first<AssetRow>();
  if (!asset || !(await verifyUpload(env, asset, url.searchParams.get("exp"), url.searchParams.get("sig")))) throw err("unauthorized");
  if (asset.status !== "pending") throw err("conflict");
  const length = Number(request.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(length) && length > LIMITS.asset_max_bytes) throw err("too_large");
  if (Number.isFinite(length) && length !== asset.bytes) {
    throw err("bad_request", "上传的大小必须和申请时说的一样。", "The upload must have exactly the size that was announced.");
  }
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== asset.content_type) {
    throw err("unsupported_type", "上传的类型必须和申请时说的一样。", "The upload must have exactly the type that was announced.");
  }
  if (!request.body) throw err("bad_request");
  // Stream straight into R2. The fixed-length stream fails if the body is shorter or longer than
  // announced; the counter in front of it tells "too large" apart from "wrong size".
  let received = 0;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > asset.bytes) controller.error(new Error("longer than announced"));
      else controller.enqueue(chunk);
    },
  });
  const fixed = new FixedLengthStream(asset.bytes);
  const pump = request.body.pipeThrough(counter).pipeTo(fixed.writable);
  pump.catch(() => {});
  try {
    await Promise.all([env.FILES.put(asset.r2_key, fixed.readable, { httpMetadata: { contentType: asset.content_type } }), pump]);
  } catch {
    await env.FILES.delete(asset.r2_key).catch(() => {});
    if (received > LIMITS.asset_max_bytes) throw err("too_large");
    throw err("bad_request", "上传的大小和申请时说的不一样。", "The upload does not have the size that was announced.");
  }
  return new Response(null, { status: 204 });
}

/**
 * GET /v1/downloads/{id}?exp&sig, with or without `u`. Valid for 5 minutes.
 *
 * Two kinds of address end here, and `u` says which. With `u` it is the account's own (signedDownloadUrl): as
 * before, the signature is over the account, the file and the time, and the file must be that account's. Without
 * `u` it is a file's address (signedFileUrl, core#146: what the model and assistants are given): the signature is
 * over the file and the time. Each is checked against its own message only, so taking `u` off one or adding it to
 * the other is refused, and nothing is read before the signature holds.
 */
export async function handleDownload(env: Env, request: Request, id: string): Promise<Response> {
  const url = new URL(request.url);
  const exp = url.searchParams.get("exp");
  const sig = url.searchParams.get("sig");
  const userId = url.searchParams.get("u");
  if (!(userId === null ? await verifyFileDownload(env, id, exp, sig) : await verifyDownload(env, userId, id, exp, sig))) throw err("unauthorized");
  // A file's id is the row's key: it names one file of one account. The account's own address asks for that
  // account besides, with the statement it always had.
  const row = "SELECT a.*, u.suspended_at AS owner_suspended_at FROM assets a JOIN users u ON u.id = a.user_id";
  const found =
    userId === null
      ? env.DB.prepare(`${row} WHERE a.id = ? AND a.status = 'stored'`).bind(id)
      : env.DB.prepare(`${row} WHERE a.id = ? AND a.user_id = ? AND a.status = 'stored'`).bind(id, userId);
  const asset = await found.first<AssetRow & { owner_suspended_at: number | null }>();
  if (asset && asset.owner_suspended_at !== null) throw err("unauthorized");
  const object = asset ? await env.FILES.get(asset.r2_key) : null;
  if (!asset || !object) throw err("not_found");
  return new Response(object.body, {
    headers: {
      "content-type": asset.content_type,
      "content-length": String(asset.bytes),
      "cache-control": "private, max-age=300",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "content-disposition": asset.content_type.startsWith("image/") ? "inline" : "attachment",
    },
  });
}
