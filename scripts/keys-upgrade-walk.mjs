// core#186: the migration 0110_keys.sql met by real processes, and the way back.
//
//   node scripts/keys-upgrade-walk.mjs <tree of the version before, built> <tree of this version, built> <label>
//
// A tree of the version before, without touching any checkout (the lock file is the same, so this tree's packages do):
//   mkdir /tmp/before && git archive <commit> | tar -x -C /tmp/before && ln -s "$PWD/node_modules" /tmp/before/node_modules
//   (cd /tmp/before && npm run build:node) && npm run build:node
//
// A process of the version before starts on an empty data directory (its own code applies its own migrations),
// signs a made-up account in, saves an item and connects a device with the save tier. Then a process of this
// version starts on the same directory (0110 is applied), then again (nothing more), then the version before again
// on the upgraded database (the overlap of an upgrade, and the way back with nothing dropped), then the way back in
// full (the assistants of analyzer keys marked revoked, the three tables dropped, the line of 0110 taken out of
// d1_migrations) and both start once more. After each process has ended the database file is read: its schema, the
// names in d1_migrations, the row counts. It ends with status 1 at the first step that is not as expected.
//
// It uses a directory of its own under the system's temporary directory and removes it at the end; it needs no
// network beyond 127.0.0.1. Every credential in it is made by the servers while it runs, or from random bytes;
// none is printed.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

if (process.argv.length < 5) {
  console.error("usage: node scripts/keys-upgrade-walk.mjs <tree of the version before, built> <tree of this version, built> <label>");
  process.exit(2);
}
const [baseDir, newDir] = process.argv.slice(2, 4).map((dir) => resolve(dir));
const label = process.argv[4];
const top = mkdtempSync(join(tmpdir(), "ke-186-upgrade-"));
const data = join(top, "data");
const ADMIN = `proof-admin-${randomBytes(12).toString("hex")}`;
const SIGNING = `proof-signing-${randomBytes(24).toString("hex")}`;
const lines = [];
const say = (line) => (lines.push(line), console.log(line));
const must = (what, got, want) => {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)];
  if (a !== b) throw new Error(`${what}: got ${a.slice(0, 600)}, wanted ${b.slice(0, 600)}`);
  say(`  ok  ${what}`);
};

async function start(dir) {
  const child = spawn(process.execPath, [join(dir, "dist", "server.mjs")], {
    env: {
      PATH: process.env.PATH ?? "", DATA_DIR: data, PORT: "0", CRON: "0", MIGRATIONS_DIR: join(dir, "migrations"), ALLOW_HTTP: "1",
      APP_ORIGIN: "http://127.0.0.1", ADMIN_SECRET: ADMIN, SIGNING_KEY: SIGNING, SAVE_HOLD_SECONDS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  const exited = new Promise((done) => child.on("close", (status, signal) => done({ status, signal })));
  const port = await new Promise((found, failed) => {
    const take = (chunk) => {
      out += chunk.toString();
      const m = /listening on http:\/\/[^:]+:(\d+)/.exec(out);
      if (m) found(Number(m[1]));
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    void exited.then(() => failed(new Error(`the server exited before it listened:\n${out}`)));
  });
  const call = async (method, path, token, body) => {
    const headers = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    if (method === "POST" && path === "/v1/items") headers["idempotency-key"] = randomBytes(12).toString("hex");
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: r.status, json };
  };
  const stop = async () => {
    child.kill("SIGTERM");
    return exited;
  };
  return { call, stop, out: () => out };
}

/** What the database file holds, read while no process has it open. */
function snapshot() {
  const db = new DatabaseSync(join(data, "core.sqlite"));
  try {
    const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all().map((o) => `${o.type} ${o.name} on ${o.tbl_name}: ${o.sql ?? ""}`);
    const migrations = db.prepare("SELECT name FROM d1_migrations ORDER BY name").all().map((r) => r.name);
    const counts = Object.fromEntries(["users", "devices", "items", "assistants"].map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n]));
    return { schema, migrations, counts };
  } finally {
    db.close();
  }
}
const assistantNames = async (s, token) => ((await s.call("GET", "/v1/assistants", token)).json?.assistants ?? []).map((a) => a.name);
const todayIds = async (s, token) => {
  const r = await s.call("GET", "/v1/items?state=today", token);
  return { status: r.status, ids: (r.json?.items ?? []).map((i) => i.id).sort() };
};

try {
  say(`== ${label}`);
  // ---- A. the version before, on an empty directory
  say("A. the version before starts on an empty data directory, with its own code and its own migrations");
  let s = await start(baseDir);
  const email = "ann@example.com";
  must("invite", (await s.call("POST", "/admin/invites", ADMIN, { email })).status, 201);
  const code = (await s.call("POST", "/admin/login-codes", ADMIN, { email })).json.code;
  const session = await s.call("POST", "/v1/auth/sessions", null, { email, code, device_name: "Proof browser", client: "web", timezone: "UTC" });
  must("sign-in", session.status, 201);
  const token = session.json.credential;
  const first = await s.call("POST", "/v1/items", token, { kind: "text", text: "Saved by the version before." });
  must("an item saved", first.status, 201);
  const asked = await s.call("POST", "/v1/device-codes", null, { device_name: "Old shortcut", client: "shortcut", requested_tier: "save" });
  must("a save device asks to be connected", asked.status, 201);
  must("and is approved", (await s.call("POST", `/v1/device-codes/${asked.json.code}/approve`, token, {})).status, 200);
  const grant = (await s.call("GET", `/v1/device-codes/${asked.json.code}`, asked.json.poll_secret)).json.grant;
  const oldDevice = { token: grant.credential, id: grant.device.id };
  const second = await s.call("POST", "/v1/items", oldDevice.token, { kind: "text", text: "Saved by the old save device." });
  must("the save device saves", second.status, 201);
  must("the process ends with status 0", await s.stop(), { status: 0, signal: null });
  const before = snapshot();
  must("its migrations end at 0109, 20 of them", [before.migrations.length, before.migrations.at(-1)], [20, "0109_unavailable_reason.sql"]);
  must("no table of keys yet", before.schema.filter((o) => / on (keys|key_activity)/.test(o)).length, 0);
  say(`  schema objects ${before.schema.length}; rows ${JSON.stringify(before.counts)}`);

  // ---- B. this branch on the same directory
  say("B. this branch starts on the same directory");
  s = await start(newDir);
  must("the session of before lists the two items", await todayIds(s, token), { status: 200, ids: [first.json.item_id, second.json.item_id].sort() });
  const listed = await s.call("GET", "/v1/keys", token);
  must("the keys page answers, the old save device is on it as a key", [listed.status, listed.json.keys.map((k) => [k.id === oldDevice.id, k.kind, k.masked])], [200, [[true, "writer", "kd_…"]]]);
  const writer = await s.call("POST", "/v1/keys", token, { kind: "writer", name: "Proof writer" });
  const analyzer = await s.call("POST", "/v1/keys", token, { kind: "analyzer", name: "Proof reader" });
  must("a writer key and an analyzer key are made", [writer.status, analyzer.status, typeof writer.json.key, typeof analyzer.json.key], [201, 201, "string", "string"]);
  const third = await s.call("POST", "/v1/items", writer.json.key, { kind: "text", text: "Saved with the writer key." });
  must("the writer key saves", third.status, 201);
  must("the writer key may not read", (await s.call("GET", "/v1/items?state=today", writer.json.key)).status, 403);
  must("the analyzer key reads all three", await todayIds(s, analyzer.json.key), { status: 200, ids: [first.json.item_id, second.json.item_id, third.json.item_id].sort() });
  const fourth = await s.call("POST", "/v1/items", oldDevice.token, { kind: "text", text: "Saved by the old save device, after the upgrade." });
  must("the old save device still saves", fourth.status, 201);
  must("the process ends with status 0", await s.stop(), { status: 0, signal: null });
  const after = snapshot();
  must("d1_migrations: what was there, and 0110_keys.sql", after.migrations, [...before.migrations, "0110_keys.sql"]);
  must("every object of before is there to the letter", before.schema.filter((o) => !after.schema.includes(o)), []);
  const added = after.schema.filter((o) => !before.schema.includes(o)).map((o) => o.split(":")[0]);
  must("13 objects more: three tables, their primary keys' indexes, seven indexes", added, [
    "index key_activity_daily_expires on key_activity_daily", "index key_activity_daily_line on key_activity_daily", "index key_activity_expires on key_activity",
    "index key_activity_key on key_activity", "index keys_assistant on keys", "index keys_hash on keys", "index keys_user on keys",
    "index sqlite_autoindex_key_activity_1 on key_activity", "index sqlite_autoindex_key_activity_daily_1 on key_activity_daily", "index sqlite_autoindex_keys_1 on keys",
    "table key_activity on key_activity", "table key_activity_daily on key_activity_daily", "table keys on keys",
  ]);
  must("no row of users or devices was added or removed by it (items grew by the two saves; the analyzer key is one assistant more)", [after.counts.users, after.counts.devices, after.counts.items - before.counts.items, after.counts.assistants - before.counts.assistants], [before.counts.users, before.counts.devices, 2, 1]);

  // ---- C. this branch again
  say("C. this branch starts a second time on it");
  s = await start(newDir);
  must("the keys are there", (await s.call("GET", "/v1/keys", token)).json.keys.length, 3);
  must("the process ends with status 0", await s.stop(), { status: 0, signal: null });
  const again = snapshot();
  must("schema and d1_migrations are what they were after the first start", [again.schema, again.migrations], [after.schema, after.migrations]);

  // ---- D. the version before on the upgraded database
  say("D. the version before starts on the upgraded database (the overlap of an upgrade; the way back, nothing dropped)");
  s = await start(baseDir);
  must("it lists all four items", await todayIds(s, token), { status: 200, ids: [first.json.item_id, second.json.item_id, third.json.item_id, fourth.json.item_id].sort() });
  must("it saves", (await s.call("POST", "/v1/items", token, { kind: "text", text: "Saved by the version before, after the upgrade." })).status, 201);
  must("the old save device saves with it", (await s.call("POST", "/v1/items", oldDevice.token, { kind: "text", text: "The old save device, on the version before again." })).status, 201);
  must("it does not know a key: 401", [(await s.call("POST", "/v1/items", writer.json.key, { kind: "text", text: "Not taken." })).status, (await s.call("GET", "/v1/items?state=today", analyzer.json.key)).status], [401, 401]);
  // What is left of an analyzer key for the version before: the assistant that stood for it, a row of `assistants`.
  must("the assistant of the analyzer key is among the assistants it lists", (await assistantNames(s, token)).includes("Proof reader"), true);
  must("the process ends with status 0", await s.stop(), { status: 0, signal: null });
  const back = snapshot();
  must("it changed nothing of the schema or of d1_migrations", [back.schema, back.migrations], [after.schema, after.migrations]);

  // ---- E. the way back in full
  say("E. the way back in full: the assistants of analyzer keys are marked revoked, the three tables are dropped, the line of 0110 is taken out of d1_migrations");
  const db = new DatabaseSync(join(data, "core.sqlite"));
  must("no role of any account points at the assistant of a key", db.prepare(
    `SELECT COUNT(*) AS n FROM users WHERE role_analysis IN (SELECT assistant_id FROM keys WHERE assistant_id IS NOT NULL)
       OR role_digest IN (SELECT assistant_id FROM keys WHERE assistant_id IS NOT NULL)
       OR role_deep_read IN (SELECT assistant_id FROM keys WHERE assistant_id IS NOT NULL)
       OR role_deep_dive IN (SELECT assistant_id FROM keys WHERE assistant_id IS NOT NULL)`).get().n, 0);
  db.exec(`UPDATE assistants SET revoked_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE revoked_at IS NULL AND id IN (SELECT assistant_id FROM keys WHERE assistant_id IS NOT NULL);
    DROP TABLE key_activity; DROP TABLE key_activity_daily; DROP TABLE keys; DELETE FROM d1_migrations WHERE name = '0110_keys.sql';`);
  db.close();
  const dropped = snapshot();
  must("the schema and d1_migrations are those of before, to the letter", [dropped.schema, dropped.migrations], [before.schema, before.migrations]);
  s = await start(baseDir);
  must("the version before starts and lists its items", (await todayIds(s, token)).ids.length, 6);
  must("the assistant of the analyzer key is no longer among its assistants", (await assistantNames(s, token)).includes("Proof reader"), false);
  must("the process ends with status 0", await s.stop(), { status: 0, signal: null });
  s = await start(newDir);
  const relisted = await s.call("GET", "/v1/keys", token);
  must("this branch starts on it again and applies 0110 again; the keys made before are gone, the old save device is listed", [relisted.status, relisted.json.keys.map((k) => k.masked)], [200, ["kd_…"]]);
  must("a key that was dropped is refused: 401", (await s.call("POST", "/v1/items", writer.json.key, { kind: "text", text: "Not taken." })).status, 401);
  must("the process ends with status 0", await s.stop(), { status: 0, signal: null });
  const last = snapshot();
  must("schema and d1_migrations as after the first upgrade", [last.schema, last.migrations], [after.schema, after.migrations]);
  say(`== ${label}: every step as expected`);
} catch (e) {
  say(`== ${label}: FAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  rmSync(top, { recursive: true, force: true });
}
