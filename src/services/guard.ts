// Rate limiting and idempotency, both kept in D1.
import { MINUTE, now } from "../clock";
import type { Env } from "../env";
import { ApiError, err, type Text } from "../errors";
import type { Result } from "../types";
import { sha256Hex } from "../util";

/**
 * Counts one hit; throws 429 with Retry-After once `limit` is passed inside the window. `said` is the sentence of
 * that 429, for a limit whose reason the person can be told (core#220); without it, it is the one sentence every
 * other 429 has.
 */
export async function rateLimit(env: Env, key: string, limit: number, windowMs: number, said?: Text): Promise<void> {
  const t = now();
  const win = Math.floor(t / windowMs);
  const row = await env.DB.prepare(
    "INSERT INTO rate_limits (key, win, count, expires_at) VALUES (?, ?, 1, ?) ON CONFLICT (key, win) DO UPDATE SET count = count + 1 RETURNING count",
  )
    .bind(key, win, (win + 1) * windowMs)
    .first<{ count: number }>();
  if (row && row.count > limit) throw tooMany(t, win, windowMs, said);
}

/**
 * Looks whether the window of `key` is used up, and counts nothing: the same 429 as `rateLimit` gives when it is.
 * For a limit that is to count only what is done, not what is asked (core#200): look here first, refuse what else
 * there is to refuse, and count with `rateLimit` once the request goes on. On its own it holds nothing, two requests
 * can look at the same moment; what holds the limit is the count of `rateLimit`, which counts and compares in one
 * statement.
 */
export async function rateLimitSpent(env: Env, key: string, limit: number, windowMs: number, said?: Text): Promise<void> {
  const t = now();
  const win = Math.floor(t / windowMs);
  const row = await env.DB.prepare("SELECT count FROM rate_limits WHERE key = ? AND win = ?").bind(key, win).first<{ count: number }>();
  if (row && row.count >= limit) throw tooMany(t, win, windowMs, said);
}

/** The 429 of a window that is used up. `Retry-After`: the seconds until the next window begins. */
function tooMany(t: number, win: number, windowMs: number, said?: Text): ApiError {
  const e = said ? err("rate_limited", said.zh, said.en) : err("rate_limited");
  e.headers["Retry-After"] = String(Math.max(1, Math.ceil(((win + 1) * windowMs - t) / 1000)));
  return e;
}

/** A stable, non-reversible key for the caller's address. The address itself is never stored. */
export async function ipKey(env: Env, request: Request | undefined): Promise<string> {
  const ip = request?.headers.get("cf-connecting-ip") ?? request?.headers.get("x-forwarded-for") ?? "local";
  return (await sha256Hex((env.SIGNING_KEY ?? "") + "|ip|" + ip)).slice(0, 32);
}

export const IDEMPOTENCY_DAYS = 7;

/**
 * How long a key may stay "in progress" before a retry takes it over (core#59). A request takes the key, runs, and
 * stores its answer; if it is killed in between, nothing is left to give the key back. So the claim is a lease: once
 * it is older than this, the next request with the key removes it and runs. Far above what a request takes (none
 * waits for a model or for a page), far below the 7 days an answer is kept.
 */
export const IDEMPOTENCY_LEASE_MS = 2 * MINUTE;

/**
 * The statement that stores a key's answer (`finish` below). The row is this request's claim while it is still "in
 * progress" and carries the time of this claim. Any other row is the claim, or the answer, of a request that took
 * the key over after the lease: then `status` gets NULL, the column refuses it, and the statement fails, and with it
 * the batch it is in. What the request wrote goes with it, so a request that outlived its lease cannot write a second
 * time. With no row at all (the request that took the key over failed and gave it back) the answer is inserted: this
 * request's write is then the only one, and the key must hold its answer.
 */
export const STORE_ANSWER =
  "INSERT INTO idempotency (user_id, scope, key_hash, status, body, created_at) VALUES (?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT (user_id, scope, key_hash) DO UPDATE SET " +
  "status = CASE WHEN idempotency.status = 0 AND idempotency.created_at = excluded.created_at THEN excluded.status END, " +
  "body = excluded.body";

/** What SQLite says, on D1 and on Node alike, when STORE_ANSWER finds the key in another request's hands. */
const KEY_LOST = "NOT NULL constraint failed: idempotency.status";

/**
 * Makes the statement that stores a response as the key's answer. `fn` puts it into the same `batch()` as what it
 * writes, so the write and the answer are stored together or not at all.
 */
export type Answer = (result: Result) => D1PreparedStatement;

/**
 * Runs `fn` once per (user, scope, key). A repeat within 7 days gets the first response.
 * Only successful responses are remembered; a failed attempt can be retried with the same key.
 * While a request with the key is at work a repeat gets `conflict`; a key left "in progress" for longer than
 * IDEMPOTENCY_LEASE_MS (its request was killed) is taken over by the next repeat, which runs `fn`.
 *
 * What `fn` writes and the key's answer must not be two steps: with the write in and the answer lost, a retry would
 * write a second time (core#39). So `fn` gets `answer` and puts `answer(result)` into the one `batch()` that does its
 * writing, then returns that result. Whatever `fn` does:
 * - `fn` fails: the key is given back only while it has no answer. If the batch went through although `fn` failed
 *   (the call to D1 broke after D1 had stored it), the answer is in the key and is what the caller gets.
 * - `fn` returns: the key is never given back. A result that did not go into a batch (nothing was written, as for a
 *   duplicate) is stored here, tried twice. If that fails the key stays "in progress": a retry gets `conflict`, it
 *   does not run `fn` again, until the lease is over. Then it does, which is safe because nothing was written.
 * - the key is taken over while `fn` is still at work: `fn`'s batch fails as a whole (STORE_ANSWER), so only one of
 *   the two requests writes. The one that lost the key answers what the other stored, or `conflict` while the other
 *   has no answer yet. This holds for a `fn` that puts `answer(result)` into the batch that writes, as all callers do.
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
    // The key's row goes when its answer is older than 7 days, or when it is a claim older than the lease.
    env.DB.prepare(
      "DELETE FROM idempotency WHERE user_id = ? AND scope = ? AND key_hash = ? AND (created_at < ? OR (status = 0 AND created_at < ?))",
    ).bind(userId, scope, keyHash, cutoff, t - IDEMPOTENCY_LEASE_MS),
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
  // `t` is what tells this request's claim from a later one: a later claim of the same key is made at least a lease
  // after this one.
  const finish = (r: Result) => env.DB.prepare(STORE_ANSWER).bind(userId, scope, keyHash, r.status, bodyOf(r), t);
  // The result `fn` last asked a statement for: the one its batch stores.
  const batch: { result?: Result } = {};
  let result: Result;
  try {
    result = await fn((r) => {
      batch.result = r;
      return finish(r);
    });
  } catch (e) {
    // The key is given back only while it is this request's own claim and has no answer, and then read. An answer
    // in it is this request's own batch, stored by D1 although the call failed: what `fn` wrote is in, so that answer
    // is the response. Or it is the answer of a request that took the key over, and then it is the response too.
    let kept: { status: number; body: string | null; created_at: number } | undefined;
    try {
      const [, row] = await env.DB.batch<{ status: number; body: string | null; created_at: number }>([
        env.DB.prepare("DELETE FROM idempotency WHERE user_id = ? AND scope = ? AND key_hash = ? AND status = 0 AND created_at = ?").bind(userId, scope, keyHash, t),
        env.DB.prepare("SELECT status, body, created_at FROM idempotency WHERE user_id = ? AND scope = ? AND key_hash = ?").bind(userId, scope, keyHash),
      ]);
      kept = row.results[0];
    } catch {
      // Not given back and not read. The key keeps what it has: no answer (a retry gets `conflict`) or the batch's.
    }
    if (kept && kept.status > 0) {
      const own = kept.created_at === t;
      console.warn(`${scope.split(":")[0]}: ${own ? "failed after its batch was stored" : "lost its Idempotency-Key to a retry and wrote nothing"}; answered from the Idempotency-Key`);
      return { status: kept.status, body: kept.body ? JSON.parse(kept.body) : undefined, ...(own ? {} : { headers: { "Idempotent-Replay": "true" } }) };
    }
    // The key went to a retry after the lease and that retry has no answer yet: this request's batch was refused as
    // a whole, so it wrote nothing, and it says what any other request with the key hears meanwhile.
    if (String(e).includes(KEY_LOST)) {
      console.warn(`${scope.split(":")[0]}: lost its Idempotency-Key to a retry and wrote nothing`);
      throw err("conflict", "同一个 Idempotency-Key 的请求还在处理中。", "A request with the same Idempotency-Key is still in progress.");
    }
    throw e;
  }
  const stored = batch.result;
  if (!stored || stored.status !== result.status || bodyOf(stored) !== bodyOf(result)) {
    // Nothing of `fn` stored this answer (it wrote nothing, as for a duplicate): store it now, tried twice.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await finish(result).run();
        break;
      } catch (e) {
        // The key is not this request's claim any more: it went to a retry after the lease, whose answer it is to
        // store, or the first try stored this answer although its call failed.
        if (String(e).includes(KEY_LOST)) break;
        // `fn` has returned, so the key is not given back: it stays "in progress" and a retry gets `conflict`
        // until the lease is over.
        if (attempt === 2) console.warn(`${scope.split(":")[0]}: the answer of an Idempotency-Key could not be stored; the key stays taken`);
      }
    }
  }
  return result;
}
