// Rate limiting and idempotency, both kept in D1.
import { MINUTE, now } from "../clock";
import type { Env } from "../env";
import { ApiError, err } from "../errors";
import type { Result } from "../types";
import { sha256Hex } from "../util";

/** Counts one hit; throws 429 with Retry-After once `limit` is passed inside the window. */
export async function rateLimit(env: Env, key: string, limit: number, windowMs: number): Promise<void> {
  const t = now();
  const win = Math.floor(t / windowMs);
  const row = await env.DB.prepare(
    "INSERT INTO rate_limits (key, win, count, expires_at) VALUES (?, ?, 1, ?) ON CONFLICT (key, win) DO UPDATE SET count = count + 1 RETURNING count",
  )
    .bind(key, win, (win + 1) * windowMs)
    .first<{ count: number }>();
  if (row && row.count > limit) {
    const e = err("rate_limited");
    e.headers["Retry-After"] = String(Math.max(1, Math.ceil(((win + 1) * windowMs - t) / 1000)));
    throw e;
  }
}

/** A stable, non-reversible key for the caller's address. The address itself is never stored. */
export async function ipKey(env: Env, request: Request | undefined): Promise<string> {
  const ip = request?.headers.get("cf-connecting-ip") ?? request?.headers.get("x-forwarded-for") ?? "local";
  return (await sha256Hex((env.SIGNING_KEY ?? "") + "|ip|" + ip)).slice(0, 32);
}

export const IDEMPOTENCY_DAYS = 7;

/**
 * Makes the statement that stores a response as the key's answer. `fn` puts it into the same `batch()` as what it
 * writes, so the write and the answer are stored together or not at all.
 */
export type Answer = (result: Result) => D1PreparedStatement;

/**
 * Runs `fn` once per (user, scope, key). A repeat within 7 days gets the first response.
 * Only successful responses are remembered; a failed attempt can be retried with the same key.
 *
 * What `fn` writes and the key's answer must not be two steps: with the write in and the answer lost, a retry would
 * write a second time (core#39). So `fn` gets `answer` and puts `answer(result)` into the one `batch()` that does its
 * writing, then returns that result. Whatever `fn` does:
 * - `fn` fails: the key is given back only while it has no answer. If the batch went through although `fn` failed
 *   (the call to D1 broke after D1 had stored it), the answer is in the key and is what the caller gets.
 * - `fn` returns: the key is never given back. A result that did not go into a batch (nothing was written, as for a
 *   duplicate) is stored here, tried twice. If that fails the key stays "in progress": a retry gets `conflict`, it
 *   does not run `fn` again.
 */
export async function idempotent(
  env: Env,
  userId: string,
  scope: string,
  key: string | undefined,
  fn: (answer: Answer) => Promise<Result>,
): Promise<Result> {
  if (!key) throw err("idempotency_key_required");
  if (key.length < 8 || key.length > 128) {
    throw err("bad_request", "Idempotency-Key 的长度应在 8 到 128 之间。", "Idempotency-Key must be 8 to 128 characters long.");
  }
  const keyHash = await sha256Hex(key);
  const t = now();
  const cutoff = t - IDEMPOTENCY_DAYS * 24 * 60 * MINUTE;
  const [, inserted] = await env.DB.batch([
    env.DB.prepare("DELETE FROM idempotency WHERE user_id = ? AND scope = ? AND key_hash = ? AND created_at < ?").bind(
      userId,
      scope,
      keyHash,
      cutoff,
    ),
    env.DB.prepare("INSERT OR IGNORE INTO idempotency (user_id, scope, key_hash, status, created_at) VALUES (?, ?, ?, 0, ?)").bind(
      userId,
      scope,
      keyHash,
      t,
    ),
  ]);
  if (inserted.meta.changes === 0) {
    const row = await env.DB.prepare("SELECT status, body FROM idempotency WHERE user_id = ? AND scope = ? AND key_hash = ?")
      .bind(userId, scope, keyHash)
      .first<{ status: number; body: string | null }>();
    if (row && row.status > 0) {
      return { status: row.status, body: row.body ? JSON.parse(row.body) : undefined, headers: { "Idempotent-Replay": "true" } };
    }
    throw err("conflict", "同一个 Idempotency-Key 的请求还在处理中。", "A request with the same Idempotency-Key is still in progress.");
  }
  const bodyOf = (r: Result) => (r.body === undefined ? null : JSON.stringify(r.body));
  const finish = (r: Result) =>
    env.DB.prepare("UPDATE idempotency SET status = ?, body = ? WHERE user_id = ? AND scope = ? AND key_hash = ?").bind(
      r.status,
      bodyOf(r),
      userId,
      scope,
      keyHash,
    );
  // The result `fn` last asked a statement for: the one its batch stores.
  const batch: { result?: Result } = {};
  let result: Result;
  try {
    result = await fn((r) => {
      batch.result = r;
      return finish(r);
    });
  } catch (e) {
    // The key is given back only while it has no answer, and then read: an answer in it can only be this request's
    // own batch, stored by D1 although the call failed. What `fn` wrote is in, so that answer is the response.
    let kept: { status: number; body: string | null } | undefined;
    try {
      const [, row] = await env.DB.batch<{ status: number; body: string | null }>([
        env.DB.prepare("DELETE FROM idempotency WHERE user_id = ? AND scope = ? AND key_hash = ? AND status = 0").bind(userId, scope, keyHash),
        env.DB.prepare("SELECT status, body FROM idempotency WHERE user_id = ? AND scope = ? AND key_hash = ?").bind(userId, scope, keyHash),
      ]);
      kept = row.results[0];
    } catch {
      // Not given back and not read. The key keeps what it has: no answer (a retry gets `conflict`) or the batch's.
    }
    if (kept && kept.status > 0) {
      console.warn(`${scope.split(":")[0]}: failed after its batch was stored; answered from the Idempotency-Key`);
      return { status: kept.status, body: kept.body ? JSON.parse(kept.body) : undefined };
    }
    throw e;
  }
  const stored = batch.result;
  if (!stored || stored.status !== result.status || bodyOf(stored) !== bodyOf(result)) {
    // Nothing of `fn` stored this answer (it wrote nothing, as for a duplicate): store it now, tried twice.
    try {
      await finish(result).run();
    } catch {
      try {
        await finish(result).run();
      } catch {
        // `fn` has returned, so the key is not given back: it stays "in progress" and a retry gets `conflict`.
        console.warn(`${scope.split(":")[0]}: the answer of an Idempotency-Key could not be stored; the key stays taken`);
      }
    }
  }
  return result;
}
