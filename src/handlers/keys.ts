// Keys and the rows of signed-in devices (core#186, spec#66): what a device with the manage tier does with them.
// No key and no assistant may call any of these: none is marked `x-key` in the contract.
//
// The text of a key is in an answer in two places only, and nowhere else in this file: the answer of `createKey`
// while no copy is kept, and the answer of `copyKey`. Neither is written to a log or into the sentence of an error.
import { DAY, HOUR, now } from "../clock";
import { LIMITS, type Env } from "../env";
import { err } from "../errors";
import { CONTRACT } from "../generated/contract";
import { NO_CONTENT, ok, type AssistantRow, type Cx, type DeviceRow, type Handler, type UserRow } from "../types";
import { charLen, decodeCursor, encodeCursor, iso, newId, sha256Hex } from "../util";
import { builtinActor, deviceIsLive, revokeAssistantStatements, revokeKeyAssistantsStatements } from "../services/accounts";
import { rateLimit, rateLimitSpent } from "../services/guard";
import { forgetRefusalLine, forgetRefusals } from "../services/key-refusals";
import {
  ANALYZER_STEPS,
  DEVICE_CREDENTIAL_PREFIX,
  clearKeyRecordStatements,
  copyHasMasterKey,
  hasRecordSql,
  listKeyRecord,
  maskedOf,
  mintKey,
  noteKeyUse,
  openKey,
  removeKeyCopiesWhenOff,
  revokeDeviceKeyStatement,
  revokeKeyStatements,
  sealKey,
  switchOn,
  switchesView,
  SIGNED_OUT_KEY_SET,
  type KeyKind,
  type KeyRow,
} from "../services/keys";

// ---------------------------------------------------------------- what a key is, as a page lists it

/** A key the user made, as `Key`. */
export function keyView(env: Env, k: KeyRow) {
  return {
    id: k.id,
    name: k.name,
    kind: k.kind,
    masked: maskedOf(k),
    source: "key",
    created_at: iso(k.created_at),
    last_used_at: iso(k.last_used_at),
    last_used_by: k.last_used_by,
    last_action: k.last_action,
    // What `copyKey` would answer now (core#200): not revoked, the switch on, and a copy that a master key of this
    // deployment is there to open. A copy left under a version that was taken out of the configuration is none.
    can_copy: k.revoked_at === null && switchOn(env, "key_copy") && copyHasMasterKey(env, k),
    assistant_id: k.assistant_id,
    expired: false,
    revoked_at: iso(k.revoked_at),
  };
}

/**
 * A device with the save tier, as the `writer` key it is listed as. The core holds a hash of its credential and no
 * character of it, so what stands in its place is the prefix alone, and it can never be copied. `row` is what the
 * record of its use keeps of it, when it was used since the record exists.
 */
export function deviceKeyView(d: DeviceRow, row: Pick<KeyRow, "last_used_at" | "last_used_by" | "last_action" | "revoked_at"> | null) {
  return {
    id: d.id,
    name: d.name,
    kind: "writer" as const,
    masked: `${DEVICE_CREDENTIAL_PREFIX}…`,
    source: d.client,
    created_at: iso(d.created_at),
    last_used_at: iso(row?.last_used_at ?? d.last_used_at),
    last_used_by: row?.last_used_by ?? null,
    last_action: row?.last_action ?? null,
    can_copy: false,
    assistant_id: null,
    // The rule a device has always had: idle for `device_idle_days`, its credential is no longer taken.
    expired: d.revoked_at === null && !deviceIsLive(d),
    revoked_at: iso(d.revoked_at ?? row?.revoked_at ?? null),
  };
}

/** The devices that are listed as keys: every client device of the user with the save tier that is not revoked. */
async function saveDevices(env: Env, userId: string): Promise<DeviceRow[]> {
  const rows = await env.DB.prepare("SELECT * FROM devices WHERE user_id = ? AND tier = 'save' AND revoked_at IS NULL").bind(userId).all<DeviceRow>();
  return rows.results;
}

/** How many keys of the user work now: the ones made, and the devices listed as keys whose credential is still taken. */
export async function workingKeys(env: Env, userId: string): Promise<number> {
  const made = await env.DB.prepare("SELECT COUNT(*) AS n FROM keys WHERE user_id = ? AND device_id IS NULL AND revoked_at IS NULL").bind(userId).first<{ n: number }>();
  return (made?.n ?? 0) + (await saveDevices(env, userId)).filter(deviceIsLive).length;
}

interface Listed {
  id: string;
  createdAt: number;
  revokedAt: number | null;
  view: ReturnType<typeof keyView> | ReturnType<typeof deviceKeyView>;
}

/**
 * The keys a list shows: every key that is not revoked (those made, and the devices with the save tier), and of the
 * revoked ones those a line of the record is still left of. In no order.
 */
export async function listedKeys(env: Env, userId: string): Promise<Listed[]> {
  const t = now();
  const [rows, devices] = await Promise.all([
    env.DB.prepare(`SELECT * FROM keys k WHERE k.user_id = ?1 AND (k.revoked_at IS NULL OR ${hasRecordSql("k", "?2")})`).bind(userId, t).all<KeyRow>(),
    env.DB.prepare("SELECT * FROM devices WHERE user_id = ? AND tier = 'save'").bind(userId).all<DeviceRow>(),
  ]);
  const ofDevice = new Map(rows.results.filter((k) => k.device_id !== null).map((k) => [k.id, k]));
  const out: Listed[] = [];
  for (const k of rows.results) {
    if (k.device_id === null) out.push({ id: k.id, createdAt: k.created_at, revokedAt: k.revoked_at, view: keyView(env, k) });
  }
  for (const d of devices.results) {
    const row = ofDevice.get(d.id) ?? null;
    if (d.revoked_at === null) out.push({ id: d.id, createdAt: d.created_at, revokedAt: null, view: deviceKeyView(d, row) });
    // A revoked device is listed while a line of its record is left, and only when it was a key at the end.
    else if (row && row.revoked_at !== null) out.push({ id: d.id, createdAt: d.created_at, revokedAt: d.revoked_at, view: deviceKeyView(d, row) });
  }
  return out;
}

export const listKeys: Handler = async (cx) => {
  await removeKeyCopiesWhenOff(cx.env);
  const listed = await listedKeys(cx.env, cx.user!.id);
  // The keys that work, the newest first; after them the revoked ones, the one revoked last first.
  const working = listed.filter((k) => k.revokedAt === null).sort((a, b) => b.createdAt - a.createdAt);
  const revoked = listed.filter((k) => k.revokedAt !== null).sort((a, b) => b.revokedAt! - a.revokedAt!);
  return ok({ keys: [...working, ...revoked].map((k) => k.view), switches: switchesView(cx.env) });
};

/**
 * The keys as the account's data download has them: what the list shows of each, the oldest first, with the record
 * of its use. Never the key, its hash or its encrypted copy: none of the three is read here.
 */
export async function exportKeys(env: Env, userId: string): Promise<object[]> {
  const listed = (await listedKeys(env, userId)).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const out: object[] = [];
  for (const k of listed) {
    const activity: object[] = [];
    for (let offset = 0; ; offset += 500) {
      const page = await listKeyRecord(env, userId, k.id, offset, 500);
      activity.push(...page.entries);
      if (!page.more) break;
    }
    out.push({ name: k.view.name, kind: k.view.kind, created_at: k.view.created_at, last_used_at: k.view.last_used_at, revoked: k.revokedAt !== null, activity });
  }
  return out;
}

/** The name of the assistant that stands for a key: the key's name, made different when another assistant has it. */
async function assistantNameFor(env: Env, userId: string, name: string, keyId: string, own: string | null = null): Promise<string> {
  const taken = await env.DB.prepare("SELECT 1 FROM assistants WHERE user_id = ? AND name = ? AND revoked_at IS NULL AND id IS NOT ?").bind(userId, name, own).first();
  // A key's name need not be unique; an assistant's has to be. The page shows the key's name either way.
  return taken ? `${name} · ${keyId.slice(-6)}` : name;
}

/**
 * What a key that is not made is told when the day's count is why (core#220): the reason and when to come back, in
 * the words given for it, and not the one sentence every other 429 has.
 */
const TOO_MANY_TODAY = { zh: "今天建的钥匙太多了，过一天再建。", en: "You’ve made too many keys today. Try again in a day." };

export const createKey: Handler = async (cx) => {
  const env = cx.env;
  const user = cx.user!;
  const kind: KeyKind = cx.body.kind;
  const name = String(cx.body.name ?? "").trim();
  if (!name) throw err("bad_request", "要给钥匙起个名字。", "A name for the key is required.");
  if (charLen(name) > LIMITS.key_name_max_chars) throw err("bad_request", "名字太长。", "The name is too long.");
  await removeKeyCopiesWhenOff(env);
  // The day's count is of keys that are made, not of requests (core#200). A day that is used up is said first, as it
  // always was, and is only looked at here; then the limit of keys that work, whose refusal counts nothing; and only
  // a request that got past both is counted, as it goes on to make the key.
  await rateLimitSpent(env, `key-create:${user.id}`, LIMITS.keys_created_per_user_per_day, DAY, TOO_MANY_TODAY);
  if ((await workingKeys(env, user.id)) >= LIMITS.keys_per_user_max) {
    throw err("conflict", "钥匙已经到上限了，先撤掉不用的。", "You’ve reached the limit for keys. Revoke one you don’t use first.");
  }
  await rateLimit(env, `key-create:${user.id}`, LIMITS.keys_created_per_user_per_day, DAY, TOO_MANY_TODAY);
  const t = now();
  const id = newId("key");
  const minted = await mintKey(kind);
  // Only while the switch is on is a copy kept; otherwise this answer is the one time the key is given.
  const sealed = switchOn(env, "key_copy") ? await sealKey(env, id, user.id, minted.text) : null;
  const assistantId = kind === "analyzer" ? newId("ast") : null;
  const row: KeyRow = {
    id,
    user_id: user.id,
    name,
    kind,
    key_hash: minted.hash,
    revoked_hash: null,
    head: minted.head,
    tail: minted.tail,
    cipher: sealed?.cipher ?? null,
    cipher_version: sealed?.version ?? null,
    device_id: null,
    assistant_id: assistantId,
    created_at: t,
    last_used_at: null,
    last_used_by: null,
    last_action: null,
    last_save_at: null,
    last_save_result: null,
    last_save_kind: null,
    last_save_item_id: null,
    last_save_reason: null,
    last_failed_at: null,
    last_failed_kind: null,
    last_failed_reason: null,
    revoked_at: null,
  };
  // A key is written only while the device that asks for it is still signed in, and that is asked where it is
  // written: a request is let in before it gets here, and a device revoked since then makes no key.
  const stillIn = "WHERE EXISTS (SELECT 1 FROM devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL)";
  const statements: D1PreparedStatement[] = [];
  if (assistantId) {
    // One batch: there is never an analyzer key without its assistant, nor the reverse.
    statements.push(
      env.DB.prepare(`INSERT INTO assistants (id, user_id, name, kind, steps, client_id, runs_at, connected_at) SELECT ?, ?, ?, 'scheduled', ?, NULL, NULL, ? ${stillIn}`).bind(
        assistantId,
        user.id,
        await assistantNameFor(env, user.id, name, id),
        JSON.stringify(ANALYZER_STEPS),
        t,
        cx.device!.id,
        user.id,
      ),
    );
  }
  statements.push(
    env.DB.prepare(
      `INSERT INTO keys (id, user_id, name, kind, key_hash, head, tail, cipher, cipher_version, assistant_id, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? ${stillIn}`,
    ).bind(id, user.id, name, kind, row.key_hash, row.head, row.tail, row.cipher, row.cipher_version, assistantId, t, cx.device!.id, user.id),
  );
  const written = await env.DB.batch(statements);
  if ((written[written.length - 1].meta.changes ?? 0) === 0) throw err("unauthorized");
  const body: Record<string, unknown> = keyView(env, row);
  if (row.cipher === null) body.key = minted.text;
  return { status: 201, body, headers: { "cache-control": "no-store" } };
};

/** What an id of `/v1/keys/{id}` names. */
type Found =
  | { made: KeyRow; device?: undefined; row?: undefined }
  | { made?: undefined; device: DeviceRow; row: KeyRow | null };

/**
 * The key an id names, for this user: one that was made, or a device that is listed as a `writer` key (it has the
 * save tier, or it was revoked while it had it and a line of its record is left). `anyDevice`: for the record, which
 * stays under the id of a device that was raised from the save tier.
 */
async function findKey(cx: Cx, id: string, anyDevice = false): Promise<Found> {
  const user = cx.user!;
  const row = await cx.env.DB.prepare("SELECT * FROM keys WHERE id = ? AND user_id = ?").bind(id, user.id).first<KeyRow>();
  if (row && row.device_id === null) return { made: row };
  const device = await cx.env.DB.prepare("SELECT * FROM devices WHERE id = ? AND user_id = ?").bind(id, user.id).first<DeviceRow>();
  if (!device) throw err("not_found");
  const listed = device.revoked_at === null ? device.tier === "save" : row !== null && row.revoked_at !== null;
  if (!listed && !(anyDevice && row !== null)) throw err("not_found");
  return { device, row };
}

/** The id the record of its use is kept under. */
function idOf(found: Found): string {
  return found.made ? found.made.id : found.device.id;
}

function viewOf(env: Env, found: Found) {
  return found.made ? keyView(env, found.made) : deviceKeyView(found.device, found.row);
}

/**
 * Gives a key the user made another name, and the assistant that stands for it with it. The limit is the one of a
 * key's name, whichever operation the name came through.
 */
export async function renameMadeKey(env: Env, user: UserRow, key: KeyRow, raw: string): Promise<void> {
  const name = raw.trim();
  if (!name) throw err("bad_request", "要给钥匙起个名字。", "A name for the key is required.");
  if (charLen(name) > LIMITS.key_name_max_chars) {
    throw err("bad_request", `钥匙的名字最多 ${LIMITS.key_name_max_chars} 个字。`, `The name of a key has at most ${LIMITS.key_name_max_chars} characters.`);
  }
  if (key.revoked_at !== null) throw err("conflict", "这把钥匙已经撤掉了。", "This key was revoked.");
  const statements = [env.DB.prepare("UPDATE keys SET name = ? WHERE id = ? AND user_id = ?").bind(name, key.id, user.id)];
  if (key.assistant_id) {
    statements.push(
      env.DB.prepare("UPDATE assistants SET name = ? WHERE id = ? AND user_id = ?").bind(await assistantNameFor(env, user.id, name, key.id, key.assistant_id), key.assistant_id, user.id),
    );
  }
  await env.DB.batch(statements);
  key.name = name;
}

export const renameKey: Handler = async (cx) => {
  const env = cx.env;
  const user = cx.user!;
  const found = await findKey(cx, cx.path.id);
  if (found.made) {
    await renameMadeKey(env, user, found.made, cx.body.name);
    return ok(viewOf(env, found));
  }
  // A device keeps the limit its name has always had, which is the one of this request's body.
  if (found.device.revoked_at !== null) throw err("conflict", "这把钥匙已经撤掉了。", "This key was revoked.");
  const name = String(cx.body.name).trim();
  if (!name) throw err("bad_request", "要给钥匙起个名字。", "A name for the key is required.");
  await env.DB.batch([
    env.DB.prepare("UPDATE devices SET name = ? WHERE id = ? AND user_id = ?").bind(name, found.device.id, user.id),
    env.DB.prepare("UPDATE keys SET name = ? WHERE id = ? AND user_id = ?").bind(name, found.device.id, user.id),
  ]);
  found.device.name = name;
  return ok(viewOf(env, found));
};

/** Statements that revoke a device, as `revokeDevice` does; one with the save tier is marked as a revoked key. */
export function revokeDeviceStatements(env: Env, device: DeviceRow, t: number): D1PreparedStatement[] {
  return [
    env.DB.prepare("UPDATE devices SET revoked_at = ?, credential_hash = NULL WHERE id = ? AND user_id = ? AND revoked_at IS NULL").bind(t, device.id, device.user_id),
    env.DB.prepare("DELETE FROM push_targets WHERE device_id = ? AND user_id = ?").bind(device.id, device.user_id),
    ...(device.tier === "save" ? [revokeDeviceKeyStatement(env, device, t)] : []),
  ];
}

/** Revokes a key the user made. An `analyzer` key takes its assistant with it, in the same batch. */
export async function revokeMadeKey(env: Env, user: UserRow, key: KeyRow): Promise<void> {
  if (key.revoked_at !== null) return;
  const t = now();
  const statements = revokeKeyStatements(env, user.id, { id: key.id }, t);
  if (key.assistant_id) {
    const assistant = await env.DB.prepare("SELECT * FROM assistants WHERE id = ? AND user_id = ? AND revoked_at IS NULL").bind(key.assistant_id, user.id).first<AssistantRow>();
    if (assistant) statements.push(...revokeAssistantStatements(env, user, assistant, (await builtinActor(env, user.id, "worker"))?.assistantId ?? null, t));
  }
  await env.DB.batch(statements);
}

/**
 * The statements that revoke every key the user made and that still works: what the operator's sign-out of an
 * account does besides revoking its devices. The hash that lets a key in and the encrypted copy leave the row, the
 * row stays as what the record of its use hangs on, and an `analyzer` key takes the assistant that stands for it
 * with it: what that assistant had claimed is released, and a role it held falls back as for any assistant that is
 * disconnected. Unlike a revoke by the key's user (`revokeMadeKey`), no hash is kept aside (`SIGNED_OUT_KEY_SET`):
 * it was not the owner who revoked the key, so it is not told that the owner did, and it is `unauthorized` from the
 * next request on. Keys of other accounts, keys revoked earlier and devices listed as keys are not touched here: a
 * key its user revoked before the sign-out keeps the hash it had.
 *
 * Nothing is read beforehand. Which keys and which assistants there are is asked inside the statements, so in the
 * one batch they run in, which is one transaction, they are the ones there are at that moment. The assistants go
 * first, found by their keys; the keys last.
 *
 * No line is written into the record of a key's use: the contract has no word for a revocation yet (spec#74).
 */
export function revokeMadeKeysStatements(env: Env, userId: string, t: number): D1PreparedStatement[] {
  return [
    ...revokeKeyAssistantsStatements(env, userId, t),
    env.DB.prepare(`UPDATE keys SET revoked_at = ?1, ${SIGNED_OUT_KEY_SET} WHERE device_id IS NULL AND user_id = ?2 AND revoked_at IS NULL`).bind(t, userId),
  ];
}

export const revokeKey: Handler = async (cx) => {
  const found = await findKey(cx, cx.path.id);
  if (found.made) await revokeMadeKey(cx.env, cx.user!, found.made);
  else if (found.device.revoked_at === null) await cx.env.DB.batch(revokeDeviceStatements(cx.env, found.device, now()));
  return NO_CONTENT;
};

export const copyKey: Handler = async (cx) => {
  const env = cx.env;
  const user = cx.user!;
  // The switch first: while it is off the operation is not there, and such a call is not counted.
  await removeKeyCopiesWhenOff(env);
  if (!switchOn(env, "key_copy")) throw err("conflict", "这个核心没有开「复制钥匙」。", "Copying a key is switched off on this core.");
  const found = await findKey(cx, cx.path.id);
  await rateLimit(env, `key-copy:${user.id}`, LIMITS.key_copies_per_user_per_hour, HOUR);
  const noCopy = err("conflict", "这把钥匙复制不了，只能换一把。", "This key cannot be copied. It can only be replaced by a new one.");
  if (!found.made || found.made.revoked_at !== null) throw noCopy;
  const text = await openKey(env, found.made);
  if (text === null) throw noCopy;
  // A line of its own in the record, under the name of the device that asked. Not a use of the key.
  await noteKeyUse(env, { keyId: found.made.id, user, action: "copy", client: cx.device!.name });
  return { status: 200, body: { key: text }, headers: { "cache-control": "no-store" } };
};

// ---------------------------------------------------------------- the record of a key's use

export const listKeyActivity: Handler = async (cx) => {
  const found = await findKey(cx, cx.path.id, true);
  const offset = decodeCursor(cx.query.cursor);
  const limit = cx.query.limit ?? 50;
  const page = await listKeyRecord(cx.env, cx.user!.id, idOf(found), offset, limit);
  return ok({ entries: page.entries, next_cursor: page.more ? encodeCursor(offset + limit) : null });
};

export const clearKeyActivity: Handler = async (cx) => {
  const found = await findKey(cx, cx.path.id, true);
  const id = idOf(found);
  await cx.env.DB.batch([
    ...clearKeyRecordStatements(cx.env, cx.user!.id, id),
    // Who came last and what was done last are what the record said: they go with it. When it was used stays.
    cx.env.DB.prepare("UPDATE keys SET last_used_by = NULL, last_action = NULL WHERE id = ? AND user_id = ?").bind(id, cx.user!.id),
  ]);
  // What was refused to the key and is counted but not written yet (core#250) is of the record that was cleared.
  forgetRefusals(id);
  return NO_CONTENT;
};

export const clearKeyActivityEntry: Handler = async (cx) => {
  const found = await findKey(cx, cx.path.id, true);
  const id = idOf(found);
  // Which line it is, read before it is gone: a line of refusals takes with it what is counted for it and not
  // written yet (core#250), so that the line does not come back.
  const [line, daily, single] = await cx.env.DB.batch([
    cx.env.DB.prepare("SELECT action, day, client FROM key_activity_daily WHERE id = ? AND key_id = ? AND user_id = ?").bind(cx.path.entry_id, id, cx.user!.id),
    cx.env.DB.prepare("DELETE FROM key_activity_daily WHERE id = ? AND key_id = ? AND user_id = ?").bind(cx.path.entry_id, id, cx.user!.id),
    cx.env.DB.prepare("DELETE FROM key_activity WHERE id = ? AND key_id = ? AND user_id = ?").bind(cx.path.entry_id, id, cx.user!.id),
  ]);
  if ((daily!.meta.changes ?? 0) + (single!.meta.changes ?? 0) === 0) throw err("not_found");
  const cleared = (line!.results as { action: string; day: string; client: string }[])[0];
  if (cleared) await forgetRefusalLine(cx.env, id, cleared);
  return NO_CONTENT;
};

// ---------------------------------------------------------------- the rows of signed-in devices

interface Group {
  id: string;
  name: string;
  type: string;
  devices: DeviceRow[];
}

/** The id of a row: it stands for the kind and the name, and says neither. */
async function groupId(type: string, name: string): Promise<string> {
  return "dg_" + (await sha256Hex(`device-group|${type}|${name}`)).slice(0, 32);
}

/**
 * The rows: every client device of the user with the read or the manage tier that is not revoked, those of one kind
 * and one name (trimmed, compared to the character) together. A device whose credential stopped working by idleness
 * stays in its row until it is revoked.
 */
async function deviceGroups(env: Env, userId: string): Promise<Group[]> {
  const rows = await env.DB.prepare("SELECT * FROM devices WHERE user_id = ? AND tier IN ('read', 'manage') AND revoked_at IS NULL ORDER BY created_at").bind(userId).all<DeviceRow>();
  const groups = new Map<string, Group>();
  for (const d of rows.results) {
    const name = d.name.trim();
    const key = `${d.client}\n${name}`;
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { id: await groupId(d.client, name), name, type: d.client, devices: [] }));
    group.devices.push(d);
  }
  return [...groups.values()];
}

const usedAt = (d: DeviceRow) => d.last_used_at ?? d.created_at;

function isStale(g: Group, thisDevice: string, t: number): boolean {
  // The row of the calling device is never stale: it is being used now.
  return !g.devices.some((d) => d.id === thisDevice) && g.devices.every((d) => usedAt(d) <= t - LIMITS.device_stale_days * DAY);
}

function groupView(g: Group, thisDevice: string, t: number) {
  const used = g.devices.map((d) => d.last_used_at).filter((at): at is number => at !== null);
  return {
    id: g.id,
    name: g.name,
    type: g.type,
    created_at: iso(Math.min(...g.devices.map((d) => d.created_at))),
    last_used_at: used.length > 0 ? iso(Math.max(...used)) : null,
    this_device: g.devices.some((d) => d.id === thisDevice),
    group_count: g.devices.length,
    stale: isStale(g, thisDevice, t),
    expired: g.devices.every((d) => !deviceIsLive(d)),
  };
}

export const listDeviceGroups: Handler = async (cx) => {
  const t = now();
  const me = cx.device!.id;
  const groups = await deviceGroups(cx.env, cx.user!.id);
  const lastUse = (g: Group) => Math.max(...g.devices.map(usedAt));
  // The row of the calling device first, then by the last use, the newest first.
  groups.sort((a, b) => Number(b.devices.some((d) => d.id === me)) - Number(a.devices.some((d) => d.id === me)) || lastUse(b) - lastUse(a));
  return ok({ groups: groups.map((g) => groupView(g, me, t)) });
};

async function ownGroup(cx: Cx): Promise<Group> {
  const group = (await deviceGroups(cx.env, cx.user!.id)).find((g) => g.id === cx.path.id);
  if (!group) throw err("not_found");
  return group;
}

export const renameDeviceGroup: Handler = async (cx) => {
  const group = await ownGroup(cx);
  const name = String(cx.body.name).trim();
  if (!name) throw err("bad_request", "要有一个名字。", "A name is required.");
  await cx.env.DB.batch(group.devices.map((d) => cx.env.DB.prepare("UPDATE devices SET name = ? WHERE id = ? AND user_id = ?").bind(name, d.id, cx.user!.id)));
  // The row the devices are in now: a new name is a new id, and a name another row had puts them into that row.
  const id = await groupId(group.type, name);
  const now_ = (await deviceGroups(cx.env, cx.user!.id)).find((g) => g.id === id);
  if (!now_) throw err("not_found");
  return ok(groupView(now_, cx.device!.id, now()));
};

/** Revokes the devices of rows, all but the calling one. How many were revoked. */
async function revokeGroups(cx: Cx, groups: Group[]): Promise<number> {
  const t = now();
  const devices = groups.flatMap((g) => g.devices).filter((d) => d.id !== cx.device!.id);
  if (devices.length === 0) return 0;
  // The calling device has the manage tier and stays, so the account is never left without one.
  await cx.env.DB.batch(devices.flatMap((d) => revokeDeviceStatements(cx.env, d, t)));
  return devices.length;
}

export const revokeDeviceGroup: Handler = async (cx) => ok({ revoked: await revokeGroups(cx, [await ownGroup(cx)]) });

export const revokeStaleDeviceGroups: Handler = async (cx) => {
  const t = now();
  const named = new Set<string>(cx.body.ids);
  // Only the rows that were named, and of those only the ones that are still stale now: a row that was used in the
  // meantime, one that is gone and an id that is not known are passed over.
  const groups = (await deviceGroups(cx.env, cx.user!.id)).filter((g) => named.has(g.id) && isStale(g, cx.device!.id, t));
  return ok({ revoked: await revokeGroups(cx, groups), groups: groups.length });
};

// ---------------------------------------------------------------- /llms.txt

/**
 * The page an assistant reads to learn how to connect (contract: `getAssistantGuide`). Its words are the user
 * experience's (spec#67) and are not in this repository yet, and nothing stands in for them: until they are, this
 * address has no content and says so, the 404 of an address of the core that names nothing. It stays the core's own
 * address (`isCorePath`), so a page of the web app is never given for it.
 */
export const getAssistantGuide: Handler = async () => {
  throw err("not_found");
};
