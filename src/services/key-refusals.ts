// What was refused to a key (core#250, spec#119): two lines of the record of a key's use that are no use of it.
//
//   blocked              a key that works asked for what a key may not do, and was answered 403: an operation
//                        outside its kind, one that is open to no key, one whose switch is off; on the assistant
//                        endpoint, a tool outside the list `tools/list` gives it
//   tried_after_revoke   a key that was revoked was sent again, and was answered 401 `key_revoked`
//
// Both are written only for a key the user made (`POST /v1/keys`). A device connected earlier that is listed as a
// `writer` key has neither: what is refused to it leaves nothing, and once revoked it is answered as before.
// Neither says which operation was asked for, and neither names an item. Neither is a use: nothing here touches
// the row of the key, so `last_used_at`, `last_used_by` and `last_action` stay what they were.
//
// A refusal can be produced as fast as its caller can ask, so it is not written each time it happens. It is counted
// in the memory of this process, one line for a key, a kind, a day and a caller, and written to
// `key_activity_daily`, where the lines of reading are:
//   - at once, when this process wrote nothing of that key and kind in the last hour: the first refusal is in the
//     record as it is answered;
//   - else by `writeRefusals`, which the hourly work calls (cron.ts), and which every Node server that answers
//     requests calls at each full hour and as it stops (node/server.ts).
// So `count` and `last_at` of such a line may be up to one hour behind what happened, and what was counted is added
// when it is written: nothing is left out for good. The record is not brought up to date when it is read.
// What a process holds is its own. It is lost when the process is killed or dies before it has written, and only
// then: a process that is stopped writes first.
import { DAY, HOUR, now } from "../clock";
import { LIMITS, type Env } from "../env";
import { ApiError, err } from "../errors";
import { addDays, localDay, localToUtc } from "../time";
import type { UserRow } from "../types";
import { newId, sha256Hex } from "../util";
import { KEY_PREFIX, REVOKED_KEY_DAYS, callerOf, hasRecordSql, type KeyKind } from "./keys";

export type Refusal = "blocked" | "tried_after_revoke";
const REFUSALS: readonly string[] = ["blocked", "tried_after_revoke"];

interface Held {
  keyId: string;
  userId: string;
  action: Refusal;
  day: string;
  client: string;
  count: number;
  lastAt: number;
  expiresAt: number;
}

/** What this process has counted and not written yet: by key, and for a key by line (kind, day, caller). */
const held = new Map<string, Map<string, Held>>();
/** When this process last wrote something of a key and a kind, or set out to. */
const wrote = new Map<string, number>();

const lineOf = (action: string, day: string, client: string) => `${action}\n${day}\n${client}`;
const kindOf = (keyId: string, action: string) => `${keyId}\n${action}`;

/**
 * Written only while the key is still one the list shows: it works, or it is revoked and a line of its record is
 * left. What was counted for a key that is no longer listed, or is gone, is dropped here: nothing brings such a
 * key back. A device's row is never written to.
 */
const WRITE = `INSERT INTO key_activity_daily (id, user_id, key_id, day, action, client, count, last_at, expires_at)
   SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
    WHERE EXISTS (SELECT 1 FROM keys k WHERE k.id = ?3 AND k.user_id = ?2 AND k.device_id IS NULL
                   AND (k.revoked_at IS NULL OR ${hasRecordSql("k", "?10")}))
   ON CONFLICT (key_id, day, action, client) DO UPDATE SET count = count + excluded.count, last_at = MAX(last_at, excluded.last_at)`;

/** Takes out of the memory what is to be written now: everything, or what is held of one key and kind. */
function take(only?: { keyId: string; action: Refusal }): Held[] {
  const out: Held[] = [];
  for (const keyId of only ? [only.keyId] : [...held.keys()]) {
    const lines = held.get(keyId);
    if (!lines) continue;
    for (const [id, line] of [...lines]) {
      if (only && line.action !== only.action) continue;
      lines.delete(id);
      out.push(line);
    }
    if (lines.size === 0) held.delete(keyId);
  }
  return out;
}

function hold(line: Held): void {
  let lines = held.get(line.keyId);
  if (!lines) held.set(line.keyId, (lines = new Map()));
  const id = lineOf(line.action, line.day, line.client);
  const there = lines.get(id);
  if (!there) lines.set(id, line);
  else {
    there.count += line.count;
    there.lastAt = Math.max(there.lastAt, line.lastAt);
  }
}

/**
 * Counts one refusal of a key the user made, and writes what is held of that key and kind when this process wrote
 * nothing of them in the last hour. It never fails the request: the answer is the same whether this went in or not.
 */
export async function noteRefusal(env: Env, refused: { keyId: string; user: Pick<UserRow, "id" | "timezone">; action: Refusal; client: string }): Promise<void> {
  try {
    const t = now();
    const day = localDay(t, refused.user.timezone);
    const lines = held.get(refused.keyId);
    let client = refused.client;
    if (client !== "" && lines && !lines.has(lineOf(refused.action, day, client))) {
      // What is held is bounded the way the record is: so many callers of one key are told apart in a day, and a
      // further one is counted in the line without a name. The record's own count is taken when it is written.
      const names = new Set([...lines.values()].filter((line) => line.day === day && line.client !== "").map((line) => line.client));
      if (!names.has(client) && names.size >= LIMITS.key_activity_clients_per_day) client = "";
    }
    hold({
      keyId: refused.keyId,
      userId: refused.user.id,
      action: refused.action,
      day,
      client,
      count: 1,
      lastAt: t,
      expiresAt: localToUtc(addDays(day, 1), 0, refused.user.timezone) + LIMITS.key_activity_days * DAY,
    });
    const last = wrote.get(kindOf(refused.keyId, refused.action));
    if (last === undefined || t - last >= HOUR) await writeRefusals(env, { keyId: refused.keyId, action: refused.action });
  } catch (e) {
    console.warn("key record: a refusal was not counted", String(e));
  }
}

/**
 * Writes what this process holds: everything (the hourly work, the server's own hour, its stop), or what it holds
 * of one key and kind. Each line adds its count to the line of the record and moves its last time forward. A line
 * that could not be written is held again and goes with the next write.
 */
export async function writeRefusals(env: Env, only?: { keyId: string; action: Refusal }): Promise<void> {
  const t = now();
  if (!only) for (const [kind, at] of wrote) if (t - at >= HOUR) wrote.delete(kind);
  const lines = take(only);
  if (lines.length === 0) return;
  // Said before anything is awaited: a refusal that comes while this is being written is counted for the next
  // write, and does not start one of its own.
  for (const line of lines) wrote.set(kindOf(line.keyId, line.action), t);
  try {
    const statements: D1PreparedStatement[] = [];
    const told = new Map<string, Set<string>>();
    for (const line of lines) {
      let client = line.client;
      if (client !== "") {
        // At most so many callers of one key are told apart in a day, reading and the refusals together; the
        // refusals of a further one go to the line without a name.
        const of = `${line.keyId}\n${line.day}`;
        let names = told.get(of);
        if (!names) {
          const known = await env.DB.prepare("SELECT DISTINCT client FROM key_activity_daily WHERE key_id = ? AND day = ? AND client <> ''").bind(line.keyId, line.day).all<{ client: string }>();
          told.set(of, (names = new Set(known.results.map((row) => row.client))));
        }
        if (!names.has(client)) {
          if (names.size >= LIMITS.key_activity_clients_per_day) client = "";
          else names.add(client);
        }
      }
      statements.push(env.DB.prepare(WRITE).bind(newId("kal"), line.userId, line.keyId, line.day, line.action, client, line.count, line.lastAt, line.expiresAt, t));
    }
    await env.DB.batch(statements);
  } catch (e) {
    for (const line of lines) hold(line);
    console.warn("key record: refusals not written", String(e));
  }
}

/**
 * The whole record of a key was cleared: what this process still holds of it goes with it, and the next refusal of
 * the key is written as it happens, as the first of a new line.
 */
export function forgetRefusals(keyId: string): void {
  held.delete(keyId);
  for (const action of REFUSALS) wrote.delete(kindOf(keyId, action));
}

/**
 * One line of a key's record was cleared. Was it a line of refusals, what this process still holds for that line
 * goes with it, so that the line does not come back; what is refused after this starts a new one, written as it
 * happens.
 */
export async function forgetRefusalLine(env: Env, keyId: string, cleared: { action: string; day: string; client: string }): Promise<void> {
  if (!REFUSALS.includes(cleared.action)) return;
  wrote.delete(kindOf(keyId, cleared.action));
  const lines = held.get(keyId);
  if (!lines) return;
  lines.delete(lineOf(cleared.action, cleared.day, cleared.client));
  if (cleared.client === "") {
    // The line without a name: a caller held under its name would be counted in it too, when the day has its
    // callers already. Those are refusals from before the line was cleared.
    const known = await env.DB.prepare("SELECT DISTINCT client FROM key_activity_daily WHERE key_id = ? AND day = ? AND client <> ''").bind(keyId, cleared.day).all<{ client: string }>();
    if (known.results.length >= LIMITS.key_activity_clients_per_day) {
      for (const [id, line] of [...lines]) {
        if (line.action === cleared.action && line.day === cleared.day && !known.results.some((row) => row.client === line.client)) lines.delete(id);
      }
    }
  }
  if (lines.size === 0) held.delete(keyId);
}

/**
 * A credential that was not let in: is it a key the user made, revoked less than `REVOKED_KEY_DAYS` ago and still
 * listed (a line of its record is left)? Then the request is answered 401 `key_revoked`, and the record of the key
 * says that it was tried again. Anything else is answered as it was: no credential, one the core does not know or
 * that has run out, a revoked device (also one listed as a key), a key revoked longer ago or no longer listed or
 * revoked while its record was empty, a key of a suspended account.
 *
 * Nothing of the request is read here but its headers: who came is the name of the session header it carries,
 * when this core signed it, else its User-Agent.
 */
async function revokedKeyAnswer(env: Env, request: Request, bearer: string | null | undefined, e: unknown): Promise<ApiError | null> {
  if (!(e instanceof ApiError) || e.code !== "unauthorized" || typeof bearer !== "string" || bearer === "") return null;
  try {
    const t = now();
    const key = await env.DB.prepare(
      `SELECT k.id, k.user_id, k.kind, u.timezone FROM keys k JOIN users u ON u.id = k.user_id AND u.suspended_at IS NULL
        WHERE k.revoked_hash = ?1 AND k.device_id IS NULL AND k.revoked_at > ?2 AND ${hasRecordSql("k", "?3")}`,
    )
      .bind(await sha256Hex(bearer), t - REVOKED_KEY_DAYS * DAY, t)
      .first<{ id: string; user_id: string; kind: KeyKind; timezone: string }>();
    // As for a key that works: the value begins as a key of the kind its row says begins.
    if (!key || !bearer.startsWith(KEY_PREFIX[key.kind])) return null;
    await noteRefusal(env, { keyId: key.id, user: { id: key.user_id, timezone: key.timezone }, action: "tried_after_revoke", client: await callerOf(env, request) });
    return err("key_revoked");
  } catch (failed) {
    console.warn("key record: whether a credential is a revoked key could not be asked", String(failed));
    return null;
  }
}

/**
 * Lets a credential in by `auth` (a device's, an assistant's). One that is not taken is answered what `auth` says,
 * except a key that was revoked: `revokedKeyAnswer`.
 */
export async function letIn<T>(env: Env, request: Request, bearer: string | null | undefined, auth: () => Promise<T>): Promise<T> {
  try {
    return await auth();
  } catch (e) {
    throw (await revokedKeyAnswer(env, request, bearer, e)) ?? e;
  }
}
