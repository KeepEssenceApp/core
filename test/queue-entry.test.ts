// core#46: GET /v1/deep-read-queue/{item_id} reads one entry of the queue, the same row the list gives, and writes nothing.
// Synthetic accounts and text only.
import { describe, expect, it } from "vitest";
import { advance, MINUTE } from "../src/clock";
import { call, claim, connectAssistant, connectDevice, db, idem, makeEnv, saveText, signIn, submit, T0, type Session } from "./helpers";

const one = (env: any, token: string, itemId: string) => call(env, "GET", `/v1/deep-read-queue/${encodeURIComponent(itemId)}`, { token });
const entries = async (env: any, token: string) => (await call(env, "GET", "/v1/deep-read-queue", { token })).json.entries as any[];
const add = (env: any, token: string, itemId: string) => call(env, "PUT", `/v1/deep-read-queue/${itemId}`, { token });

/** The single read and the list's row of the same item, read one after the other: they must be the same thing. */
async function both(env: any, token: string, itemId: string) {
  const single = await one(env, token, itemId);
  expect(single.status).toBe(200);
  expect(single.json).toEqual((await entries(env, token)).find((e) => e.item_id === itemId));
  return single.json;
}

/** A scheduled assistant that is the account's deep-read assistant (and one the user can go to for a deep dive). */
async function reader(env: any, ann: Session) {
  const helper = await connectAssistant(env, ann, { name: "Helper", kind: "scheduled", steps: ["deep_read", "deep_dive"] });
  const r = await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { deep_read: helper.assistantId } } });
  if (r.status !== 200) throw new Error("roles failed " + r.text);
  return helper;
}

/** Every table of the database as one string (the quick-find index and the migration list aside). */
async function everyTable(env: any): Promise<string> {
  const tables = (await db(env, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'notes_fts%' AND name NOT LIKE 'd1_%'")).map((t) => t.name);
  expect(tables).toEqual(expect.arrayContaining(["deep_read_queue", "items", "claims", "submissions", "devices"]));
  let dump = "";
  for (const t of tables) dump += `${t}:` + JSON.stringify(await db(env, `SELECT * FROM ${t}`));
  return dump;
}

describe("K14 one entry of the deep-read queue (core#46)", () => {
  it("K14 deep read: one entry is read by its item and is the row the list gives, in every state: none, waiting, reading, waiting again, ready", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const id = await saveText(env, ann.token, "A synthetic text worth reading closely.", "Tea and water");
    const other = await saveText(env, ann.token, "A second synthetic text.", "Bread");
    const added = await add(env, ann.token, id);
    advance(1000); // the first entry is the older one, so it is the one claimed first
    await add(env, ann.token, other);
    // Nobody is set to deep read.
    const none = await both(env, ann.token, id);
    expect(none).toEqual(added.json);
    expect(none).toMatchObject({ item_id: id, title: "Tea and water", deep_read: "none", report: null, went_at: null, went_to: null, fetched_at: null, entry: null });
    expect(Object.keys(none).sort()).toEqual(["added_at", "deep_read", "entry", "fetched_at", "item_id", "report", "title", "unreadable", "went_at", "went_to"]);
    // An assistant is set: waiting. The entry itself was not touched; the state is worked out when it is read.
    const helper = await reader(env, ann);
    expect((await both(env, ann.token, id)).deep_read).toBe("waiting");
    // The assistant claims this one item: reading. The other entry is still waiting.
    const c = await claim(env, helper.access, "deep_read", 1);
    expect(c.work.map((w: any) => w.ref)).toEqual([id]);
    expect((await both(env, ann.token, id)).deep_read).toBe("reading");
    expect((await both(env, ann.token, other)).deep_read).toBe("waiting");
    // The claim runs out with nothing handed in: waiting again, with no write in between.
    advance(31 * MINUTE);
    expect((await both(env, ann.token, id)).deep_read).toBe("waiting");
    // Claimed again and the report handed in: ready, with the report and who wrote it.
    const again = await claim(env, helper.access, "deep_read", 2);
    expect((await both(env, ann.token, id)).deep_read).toBe("reading");
    const report = { kind: "deep_read", item_id: id, read: "It says water matters.", found: "Two other sources agree.", questions: ["Which water?"], entry: "https://assistant.example/chat/42" };
    expect((await submit(env, helper.access, again.claim_id, [report])).json.outcomes).toEqual([{ ref: id, accepted: true }]);
    const ready = await both(env, ann.token, id);
    expect(ready).toMatchObject({
      deep_read: "ready",
      entry: "https://assistant.example/chat/42",
      report: { read: "It says water matters.", found: "Two other sources agree.", questions: ["Which water?"], assistant: { id: helper.assistantId, name: "Helper" } },
    });
    // Going to deep dive shows on the single read as it does in the list.
    expect((await call(env, "POST", "/v1/deep-dive-requests", { token: ann.token, body: { item_id: id, assistant_id: helper.assistantId } })).status).toBe(201);
    const went = await both(env, ann.token, id);
    expect(went.went_at).not.toBeNull();
    expect(went.went_to).toEqual({ id: helper.assistantId, name: "Helper" });
    // The assistant loses the job: an entry with a report stays ready, one without says nobody is set.
    expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { deep_read: null } } })).status).toBe(200);
    expect((await both(env, ann.token, id)).deep_read).toBe("ready");
    expect((await both(env, ann.token, other)).deep_read).toBe("none");
  });

  it("K14 deep read: an item that is not in the user's queue answers 404: never added, taken out, turned into a note, another user's, no such item", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bob = await signIn(env, "bob@example.com");
    const never = await saveText(env, ann.token, "Synthetic, never queued.");
    const out = await saveText(env, ann.token, "Synthetic, queued and taken out.");
    const noted = await saveText(env, ann.token, "Synthetic, queued and turned into a note.");
    const theirs = await saveText(env, bob.token, "Synthetic, queued by the other account.");
    await add(env, ann.token, out);
    expect((await one(env, ann.token, out)).status).toBe(200);
    expect((await call(env, "DELETE", `/v1/deep-read-queue/${out}`, { token: ann.token })).status).toBe(204);
    await add(env, ann.token, noted);
    expect((await call(env, "POST", "/v1/notes", { token: ann.token, body: { title: "What I learnt", body: "Shorter steeping.", item_id: noted }, idem: idem() })).status).toBe(201);
    await add(env, bob.token, theirs);
    for (const id of [never, out, noted, theirs, "itm_no_such_item"]) {
      const r = await one(env, ann.token, id);
      expect(r.status, id).toBe(404);
      // One answer for all of them: it does not say which of the reasons it is.
      expect(r.json).toEqual({ error: { code: "not_found", message: "This item is not in the deep-dive queue." } });
    }
    expect((await call(env, "GET", `/v1/deep-read-queue/${never}`, { token: ann.token, headers: { "accept-language": "zh" } })).json.error.message).toBe("这一条不在深挖队列里。");
    // The other account reads its own entry, and not Ann's items.
    expect((await one(env, bob.token, theirs)).json).toMatchObject({ item_id: theirs, deep_read: "none" });
    expect((await one(env, bob.token, never)).status).toBe(404);
    // Asking did not add anything: the item that was never queued is still not queued.
    expect(await entries(env, ann.token)).toEqual([]);
    expect(await db(env, "SELECT item_id FROM deep_read_queue WHERE user_id = ?", ann.userId)).toEqual([]);
    expect(await db(env, "SELECT queue_holds FROM items WHERE id = ?", never)).toEqual([{ queue_holds: 0 }]);
  });

  it("K14 deep read: reading one entry writes nothing, whatever it answers; it needs the read tier", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const helper = await reader(env, ann);
    const waiting = await saveText(env, ann.token, "Synthetic, waiting.");
    const read = await saveText(env, ann.token, "Synthetic, being read.");
    const never = await saveText(env, ann.token, "Synthetic, never queued.");
    await add(env, ann.token, read);
    await claim(env, helper.access, "deep_read", 1);
    await add(env, ann.token, waiting);
    const saver = await connectDevice(env, ann, "save");
    const viewer = await connectDevice(env, ann, "read");
    // A device's "last used" is written at most once a minute by any request; these two requests do that now.
    await call(env, "GET", "/v1/devices/me", { token: ann.token });
    await call(env, "GET", "/v1/devices/me", { token: viewer.token });
    const before = await everyTable(env);
    const answers = [
      (await one(env, ann.token, waiting)).json.deep_read,
      (await one(env, ann.token, read)).json.deep_read,
      (await one(env, viewer.token, read)).json.deep_read,
      (await one(env, ann.token, never)).status,
      (await one(env, ann.token, "itm_no_such_item")).status,
    ];
    expect(answers).toEqual(["waiting", "reading", "reading", 404, 404]);
    expect(await everyTable(env)).toBe(before);
    // A device that may only save may not read the queue, as with the list.
    expect((await one(env, saver.token, read)).status).toBe(403);
    expect((await call(env, "GET", "/v1/deep-read-queue", { token: saver.token })).status).toBe(403);
    expect((await call(env, "GET", `/v1/deep-read-queue/${read}`)).status).toBe(401);
  });

  it("K14 deep read: an entry outside the 200 the list returns is read with the same fields it had in the list", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const helper = await reader(env, ann);
    // 201 entries, one second apart, so "the oldest" has one answer. The items go in by SQL to keep the test short;
    // the queue is read through the interface only.
    const itemId = (n: number) => "itm_synthetic_" + String(n).padStart(4, "0");
    const t0 = T0;
    const insert = (n: number) => {
      const t = t0 + n * 1000;
      return [
        env.DB.prepare("INSERT INTO items (id, user_id, kind, title, expires_at, hard_expires_at, created_at, queue_holds) VALUES (?, ?, 'text', ?, ?, ?, ?, 1)").bind(itemId(n), ann.userId, "Synthetic " + n, t + 30 * 86400000, t + 365 * 86400000, t),
        env.DB.prepare("INSERT INTO deep_read_queue (item_id, user_id, added_at, status, last_activity_at) VALUES (?, ?, ?, 'waiting', ?)").bind(itemId(n), ann.userId, t, t),
      ];
    };
    for (let n = 1; n <= 200; n += 50) await env.DB.batch(Array.from({ length: 50 }, (_, i) => insert(n + i)).flat());
    const oldest = itemId(1);
    const full = await entries(env, ann.token);
    expect(full).toHaveLength(200);
    const asListed = full[199];
    expect(asListed).toMatchObject({ item_id: oldest, title: "Synthetic 1", deep_read: "waiting" });
    // One more entry pushes the oldest out of the list. It is still in the queue.
    await env.DB.batch(insert(201));
    const list = await entries(env, ann.token);
    expect(list).toHaveLength(200);
    expect(list[0].item_id).toBe(itemId(201));
    expect(list.some((e) => e.item_id === oldest)).toBe(false);
    const single = await one(env, ann.token, oldest);
    expect(single.status).toBe(200);
    expect(single.json).toEqual(asListed);
    // Its state is still worked out at the read: the assistant claims the oldest entry, which the list cannot show.
    advance(202 * 1000);
    const c = await claim(env, helper.access, "deep_read", 1);
    expect(c.work.map((w: any) => w.ref)).toEqual([oldest]);
    expect((await one(env, ann.token, oldest)).json).toEqual({ ...asListed, deep_read: "reading" });
    // The list is as it was: still 200, still without the oldest.
    const after = await entries(env, ann.token);
    expect(after.map((e) => e.item_id)).toEqual(list.map((e) => e.item_id));
  });
});
