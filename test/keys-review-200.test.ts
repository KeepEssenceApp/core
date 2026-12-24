// core#200, what the review of the keys left to do (core PR #198): two places put right, and things that were true
// and that no test held.
//   - `can_copy` says what `copyKey` would answer, also after a master key's version is taken out of the configuration;
//   - a key refused because the account has as many as it may have is not counted against the day;
//   - a line of the record whose thirty days are over is not shown, before the hourly job has removed it too;
//   - the assistant an analyzer key stands for acts under the name of the key;
//   - a request of a key that names no language is answered in the language of the key's account;
//   - the operator's sign-out revokes the devices, the keys and the assistants of the keys in one transaction.
// That the copies of keys are removed as the server starts needs the server itself: test-node/stop.test.ts.
//
// Every key here is made by the core while the test runs. No key is written in this file.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { advance, DAY, HOUR, MINUTE, now } from "../src/clock";
import { LIMITS, type Env } from "../src/env";
import worker from "../src/index";
import { b64url } from "../src/util";
import { ADMIN, BASE, call, connectDevice, db, idem, makeEnv, makeKey, saveText, signIn, tool, type Session } from "./helpers";

const LANGS = ["zh", "en"] as const;

/** A master key made for this run, as the configuration writes it. */
const masterKey = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
/** A deployment that keeps copies, with these master keys. */
const copying = (masters: string) => makeEnv({ KEY_COPY: "1", KEY_MASTER_KEYS: masters } as Partial<Env>);

const keysOf = async (env: Env, user: Session) => (await call(env, "GET", "/v1/keys", { token: user.token })).json;
const listed = async (env: Env, user: Session, id: string) => (await keysOf(env, user)).keys.find((k: any) => k.id === id);
const copy = (env: Env, user: Session, id: string) => call(env, "POST", `/v1/keys/${id}/copy`, { token: user.token });
/** Another day begins; the device is used on it, as a signed-in device is. */
const nextDay = async (env: Env, user: Session) => {
  advance(DAY);
  await call(env, "GET", "/v1/devices/me", { token: user.token });
};

describe("core#200: the copy of a key and the master key it was encrypted under", () => {
  it("core#200: a key says it can be copied only while the master key its copy was encrypted under is configured, which is what copying it answers", async () => {
    const [one, two] = [masterKey(), masterKey()];
    const first = copying(`1:${one}`);
    const second = copying(`2:${two}`);
    const both = copying(`1:${one},2:${two}`);
    const ann = await signIn(first);
    const old = (await call(first, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: "Made under one" } })).json;
    expect(old.can_copy).toBe(true);
    const text: string = (await copy(first, ann, old.id)).json.key;

    // Version 1 is taken out of the configuration. The switch is on, the copy is in its row as it was, and no master
    // key that is there opens it: the key cannot be copied, and says so.
    const list = await keysOf(second, ann);
    expect(list.switches.key_copy).toBe(true);
    expect(list.keys.map((k: any) => [k.name, k.can_copy])).toEqual([["Made under one", false]]);
    const refused = await copy(second, ann, old.id);
    expect([refused.status, refused.json]).toEqual([409, { error: { code: "conflict", message: "This key cannot be copied. It can only be replaced by a new one." } }]);
    expect(await db(second, "SELECT cipher IS NOT NULL AS copy, cipher_version FROM keys WHERE id = ?", old.id)).toEqual([{ copy: 1, cipher_version: 1 }]);
    // The key itself goes on working, and every answer that shows the key says the same of it.
    expect((await call(second, "POST", "/v1/items", { token: text, body: { kind: "text", text: "A made-up line." }, idem: idem() })).status).toBe(201);
    const renamed = await call(second, "PATCH", `/v1/keys/${old.id}`, { token: ann.token, body: { name: "Old" } });
    expect([renamed.status, renamed.json.name, renamed.json.can_copy]).toEqual([200, "Old", false]);
    // A key made now is encrypted under version 2: it can be copied, and is.
    const fresh = (await call(second, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: "New" } })).json;
    expect(fresh.can_copy).toBe(true);
    expect((await copy(second, ann, fresh.id)).status).toBe(200);

    // Under each configuration: what the list says of a key, and what copying that key answers.
    const under = async (env: Env) => {
      const out: string[] = [];
      for (const k of (await keysOf(env, ann)).keys.sort((a: any, b: any) => (a.name < b.name ? -1 : 1))) out.push(`${k.name}: can_copy ${k.can_copy}, copying ${(await copy(env, ann, k.id)).status}`);
      return out;
    };
    expect(await under(first)).toEqual(["New: can_copy false, copying 409", "Old: can_copy true, copying 200"]);
    expect(await under(second)).toEqual(["New: can_copy true, copying 200", "Old: can_copy false, copying 409"]);
    expect(await under(both)).toEqual(["New: can_copy true, copying 200", "Old: can_copy true, copying 200"]);
    // With version 1 configured again the copy opens again, and is the key it was: nothing was lost meanwhile.
    expect((await copy(both, ann, old.id)).json.key).toBe(text);
  });
});

describe("core#200: the day's count of keys is of keys that were made", () => {
  const DAY_SAYS = { zh: "今天建的钥匙太多了，过一天再建。", en: "You’ve made too many keys today. Try again in a day." };

  it("core#200: a key refused because the account has as many as it may have is not counted against the day, and the room made by revoking one can be used the same day", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    expect([LIMITS.keys_created_per_user_per_day, LIMITS.keys_per_user_max]).toEqual([20, 100]);
    let n = 0;
    const make = (lang: (typeof LANGS)[number] = "en") => call(env, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: `Made-up key ${++n}` }, headers: { "accept-language": lang } });
    /** What is counted for this account today: the count of its row, or nothing while there is no row. */
    const counted = async () => (await db(env, "SELECT count FROM rate_limits WHERE key = ? AND win = ?", `key-create:${ann.userId}`, Math.floor(now() / DAY))).map((r: any) => r.count);
    const working = async () => (await db(env, "SELECT COUNT(*) AS n FROM keys WHERE user_id = ? AND revoked_at IS NULL", ann.userId))[0].n;
    const revokeOne = async () => {
      const [key] = await db(env, "SELECT id FROM keys WHERE user_id = ? AND revoked_at IS NULL LIMIT 1", ann.userId);
      expect((await call(env, "DELETE", `/v1/keys/${key.id}`, { token: ann.token })).status).toBe(204);
    };

    // A hundred keys, twenty a day: each one made is counted.
    for (let day = 0; day < 5; day++) {
      if (day > 0) await nextDay(env, ann);
      for (let i = 0; i < 20; i++) expect((await make()).status).toBe(201);
      expect(await counted()).toEqual([20]);
    }
    expect(await working()).toBe(100);

    // A new day, on which nothing was made. Asked more often than a day lets keys be made: the answer is the hundred
    // every time, and nothing is counted.
    await nextDay(env, ann);
    for (let i = 1; i <= 25; i++) {
      const full = await make();
      expect(`${i}: ${full.status} ${full.json.error?.code} ${full.headers.get("retry-after")}`).toBe(`${i}: 409 conflict null`);
    }
    expect(await counted()).toEqual([]);
    // So what the sentence of that answer says to do works: one is revoked, and one is made, that same day.
    for (let i = 1; i <= 20; i++) {
      await revokeOne();
      const made = await make();
      expect(`${i}: ${made.status}`).toBe(`${i}: 201`);
    }
    expect([await counted(), await working()]).toEqual([[20], 100]);

    // Both limits at once: a hundred keys that work, and twenty made today. The day is what is said, as it was
    // before, in its own sentence: twenty keys were made today, and revoking one would not let another be made. And
    // saying it counts nothing.
    for (const lang of LANGS) {
      const over = await make(lang);
      expect([over.status, over.json], lang).toEqual([429, { error: { code: "rate_limited", message: DAY_SAYS[lang] } }]);
      expect(Number(over.headers.get("retry-after")), lang).toBeGreaterThan(0);
      expect(Number(over.headers.get("retry-after")), lang).toBeLessThanOrEqual(24 * 3600);
    }
    expect(await counted()).toEqual([20]);
    // With room for a key it is still the day that refuses, until the day is over.
    await revokeOne();
    expect((await make()).status).toBe(429);
    expect([await counted(), await working()]).toEqual([[20], 99]);
    await nextDay(env, ann);
    expect((await make()).status).toBe(201);
    expect((await make()).status).toBe(409);
    expect([await counted(), await working()]).toEqual([[1], 100]);
  });
});

describe("core#200: the record of a key's use, and whose name and language a key has", () => {
  it("core#200: a line of the record whose thirty days are over is not shown, whether the hourly job has removed it yet or not: a merged line as much as a line of its own", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const reader = await makeKey(env, ann, "analyzer");
    const id = await saveText(env, ann.token, "A made-up thought.");
    // A merged line (a read), a minute later a line of its own (a mark), and the key is revoked: it stays listed for
    // as long as a line of its record is left.
    await call(env, "GET", "/v1/items?state=today", { token: reader.key });
    advance(MINUTE);
    await call(env, "PUT", `/v1/items/${id}/pin`, { token: reader.key });
    await call(env, "DELETE", `/v1/keys/${reader.id}`, { token: ann.token });
    const [single] = await db(env, "SELECT expires_at FROM key_activity WHERE key_id = ?", reader.id);
    const [merged] = await db(env, "SELECT expires_at FROM key_activity_daily WHERE key_id = ?", reader.id);
    // A line of its own is kept thirty days from its moment; a merged line thirty days from the end of its day.
    expect(single.expires_at).toBe(now() + 30 * DAY);
    expect(merged.expires_at).toBeGreaterThan(single.expires_at);
    const shown = async () => (await call(env, "GET", `/v1/keys/${reader.id}/activity`, { token: ann.token })).json.entries.map((e: any) => e.type);
    const until = async (t: number) => {
      advance(t - now());
      await call(env, "GET", "/v1/devices/me", { token: ann.token });
    };

    await until(single.expires_at - 1);
    expect(await shown()).toEqual(["single", "daily"]);
    await until(single.expires_at);
    expect(await shown()).toEqual(["daily"]);
    await until(merged.expires_at - 1);
    expect(await shown()).toEqual(["daily"]);
    expect(await listed(env, ann, reader.id)).toMatchObject({ id: reader.id, revoked_at: expect.any(String) });
    await until(merged.expires_at);
    expect(await shown()).toEqual([]);
    // Nothing of its record is left to show, so the revoked key is no longer listed.
    expect(await listed(env, ann, reader.id)).toBeUndefined();
    // And the hourly job did not run in all that time: both lines are in their tables still.
    expect(await db(env, "SELECT (SELECT COUNT(*) FROM key_activity) AS single, (SELECT COUNT(*) FROM key_activity_daily) AS merged")).toEqual([{ single: 1, merged: 1 }]);
  });

  it("core#200: the assistant an analyzer key stands for acts under the name of the key, also where its own row has another name", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    await makeKey(env, ann, "analyzer", "Night reader");
    const twin = await makeKey(env, ann, "analyzer", "Night reader");
    // Two keys may have one name. An assistant's name is its own, so the row of the second one is told apart.
    const rowName = async () => (await db(env, "SELECT name FROM assistants WHERE id = ?", twin.view.assistant_id))[0].name;
    expect(await rowName()).toBe(`Night reader · ${twin.id.slice(-6)}`);
    const id = await saveText(env, ann.token, "A made-up text.");
    const theirs = (name: string) => ({ id: twin.view.assistant_id, name });

    // What is written with the key is written under the key's name: by a plain request, and by the tool.
    const plain = await call(env, "POST", "/v1/assistant/notes", { token: twin.key, body: { title: "By a plain request", body: "Made-up words.", item_id: id }, idem: idem() });
    expect([plain.status, plain.json.assistant]).toEqual([201, theirs("Night reader")]);
    const byTool = await tool(env, twin.key, "save_note", { title: "By the tool", body: "Made-up words.", item_id: id, idempotency_key: idem() });
    expect([byTool.isError, byTool.data.assistant]).toEqual([false, theirs("Night reader")]);
    // And that is the name the user reads on what was written.
    for (const note of [plain.json.id, byTool.data.id]) expect((await call(env, "GET", `/v1/notes/${note}`, { token: ann.token })).json.assistant).toEqual(theirs("Night reader"));
    // The key gets another name, which no other assistant has: from then on that is the name, of the key and of the row.
    expect((await call(env, "PATCH", `/v1/keys/${twin.id}`, { token: ann.token, body: { name: "Day reader" } })).status).toBe(200);
    expect(await rowName()).toBe("Day reader");
    const later = await call(env, "POST", "/v1/assistant/notes", { token: twin.key, body: { title: "After the new name", body: "Made-up words.", item_id: id }, idem: idem() });
    expect([later.status, later.json.assistant]).toEqual([201, theirs("Day reader")]);
  });

  it("core#200: a request of a key that names no language is answered in the language of the key's account; one that names a language, in that one", async () => {
    const env = makeEnv();
    const REFUSED_AS_A_KEY = { zh: "这个凭据的权限不允许这样做。", en: "This credential's permission does not allow this." };
    const NOT_THERE = { zh: "没有这个东西。", en: "There is no such thing." };
    /** A request that carries no `Accept-Language` at all: `call` always sends one. */
    const bare = async (method: string, path: string, token: string) => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(BASE + path, { method, headers: { authorization: `Bearer ${token}` } }), env, ctx);
      const json: any = await res.json();
      await waitOnExecutionContext(ctx);
      return [res.status, json.error.code, json.error.message];
    };
    const named = async (method: string, path: string, token: string, lang: string) => {
      const r = await call(env, method, path, { token, headers: { "accept-language": lang } });
      return [r.status, r.json.error.code, r.json.error.message];
    };
    for (const lang of LANGS) {
      const other = lang === "zh" ? "en" : "zh";
      const user = await signIn(env, `${lang}@example.com`, lang);
      expect((await db(env, "SELECT lang FROM users WHERE id = ?", user.userId))[0].lang).toBe(lang);
      for (const kind of ["writer", "analyzer"] as const) {
        const key = await makeKey(env, user, kind);
        // Refused as a key, before the operation is looked at.
        expect(await bare("GET", "/v1/keys", key.key), `${lang} ${kind}`).toEqual([403, "forbidden", REFUSED_AS_A_KEY[lang]]);
        expect(await named("GET", "/v1/keys", key.key, other), `${lang} ${kind}`).toEqual([403, "forbidden", REFUSED_AS_A_KEY[other]]);
      }
      // Let in, and answered by the operation itself.
      const reader = await makeKey(env, user, "analyzer", "Second reader");
      expect(await bare("GET", "/v1/items/itm_made-up-not-there", reader.key), lang).toEqual([404, "not_found", NOT_THERE[lang]]);
      expect(await named("GET", "/v1/items/itm_made-up-not-there", reader.key, other), lang).toEqual([404, "not_found", NOT_THERE[other]]);
    }
  });
});

describe("core#200: the operator's sign-out of an account is one transaction", () => {
  it("core#200: when the devices, the keys or the assistants of the keys cannot be written, nothing of the account is signed out; when all can, all of it is, at one moment", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const phone = await connectDevice(env, ann, "save", "shortcut");
    const writer = await makeKey(env, ann, "writer");
    const reader = await makeKey(env, ann, "analyzer");
    expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { analysis: reader.view.assistant_id } } })).status).toBe(200);
    let n = 0;
    const save = async (token: string) => (await call(env, "POST", "/v1/items", { token, body: { kind: "text", text: `Made-up line ${++n}.` }, idem: idem() })).status;
    const count = async (sql: string, ...binds: unknown[]) => (await db(env, `SELECT COUNT(*) AS n FROM ${sql}`, ...binds))[0].n;
    /** What of the account works, and what the database holds of it. */
    const picture = async () => ({
      // The signed-in device, the device listed as a key, the key that saves, the key that reads.
      answers: [(await call(env, "GET", "/v1/devices/me", { token: ann.token })).status, await save(phone.token), await save(writer.key), (await call(env, "GET", "/v1/items?state=today", { token: reader.key })).status],
      devices: await count("devices WHERE user_id = ? AND revoked_at IS NULL AND credential_hash IS NOT NULL", ann.userId),
      keys: await count("keys WHERE user_id = ? AND device_id IS NULL AND revoked_at IS NULL AND key_hash IS NOT NULL", ann.userId),
      deviceAsKey: await count("keys WHERE user_id = ? AND device_id IS NOT NULL AND revoked_at IS NULL", ann.userId),
      assistant: await count("assistants WHERE id = ? AND revoked_at IS NULL", reader.view.assistant_id),
      analysisIsTheKeys: (await db(env, "SELECT role_analysis FROM users WHERE id = ?", ann.userId))[0].role_analysis === reader.view.assistant_id,
      entries: await count("admin_audit WHERE action = 'user.sign_out'"),
    });
    const signedIn = { answers: [200, 201, 201, 200], devices: 2, keys: 2, deviceAsKey: 1, assistant: 1, analysisIsTheKeys: true, entries: 0 };
    expect(await picture()).toEqual(signedIn);

    // One write of the sign-out at a time is refused by the database, and no other statement is. Whichever it is,
    // the sign-out fails as a whole: no device, no key and no assistant is revoked, and no entry says it was done.
    const REFUSED = [
      ["the devices", "devices", "NEW.revoked_at IS NOT NULL"],
      ["the keys the user made", "keys", "NEW.revoked_at IS NOT NULL AND NEW.device_id IS NULL"],
      ["the assistants of the keys", "assistants", "NEW.revoked_at IS NOT NULL"],
    ];
    for (const [what, table, when] of REFUSED) {
      // (`exec`, not `prepare`: the trigger's body ends in a semicolon of its own, which the Node adapter takes for a second statement.)
      await env.DB.exec(`CREATE TRIGGER sign_out_fails BEFORE UPDATE OF revoked_at ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'made up: ${what} cannot be written'); END`);
      try {
        const out = await call(env, "POST", `/admin/users/${ann.userId}/sign-out`, { token: ADMIN });
        expect(`${what}: ${out.status}`).toBe(`${what}: 500`);
        expect(await picture(), what).toEqual(signedIn);
      } finally {
        await env.DB.exec("DROP TRIGGER sign_out_fails");
      }
    }

    // Nothing is refused: the devices, the keys and the assistant of the key go together, at the one moment.
    advance(HOUR);
    const at = now();
    expect((await call(env, "POST", `/admin/users/${ann.userId}/sign-out`, { token: ADMIN })).json).toEqual({ revoked: 2 });
    expect(await picture()).toEqual({ answers: [401, 401, 401, 401], devices: 0, keys: 0, deviceAsKey: 0, assistant: 0, analysisIsTheKeys: false, entries: 1 });
    const moments = await db(
      env,
      "SELECT revoked_at FROM devices WHERE user_id = ?1 UNION SELECT revoked_at FROM keys WHERE user_id = ?1 UNION SELECT revoked_at FROM assistants WHERE id = ?2",
      ann.userId,
      reader.view.assistant_id,
    );
    expect(moments).toEqual([{ revoked_at: at }]);
  });
});
