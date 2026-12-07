// What became of the last save a device sent (core#102, `Device.last_save` in the contract): saved, a duplicate, or
// refused and why. One per device, the newer one over the older. It is written at the core's final answers on the
// way of a save (POST /v1/items, POST /v1/assets, POST /v1/assets/{id}/complete) and nowhere else; the answers
// themselves, their codes and their sentences, are what they were.
import { now } from "../clock";
import { ApiError } from "../errors";
import type { Cx, DeviceRow, ItemRow } from "../types";
import { iso } from "../util";

export type SaveKind = ItemRow["kind"];
export type RefusedReason = "no_room" | "too_large" | "bad_address" | "file_gone" | "file_pending" | "wrong_type" | "invalid";
export type Outcome = { result: "saved" | "duplicate"; kind: SaveKind; itemId: string } | { result: "refused"; kind: SaveKind; reason: RefusedReason };

const KINDS: readonly string[] = ["link", "text", "image", "file"];

/** The kind a request body names, when it names one of the four. */
export function kindOf(body: Record<string, any>): SaveKind | null {
  return typeof body.kind === "string" && KINDS.includes(body.kind) ? (body.kind as SaveKind) : null;
}

/**
 * The kind of a file by its content type: a picture is an `image`, anything else a `file`. The asset operations do
 * not know whether the file is for an item or for a note, so this is all they can say.
 */
export function kindOfType(contentType: unknown): SaveKind | null {
  if (typeof contentType !== "string" || !contentType) return null;
  return contentType.toLowerCase().startsWith("image/") ? "image" : "file";
}

const REASONS = new WeakMap<ApiError, RefusedReason>();

/** Marks a refusal of a save with the short reason `last_save` gets. The error is answered as it is. */
export function because(reason: RefusedReason, e: ApiError): ApiError {
  REASONS.set(e, reason);
  return e;
}

/** The reason an error was marked with; `invalid` for any other 400 `bad_request`; nothing for any other error. */
export function reasonOf(e: unknown): RefusedReason | null {
  if (!(e instanceof ApiError)) return null;
  return REASONS.get(e) ?? (e.code === "bad_request" ? "invalid" : null);
}

/**
 * Writes the outcome on the calling device's row, every time (the one-minute gate of `last_used_at` is not asked).
 * It never fails the request: the answer the client gets is the same whether this went in or not.
 */
export async function noteLastSave(cx: Pick<Cx, "env" | "device">, outcome: Outcome): Promise<void> {
  const device = cx.device;
  if (!device) return;
  const at = now();
  const itemId = outcome.result === "refused" ? null : outcome.itemId;
  const reason = outcome.result === "refused" ? outcome.reason : null;
  try {
    await cx.env.DB.prepare(
      "UPDATE devices SET last_save_at = ?, last_save_result = ?, last_save_kind = ?, last_save_item_id = ?, last_save_reason = ? WHERE id = ? AND user_id = ?",
    )
      .bind(at, outcome.result, outcome.kind, itemId, reason, device.id, device.user_id)
      .run();
    Object.assign(device, { last_save_at: at, last_save_result: outcome.result, last_save_kind: outcome.kind, last_save_item_id: itemId, last_save_reason: reason });
  } catch (e) {
    console.warn("last_save: not written", String(e));
  }
}

/** `Device.last_save`: null until the device has had a final answer on the way of a save. */
export function lastSaveView(d: DeviceRow) {
  if (d.last_save_at == null || !d.last_save_result || !d.last_save_kind) return null;
  return {
    at: iso(d.last_save_at),
    result: d.last_save_result,
    kind: d.last_save_kind,
    ...(d.last_save_item_id ? { item_id: d.last_save_item_id } : {}),
    ...(d.last_save_reason ? { reason: d.last_save_reason } : {}),
  };
}
