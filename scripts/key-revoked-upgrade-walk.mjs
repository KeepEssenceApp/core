// core#250: the migration 0111_key_revoked_hash.sql met by real processes, what a revoked key is told by a real
// server, and the way back.
//
//   node scripts/key-revoked-upgrade-walk.mjs <tree of the version before, built> <tree of this version, built> <label>
//
// A tree of the version before, without touching any checkout (the lock file is the same, so this tree's packages do):
//   mkdir /tmp/before && git archive <commit> | tar -x -C /tmp/before && ln -s "$PWD/node_modules" /tmp/before/node_modules
//   (cd /tmp/before && npm run build:node) && npm run build:node
//
// A process of the version before starts on an empty data directory (its own code applies its own migrations, which
// end at 0110), signs a made-up account in, makes three keys, uses each and revokes one. Then a process of this
// version starts on the same directory (0111 is applied): the key revoked before the migration is answered as a
// credential the core does not know, for no hash of it was kept and none is made up; a key revoked now is told that
// it was revoked, on a plain request and on the assistant endpoint, and the status and the body of those answers are
// printed; what was refused is in the record of the key, the first at once and the rest when the process stops.
// Then this version again (nothing more is applied), the version before on the upgraded database (the overlap of an
// upgrade, and the way back with nothing dropped), this version once more, and the way back in full (the index and
// the column dropped, the lines of the two new kinds removed, the line of 0111 taken out of d1_migrations), after
// which both start once more. After each process has ended the database file is read. It ends with status 1 at the
// first step that is not as expected.
//
// It uses a directory of its own under the system's temporary directory and removes it at the end; it needs no
// network beyond 127.0.0.1. Every credential in it is made by the servers while it runs, or from random bytes;
// none is printed, and nothing that is printed is derived from one.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

if (process.argv.length < 5) {
  console.error("usage: node scripts/key-revoked-upgrade-walk.mjs <tree of the version before, built> <tree of this version, built> <label>");
  process.exit(2);
}
const [baseDir, newDir] = process.argv.slice(2, 4).map((dir) => resolve(dir));
const label = process.argv[4];
const top = mkdtempSync(join(tmpdir(), "ke-250-upgrade-"));
const data = join(top, "data");
const ADMIN = `proof-admin-${randomBytes(12).toString("hex")}`;
const SIGNING = `proof-signing-${randomBytes(24).toString("hex")}`;
const say = (line) => console.log(line);
const must = (what, got, want) => {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)];
  if (a !== b) throw new Error(`${what}: got ${a.slice(0, 900)}, wanted ${b.slice(0, 900)}`);
  say(`  ok  ${what}`);
};
const EN = "This key was revoked by its owner in KeepEssence. Ask them for a new key.";
const ZH = "这把钥匙已经被它的主人在 KeepEssence 里撤掉了。请向对方要一把新的。";
const UNKNOWN = "No credential, or it is unknown, revoked or expired.";
const TOOLS = { jsonrpc: "2.0", id: 1, method: "tools/list" };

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
  const call = async (method, path, token, body, more = {}) => {
    const headers = { "content-type": "application/json", ...more };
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
    return { status: r.status, json, text, challenge: r.headers.get("www-authenticate") };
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
    const columns = db.prepare("SELECT name FROM pragma_table_info('keys') ORDER BY cid").all().map((r) => r.name);
    const counts = Object.fromEntries(["users", "devices", "items", "assistants", "keys", "key_activity", "key_activity_daily"].map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n]));
    return { schema, migrations, columns, counts };
  } finally {
    db.close();
  }
}
/** Of one key's row: what is kept, as true or false, and never the value. */
function kept(id, aside = true) {
  const db = new DatabaseSync(join(data, "core.sqlite"));
  try {
    const row = db.prepare(`SELECT key_hash IS NOT NULL AS hash, ${aside ? "revoked_hash IS NOT NULL" : "0"} AS aside, cipher IS NOT NULL AS copy, revoked_at IS NOT NULL AS revoked FROM keys WHERE id = ?`).get(id);
    return row ? [row.hash, row.aside, row.copy, row.revoked] : null;
  } finally {
    db.close();
  }
}
/** The lines of what was refused, as the database file has them. */
function refusedInFile(id) {
  const db = new DatabaseSync(join(data, "core.sqlite"));
  try {
    return db.prepare("SELECT action, client, count FROM key_activity_daily WHERE key_id = ? AND action IN ('blocked', 'tried_after_revoke') ORDER BY action, client").all(id).map((r) => [r.action, r.client, r.count]);
  } finally {
    db.close();
  }
}
/** The record of a key as the API gives it; of each line what does not change from run to run. */
const record = async (s, token, id) => {
  const r = await s.call("GET", `/v1/keys/${id}/activity`, token);
  return { status: r.status, entries: (r.json?.entries ?? []).map((e) => ({ type: e.type, action: e.action, client: e.client ?? null, count: e.count ?? null })), raw: r.json };
};
const refusedOf = (rec) => rec.entries.filter((e) => e.action === "blocked" || e.action === "tried_after_revoke").map((e) => [e.action, e.client, e.count]).sort();
const answer = (r) => [r.status, r.json?.error?.code ?? null, r.json?.error?.message ?? null];
// The server writes what it holds five seconds past each full hour too. The steps below show what is held between
// two writes, so no process is started right before that moment.
const notAtTheFullHour = async () => {
  const left = 3_600_000 - ((Date.now() - 5000) % 3_600_000);
  if (left < 30_000) {
    say(`  (waiting ${Math.ceil((left + 1000) / 1000)} s: the full hour, at which a server writes what it holds, is that near)`);
    await new Promise((later) => setTimeout(later, left + 1000));
  }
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
  const made = [
    await s.call("POST", "/v1/keys", token, { kind: "writer", name: "Revoked before the upgrade" }),
    await s.call("POST", "/v1/keys", token, { kind: "writer", name: "Proof writer" }),
    await s.call("POST", "/v1/keys", token, { kind: "analyzer", name: "Proof reader" }),
  ];
  must("three keys are made: two writers and an analyzer", made.map((k) => [k.status, typeof k.json.key]), [[201, "string"], [201, "string"], [201, "string"]]);
  const [early, writer, reader] = made.map((k) => ({ id: k.json.id, key: k.json.key }));
  const saveWith = (srv, key, text, more) => srv.call("POST", "/v1/items", key, { kind: "text", text }, more);
  const readWith = (srv, key, more) => srv.call("GET", "/v1/items?state=today", key, undefined, more);
  must("each is used once, so a line of its record is left", [(await saveWith(s, early.key, "Saved with the first key.")).status, (await saveWith(s, writer.key, "Saved with the writer key.")).status, (await readWith(s, reader.key)).status], [201, 201, 200]);
  must("the first key is revoked", (await s.call("DELETE", `/v1/keys/${early.id}`, token)).status, 204);
  must("sent again, it is answered as the version before answers every credential it does not take", answer(await readWith(s, early.key)), [401, "unauthorized", UNKNOWN]);
  must("the process ends with status 0", await s.stop(), { status: 0, signal: null });
  const before = snapshot();
  must("its migrations end at 0110, 21 of them", [before.migrations.length, before.migrations.at(-1)], [21, "0110_keys.sql"]);
  must("`keys` has no column for a hash kept aside", before.columns.includes("revoked_hash"), false);
  must("the revoked key's row holds no hash and no copy (hash, -, copy, revoked)", kept(early.id, false), [0, 0, 0, 1]);
  say(`  schema objects ${before.schema.length}; rows ${JSON.stringify(before.counts)}`);

  // ---- B. this version on the same directory
  await notAtTheFullHour();
  say("B. this version starts on the same directory");
  s = await start(newDir);
  must("the keys page lists the three keys", (await s.call("GET", "/v1/keys", token)).json.keys.map((k) => [k.name, k.revoked_at !== null]).sort(), [["Proof reader", false], ["Proof writer", false], ["Revoked before the upgrade", true]]);
  must("the key revoked before the upgrade is answered as a credential the core does not know: no hash of it was kept, and none is made up", answer(await readWith(s, early.key)), [401, "unauthorized", UNKNOWN]);
  must("the same on the assistant endpoint", answer(await s.call("POST", "/mcp", early.key, TOOLS)), [401, "unauthorized", UNKNOWN]);
  must("and leaves no line in its record", refusedOf(await record(s, token, early.id)), []);
  must("the two keys that work still work", [(await saveWith(s, writer.key, "Saved with the writer key, after the upgrade.")).status, (await readWith(s, reader.key)).status], [201, 200]);
  // What a key may not do: the list of keys is open to no key.
  const proof = { "user-agent": "Proof-Agent/1" };
  must("the writer key asks twice for what no key may do: 403 both times", [answer(await s.call("GET", "/v1/keys", writer.key, undefined, proof)), answer(await s.call("GET", "/v1/keys", writer.key, undefined, proof))].map((a) => a.slice(0, 2)), [[403, "forbidden"], [403, "forbidden"]]);
  must("its record has the line `blocked` with the first of them; the second is counted and not written yet", refusedOf(await record(s, token, writer.id)), [["blocked", "Proof-Agent/1", 1]]);
  must("the analyzer key is revoked", (await s.call("DELETE", `/v1/keys/${reader.id}`, token)).status, 204);
  must("its row keeps no hash that lets it in and no copy, and the hash that tells it was this key (hash, aside, copy, revoked)", kept(reader.id), [0, 1, 0, 1]);

  const unknown = `ka_${randomBytes(32).toString("base64url")}`;
  const plain = await readWith(s, reader.key, proof);
  say("  -- a real request with the revoked key, GET /v1/items?state=today, to this server:");
  say(`     status ${plain.status}`);
  say(`     body   ${plain.text}`);
  must("401 `key_revoked` and the one sentence, in English where the request names no language", answer(plain), [401, "key_revoked", EN]);
  const endpoint = await s.call("POST", "/mcp", reader.key, TOOLS, { ...proof, "accept-language": "zh" });
  say("  -- the same key on the assistant endpoint, POST /mcp, with Accept-Language: zh:");
  say(`     status ${endpoint.status}`);
  say(`     body   ${endpoint.text}`);
  must("401 `key_revoked` and the one sentence, in Chinese as asked, and nothing after it", answer(endpoint), [401, "key_revoked", ZH]);
  const stranger = await s.call("POST", "/mcp", unknown, TOOLS, proof);
  must("a credential the core does not know is answered there as before", answer(stranger), [401, "unauthorized", UNKNOWN]);
  must("the header of the endpoint's 401 is the same for both, and is there", [endpoint.challenge === stranger.challenge, typeof endpoint.challenge], [true, "string"]);
  must("sent twice more, the same answer", [answer(await readWith(s, reader.key, proof)), answer(await saveWith(s, reader.key, "Not taken.", proof))], [[401, "key_revoked", EN], [401, "key_revoked", EN]]);
  const shown = await record(s, token, reader.id);
  must("its record has the line `tried_after_revoke` with the first of the four; the other three are counted and not written yet", refusedOf(shown), [["tried_after_revoke", "Proof-Agent/1", 1]]);
  say("  -- the record of that key, as GET /v1/keys/{id}/activity gives it (of each line: type, action, client, count):");
  for (const e of shown.entries) say(`     ${JSON.stringify(e)}`);
  must("the key is listed as revoked and not as used by this: what it did last is what it did while it worked", (await s.call("GET", "/v1/keys", token)).json.keys.filter((k) => k.id === reader.id).map((k) => [k.revoked_at !== null, k.last_action]), [[true, "read"]]);
  must("the process ends with status 0", await s.stop(), { status: 0, signal: null });
  must("stopped, it wrote what it held: every refusal is in the file", [refusedInFile(writer.id), refusedInFile(reader.id), refusedInFile(early.id)], [[["blocked", "Proof-Agent/1", 2]], [["tried_after_revoke", "Proof-Agent/1", 4]], []]);
  const after = snapshot();
  must("d1_migrations: what was there, and 0111_key_revoked_hash.sql", after.migrations, [...before.migrations, "0111_key_revoked_hash.sql"]);
  must("`keys` has one column more, the last", after.columns, [...before.columns, "revoked_hash"]);
  must("every object of before but the table `keys` is there to the letter", before.schema.filter((o) => !after.schema.includes(o)).map((o) => o.split(":")[0]), ["table keys on keys"]);
  must("what is new: the table with its column, and one index", after.schema.filter((o) => !before.schema.includes(o)).map((o) => o.split(":")[0]), ["index keys_revoked_hash on keys", "table keys on keys"]);
  must("no row of users, devices, assistants or keys was added or removed by it", ["users", "devices", "assistants", "keys"].map((t) => after.counts[t] - before.counts[t]), [0, 0, 0, 0]);
  must("the key revoked before the upgrade has no hash aside: nothing was filled in", kept(early.id), [0, 0, 0, 1]);

  // ---- C. this version again
  say("C. this version starts a second time on it");
  s = await start(newDir);
  must("the record of the revoked key has all four now, and the writer's both", [refusedOf(await record(s, token, reader.id)), refusedOf(await record(s, token, writer.id))], [[["tried_after_revoke", "Proof-Agent/1", 4]], [["blocked", "Proof-Agent/1", 2]]]);
  must("the process ends with status 0", await s.stop(), { status: 0, signal: null });
  const again = snapshot();
  must("schema and d1_migrations are what they were after the first start", [again.schema, again.migrations], [after.schema, after.migrations]);

  // ---- D. the version before on the upgraded database
  say("D. the version before starts on the upgraded database (the overlap of an upgrade; the way back, nothing dropped)");
  s = await start(baseDir);
  must("it starts, and the key that works saves with it", (await saveWith(s, writer.key, "Saved with the writer key, on the version before again.")).status, 201);
  must("it does not know the column: the key revoked by this version is answered as it answers every credential it does not take", answer(await readWith(s, reader.key, proof)), [401, "unauthorized", UNKNOWN]);
  const old = await record(s, token, reader.id);
  say(`  -- the record of that key as the version before gives it: ${JSON.stringify(old.entries)}`);
  must("it gives the line of the new kind as it stands in the table, unchanged", refusedOf(old), [["tried_after_revoke", "Proof-Agent/1", 4]]);
  const late = await s.call("POST", "/v1/keys", token, { kind: "writer", name: "Made and revoked by the version before" });
  must("it makes a key, which saves, and revokes it", [late.status, (await saveWith(s, late.json.key, "Saved with the fourth key.")).status, (await s.call("DELETE", `/v1/keys/${late.json.id}`, token)).status], [201, 201, 204]);
  must("the process ends with status 0", await s.stop(), { status: 0, signal: null });
  const back = snapshot();
  must("it changed nothing of the schema or of d1_migrations", [back.schema, back.migrations], [after.schema, after.migrations]);
  must("the key it revoked has no hash aside; the one this version revoked has its still (hash, aside, copy, revoked)", [kept(late.json.id), kept(reader.id)], [[0, 0, 0, 1], [0, 1, 0, 1]]);

  // ---- E. this version once more
  say("E. this version starts on it once more");
  s = await start(newDir);
  must("the key the version before revoked during the overlap is answered as a credential the core does not know", answer(await readWith(s, late.json.key)), [401, "unauthorized", UNKNOWN]);
  must("the key this version revoked is still told so", answer(await readWith(s, reader.key, proof)), [401, "key_revoked", EN]);
  must("the process ends with status 0", await s.stop(), { status: 0, signal: null });

  // ---- F. the way back in full
  say("F. the way back in full: the index and the column are dropped, the lines of the two new kinds removed, the line of 0111 taken out of d1_migrations");
  const db = new DatabaseSync(join(data, "core.sqlite"));
  db.exec(`DROP INDEX keys_revoked_hash; ALTER TABLE keys DROP COLUMN revoked_hash;
    DELETE FROM key_activity_daily WHERE action IN ('blocked', 'tried_after_revoke');
    DELETE FROM d1_migrations WHERE name = '0111_key_revoked_hash.sql';`);
  db.close();
  const dropped = snapshot();
  must("the columns of `keys`, the names of all objects and d1_migrations are those of before", [dropped.columns, dropped.schema.map((o) => o.split(":")[0]), dropped.migrations], [before.columns, before.schema.map((o) => o.split(":")[0]), before.migrations]);
  say(`  (the text of every object is that of before, to the letter: ${JSON.stringify(dropped.schema) === JSON.stringify(before.schema)})`);
  s = await start(baseDir);
  must("the version before starts, and the key that works saves", (await saveWith(s, writer.key, "Saved with the writer key, after the way back.")).status, 201);
  must("the process ends with status 0", await s.stop(), { status: 0, signal: null });
  s = await start(newDir);
  must("this version starts on it again and applies 0111 again; the key that works saves", (await saveWith(s, writer.key, "Saved with the writer key, upgraded again.")).status, 201);
  must("the key revoked earlier is no longer told so: its hash went with the column", answer(await readWith(s, reader.key, proof)), [401, "unauthorized", UNKNOWN]);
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
