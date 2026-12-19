// Takes the checks of keys out one at a time and runs the tests of keys after each (core#186): a check that can be
// taken out without a test going red is a check nothing holds the core to.
//
//   node scripts/key-mutations.mjs [--only <id>[,<id>…]] [--out <file.md>]
//
// For each entry of TAKE_OUTS: the one piece of source is replaced (it has to stand in its file exactly once), the
// test files named are run on the Workers runtime, the file is put back as it was, and the tests that failed are
// written down. It ends with status 1 when a take-out left every test green, when a piece was not found, or when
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

/** id, what is taken out, the file, the piece as it stands, what replaces it, the tests that have to notice. */
const TAKE_OUTS = [
  // ---- what a key may call: the one place that decides it (services/keys.ts, keyMay)
  ["may-1", "an operation not marked for keys is refused to a key", "src/services/keys.ts", `  if (op.key === null) return false;\n`, ``, KEYS],
  ["may-2", "an operation marked for analyzer keys is refused to a writer key", "src/services/keys.ts", `  if (op.key === "analyzer" && kind !== "analyzer") return false;\n`, ``, KEYS],
  ["may-3", "an operation of assistants is refused to a writer key, which stands for no assistant", "src/services/keys.ts", `  if (op.auth === "assistant" && kind !== "analyzer") return false;\n`, ``, KEYS],
  ["may-4", "an operation behind a switch is refused while the switch is off", "src/services/keys.ts", `  if (op.keySwitch !== null && !switchOn(env, op.keySwitch as SwitchName)) return false;\n`, ``, KEYS],
  ["may-5", "a writer key has one tool, save_item", "src/services/keys.ts", `  if (kind === "writer" && op.operationId !== "saveItem") return false;\n`, ``, KEYS],
  // ---- where that decision is asked
  ["ask-1", "a plain request of a key is held to what its kind may call", "src/app.ts", `      if (!keyMay(env, op, caller.key.kind)) throw err("forbidden");\n`, ``, KEYS],
  ["ask-2", "a tool call of a key is held to what its kind may call", "src/mcp.ts", `if (!keyMayUseTool(env, op, caller.key.kind) || !deps.run) {`, `if (!deps.run) {`, KEYS],
  ["ask-3", "the tool list of a key holds only its tools", "src/mcp.ts", `caller.key ? toolsForKey(env, caller.key.key.kind) : toolsFor(caller.actor)`, `caller.key ? CONTRACT.tools : toolsFor(caller.actor)`, KEYS],
  ["ask-4", "a device is held to its tier (a save or read device does not reach the keys)", "src/app.ts", `      if (!tierAllows(device.tier, op.tier ?? "manage")) throw err("forbidden");\n`, ``, KEYS],
  ["ask-5", "adding to an item is only for the item the caller just saved", "src/handlers/items.ts", `const item = namedLast(cx, cx.path.id, t) ? await liveItem(cx.env, cx.user!.id, cx.path.id) : null;`, `const item = await liveItem(cx.env, cx.user!.id, cx.path.id);`, KEYS],
  // ---- a key that does not work
  ["off-1", "a revoked key is not taken (the moment of the revoke)", "src/services/keys.ts", `"SELECT * FROM keys WHERE key_hash = ? AND revoked_at IS NULL"`, `"SELECT * FROM keys WHERE key_hash = ?"`, KEYS],
  ["off-2", "revoking a key takes its hash out of the row", "src/services/keys.ts", "`UPDATE keys SET revoked_at = ?1, key_hash = NULL, cipher = NULL, cipher_version = NULL WHERE user_id = ?2 AND ${by} AND revoked_at IS NULL`", "`UPDATE keys SET revoked_at = ?1, cipher = NULL, cipher_version = NULL WHERE user_id = ?2 AND ${by} AND revoked_at IS NULL`", KEYS],
  ["off-3", "revoking a key takes its encrypted copy out of the row", "src/services/keys.ts", "`UPDATE keys SET revoked_at = ?1, key_hash = NULL, cipher = NULL, cipher_version = NULL WHERE user_id = ?2 AND ${by} AND revoked_at IS NULL`", "`UPDATE keys SET revoked_at = ?1, key_hash = NULL WHERE user_id = ?2 AND ${by} AND revoked_at IS NULL`", KEYS],
  ["off-4", "a key is of the kind its row says and its prefix says", "src/services/keys.ts", ` || !bearer.startsWith(KEY_PREFIX[key.kind])) return null;`, `) return null;`, KEYS],
  ["off-5", "the key of a suspended account is not taken", "src/services/keys.ts", `  if (!user || user.suspended_at !== null) return null;\n  let assistant`, `  if (!user) return null;\n  let assistant`, KEYS],
  ["off-6", "an analyzer key whose assistant is gone is not taken", "src/services/keys.ts", `AND user_id = ? AND revoked_at IS NULL").bind(key.assistant_id, key.user_id).first<AssistantRow>();`, `AND user_id = ?").bind(key.assistant_id, key.user_id).first<AssistantRow>();`, KEYS],
  ["off-7", "revoking an analyzer key revokes the assistant that stands for it", "src/handlers/keys.ts", `    if (assistant) statements.push(...revokeAssistantStatements(`, `    if (assistant && false) statements.push(...revokeAssistantStatements(`, KEYS],
  ["off-8", "disconnecting the assistant of an analyzer key revokes the key", "src/services/accounts.ts", `    env.DB.prepare("UPDATE keys SET revoked_at = ?, key_hash = NULL, cipher = NULL, cipher_version = NULL WHERE assistant_id = ? AND user_id = ? AND revoked_at IS NULL").bind(t, assistant.id, user.id),\n`, ``, KEYS],
  ["off-9", "signed out by the operator, a device listed as a key is marked revoked among the keys", "src/handlers/admin.ts", `    env.DB.prepare("UPDATE keys SET revoked_at = ? WHERE user_id = ? AND device_id IS NOT NULL AND revoked_at IS NULL").bind(now(), user.id),\n`, ``, KEYS],
  ["off-10", "taken away by the operator, a device listed as a key is marked revoked among the keys", "src/handlers/admin.ts", `    env.DB.prepare("UPDATE keys SET revoked_at = ? WHERE id = ? AND user_id = ? AND device_id IS NOT NULL AND revoked_at IS NULL").bind(now(), row.device_id, params.id),\n`, ``, KEYS],
  // ---- one account's keys are not another's
  ["own-1", "a key is found only among the keys of the calling account", "src/handlers/keys.ts", `"SELECT * FROM keys WHERE id = ? AND user_id = ?").bind(id, user.id).first<KeyRow>();\n  if (row && row.device_id === null) return { made: row };`, `"SELECT * FROM keys WHERE id = ?").bind(id).first<KeyRow>();\n  if (row && row.device_id === null) return { made: row };`, KEYS],
  ["own-2", "a writer key among the devices is found only in the calling account", "src/handlers/devices.ts", `"SELECT * FROM keys WHERE id = ? AND user_id = ? AND device_id IS NULL AND kind = 'writer' AND revoked_at IS NULL").bind(where.id, cx.user!.id)`, `"SELECT * FROM keys WHERE id = ? AND device_id IS NULL AND kind = 'writer' AND revoked_at IS NULL").bind(where.id)`, KEYS],
  // ---- making a key
  ["make-1", "at most 100 keys work at a time", "src/handlers/keys.ts", `  if ((await workingKeys(env, user.id)) >= LIMITS.keys_per_user_max) {`, `  if ((await workingKeys(env, user.id)) >= Infinity) {`, KEYS],
  ["make-2", "at most 20 keys are made in a day", "src/handlers/keys.ts", "  await rateLimit(env, `key-create:${user.id}`, LIMITS.keys_created_per_user_per_day, DAY);\n", ``, KEYS],
  ["make-3", "a copy is kept only while the switch is on", "src/handlers/keys.ts", `const sealed = switchOn(env, "key_copy") ? await sealKey(env, id, user.id, minted.text) : null;`, `const sealed = await sealKey(env, id, user.id, minted.text);`, KEYS],
  ["make-4", "the steps of an analyzer key's assistant cannot be changed", "src/handlers/settings.ts", `        throw err("bad_request", "解读钥匙能做什么是固定的，不能逐步改。", "What an analyzer key may do is fixed; its steps cannot be changed.");\n`, ``, KEYS],
  ["make-5", "the kind of a writer key cannot be changed among the devices", "src/handlers/devices.ts", `      if (tier !== undefined && tier !== "save") throw err("bad_request", "钥匙的种类建了之后不能改。", "The kind of a key cannot be changed once it is made.");\n`, ``, KEYS],
  // ---- the copy of a key
  ["copy-1", "copying answers 409 and is not counted while the switch is off", "src/handlers/keys.ts", `  if (!switchOn(env, "key_copy")) throw err("conflict", "这个核心没有开「复制钥匙」。", "Copying a key is switched off on this core.");\n`, ``, KEYS],
  ["copy-2", "30 copies an hour for an account", "src/handlers/keys.ts", "  await rateLimit(env, `key-copy:${user.id}`, LIMITS.key_copies_per_user_per_hour, HOUR);\n", ``, KEYS],
  ["copy-3", "a revoked key is not copied, whatever its row still holds", "src/handlers/keys.ts", `  if (!found.made || found.made.revoked_at !== null) throw noCopy;`, `  if (!found.made) throw noCopy;`, KEYS],
  ["copy-4", "the answer that carries a copied key is not to be stored", "src/handlers/keys.ts", `return { status: 200, body: { key: text }, headers: { "cache-control": "no-store" } };`, `return { status: 200, body: { key: text } };`, KEYS],
  ["copy-5", "the answer that carries a new key is not to be stored", "src/handlers/keys.ts", `return { status: 201, body, headers: { "cache-control": "no-store" } };`, `return { status: 201, body };`, KEYS],
  ["copy-6", "switched off, the copies are removed", "src/services/keys.ts", `"UPDATE keys SET cipher = NULL, cipher_version = NULL WHERE cipher IS NOT NULL"`, `"UPDATE keys SET cipher = NULL, cipher_version = NULL WHERE 0"`, KEYS],
  ["copy-7", "the switch is off where there is no master key", "src/services/keys.ts", `  if (name === "key_copy" && on && masterKeys(env).length === 0) return false;\n`, ``, KEYS],
  ["copy-8", "a copy opens only as the copy of its own key", "src/services/keys.ts", "return enc.encode(`key-copy|${keyId}|${userId}`) as Uint8Array<ArrayBuffer>;", `return enc.encode("key-copy") as Uint8Array<ArrayBuffer>;`, KEYS],
  ["copy-9", "a master key that is missing while the switch is asked on removes no copy", "src/services/keys.ts", `  if (switchAsked(env, "key_copy")) return 0;\n`, `  if (switchOn(env, "key_copy")) return 0;\n`, KEYS],
  // ---- the record, where it is about what may be kept or said
  ["rec-1", "the title of an item deleted with a key is kept only behind its switch", "src/services/keys.ts", `if (cx.key && op.operationId === "deleteItem" && switchOn(cx.env, "key_delete_keeps_title")) {`, `if (cx.key && op.operationId === "deleteItem") {`, RECORD],
  ["rec-2", "a name is taken from the session header only when this core signed it", "src/services/keys.ts", `  if (!(await safeEqual(session.slice(dot + 1), await sessionSignature(env.SIGNING_KEY, payload)))) return null;\n`, ``, RECORD],
  ["rec-3", "a device is recorded as a key only while it has the save tier", "src/services/keys.ts", `const device = !cx.key && cx.device?.tier === "save" ? cx.device : undefined;`, `const device = !cx.key && cx.device ? cx.device : undefined;`, RECORD],
  ["rec-4", "a line of a record is cleared only in the record of the key that was named", "src/handlers/keys.ts", `"DELETE FROM key_activity WHERE id = ? AND key_id = ? AND user_id = ?").bind(cx.path.entry_id, id, cx.user!.id)`, `"DELETE FROM key_activity WHERE id = ?").bind(cx.path.entry_id)`, RECORD],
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

/** Runs test files; the full names of the tests that failed, or null when the run itself did not happen. */
function failing(files) {
  const report = join(tmp, "report.json");
  rmSync(report, { force: true });
  const run = spawnSync("npx", ["vitest", "run", ...files, "--reporter=json", `--outputFile=${report}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(report, "utf8"));
  } catch {
    return { failed: null, note: (run.stderr || run.stdout || "").split("\n").filter(Boolean).slice(-3).join(" | ") };
  }
  const failed = parsed.testResults.flatMap((f) => f.assertionResults.filter((t) => t.status === "failed").map((t) => t.title));
  // A file that could not even be loaded has no tests and a message of its own.
  const broken = parsed.testResults.filter((f) => f.status === "failed" && f.assertionResults.length === 0).map((f) => `(the file did not load: ${String(f.message).split("\n")[0]})`);
  return { failed: [...failed, ...broken], note: "" };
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
