// Takes the checks of keys out one at a time and runs the tests of keys after each (core#186): a check that can be
// taken out without a test going red is a check nothing holds the core to.
//
//   node scripts/key-mutations.mjs [--only <id>[,<id>…]] [--out <file.md>]
//
// For each entry of TAKE_OUTS: the one piece of source is replaced (it has to stand in its file exactly once), the
// test files named are run (on the Workers runtime; a file under test-node/ on Node, and of it only the tests
// NODE_ONLY names), the file is put back as it was, and the tests that failed are written down. Where what is held
// is that something is NOT in an answer, the piece is replaced by one that puts it there. It ends with status 1 when a take-out left every test green, when a piece was not found, or when
// the tests are not green before anything is taken out. The source files are put back whatever happens, and that
// they are is checked at the end against what they were at the start.
//
// It writes nothing but the table; it needs no network and no credential. It takes a few minutes.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEYS = ["test/keys.test.ts"];
const RECORD = ["test/key-record.test.ts"];
const ROWS = ["test/device-groups.test.ts"];
const SWITCHES = ["test/key-switches.test.ts"];
const GUIDE = ["test/assistant-guide.test.ts"];
const START = ["test-node/stop.test.ts"];
/** What the review of the keys left without a test (core#200). */
const REVIEW = ["test/keys-review-200.test.ts"];
/** What a revoked key is told, and the two lines of what was refused (core#250). */
const REFUSALS = ["test/key-refusals.test.ts"];
/** Of a file that runs on Node, the tests that are run: the whole file starts many servers and takes minutes. */
const NODE_ONLY = { "test-node/stop.test.ts": "the switches of keys at the start|as the server stops|at its own full hour" };

/** id, what is taken out, the file, the piece as it stands, what replaces it, the tests that have to notice. */
const TAKE_OUTS = [
  // ---- what a key may call: the one place that decides it (services/keys.ts, keyMay)
  ["may-1", "an operation not marked for keys is refused to a key", "src/services/keys.ts", `  if (op.key === null) return false;\n`, ``, KEYS],
  ["may-2", "an operation marked for analyzer keys is refused to a writer key", "src/services/keys.ts", `  if (op.key === "analyzer" && kind !== "analyzer") return false;\n`, ``, KEYS],
  ["may-3", "an operation of assistants is refused to a writer key, which stands for no assistant", "src/services/keys.ts", `  if (op.auth === "assistant" && kind !== "analyzer") return false;\n`, ``, KEYS],
  ["may-4", "an operation behind a switch is refused while the switch is off", "src/services/keys.ts", `  if (op.keySwitch !== null && !switchOn(env, op.keySwitch as SwitchName)) return false;\n`, ``, KEYS],
  ["may-5", "a writer key has one tool, save_item", "src/services/keys.ts", `  if (kind === "writer" && op.operationId !== "saveItem") return false;\n`, ``, KEYS],
  // ---- where that decision is asked
  ["ask-1", "a plain request of a key is held to what its kind may call", "src/app.ts", `      if (!keyMay(env, op, caller.key.kind)) {\n`, `      if (false) {\n`, KEYS],
  ["ask-2", "a tool call of a key is held to what its kind may call", "src/mcp.ts", `if (!listed || !deps.run) {`, `if (!deps.run) {`, KEYS],
  ["ask-3", "the tool list of a key holds only its tools", "src/mcp.ts", `caller.key ? toolsForKey(env, caller.key.key.kind) : toolsFor(caller.actor)`, `caller.key ? CONTRACT.tools : toolsFor(caller.actor)`, KEYS],
  ["ask-4", "a device is held to its tier (a save or read device does not reach the keys)", "src/app.ts", `      if (!tierAllows(device.tier, op.tier ?? "manage")) throw err("forbidden", DEVICE_MAY_NOT.zh, DEVICE_MAY_NOT.en);\n`, ``, KEYS],
  ["ask-5", "adding to an item is only for the item the caller just saved", "src/handlers/items.ts", `const item = namedLast(cx, cx.path.id, t) ? await liveItem(cx.env, cx.user!.id, cx.path.id) : null;`, `const item = await liveItem(cx.env, cx.user!.id, cx.path.id);`, KEYS],
  ["ask-6", "whether a value is a key is asked of the table of keys for every value, whatever it begins with", "src/services/keys.ts", `  if (typeof bearer !== "string" || bearer === "") return null;\n`, `  if (typeof bearer !== "string" || !(bearer.startsWith("kw_") || bearer.startsWith("ka_"))) return null;\n`, KEYS],
  ["ask-7", "a request of a key that names no language is answered in the language of its account", "src/app.ts", `      cx.lang = lang = pickLang(header, caller.user.lang);\n`, ``, REVIEW],
  ["ask-8", "the assistant of an analyzer key acts under the name of the key, whatever its own row is called", "src/services/keys.ts", `assistant = { ...actorOf(row), name: key.name };`, `assistant = actorOf(row);`, REVIEW],
  // ---- a key that does not work
  ["off-1", "a revoked key is not taken (the moment of the revoke)", "src/services/keys.ts", `"SELECT * FROM keys WHERE key_hash = ? AND revoked_at IS NULL"`, `"SELECT * FROM keys WHERE key_hash = ?"`, KEYS],
  ["off-2", "revoking a key takes its hash out of the row", "src/services/keys.ts", "`UPDATE keys SET revoked_at = ?1, ${REVOKED_KEY_SET} WHERE user_id = ?2 AND ${by} AND revoked_at IS NULL`", "`UPDATE keys SET revoked_at = ?1, revoked_hash = key_hash, cipher = NULL, cipher_version = NULL WHERE user_id = ?2 AND ${by} AND revoked_at IS NULL`", KEYS],
  ["off-3", "revoking a key takes its encrypted copy out of the row", "src/services/keys.ts", "`UPDATE keys SET revoked_at = ?1, ${REVOKED_KEY_SET} WHERE user_id = ?2 AND ${by} AND revoked_at IS NULL`", "`UPDATE keys SET revoked_at = ?1, revoked_hash = key_hash, key_hash = NULL WHERE user_id = ?2 AND ${by} AND revoked_at IS NULL`", KEYS],
  ["off-4", "a key is of the kind its row says and its prefix says", "src/services/keys.ts", ` || !bearer.startsWith(KEY_PREFIX[key.kind])) return null;`, `) return null;`, KEYS],
  ["off-5", "the key of a suspended account is not taken", "src/services/keys.ts", `  if (!user || user.suspended_at !== null) return null;\n  let assistant`, `  if (!user) return null;\n  let assistant`, KEYS],
  ["off-6", "an analyzer key whose assistant is gone is not taken", "src/services/keys.ts", `AND user_id = ? AND revoked_at IS NULL").bind(key.assistant_id, key.user_id).first<AssistantRow>();`, `AND user_id = ?").bind(key.assistant_id, key.user_id).first<AssistantRow>();`, KEYS],
  ["off-7", "revoking an analyzer key revokes the assistant that stands for it", "src/handlers/keys.ts", `    if (assistant) statements.push(...revokeAssistantStatements(`, `    if (assistant && false) statements.push(...revokeAssistantStatements(`, KEYS],
  ["off-8", "disconnecting the assistant of an analyzer key revokes the key", "src/services/accounts.ts", `    env.DB.prepare("UPDATE keys SET revoked_at = ?, revoked_hash = key_hash, key_hash = NULL, cipher = NULL, cipher_version = NULL WHERE assistant_id = ? AND user_id = ? AND revoked_at IS NULL").bind(t, assistant.id, user.id),\n`, ``, KEYS],
  ["off-9", "signed out by the operator, a device listed as a key is marked revoked among the keys", "src/handlers/admin.ts", `    env.DB.prepare("UPDATE keys SET revoked_at = ? WHERE user_id = ? AND device_id IS NOT NULL AND revoked_at IS NULL").bind(t, user.id),\n`, ``, KEYS],
  ["off-10", "taken away by the operator, a device listed as a key is marked revoked among the keys", "src/handlers/admin.ts", `    env.DB.prepare("UPDATE keys SET revoked_at = ? WHERE id = ? AND user_id = ? AND device_id IS NOT NULL AND revoked_at IS NULL").bind(now(), row.device_id, params.id),\n`, ``, KEYS],
  // ---- the operator signs an account out (core PR #198, cto's third point)
  ["off-11", "signed out by the operator, every key the user made is revoked", "src/handlers/admin.ts", `    ...revokeMadeKeysStatements(env, user.id, t),\n`, ``, KEYS],
  ["off-12", "signed out by the operator, the hash of a key leaves its row", "src/handlers/keys.ts", "`UPDATE keys SET revoked_at = ?1, ${SIGNED_OUT_KEY_SET} WHERE device_id IS NULL", "`UPDATE keys SET revoked_at = ?1, cipher = NULL, cipher_version = NULL WHERE device_id IS NULL", KEYS],
  ["off-13", "signed out by the operator, the encrypted copy of a key leaves its row", "src/handlers/keys.ts", "`UPDATE keys SET revoked_at = ?1, ${SIGNED_OUT_KEY_SET} WHERE device_id IS NULL", "`UPDATE keys SET revoked_at = ?1, key_hash = NULL WHERE device_id IS NULL", KEYS],
  ["off-14", "signed out by the operator, the assistant of an analyzer key goes with its key", "src/handlers/keys.ts", `    ...revokeKeyAssistantsStatements(env, userId, t),\n`, ``, KEYS],
  ["off-15", "signed out by the operator, a key revoked earlier keeps the moment it was revoked at", "src/handlers/keys.ts", "WHERE device_id IS NULL AND user_id = ?2 AND revoked_at IS NULL`", "WHERE device_id IS NULL AND user_id = ?2`", KEYS],
  ["off-16", "signed out while suspended, the role of an analyzer key's assistant falls back as for any account", "src/services/accounts.ts", `"(SELECT id FROM assistants WHERE user_id = ?1 AND built_in = 'worker' AND revoked_at IS NULL)"`, `"(SELECT a.id FROM assistants a JOIN users u ON u.id = a.user_id AND u.suspended_at IS NULL WHERE a.user_id = ?1 AND a.built_in = 'worker' AND a.revoked_at IS NULL)"`, KEYS],
  ["off-17", "signed out by the operator, the assistants are revoked", "src/services/accounts.ts", "`UPDATE assistants SET revoked_at = ?2 WHERE user_id = ?1 AND revoked_at IS NULL AND id IN ${them}`", "`UPDATE assistants SET revoked_at = ?2 WHERE user_id = ?1 AND revoked_at IS NULL AND 0 AND id IN ${them}`", KEYS],
  ["off-18", "signed out by the operator, what a key's assistant had claimed is given back: the claim", "src/services/accounts.ts", "`UPDATE claims SET status = 'released' WHERE user_id = ?1 AND status = 'active' AND assistant_id IN ${them}`", "`UPDATE claims SET status = 'released' WHERE user_id = ?1 AND status = 'active' AND 0 AND assistant_id IN ${them}`", KEYS],
  ["off-19", "signed out by the operator, what a key's assistant had claimed is given back: the item", "src/services/accounts.ts", "`UPDATE items SET claim_id = NULL, claim_expires_at = NULL WHERE user_id = ?1 AND claim_id IN ${held}`).bind(userId),\n    env.DB.prepare(`UPDATE digests", "`UPDATE items SET claim_id = NULL, claim_expires_at = NULL WHERE user_id = ?1 AND 0 AND claim_id IN ${held}`).bind(userId),\n    env.DB.prepare(`UPDATE digests", KEYS],
  ["off-20", "signed out by the operator, the roles a key's assistant held fall back", "src/services/accounts.ts", "         role_analysis = CASE WHEN role_analysis IN ${them} THEN ${fallback} ELSE role_analysis END,\n         role_digest = CASE WHEN role_digest IN ${them} THEN ${fallback} ELSE role_digest END,\n         role_deep_read = CASE WHEN role_deep_read IN ${them} THEN NULL ELSE role_deep_read END,", "         role_analysis = role_analysis,\n         role_digest = CASE WHEN role_digest IN ${them} THEN ${fallback} ELSE role_digest END,\n         role_deep_read = CASE WHEN role_deep_read IN ${them} THEN NULL ELSE role_deep_read END,", KEYS],
  ["off-21", "signed out by the operator, what waited for a key's assistant goes to whoever analyses now", "src/services/accounts.ts", "       WHERE user_id = ?1 AND dispatch_to IN ${them} AND analysed_at IS NULL AND archived_at IS NULL`", "       WHERE user_id = ?1 AND 0 AND dispatch_to IN ${them} AND analysed_at IS NULL AND archived_at IS NULL`", KEYS],
  ["off-22", "signed out by the operator, the assistants are found by their keys before the keys are revoked", "src/handlers/keys.ts", "    ...revokeKeyAssistantsStatements(env, userId, t),\n    env.DB.prepare(`UPDATE keys SET revoked_at = ?1, ${SIGNED_OUT_KEY_SET} WHERE device_id IS NULL AND user_id = ?2 AND revoked_at IS NULL`).bind(t, userId),\n", "    env.DB.prepare(`UPDATE keys SET revoked_at = ?1, ${SIGNED_OUT_KEY_SET} WHERE device_id IS NULL AND user_id = ?2 AND revoked_at IS NULL`).bind(t, userId),\n    ...revokeKeyAssistantsStatements(env, userId, t),\n", KEYS],
  ["off-23", "signed out by the operator, the devices and the keys go in one transaction, or neither goes", "src/handlers/admin.ts", `    ...revokeMadeKeysStatements(env, user.id, t),\n  ]);\n`, `  ]);\n  await env.DB.batch(revokeMadeKeysStatements(env, user.id, t));\n`, REVIEW],
  // ---- one account's keys are not another's
  ["own-1", "a key is found only among the keys of the calling account", "src/handlers/keys.ts", `"SELECT * FROM keys WHERE id = ? AND user_id = ?").bind(id, user.id).first<KeyRow>();\n  if (row && row.device_id === null) return { made: row };`, `"SELECT * FROM keys WHERE id = ?").bind(id).first<KeyRow>();\n  if (row && row.device_id === null) return { made: row };`, KEYS],
  ["own-2", "a writer key among the devices is found only in the calling account", "src/handlers/devices.ts", `"SELECT * FROM keys WHERE id = ? AND user_id = ? AND device_id IS NULL AND kind = 'writer' AND revoked_at IS NULL").bind(where.id, cx.user!.id)`, `"SELECT * FROM keys WHERE id = ? AND device_id IS NULL AND kind = 'writer' AND revoked_at IS NULL").bind(where.id)`, KEYS],
  ["own-3", "the operator's sign-out revokes the keys of the account that is signed out, and of no other", "src/handlers/keys.ts", "WHERE device_id IS NULL AND user_id = ?2 AND revoked_at IS NULL`", "WHERE device_id IS NULL AND ?2 IS NOT NULL AND revoked_at IS NULL`", KEYS],
  // ---- making a key
  ["make-1", "at most 100 keys work at a time", "src/handlers/keys.ts", `  if ((await workingKeys(env, user.id)) >= LIMITS.keys_per_user_max) {`, `  if ((await workingKeys(env, user.id)) >= Infinity) {`, KEYS],
  ["make-2", "at most 20 keys are made in a day", "src/handlers/keys.ts", "  await rateLimit(env, `key-create:${user.id}`, LIMITS.keys_created_per_user_per_day, DAY, TOO_MANY_TODAY);\n", ``, KEYS],
  ["make-3", "a copy is kept only while the switch is on", "src/handlers/keys.ts", `const sealed = switchOn(env, "key_copy") ? await sealKey(env, id, user.id, minted.text) : null;`, `const sealed = await sealKey(env, id, user.id, minted.text);`, KEYS],
  ["make-4", "the steps of an analyzer key's assistant cannot be changed", "src/handlers/settings.ts", `        throw err("bad_request", "解读钥匙能做什么是固定的，不能逐步改。", "What an analyzer key may do is fixed; its steps cannot be changed.");\n`, ``, KEYS],
  ["make-5", "the kind of a writer key cannot be changed among the devices", "src/handlers/devices.ts", `      if (tier !== undefined && tier !== "save") throw err("bad_request", "钥匙的种类建了之后不能改。", "The kind of a key cannot be changed once it is made.");\n`, ``, KEYS],
  ["make-6", "a key is written only while the device that asks for it is still signed in", "src/handlers/keys.ts", `  const stillIn = "WHERE EXISTS (SELECT 1 FROM devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL)";\n`, `  const stillIn = "WHERE EXISTS (SELECT 1 FROM devices WHERE id = ? AND user_id = ?)";\n`, KEYS],
  ["make-7", "a day whose keys are all made is said first, before the limit of keys is asked", "src/handlers/keys.ts", "  await rateLimitSpent(env, `key-create:${user.id}`, LIMITS.keys_created_per_user_per_day, DAY, TOO_MANY_TODAY);\n", ``, REVIEW],
  ["make-8", "a key refused at the limit of keys is not counted against the day (put in its place: the look counts)", "src/handlers/keys.ts", "  await rateLimitSpent(env, `key-create:${user.id}`, LIMITS.keys_created_per_user_per_day, DAY, TOO_MANY_TODAY);\n", "  await rateLimit(env, `key-create:${user.id}`, LIMITS.keys_created_per_user_per_day, DAY, TOO_MANY_TODAY);\n", REVIEW],
  // ---- the copy of a key
  ["copy-1", "copying answers 409 and is not counted while the switch is off", "src/handlers/keys.ts", `  if (!switchOn(env, "key_copy")) throw err("conflict", "这个核心没有开「复制钥匙」。", "Copying a key is switched off on this core.");\n`, ``, KEYS],
  ["copy-2", "30 copies an hour for an account", "src/handlers/keys.ts", "  await rateLimit(env, `key-copy:${user.id}`, LIMITS.key_copies_per_user_per_hour, HOUR);\n", ``, KEYS],
  ["copy-3", "a revoked key is not copied, whatever its row still holds", "src/handlers/keys.ts", `  if (!found.made || found.made.revoked_at !== null) throw noCopy;`, `  if (!found.made) throw noCopy;`, KEYS],
  ["copy-4", "the answer that carries a copied key is not to be stored", "src/handlers/keys.ts", `return { status: 200, body: { key: text }, headers: { "cache-control": "no-store" } };`, `return { status: 200, body: { key: text } };`, KEYS],
  ["copy-5", "the answer that carries a new key is not to be stored", "src/handlers/keys.ts", `return { status: 201, body, headers: { "cache-control": "no-store" } };`, `return { status: 201, body };`, KEYS],
  ["copy-6", "switched off, the copies are removed", "src/services/keys.ts", `"UPDATE keys SET cipher = NULL, cipher_version = NULL WHERE cipher IS NOT NULL"`, `"UPDATE keys SET cipher = NULL, cipher_version = NULL WHERE 0"`, KEYS],
  ["copy-7", "the switch is off where there is no master key", "src/services/keys.ts", `  if (name === "key_copy" && on && masterKeys(env).length === 0) return false;\n`, ``, KEYS],
  ["copy-8", "a copy opens only as the copy of its own key", "src/services/keys.ts", "return enc.encode(`key-copy|${keyId}|${userId}`) as Uint8Array<ArrayBuffer>;", `return enc.encode("key-copy") as Uint8Array<ArrayBuffer>;`, KEYS],
  ["copy-9", "set on with no master key that can be used, the switch is off and the copies are removed", "src/services/keys.ts", `  if (switchOn(env, "key_copy")) return 0;\n`, `  if (switchAsked(env, "key_copy")) return 0;\n`, SWITCHES],
  ["copy-10", "a key whose copy no master key of the configuration opens says that it cannot be copied", "src/handlers/keys.ts", ` && copyHasMasterKey(env, k)`, ` && k.cipher !== null`, REVIEW],
  ["copy-11", "switched off, the copies are removed as the server starts", "src/node/server.ts", `keep(removeKeyCopiesWhenOff(env));\n`, ``, START],
  // ---- the deployment's own setting of a switch (core PR #198, cto's first point)
  ["set-1", "a setting that says off is off whatever the default of the contract", "src/services/keys.ts", `  return typeof set === "boolean" ? set : CONTRACT.switches[name] === true;`, `  return set === true ? true : CONTRACT.switches[name] === true;`, SWITCHES],
  ["set-2", "a setting that says on is on whatever the default of the contract", "src/services/keys.ts", `  return typeof set === "boolean" ? set : CONTRACT.switches[name] === true;`, `  return set === false ? false : CONTRACT.switches[name] === true;`, SWITCHES],
  ["set-3", "a setting that cannot be read is no setting: the default of the contract holds, not off", "src/services/keys.ts", `  return SWITCH_WORDS.get(raw) ?? "unreadable";`, `  return SWITCH_WORDS.get(raw) ?? false;`, SWITCHES],
  ["set-4", "where nothing is set the default is the contract's, not one written in the code", "src/services/keys.ts", `  return typeof set === "boolean" ? set : CONTRACT.switches[name] === true;`, `  return typeof set === "boolean" ? set : false;`, SWITCHES],
  ["set-5", "each setting that cannot be read has its sentence for the log", "src/services/keys.ts", `SWITCH_NAMES.filter((name) => switchSetting(env, name) === "unreadable")`, `SWITCH_NAMES.filter(() => false)`, SWITCHES],
  ["set-6", "the sentence for the log does not repeat what was written in the setting", "src/services/keys.ts", "`${SWITCH_ENV[name]} is set to a value that is neither", "`${SWITCH_ENV[name]} is set to ${env[SWITCH_ENV[name]]}, a value that is neither", SWITCHES],
  ["set-7", "a KEY_COPY that cannot be read is off, and the copies are removed", "src/services/keys.ts", `  if (switchOn(env, "key_copy")) return 0;\n`, `  if (switchOn(env, "key_copy") || switchSetting(env, "key_copy") === "unreadable") return 0;\n`, SWITCHES],
  ["set-8", "the server says each unreadable setting once, when it starts", "src/node/server.ts", `for (const unread of switchWarnings(env)) console.warn(unread);\n`, ``, START],
  // ---- words that are not written yet: nothing stands in for them (core PR #198, cto's second point)
  ["guide-1", "/llms.txt is the core's own address: a page of the web app is never given for it", "src/index.ts", `    path === "/llms.txt" ||\n`, ``, GUIDE],
  ["guide-2", "/llms.txt has no content until its words are here", "src/handlers/keys.ts", `export const getAssistantGuide: Handler = async () => {\n  throw err("not_found");\n};`, "export const getAssistantGuide: Handler = async (cx) => new Response(`Endpoint: ${cx.origin}/mcp\\n`, { headers: { \"content-type\": \"text/plain; charset=utf-8\" } });", GUIDE],
  ["guide-3", "the 401 of the assistant endpoint ends with no sentence of the core's own (put back: the pointer)", "src/mcp.ts", `    const body = (e instanceof ApiError ? e : err("unauthorized")).body(lang);\n`, "    const body = (e instanceof ApiError ? e : err(\"unauthorized\")).body(lang);\n    body.error.message += ` How to connect: ${origin}/llms.txt`;\n", GUIDE],
  ["guide-4", "an address outside the core's own is the web app's to answer, whatever it answers", "src/index.ts", `    if (env.WEB) return env.WEB.fetch(request);\n`, ``, GUIDE],
  // ---- the record, where it is about what may be kept or said
  ["rec-1", "the title of an item deleted with a key is kept only behind its switch", "src/services/keys.ts", `if (cx.key && op.operationId === "deleteItem" && switchOn(cx.env, "key_delete_keeps_title")) {`, `if (cx.key && op.operationId === "deleteItem") {`, RECORD],
  ["rec-2", "a name is taken from the session header only when this core signed it", "src/services/keys.ts", `  if (!(await safeEqual(session.slice(dot + 1), await sessionSignature(env.SIGNING_KEY, payload)))) return null;\n`, ``, RECORD],
  ["rec-3", "a device is recorded as a key only while it has the save tier", "src/services/keys.ts", `const device = !cx.key && cx.device?.tier === "save" ? cx.device : undefined;`, `const device = !cx.key && cx.device ? cx.device : undefined;`, RECORD],
  ["rec-4", "a line of a record is cleared only in the record of the key that was named", "src/handlers/keys.ts", `"DELETE FROM key_activity WHERE id = ? AND key_id = ? AND user_id = ?").bind(cx.path.entry_id, id, cx.user!.id)`, `"DELETE FROM key_activity WHERE id = ?").bind(cx.path.entry_id)`, RECORD],
  ["rec-5", "a merged line of the record whose thirty days are over is not shown", "src/services/keys.ts", "FROM key_activity_daily\n        WHERE key_id = ?1 AND user_id = ?2 AND expires_at > ?3", "FROM key_activity_daily\n        WHERE key_id = ?1 AND user_id = ?2", REVIEW],
  ["rec-6", "a revoked key is not listed for a merged line whose thirty days are over", "src/services/keys.ts", "FROM key_activity_daily a WHERE a.key_id = ${k}.id AND a.user_id = ${k}.user_id AND a.expires_at > ${t}", "FROM key_activity_daily a WHERE a.key_id = ${k}.id AND a.user_id = ${k}.user_id", REVIEW],
  // ---- a key that was revoked is told so, and only such a key (core#250; services/key-refusals.ts)
  ["gone-1", "a revoked key sent to an operation of devices is told that it was revoked", "src/app.ts", `await letIn(env, request, cx.bearer, () => authDevice(env, cx.bearer ?? null));`, `await authDevice(env, cx.bearer ?? null);`, REFUSALS],
  ["gone-2", "a revoked key sent to an operation of assistants is told that it was revoked", "src/app.ts", `await letIn(env, request, cx.bearer, () => authAssistant(env, cx.bearer ?? null));`, `await authAssistant(env, cx.bearer ?? null);`, REFUSALS],
  ["gone-3", "a revoked key sent to the assistant endpoint is told that it was revoked", "src/mcp.ts", `await letIn(env, request, bearer, () => authAssistant(env, bearer));`, `await authAssistant(env, bearer);`, REFUSALS],
  ["gone-4", "revoked by its user, a key keeps its hash aside: on the keys page and among the devices", "src/services/keys.ts", `export const REVOKED_KEY_SET = "revoked_hash = key_hash, key_hash = NULL, cipher = NULL, cipher_version = NULL";`, `export const REVOKED_KEY_SET = "key_hash = NULL, cipher = NULL, cipher_version = NULL";`, [...REFUSALS, ...KEYS]],
  ["gone-5", "disconnecting the assistant of an analyzer key keeps the hash of the key aside", "src/services/accounts.ts", `revoked_at = ?, revoked_hash = key_hash, key_hash = NULL,`, `revoked_at = ?, key_hash = NULL,`, REFUSALS],
  ["gone-6", "a key revoked 30 days ago or longer is answered as a credential the core does not know", "src/services/key-refusals.ts", ` AND k.revoked_at > ?2 AND `, ` AND ?2 = ?2 AND `, REFUSALS],
  ["gone-7", "a revoked key that is not listed is answered as a credential the core does not know", "src/services/key-refusals.ts", "AND k.revoked_at > ?2 AND ${hasRecordSql(\"k\", \"?3\")}`", "AND k.revoked_at > ?2 AND ?3 = ?3`", REFUSALS],
  ["gone-8", "the row of a device among the keys is never read as a revoked key", "src/services/key-refusals.ts", `WHERE k.revoked_hash = ?1 AND k.device_id IS NULL AND`, `WHERE k.revoked_hash = ?1 AND`, REFUSALS],
  ["gone-9", "a revoked key of a suspended account is answered as every credential of that account", "src/services/key-refusals.ts", ` AND u.suspended_at IS NULL\n`, `\n`, REFUSALS],
  ["gone-10", "a value is a revoked key only when it begins as a key of the kind its row says", "src/services/key-refusals.ts", `if (!key || !bearer.startsWith(KEY_PREFIX[key.kind])) return null;`, `if (!key) return null;`, REFUSALS],
  ["gone-11", "the hash kept aside is removed by the hourly work once its 30 days are over", "src/services/keys.ts", `    expiredRevokedHashStatement(env, t),\n`, ``, REFUSALS],
  ["gone-12", "the days a revoked key is told so are 30", "src/services/keys.ts", `export const REVOKED_KEY_DAYS = 30;`, `export const REVOKED_KEY_DAYS = 31;`, REFUSALS],
  ["gone-13", "the sentence a revoked key is told ends where the technical specification ends it", "src/errors.ts", `Ask them for a new key." },`, `Ask them for a new key. See the documentation." },`, [...REFUSALS, "test/contract.test.ts"]],
  ["gone-14", "a revoked key is answered 401", "src/errors.ts", `  key_revoked: 401,`, `  key_revoked: 403,`, REFUSALS],
  ["gone-15", "signed out by the operator, no hash of a key is kept aside, and the key is not told that it was revoked", "src/services/keys.ts", `export const SIGNED_OUT_KEY_SET = "key_hash = NULL, cipher = NULL, cipher_version = NULL";`, `export const SIGNED_OUT_KEY_SET = REVOKED_KEY_SET;`, [...REFUSALS, ...KEYS]],
  ["gone-16", "the statement a server runs at its own hour removes a hash only once its 30 days are over", "src/services/keys.ts", `WHERE revoked_hash IS NOT NULL AND revoked_at <= ?").bind(t - REVOKED_KEY_DAYS * DAY);`, `WHERE revoked_hash IS NOT NULL AND revoked_at <= ?").bind(t);`, REFUSALS],
  ["gone-17", "that statement removes the hash and nothing else of the row", "src/services/keys.ts", `"UPDATE keys SET revoked_hash = NULL WHERE revoked_hash IS NOT NULL AND revoked_at <= ?"`, `"UPDATE keys SET revoked_hash = NULL, revoked_at = NULL WHERE revoked_hash IS NOT NULL AND revoked_at <= ?"`, REFUSALS],
  ["gone-18", "a server whose scheduled work is off removes those hashes at its own full hour", "src/node/server.ts", `    keep(removeExpiredRevokedHashes(env));\n`, ``, START],
  // ---- the two lines of what was refused: what leaves one, and how it is written
  ["ref-1", "what a plain request of a key is refused leaves `blocked` in its record", "src/app.ts", `        await noteRefusal(env, { keyId: caller.key.id, user: caller.user, action: "blocked", client: await callerOf(env, request) });\n`, ``, [...REFUSALS, ...RECORD]],
  ["ref-2", "a tool outside its list, called by a key, leaves `blocked` in its record", "src/mcp.ts", `    if (!listed) await noteRefusal(env, { keyId: caller.key.id, user: caller.user, action: "blocked", client: who });\n`, ``, REFUSALS],
  ["ref-3", "a revoked key that is sent again leaves `tried_after_revoke` in its record", "src/services/key-refusals.ts", `    await noteRefusal(env, { keyId: key.id, user: { id: key.user_id, timezone: key.timezone }, action: "tried_after_revoke", client: await callerOf(env, request) });\n`, ``, REFUSALS],
  ["ref-4", "who came with a revoked key is in the line", "src/services/key-refusals.ts", `action: "tried_after_revoke", client: await callerOf(env, request) });`, `action: "tried_after_revoke", client: "" });`, REFUSALS],
  ["ref-5", "the first refusal of a key and kind is written as it is answered", "src/services/key-refusals.ts", `if (last === undefined || t - last >= HOUR) await`, `if (last !== undefined && t - last >= HOUR) await`, REFUSALS],
  ["ref-6", "within the hour a further refusal is counted and not written", "src/services/key-refusals.ts", `if (last === undefined || t - last >= HOUR) await`, `await`, REFUSALS],
  ["ref-7", "what was counted is added to the line, not put in its place", "src/services/key-refusals.ts", `count = count + excluded.count`, `count = excluded.count`, REFUSALS],
  ["ref-8", "the last time of a line moves forward when more is written to it", "src/services/key-refusals.ts", `last_at = MAX(last_at, excluded.last_at)`, `last_at = last_at`, REFUSALS],
  ["ref-9", "nothing is written for a key that is no longer listed", "src/services/key-refusals.ts", "AND (k.revoked_at IS NULL OR ${hasRecordSql(\"k\", \"?10\")}))", "AND ?10 = ?10)", REFUSALS],
  ["ref-10", "nothing is written into the record of a device's row", "src/services/key-refusals.ts", `AND k.user_id = ?2 AND k.device_id IS NULL\n`, `AND k.user_id = ?2\n`, REFUSALS],
  ["ref-11", "a line that could not be written is held and goes with the next write", "src/services/key-refusals.ts", `    for (const line of lines) hold(line);\n`, ``, REFUSALS],
  ["ref-12", "an eleventh caller of a day is counted in the line without a name when it is written", "src/services/key-refusals.ts", `          if (names.size >= LIMITS.key_activity_clients_per_day) client = "";\n          else names.add(client);\n`, `          names.add(client);\n`, REFUSALS],
  ["ref-13", "what a process holds of one key and day is ten callers and the line without a name", "src/services/key-refusals.ts", `if (!names.has(client) && names.size >= LIMITS.key_activity_clients_per_day) client = "";`, ``, REFUSALS],
  ["ref-14", "the hourly work writes what was counted", "src/cron.ts", `  await step("key refusals", () => writeRefusals(env));\n`, ``, [...REFUSALS, ...RECORD]],
  ["ref-15", "a server that is stopped writes what it holds before it closes the database", "src/node/server.ts", `  await writeRefusals(env);\n  db.close();`, `  db.close();`, START],
  ["ref-21", "a server whose scheduled work is off writes what it holds at its own full hour", "src/node/server.ts", `    keep(writeRefusals(env));\n    keep(removeExpiredRevokedHashes(env));\n`, `    keep(removeExpiredRevokedHashes(env));\n`, START],
  ["ref-16", "clearing the record of a key takes what is held of it too", "src/handlers/keys.ts", `  forgetRefusals(id);\n`, ``, REFUSALS],
  ["ref-17", "clearing one line takes what is held of that line too", "src/handlers/keys.ts", `  if (cleared) await forgetRefusalLine(cx.env, id, cleared);\n`, ``, REFUSALS],
  ["ref-18", "after a line was cleared the next refusal of that kind is written at once", "src/services/key-refusals.ts", `  wrote.delete(kindOf(keyId, cleared.action));\n`, ``, REFUSALS],
  ["ref-19", "the line without a name, once cleared, is not brought back by callers held under their names", "src/services/key-refusals.ts", `  if (cleared.client === "") {\n`, `  if (false) {\n`, REFUSALS],
  ["ref-20", "after the whole record was cleared the next refusal is written at once", "src/services/key-refusals.ts", `  for (const action of REFUSALS) wrote.delete(kindOf(keyId, action));\n`, ``, REFUSALS],
  // ---- the rows of devices
  ["rows-1", "the rows are the calling account's devices", "src/handlers/keys.ts", `"SELECT * FROM devices WHERE user_id = ? AND tier IN ('read', 'manage') AND revoked_at IS NULL ORDER BY created_at").bind(userId)`, `"SELECT * FROM devices WHERE tier IN ('read', 'manage') AND revoked_at IS NULL ORDER BY created_at")`, ROWS],
  ["rows-2", "revoking rows never revokes the calling device", "src/handlers/keys.ts", `const devices = groups.flatMap((g) => g.devices).filter((d) => d.id !== cx.device!.id);`, `const devices = groups.flatMap((g) => g.devices);`, ROWS],
  ["rows-3", "of the rows named, only those still stale are revoked together", "src/handlers/keys.ts", `.filter((g) => named.has(g.id) && isStale(g, cx.device!.id, t));`, `.filter((g) => named.has(g.id));`, ROWS],
  ["rows-4", "the row of the calling device is never stale", "src/handlers/keys.ts", `return !g.devices.some((d) => d.id === thisDevice) && g.devices.every(`, `return g.devices.every(`, ROWS],
];

const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1].split(",") : null;
const out = args.includes("--out") ? args[args.indexOf("--out") + 1] : null;
const tmp = mkdtempSync(join(tmpdir(), "key-take-outs-"));

/** One run of vitest; the full names of the tests that failed, or null when the run itself did not happen. */
function run(files, more = []) {
  const report = join(tmp, "report.json");
  rmSync(report, { force: true });
  const run = spawnSync("npx", ["vitest", "run", ...more, ...files, "--reporter=json", `--outputFile=${report}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(report, "utf8"));
  } catch {
    return { failed: null, ran: 0, note: (run.stderr || run.stdout || "").split("\n").filter(Boolean).slice(-3).join(" | ") };
  }
  const failed = parsed.testResults.flatMap((f) => f.assertionResults.filter((t) => t.status === "failed").map((t) => t.title));
  // A file that could not even be loaded has no tests and a message of its own.
  const broken = parsed.testResults.filter((f) => f.status === "failed" && f.assertionResults.length === 0).map((f) => `(the file did not load: ${String(f.message).split("\n")[0]})`);
  const ran = parsed.testResults.flatMap((f) => f.assertionResults.filter((t) => t.status === "passed" || t.status === "failed")).length;
  return { failed: [...failed, ...broken], ran, note: "" };
}

/** Runs test files, those under test-node/ on Node and the rest on the Workers runtime; what failed in either. */
function failing(files) {
  const node = files.filter((f) => f.startsWith("test-node/"));
  const workers = files.filter((f) => !f.startsWith("test-node/"));
  const results = [];
  if (workers.length > 0) results.push(run(workers));
  for (const f of node) {
    const one = run([f], ["-c", "vitest.node.config.ts", "-t", NODE_ONLY[f]]);
    // A name that matches no test would leave everything green for ever.
    results.push(one.failed !== null && one.ran === 0 ? { failed: null, note: `no test of ${f} is named “${NODE_ONLY[f]}”` } : one);
  }
  const lost = results.find((r) => r.failed === null);
  return lost ? { failed: null, note: lost.note } : { failed: results.flatMap((r) => r.failed), note: "" };
}

const files = [...new Set(TAKE_OUTS.map((t) => t[2]))];
const original = new Map(files.map((f) => [f, readFileSync(f, "utf8")]));
const restore = () => {
  for (const [f, text] of original) if (readFileSync(f, "utf8") !== text) writeFileSync(f, text);
};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => (restore(), process.exit(130)));

const rows = [];
let bad = 0;
try {
  const before = failing([...new Set(TAKE_OUTS.flatMap((t) => t[5]))]);
  if (before.failed === null || before.failed.length > 0) {
    console.error("The tests are not green before anything is taken out:", before.failed ?? before.note);
    process.exit(1);
  }
  console.log("before anything is taken out: every test passes");
  for (const [id, what, file, piece, instead, tests] of TAKE_OUTS) {
    if (only && !only.includes(id)) continue;
    const text = original.get(file);
    const count = text.split(piece).length - 1;
    if (count !== 1) {
      bad++;
      rows.push([id, what, file, `NOT RUN: the piece stands ${count} times in the file`]);
      console.log(`${id}: NOT RUN (the piece stands ${count} times in ${file})`);
      continue;
    }
    let result;
    try {
      writeFileSync(file, text.replace(piece, instead));
      result = failing(tests);
    } finally {
      writeFileSync(file, text);
    }
    if (result.failed === null) {
      bad++;
      rows.push([id, what, file, `NOT RUN: ${result.note}`]);
    } else if (result.failed.length === 0) {
      bad++;
      rows.push([id, what, file, "**NOTHING WENT RED**"]);
    } else {
      rows.push([id, what, file, `${result.failed.length} red: ${result.failed.map((t) => `“${t}”`).join("; ")}`]);
    }
    console.log(`${id}: ${rows.at(-1)[3].slice(0, 160)}`);
  }
} finally {
  restore();
  rmSync(tmp, { recursive: true, force: true });
}
for (const [f, text] of original) if (readFileSync(f, "utf8") !== text) throw new Error(`${f} was not put back`);

const table = [
  `Taken out one at a time (${rows.length} of ${TAKE_OUTS.length}); after each, the tests named for it were run and the source was put back.`,
  "",
  "| # | what was taken out | where | what went red |",
  "|---|---|---|---|",
  ...rows.map(([id, what, file, result]) => `| ${id} | ${what} | \`${file}\` | ${result.replace(/\|/g, "\\|")} |`),
  "",
  bad === 0 ? "Every take-out turned at least one test red. The source files are as they were." : `${bad} take-out(s) did not turn a test red or could not be run. The source files are as they were.`,
  "",
].join("\n");
if (out) writeFileSync(out, table);
console.log("\n" + table);
process.exit(bad === 0 ? 0 : 1);
