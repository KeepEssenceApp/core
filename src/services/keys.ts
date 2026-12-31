// Keys (core#186, spec#66): the fixed bearer values a user makes for an assistant. Two kinds: a `writer` key can
// only save, an `analyzer` key can read the user's items and work on them. Neither can manage the account.
//
// What is where:
//   keys.key_hash   SHA-256 of the key. A request is compared against it; the key itself is in no column.
//   keys.revoked_hash  the same hash of a key the user made, from the moment its user revokes it until its 30 days
//                   are over, and removed within the hour after that (core#250). Nothing is let in by it: it only
//                   tells that a credential that was not let in is this key (key-refusals.ts). A key that is revoked
//                   as the operator signs the account out has none.
//   keys.cipher     only while the switch `key_copy` is on: the key under AES-256-GCM, with the number of the master
//                   key's version. The master key is in the server's configuration (KEY_MASTER_KEYS), in no table,
//                   and so in no backup of the database.
//   the record      key_activity_daily (reading and working, merged by day) and key_activity (a line for a change).
//                   It outlives the key: a revoked key keeps its row, without a hash that lets anything in and
//                   without copy, until the last line of its record is gone.
//
// Nothing in this file writes a key, a master key or a ciphertext to the log or into the sentence of an error.
import { DAY, now } from "../clock";
import type { ContractOperation } from "../contract-types";
import { LIMITS, type Env } from "../env";
import { CONTRACT } from "../generated/contract";
import { addDays, localDay, localToUtc } from "../time";
import type { AssistantActor, AssistantRow, Cx, DeviceRow, ItemRow, Result, UserRow } from "../types";
import { b64url, fromB64url, hmacHex, iso, newId, randomToken, safeEqual, sha256Hex } from "../util";
import { actorOf } from "./accounts";

export type KeyKind = "writer" | "analyzer";

/** Lets a leak scanner recognise a key: the prefix of its kind, then 32 random bytes in base64url (43 characters). */
export const KEY_PREFIX: Record<KeyKind, string> = { writer: "kw_", analyzer: "ka_" };

/** What a device connected earlier has in place of a key: the prefix of a device credential, and nothing of it. */
export const DEVICE_CREDENTIAL_PREFIX = "kd_";

/**
 * For so many days after it was revoked, counted from `revoked_at`, a key the user made is told that it was revoked
 * (401 `key_revoked`) and not that it is unknown, and its hash is kept (core#250). These are two clocks. The answer
 * is exact: it is read against `revoked_at` at each request, so from the moment the days are over the key is
 * `unauthorized`, whether its hash is still in the row or not. The hash is removed within one hour after that
 * (`expiredRevokedHashStatement`). The contract says the number in words and has no limit of that name.
 */
export const REVOKED_KEY_DAYS = 30;

/**
 * What a revoke by the key's own user writes into the row of a key the user made (revoked on the keys page or the
 * devices page, or the assistant that stands for it disconnected by the user): the hash leaves `key_hash`, so the
 * key is let in nowhere from the next request on, and is kept in `revoked_hash`; the encrypted copy goes. In one
 * statement every right side is read before anything is written, so `revoked_hash` gets the hash the row had.
 */
export const REVOKED_KEY_SET = "revoked_hash = key_hash, key_hash = NULL, cipher = NULL, cipher_version = NULL";

/**
 * What a revoke that is not the user's own writes: the operator signing the account out. No hash is kept. The key
 * is then a credential the core does not know, answered `unauthorized`, and nothing is written into the record of
 * its use: the sentence of `key_revoked` says that the owner revoked the key, and here the owner did not. A key
 * its user revoked before that keeps what it had.
 */
export const SIGNED_OUT_KEY_SET = "key_hash = NULL, cipher = NULL, cipher_version = NULL";

/** The steps of the assistant that stands for an `analyzer` key. */
export const ANALYZER_STEPS = ["analysis", "digest", "deep_read", "deep_dive"] as const;

export interface KeyRow {
  id: string;
  user_id: string;
  name: string;
  kind: KeyKind;
  key_hash: string | null;
  /** The hash of a key its user revoked, kept until `REVOKED_KEY_DAYS` are over and the hour after. It lets nothing in. */
  revoked_hash: string | null;
  head: string;
  tail: string;
  cipher: string | null;
  cipher_version: number | null;
  /** Set on the row of a device connected earlier: the device it stands for (its id is this row's id). */
  device_id: string | null;
  assistant_id: string | null;
  created_at: number;
  last_used_at: number | null;
  last_used_by: string | null;
  last_action: string | null;
  last_save_at: number | null;
  last_save_result: DeviceRow["last_save_result"];
  last_save_kind: ItemRow["kind"] | null;
  last_save_item_id: string | null;
  last_save_reason: string | null;
  last_failed_at: number | null;
  last_failed_kind: ItemRow["kind"] | null;
  last_failed_reason: string | null;
  revoked_at: number | null;
}

// ---------------------------------------------------------------- the three switches

export type SwitchName = "key_copy" | "analyzer_key_delete" | "key_delete_keeps_title";
export const SWITCH_NAMES: SwitchName[] = ["key_copy", "analyzer_key_delete", "key_delete_keeps_title"];

const SWITCH_ENV: Record<SwitchName, "KEY_COPY" | "ANALYZER_KEY_DELETE" | "KEY_DELETE_KEEPS_TITLE"> = {
  key_copy: "KEY_COPY",
  analyzer_key_delete: "ANALYZER_KEY_DELETE",
  key_delete_keeps_title: "KEY_DELETE_KEEPS_TITLE",
};

const SWITCH_WORDS = new Map<string, boolean>([
  ["1", true],
  ["true", true],
  ["on", true],
  ["0", false],
  ["false", false],
  ["off", false],
]);

/**
 * What the deployment's own setting of a switch says: on (1, true, on), off (0, false, off), `null` where there is
 * none (not set, or empty), `"unreadable"` for anything else that is written there. Letter case and the space
 * around the value do not count.
 */
export function switchSetting(env: Env, name: SwitchName): boolean | null | "unreadable" {
  const raw = env[SWITCH_ENV[name]]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return null;
  return SWITCH_WORDS.get(raw) ?? "unreadable";
}

/**
 * What this deployment asks of a switch: its own setting where it has one that can be read, else the default, which
 * is the one `default` line of the contract's `x-switches`. A default is changed there, in the contract, and nowhere
 * in the code. A setting that cannot be read is no setting: it turns nothing on and nothing off, the default holds,
 * and `switchWarnings` says so as the server starts.
 */
export function switchAsked(env: Env, name: SwitchName): boolean {
  const set = switchSetting(env, name);
  return typeof set === "boolean" ? set : CONTRACT.switches[name] === true;
}

/**
 * One sentence for the log for each switch whose setting cannot be read. The value that was written is not in it:
 * what is mistyped into a setting may be anything, a secret that was meant for the line below included.
 */
export function switchWarnings(env: Env): string[] {
  return SWITCH_NAMES.filter((name) => switchSetting(env, name) === "unreadable").map(
    (name) =>
      `${SWITCH_ENV[name]} is set to a value that is neither on (1, true, on) nor off (0, false, off): it is taken as not set, so ${name} is ${CONTRACT.switches[name] === true ? "on" : "off"}, the default of the contract` +
      (name === "key_copy" && !switchOn(env, "key_copy") ? "; the copies of keys kept so far are removed" : ""),
  );
}

/**
 * Whether a switch is on in this deployment: what it asks for (`switchAsked`), and for `key_copy` a master key to
 * encrypt with as well. Asked for without one, the switch is off (`keyCopyWarning` says so as the server starts):
 * this is what `listKeys` reports, and while it is off the server keeps no copy of any key
 * (`removeKeyCopiesWhenOff`).
 */
export function switchOn(env: Env, name: SwitchName): boolean {
  const on = switchAsked(env, name);
  if (name === "key_copy" && on && masterKeys(env).length === 0) return false;
  return on;
}

/** The sentence for the log when copying is asked for and there is no master key it could work with; else null. */
export function keyCopyWarning(env: Env): string | null {
  if (!switchAsked(env, "key_copy") || masterKeys(env).length > 0) return null;
  return "KEY_COPY is on but KEY_MASTER_KEYS holds no usable master key: the switch is off, keys cannot be copied, no copy is made of a new key, and the copies kept so far are removed";
}

export function switchesView(env: Env): Record<SwitchName, boolean> {
  return { key_copy: switchOn(env, "key_copy"), analyzer_key_delete: switchOn(env, "analyzer_key_delete"), key_delete_keeps_title: switchOn(env, "key_delete_keeps_title") };
}

// ---------------------------------------------------------------- may a key call this

/**
 * Whether a key of this kind may call the operation. Four things, each of which refuses on its own: the operation
 * is marked for keys at all; it is marked for this kind (`writer`: either kind, `analyzer`: an analyzer key only);
 * an operation of assistants is called as the assistant an `analyzer` key stands for, which a `writer` key has
 * none of; and the switch it names, when it names one, is on.
 *
 * This is the one place that decides it, for a plain request (app.ts) and for a tool (mcp.ts) alike. The tier of a
 * device and the steps of an assistant are not asked: a key has what the contract marks for its kind, and no more.
 */
export function keyMay(env: Env, op: Pick<ContractOperation, "key" | "keySwitch" | "auth">, kind: KeyKind): boolean {
  if (op.key === null) return false;
  if (op.key === "analyzer" && kind !== "analyzer") return false;
  if (op.auth === "assistant" && kind !== "analyzer") return false;
  if (op.keySwitch !== null && !switchOn(env, op.keySwitch as SwitchName)) return false;
  return true;
}

/** The tools a key is listed on the assistant endpoint: a `writer` key one, `save_item`, and nothing else. */
export function keyMayUseTool(env: Env, op: Pick<ContractOperation, "key" | "keySwitch" | "auth" | "operationId">, kind: KeyKind): boolean {
  if (kind === "writer" && op.operationId !== "saveItem") return false;
  return keyMay(env, op, kind);
}

// ---------------------------------------------------------------- who is calling

export interface KeyCaller {
  key: KeyRow;
  user: UserRow;
  /** The assistant that stands for an `analyzer` key, under the key's name. Null for a `writer` key. */
  assistant: AssistantActor | null;
}

/**
 * The key a bearer value is, when it is one that works. Null for anything else: unknown, revoked, of a suspended
 * account, or an `analyzer` key whose assistant is gone. The caller then goes on to the credentials there were
 * before keys, which answer 401 for a value they do not know.
 *
 * Whether a value is a key is asked of the table, by its hash, for every value that comes: a credential is
 * recognised by being found, never by how it begins. What kind of key it is, is what its row says.
 */
export async function authKey(env: Env, bearer: string | null | undefined): Promise<KeyCaller | null> {
  if (typeof bearer !== "string" || bearer === "") return null;
  const key = await env.DB.prepare("SELECT * FROM keys WHERE key_hash = ? AND revoked_at IS NULL").bind(await sha256Hex(bearer)).first<KeyRow>();
  // Found, and so a key. One more thing is held of it, and it can only refuse: the value begins as a key of the
  // kind its row says begins, as it did when it was made.
  if (!key || key.key_hash === null || !bearer.startsWith(KEY_PREFIX[key.kind])) return null;
  const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(key.user_id).first<UserRow>();
  if (!user || user.suspended_at !== null) return null;
  let assistant: AssistantActor | null = null;
  if (key.kind === "analyzer") {
    const row = await env.DB.prepare("SELECT * FROM assistants WHERE id = ? AND user_id = ? AND revoked_at IS NULL").bind(key.assistant_id, key.user_id).first<AssistantRow>();
    if (!row) return null;
    assistant = { ...actorOf(row), name: key.name };
  }
  return { key, user, assistant };
}

/**
 * The key as the device the client operations ask for: its own id (the limits of a caller count by it), and what
 * the last final answer on the way of a save was (the gate of "add to the item just saved" reads it). The tier is
 * what the operations a key of this kind may call need at most; which operation it may call at all is `keyMay`.
 */
export function keyAsDevice(key: KeyRow): DeviceRow {
  return {
    id: key.id,
    user_id: key.user_id,
    name: key.name,
    client: "key",
    tier: key.kind === "analyzer" ? "manage" : "save",
    credential_hash: null,
    created_at: key.created_at,
    last_used_at: key.last_used_at,
    revoked_at: null,
    last_save_at: key.last_save_at,
    last_save_result: key.last_save_result,
    last_save_kind: key.last_save_kind,
    last_save_item_id: key.last_save_item_id,
    last_save_reason: key.last_save_reason,
    last_failed_at: key.last_failed_at,
    last_failed_kind: key.last_failed_kind,
    last_failed_reason: key.last_failed_reason,
  };
}

// ---------------------------------------------------------------- the encrypted copy

interface MasterKey {
  version: number;
  bytes: Uint8Array<ArrayBuffer>;
}

/**
 * The master keys of this deployment, the newest version first. KEY_MASTER_KEYS is a list, `1:<key>` or
 * `1:<key>,2:<key>`: a version (a whole number from 1) and 32 bytes in base64url or base64. The highest version
 * encrypts; every listed one can still decrypt, which is what lets the key be changed: add the new one, let the
 * copies be encrypted again (`reencryptKeyCopies`, every hour), then take the old one out. An entry that is not
 * 32 bytes is left out and said once in the log, by its position, never by its value.
 */
export function masterKeys(env: Env): MasterKey[] {
  const raw = env.KEY_MASTER_KEYS?.trim();
  if (!raw) return [];
  const cached = parsed.get(raw);
  if (cached) return cached;
  const out: MasterKey[] = [];
  raw.split(/[\s,]+/).forEach((entry, i) => {
    if (!entry) return;
    const at = entry.indexOf(":");
    const version = Number(entry.slice(0, at));
    let bytes: Uint8Array<ArrayBuffer> | null = null;
    try {
      bytes = fromB64url(entry.slice(at + 1).replace(/=+$/, "")) as Uint8Array<ArrayBuffer>;
    } catch {
      bytes = null;
    }
    if (at < 1 || !Number.isInteger(version) || version < 1 || !bytes || bytes.length !== 32 || out.some((k) => k.version === version)) {
      console.warn(`KEY_MASTER_KEYS: entry ${i + 1} is not a version and 32 bytes; it is not used`);
      return;
    }
    out.push({ version, bytes });
  });
  out.sort((a, b) => b.version - a.version);
  parsed.set(raw, out);
  return out;
}
const parsed = new Map<string, MasterKey[]>();

const enc = new TextEncoder();

/** What a ciphertext is bound to: it opens only as the copy of this key of this user. */
function boundTo(keyId: string, userId: string): Uint8Array<ArrayBuffer> {
  return enc.encode(`key-copy|${keyId}|${userId}`) as Uint8Array<ArrayBuffer>;
}

async function aes(master: MasterKey): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", master.bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** The encrypted copy of a key, under the newest master key. Null where there is none to encrypt with. */
export async function sealKey(env: Env, keyId: string, userId: string, text: string): Promise<{ cipher: string; version: number } | null> {
  const master = masterKeys(env)[0];
  if (!master) return null;
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: boundTo(keyId, userId) }, await aes(master), enc.encode(text)));
  const joined = new Uint8Array(nonce.length + sealed.length);
  joined.set(nonce, 0);
  joined.set(sealed, nonce.length);
  return { cipher: b64url(joined), version: master.version };
}

/** The master key a row's copy was encrypted under, when the row keeps a copy and that version is configured now. */
function masterOf(env: Env, row: Pick<KeyRow, "cipher" | "cipher_version">): MasterKey | undefined {
  if (!row.cipher || row.cipher_version === null) return undefined;
  return masterKeys(env).find((k) => k.version === row.cipher_version);
}

/**
 * Whether there is something to open a row's copy with: the row keeps a copy, and the master key of the version it
 * was encrypted under is configured now. A copy whose version was taken out of the configuration stays in its row
 * and opens no more (`openKey`, `reencryptKeyCopies`): the key goes on working and can only be replaced. This is
 * what a list says of every key (`can_copy`), so nothing is decrypted to say it: the text of a key is brought back
 * only when it is copied (`copyKey`), which asks the same of the same row before it opens it.
 */
export function copyHasMasterKey(env: Env, row: Pick<KeyRow, "cipher" | "cipher_version">): boolean {
  return masterOf(env, row) !== undefined;
}

/** The key a row keeps a copy of. Null: no copy, no master key of its version, or a copy that does not open. */
export async function openKey(env: Env, row: Pick<KeyRow, "id" | "user_id" | "cipher" | "cipher_version">): Promise<string | null> {
  const master = masterOf(env, row);
  if (!master || !row.cipher) return null;
  try {
    const joined = fromB64url(row.cipher) as Uint8Array<ArrayBuffer>;
    const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv: joined.slice(0, 12), additionalData: boundTo(row.id, row.user_id) }, await aes(master), joined.slice(12));
    return new TextDecoder().decode(opened);
  } catch {
    return null;
  }
}

/**
 * After the master key was changed: copies still under an older version are opened with it and encrypted again
 * under the newest, a bounded number each hour. A copy whose version is no longer configured is left as it is and
 * cannot be opened; the log says how many there are, and nothing of them.
 */
export async function reencryptKeyCopies(env: Env, limit = 200): Promise<{ done: number; left: number }> {
  const masters = masterKeys(env);
  const newest = masters[0];
  if (!newest) return { done: 0, left: 0 };
  const rows = await env.DB.prepare("SELECT id, user_id, cipher, cipher_version FROM keys WHERE cipher IS NOT NULL AND cipher_version <> ? LIMIT ?")
    .bind(newest.version, limit)
    .all<Pick<KeyRow, "id" | "user_id" | "cipher" | "cipher_version">>();
  let done = 0;
  for (const row of rows.results) {
    const text = await openKey(env, row);
    const sealed = text === null ? null : await sealKey(env, row.id, row.user_id, text);
    if (!sealed) continue;
    // Only the copy that was read is replaced: a key revoked in between keeps no copy.
    const written = await env.DB.prepare("UPDATE keys SET cipher = ?, cipher_version = ? WHERE id = ? AND cipher = ?").bind(sealed.cipher, sealed.version, row.id, row.cipher).run();
    done += written.meta.changes ?? 0;
  }
  const left = rows.results.length - done;
  if (done > 0 || left > 0) console.log(`key copies: ${done} encrypted again under master key version ${newest.version}, ${left} could not be`);
  return { done, left };
}

// ---------------------------------------------------------------- making a key

/** A new key of a kind: its text (handed out once or kept encrypted, never stored as it is), and what is stored of it. */
export async function mintKey(kind: KeyKind): Promise<{ text: string; hash: string; head: string; tail: string }> {
  const text = KEY_PREFIX[kind] + randomToken(32);
  return { text, hash: await sha256Hex(text), head: text.slice(0, KEY_PREFIX[kind].length + 4), tail: text.slice(-4) };
}

/** What stands in place of the key on a page. */
export function maskedOf(row: Pick<KeyRow, "head" | "tail">): string {
  return `${row.head}…${row.tail}`;
}

// ---------------------------------------------------------------- who came

const CLIENT_MAX_CHARS = 80;

/** A caller's name as the record keeps it: one line, at most 80 characters, nothing that is not printable. */
export function clientName(value: string | null | undefined): string {
  if (!value) return "";
  const clean = [...value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()];
  return clean.slice(0, CLIENT_MAX_CHARS).join("");
}

/**
 * What a caller is given at `initialize` on the assistant endpoint, as the `Mcp-Session-Id` header: the name it gave
 * as `clientInfo.name`, signed with the signing key of this deployment. It is not a session and not a credential:
 * nothing is stored for it and it opens nothing. It says only under which name the calls that carry it are written
 * to the record of a key's use. Null where there is no signing key: the callers are then told apart by User-Agent.
 */
export async function mintSession(env: Env, name: unknown): Promise<string | null> {
  if (!env.SIGNING_KEY) return null;
  const payload = b64url(enc.encode(JSON.stringify({ n: clientName(typeof name === "string" ? name : "") })));
  return `${payload}.${await sessionSignature(env.SIGNING_KEY, payload)}`;
}

function sessionSignature(signingKey: string, payload: string): Promise<string> {
  return hmacHex(signingKey, `mcp-session|${payload}`);
}

/** The name a session header carries, when this deployment signed it. Null for any other value: it is passed over. */
export async function sessionName(env: Env, session: string | null | undefined): Promise<string | null> {
  if (!session || !env.SIGNING_KEY || session.length > 600) return null;
  const dot = session.indexOf(".");
  if (dot < 1) return null;
  const payload = session.slice(0, dot);
  if (!(await safeEqual(session.slice(dot + 1), await sessionSignature(env.SIGNING_KEY, payload)))) return null;
  try {
    const said = JSON.parse(new TextDecoder().decode(fromB64url(payload))) as { n?: unknown };
    return typeof said.n === "string" && said.n !== "" ? clientName(said.n) : null;
  } catch {
    return null;
  }
}

/** Who came with a request: the name of the session header it carries, when that verifies, else its User-Agent. */
export async function callerOf(env: Env, request: Request | undefined): Promise<string> {
  if (!request) return "";
  return (await sessionName(env, request.headers.get("mcp-session-id"))) ?? clientName(request.headers.get("user-agent"));
}

// ---------------------------------------------------------------- the record of a key's use

/** The actions that are merged by day; every other one is a line of its own. */
const MERGED: readonly string[] = ["read", "analyze"];

export interface KeyUse {
  keyId: string;
  user: Pick<UserRow, "id" | "timezone">;
  /** The word the call is written under. Null: a use of the key that leaves no line. */
  action: string | null;
  /** Who came. '' when the caller gave no name. */
  client: string;
  /**
   * For a use that leaves no line: whether it says who came last as well. A request on the assistant endpoint that
   * calls no tool does (`initialize`, `tools/list`): the user sees that the assistant has connected. The two
   * operations that carry the bytes of a save do not: the save itself is written when it is made.
   */
  who?: boolean;
  itemId?: string | null;
  /** Kept only for an item deleted with the key while `key_delete_keeps_title` was on. */
  title?: string | null;
  /** The device connected earlier this use is of: its row in `keys` is made when it is first used as a key. */
  device?: Pick<DeviceRow, "id" | "name" | "created_at">;
}

/**
 * Writes one use of a key: a line of its record, and the key's own "last used". It never fails the request: the
 * answer the caller gets is the same whether this went in or not.
 */
export async function noteKeyUse(env: Env, use: KeyUse): Promise<void> {
  const t = now();
  const keep = LIMITS.key_activity_days * DAY;
  const statements: D1PreparedStatement[] = [];
  const action = use.action;
  try {
    if (action !== null && MERGED.includes(action)) {
      const day = localDay(t, use.user.timezone);
      let client = use.client;
      if (client !== "") {
        // At most so many callers of one key are told apart in a day; the calls of a further one go to the line
        // without a name.
        const known = await env.DB.prepare("SELECT DISTINCT client FROM key_activity_daily WHERE key_id = ? AND day = ? AND client <> ''").bind(use.keyId, day).all<{ client: string }>();
        if (known.results.length >= LIMITS.key_activity_clients_per_day && !known.results.some((r) => r.client === client)) client = "";
      }
      statements.push(
        env.DB.prepare(
          `INSERT INTO key_activity_daily (id, user_id, key_id, day, action, client, count, last_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT (key_id, day, action, client) DO UPDATE SET count = count + 1, last_at = excluded.last_at`,
        ).bind(newId("kal"), use.user.id, use.keyId, day, action, client, t, localToUtc(addDays(day, 1), 0, use.user.timezone) + keep),
      );
    } else if (action !== null) {
      statements.push(
        env.DB.prepare("INSERT INTO key_activity (id, user_id, key_id, at, action, client, item_id, title, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(
          newId("kal"),
          use.user.id,
          use.keyId,
          t,
          action,
          use.client || null,
          use.itemId ?? null,
          use.title ?? null,
          t + keep,
        ),
      );
    }
    // A copy is not a use of the key: it is in the record, and the key's "last used" stays what it was. A use
    // that leaves no line moves the moment; it says who came only where that is asked, and never what was done.
    if (action !== "copy") {
      const by = use.client || null;
      if (use.device) {
        const sets = ["last_used_at = excluded.last_used_at"];
        if (action !== null || use.who) sets.push("last_used_by = excluded.last_used_by");
        if (action !== null) sets.push("last_action = excluded.last_action");
        statements.push(
          env.DB.prepare(
            `INSERT INTO keys (id, user_id, name, kind, device_id, created_at, last_used_at, last_used_by, last_action) VALUES (?, ?, ?, 'writer', ?, ?, ?, ?, ?)
             ON CONFLICT (id) DO UPDATE SET ${sets.join(", ")}`,
          ).bind(use.device.id, use.user.id, use.device.name, use.device.id, use.device.created_at, t, action !== null || use.who ? by : null, action),
        );
      } else if (action !== null) {
        statements.push(env.DB.prepare("UPDATE keys SET last_used_at = ?, last_used_by = ?, last_action = ? WHERE id = ? AND user_id = ?").bind(t, by, action, use.keyId, use.user.id));
      } else if (use.who) {
        statements.push(env.DB.prepare("UPDATE keys SET last_used_at = ?, last_used_by = ? WHERE id = ? AND user_id = ?").bind(t, by, use.keyId, use.user.id));
      } else {
        statements.push(env.DB.prepare("UPDATE keys SET last_used_at = ? WHERE id = ? AND user_id = ?").bind(t, use.keyId, use.user.id));
      }
    }
    if (statements.length > 0) await env.DB.batch(statements);
  } catch (e) {
    console.warn("key record: not written", String(e));
  }
}

/**
 * Runs an operation for a caller that is a key, and writes the use when the answer was no error. A key here is one
 * the caller came with, or a device with the save tier, which is listed as a `writer` key and recorded the same way.
 * A call that is refused or answered with any other error leaves nothing here and is not a use. The two refusals
 * that leave a line of their own, and are no use either, are written where they are refused (key-refusals.ts).
 */
export async function recorded(cx: Cx, run: () => Promise<Result | Response>): Promise<Result | Response> {
  const user = cx.user;
  const op = cx.op;
  // A device is recorded only while it has the save tier: raised, it is no key, and its calls are no part of the
  // record of one. Lowered again, it goes on in the same record, under the same id.
  const device = !cx.key && cx.device?.tier === "save" ? cx.device : undefined;
  const keyId = cx.key?.id ?? device?.id;
  if (!user || !keyId || op.key === null) return run();
  // The one thing the record may keep of an item: the title of one deleted with the key, behind its switch. It has
  // to be read before the item is gone.
  let title: string | null = null;
  if (cx.key && op.operationId === "deleteItem" && switchOn(cx.env, "key_delete_keeps_title")) {
    const item = await cx.env.DB.prepare("SELECT title FROM items WHERE id = ? AND user_id = ? AND archived_at IS NULL").bind(cx.path.id ?? "", user.id).first<{ title: string }>();
    title = item?.title ?? null;
  }
  const result = await run();
  if (result.status >= 400) return result;
  const body = result instanceof Response ? null : (result.body as { item_id?: unknown } | null | undefined);
  const itemId = typeof body?.item_id === "string" ? body.item_id : op.path.startsWith("/v1/items/{id}") ? (cx.path.id ?? null) : null;
  await noteKeyUse(cx.env, { keyId, user, action: op.keyAction, client: cx.client ?? "", itemId, title, device });
  return result;
}

/**
 * Statements that revoke a key the user made: the hash that lets it in and the encrypted copy go (`REVOKED_KEY_SET`),
 * the row stays as the revoked state the record of its use hangs on. Only a key that works is touched, so a second
 * revoke changes nothing.
 */
export function revokeKeyStatements(env: Env, userId: string, where: { id: string } | { assistantId: string }, t: number): D1PreparedStatement[] {
  const by = "id" in where ? "id = ?3" : "assistant_id = ?3";
  return [
    env.DB.prepare(`UPDATE keys SET revoked_at = ?1, ${REVOKED_KEY_SET} WHERE user_id = ?2 AND ${by} AND revoked_at IS NULL`).bind(
      t,
      userId,
      "id" in where ? where.id : where.assistantId,
    ),
  ];
}

/**
 * The statement that marks a device with the save tier as a revoked key, when it is revoked: its row in `keys` is
 * made if it had none, so that the record of its use stays to be read.
 */
export function revokeDeviceKeyStatement(env: Env, device: Pick<DeviceRow, "id" | "user_id" | "name" | "created_at">, t: number): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO keys (id, user_id, name, kind, device_id, created_at, revoked_at) VALUES (?1, ?2, ?3, 'writer', ?1, ?4, ?5)
     ON CONFLICT (id) DO UPDATE SET revoked_at = ?5, name = ?3`,
  ).bind(device.id, device.user_id, device.name, device.created_at, t);
}

/**
 * The switch `key_copy` is off: every copy that was made while it was on is removed, so that the server holds no
 * copy of any key that could be decrypted. The keys go on working by their hash. Run when the server starts, every
 * hour, and before anything of the keys is answered; when there is nothing to remove it is one statement.
 *
 * Off is what `switchOn` says and `listKeys` reports, whatever made it so: a setting that says off, no setting where
 * the default is off, a setting that cannot be read, or a setting that says on with no master key that can be used.
 * In each of them the copies go, and nothing brings them back: a copy is made again only of a key made after the
 * switch is on again.
 */
export async function removeKeyCopiesWhenOff(env: Env): Promise<number> {
  if (switchOn(env, "key_copy")) return 0;
  const done = await env.DB.prepare("UPDATE keys SET cipher = NULL, cipher_version = NULL WHERE cipher IS NOT NULL").run();
  const n = done.meta.changes ?? 0;
  if (n > 0) console.log(`key copies: the switch is off, ${n} removed`);
  return n;
}

const HAS_LINE = (k: string, t: string) =>
  `(EXISTS (SELECT 1 FROM key_activity a WHERE a.key_id = ${k}.id AND a.user_id = ${k}.user_id AND a.expires_at > ${t})
    OR EXISTS (SELECT 1 FROM key_activity_daily a WHERE a.key_id = ${k}.id AND a.user_id = ${k}.user_id AND a.expires_at > ${t}))`;

/** SQL: a line of the record of the key in the table named `k` is still kept at the moment bound as `t`. */
export function hasRecordSql(k: string, t: string): string {
  return HAS_LINE(k, t);
}

/** Statements that remove everything the record holds of one key. */
export function clearKeyRecordStatements(env: Env, userId: string, keyId: string): D1PreparedStatement[] {
  return [
    env.DB.prepare("DELETE FROM key_activity_daily WHERE key_id = ? AND user_id = ?").bind(keyId, userId),
    env.DB.prepare("DELETE FROM key_activity WHERE key_id = ? AND user_id = ?").bind(keyId, userId),
  ];
}

/**
 * The statement that removes the hash kept of a revoked key once its `REVOKED_KEY_DAYS` are over: from that moment
 * it was told nothing by already.
 */
export function expiredRevokedHashStatement(env: Env, t: number): D1PreparedStatement {
  return env.DB.prepare("UPDATE keys SET revoked_hash = NULL WHERE revoked_hash IS NOT NULL AND revoked_at <= ?").bind(t - REVOKED_KEY_DAYS * DAY);
}

/**
 * Removes those hashes now. The hour's scheduled work does it among its statements (`expiredKeyRecordStatements`);
 * a server process does it by itself at each full hour as well (node/server.ts), so that a deployment whose
 * scheduled work is off (CRON=0) removes them too, and none keeps a hash for good. How many rows it changed.
 */
export async function removeExpiredRevokedHashes(env: Env): Promise<number> {
  return (await expiredRevokedHashStatement(env, now()).run()).meta.changes ?? 0;
}

/**
 * Every hour: the lines of the record whose thirty days are over go, a kept title with them; and after them the
 * revoked keys no line is left of, which are then no longer listed. Before either, the hash kept of a revoked key
 * goes once its `REVOKED_KEY_DAYS` are over.
 */
export function expiredKeyRecordStatements(env: Env, t: number): D1PreparedStatement[] {
  return [
    expiredRevokedHashStatement(env, t),
    env.DB.prepare("DELETE FROM key_activity_daily WHERE expires_at <= ?").bind(t),
    env.DB.prepare("DELETE FROM key_activity WHERE expires_at <= ?").bind(t),
    env.DB.prepare(
      `DELETE FROM keys WHERE revoked_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM key_activity a WHERE a.key_id = keys.id)
         AND NOT EXISTS (SELECT 1 FROM key_activity_daily a WHERE a.key_id = keys.id)`,
    ),
    // And what was kept of a device that is revoked, whatever tier it had at the end, once no line is left of it.
    env.DB.prepare(
      `DELETE FROM keys WHERE device_id IS NOT NULL
         AND device_id IN (SELECT id FROM devices WHERE revoked_at IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM key_activity a WHERE a.key_id = keys.id)
         AND NOT EXISTS (SELECT 1 FROM key_activity_daily a WHERE a.key_id = keys.id)`,
    ),
  ];
}

interface RecordRow {
  id: string;
  type: "daily" | "single";
  action: string;
  client: string | null;
  day: string | null;
  count: number | null;
  ts: number;
  item_id: string | null;
  title: string | null;
  now_title: string | null;
}

/** One page of the record of a key, the newest line first. A line whose thirty days are over is not shown. */
export async function listKeyRecord(env: Env, userId: string, keyId: string, offset: number, limit: number): Promise<{ entries: object[]; more: boolean }> {
  const t = now();
  const rows = await env.DB.prepare(
    `SELECT r.*, i.title AS now_title FROM (
       SELECT id, 'daily' AS type, action, client, day, count, last_at AS ts, NULL AS item_id, NULL AS title FROM key_activity_daily
        WHERE key_id = ?1 AND user_id = ?2 AND expires_at > ?3
       UNION ALL
       SELECT id, 'single' AS type, action, client, NULL AS day, NULL AS count, at AS ts, item_id, title FROM key_activity
        WHERE key_id = ?1 AND user_id = ?2 AND expires_at > ?3
     ) r LEFT JOIN items i ON i.id = r.item_id AND i.user_id = ?2 AND i.archived_at IS NULL
     ORDER BY r.ts DESC, r.id DESC LIMIT ?4 OFFSET ?5`,
  )
    .bind(keyId, userId, t, limit + 1, offset)
    .all<RecordRow>();
  const entries = rows.results.slice(0, limit).map((r) =>
    r.type === "daily"
      ? { id: r.id, type: r.type, action: r.action, client: r.client || null, day: r.day, count: r.count, last_at: iso(r.ts) }
      : {
          id: r.id,
          type: r.type,
          action: r.action,
          client: r.client || null,
          at: iso(r.ts),
          item_id: r.item_id,
          // A delete keeps what the record kept of the item, if anything; any other line reads the item as it is now.
          title: r.action === "delete" ? r.title : r.now_title,
        },
  );
  return { entries, more: rows.results.length > limit };
}
