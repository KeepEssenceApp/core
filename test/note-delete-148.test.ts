// core#148: the user deletes one note (DELETE /v1/notes/{id}, the contract's deleteNote), and what the acceptance
// rows K40 to K44 of the spec say about it. Every row has its cases here, and each case says its row first.
// The assistants are the test's own, the model is a stand-in, every text is made up, and every key is made by the
// core while the test runs: none is written in this file.
import { describe, expect, it } from "vitest";
import { advance, MINUTE, now } from "../src/clock";
import { runHourly, runMinute } from "../src/cron";
import { LIMITS, type Env } from "../src/env";
import { CONTRACT } from "../src/generated/contract";
import {
  analysed, builtinModel, call, claim, connectDevice, db, HOUR_MS, idem, LLM, makeEnv, makeKey, modelStub, PNG, refresh, rpc, saveImage, saveText, sha, signIn, submit,
  tool, withHelper, type Connected, type Outbound, type Session,
} from "./helpers";

const NOT_FOUND = { error: { code: "not_found", message: expect.any(String) } };
const MONTH = "2026-11";
const DIGEST_DAY = "2026-11-24";

/** The user pastes a note. */
async function paste(env: any, token: string, body: Record<string, unknown>, key = idem()) {
  const r = await call(env, "POST", "/v1/notes", { token, body, idem: key });
  if (r.status !== 201) throw new Error("note failed " + r.text);
  return r.json;
}
/** The assistant hands a note in, the way a deep dive ends. */
async function handIn(env: any, helper: { access: string }, body: Record<string, unknown>, key = idem()) {
  const r = await call(env, "POST", "/v1/assistant/notes", { token: helper.access, body, idem: key });
  if (r.status !== 201) throw new Error("note failed " + r.text);
  return r.json;
}
/** The delete itself: no body, no Idempotency-Key. */
const del = (env: any, token: string, id: string) => call(env, "DELETE", `/v1/notes/${id}`, { token });
const gone = async (env: any, token: string, id: string) => {
  const r = await del(env, token, id);
  expect(r.status).toBe(204);
  expect(r.text).toBe("");
};
const noteIds = async (env: any, token: string, query = "") => (await call(env, "GET", `/v1/notes${query}`, { token })).json.notes.map((n: any) => n.id);
const exported = async (env: any, token: string) => (await call(env, "GET", "/v1/export", { token })).json;
const ids = (list: any[]) => list.map((x) => x.item_id);
const byId = (list: any[]) => Object.fromEntries(list.map((x) => [x.item_id, x]));

// ---------------------------------------------------------------- K40

describe("K40: who may delete a note, what comes back, and that no read has it afterwards", () => {
  it("K40: a device with the Manage permission deletes its own note: 204 without a body and without an Idempotency-Key; no read has it afterwards; a second delete is 404", async () => {
    const env = makeEnv();
    const { ann, helper } = await withHelper(env);
    const [item] = await analysed(env, ann, helper, ["Green tea likes cooler water."]);
    const note = await paste(env, ann.token, { title: "Plumthrush kettle", body: "Plumthrush: eighty degrees was right.", item_id: item });
    advance(1000);
    const stays = await paste(env, ann.token, { title: "Pearfinch kettle", body: "Pearfinch: two minutes was right.", item_id: item });
    const lookedUp = async (q: string) => (await tool(env, helper.access, "search_digests_and_notes", { q })).data.matches.filter((m: any) => m.kind === "note").map((m: any) => m.ref);
    const handed = async () => (await call(env, "GET", `/v1/assistant/items/${item}/context?for=deep_dive`, { token: helper.access })).json.related.filter((r: any) => r.kind === "note").map((r: any) => r.ref);

    // While it is there, every read has it: the list (newest first), the two ways of finding by words (the index
    // for three characters and more, LIKE below that), the notes of its item, the note itself, the export, the
    // assistant's lookup and the context an assistant is handed with the item.
    expect(await noteIds(env, ann.token)).toEqual([stays.id, note.id]);
    expect(await noteIds(env, ann.token, "?q=plumthrush")).toEqual([note.id]);
    expect(await noteIds(env, ann.token, "?q=pl")).toEqual([note.id]);
    expect(await noteIds(env, ann.token, `?item_id=${item}`)).toEqual([stays.id, note.id]);
    expect((await call(env, "GET", `/v1/notes/${note.id}`, { token: ann.token })).status).toBe(200);
    expect((await exported(env, ann.token)).notes.map((n: any) => n.id)).toEqual([note.id, stays.id]);
    expect(await lookedUp("plumthrush")).toEqual([note.id]);
    expect(await handed()).toEqual([stays.id, note.id]);
    expect(await db(env, "SELECT note_id FROM notes_fts ORDER BY rowid")).toEqual([{ note_id: note.id }, { note_id: stays.id }]);

    await gone(env, ann.token, note.id);

    expect(await noteIds(env, ann.token)).toEqual([stays.id]);
    expect(await noteIds(env, ann.token, "?q=plumthrush")).toEqual([]);
    expect(await noteIds(env, ann.token, "?q=pl")).toEqual([]);
    expect(await noteIds(env, ann.token, `?item_id=${item}`)).toEqual([stays.id]);
    const read = await call(env, "GET", `/v1/notes/${note.id}`, { token: ann.token });
    expect(read.status).toBe(404);
    expect(read.json).toEqual(NOT_FOUND);
    expect((await exported(env, ann.token)).notes.map((n: any) => n.id)).toEqual([stays.id]);
    expect(await lookedUp("plumthrush")).toEqual([]);
    expect(await handed()).toEqual([stays.id]);
    // The row and its row in the quick-find index are gone; the other note's are there.
    expect(await db(env, "SELECT id FROM notes ORDER BY created_at")).toEqual([{ id: stays.id }]);
    expect(await db(env, "SELECT note_id FROM notes_fts ORDER BY rowid")).toEqual([{ note_id: stays.id }]);
    // The other note is found as before.
    expect(await noteIds(env, ann.token, "?q=pearfinch")).toEqual([stays.id]);
    expect(await lookedUp("pearfinch")).toEqual([stays.id]);

    // The same delete again, and the delete of a note that never was: 404, and nothing else goes.
    for (const id of [note.id, "note_0000000000000000"]) {
      const again = await del(env, ann.token, id);
      expect(again.status, id).toBe(404);
      expect(again.json, id).toEqual(NOT_FOUND);
    }
    expect(await noteIds(env, ann.token)).toEqual([stays.id]);
  });

  it("K40: another user's note is 404 and stays; a device that reads or only saves, both kinds of key and an assistant are refused, and the note stays", async () => {
    const env = makeEnv();
    const { ann, helper } = await withHelper(env);
    const note = await paste(env, ann.token, { title: "Plumthrush kettle", body: "Plumthrush: eighty degrees was right." });
    const bob = await signIn(env, "bob@example.com");
    const bobs = await paste(env, bob.token, { title: "Plumthrush of Bob", body: "Plumthrush: Bob's own words." });

    // Each of the two users asks for the other's note.
    for (const [token, id] of [[ann.token, bobs.id], [bob.token, note.id]] as const) {
      const r = await del(env, token, id);
      expect(r.status).toBe(404);
      expect(r.json).toEqual(NOT_FOUND);
    }

    // What is refused for what it is: 403, whatever note it names.
    const reader = await connectDevice(env, ann, "read");
    const saver = await connectDevice(env, ann, "save");
    const writer = await makeKey(env, ann, "writer");
    const analyzer = await makeKey(env, ann, "analyzer");
    // With the switch that lets an `analyzer` key delete an item turned on, a note is still not its to delete.
    const switched = makeEnv({ ANALYZER_KEY_DELETE: "1" } as Partial<Env>);
    for (const [who, r] of [
      ["a device that reads", await del(env, reader.token, note.id)],
      ["a device that only saves", await del(env, saver.token, note.id)],
      ["a writer key", await del(env, writer.key, note.id)],
      ["an analyzer key", await del(env, analyzer.key, note.id)],
      ["an analyzer key, deleting items switched on", await del(switched, analyzer.key, note.id)],
      ["a device that reads, a note that is not there", await del(env, reader.token, "note_0000000000000000")],
    ] as const) {
      expect(r.status, who).toBe(403);
      expect(r.json.error.code, who).toBe("forbidden");
    }
    // An assistant's credential is not a device's at all.
    expect((await del(env, helper.access, note.id)).status).toBe(401);
    expect((await del(env, null as any, note.id)).status).toBe(401);

    // Both notes are where they were, for their owners.
    expect((await call(env, "GET", `/v1/notes/${note.id}`, { token: ann.token })).json).toMatchObject({ id: note.id, title: "Plumthrush kettle" });
    expect((await call(env, "GET", `/v1/notes/${bobs.id}`, { token: bob.token })).json).toMatchObject({ id: bobs.id, title: "Plumthrush of Bob" });
    expect(await noteIds(env, bob.token, "?q=plumthrush")).toEqual([bobs.id]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM notes")).toEqual([{ n: 2 }]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM notes_fts")).toEqual([{ n: 2 }]);

    // Ann deletes hers: Bob's is untouched.
    await gone(env, ann.token, note.id);
    expect((await call(env, "GET", `/v1/notes/${bobs.id}`, { token: bob.token })).status).toBe(200);
    expect(await noteIds(env, bob.token, "?q=plumthrush")).toEqual([bobs.id]);
    expect(await db(env, "SELECT id FROM notes")).toEqual([{ id: bobs.id }]);
  });

  it("K40: the contract gives deleteNote to devices with the Manage permission only, and no list of tools has a tool that deletes a note", async () => {
    const op = CONTRACT.operations.find((o) => o.operationId === "deleteNote")!;
    expect({ method: op.method, path: op.path, auth: op.auth, tier: op.tier, tool: op.tool, key: op.key, keySwitch: op.keySwitch, idempotent: op.idempotent }).toEqual({
      method: "DELETE", path: "/v1/notes/{id}", auth: "device", tier: "manage", tool: null, key: null, keySwitch: null, idempotent: false,
    });
    const env = makeEnv({ ANALYZER_KEY_DELETE: "1" } as Partial<Env>);
    const { ann, helper } = await withHelper(env);
    const analyzer = await makeKey(env, ann, "analyzer");
    const names = async (token: string) => (await rpc(env, token, "tools/list")).json.result.tools.map((t: any) => t.name as string).sort();
    const ofAssistant = await names(helper.access);
    const ofKey = await names(analyzer.key);
    // Both lists are there, with what they have about notes; the key's has the tool that deletes an item.
    expect(ofAssistant.filter((n: string) => n.includes("note"))).toEqual(["save_note", "search_digests_and_notes"]);
    expect(ofKey).toContain("delete_item");
    for (const list of [ofAssistant, ofKey]) expect(list.filter((n: string) => n.includes("note") && /delete|remove/.test(n))).toEqual([]);
  });

  it("K40: the same delete sent twice at the same time: one removes the note, the other is 404, and a file the note shared loses one reference, not two", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const shared = await upload(env, ann.token, PNG([7, 1, 4]));
    const other = await paste(env, ann.token, { title: "The other note", body: "It has the same picture.", asset_ids: [shared] });
    const note = await paste(env, ann.token, { title: "Plumthrush kettle", body: "Plumthrush: eighty degrees was right.", asset_ids: [shared] });
    expect(await db(env, "SELECT refs FROM assets WHERE id = ?", shared)).toEqual([{ refs: 2 }]);

    // The second request arrives when the first has read the note and has not written yet.
    let second: { status: number } | undefined;
    const first = await del(beforeNoteBatch(env, async () => void (second = await del(env, ann.token, note.id))), ann.token, note.id);
    expect(second?.status).toBe(204);
    expect(first.status).toBe(404);
    expect(first.json).toEqual(NOT_FOUND);
    expect(await db(env, "SELECT refs FROM assets WHERE id = ?", shared)).toEqual([{ refs: 1 }]);
    expect((await call(env, "GET", `/v1/notes/${other.id}`, { token: ann.token })).json.asset_ids).toEqual([shared]);
    expect((await call(env, "GET", `/v1/assets/${shared}`, { token: ann.token })).status).toBe(200);
  });
});

/**
 * The same environment; `before` runs once, just before the batch that removes a note is handed to the database:
 * where another request lands that arrives after this one has read the note.
 */
function beforeNoteBatch(env: Env, before: () => Promise<void>): Env {
  let armed = false;
  let waiting: (() => Promise<void>) | undefined = before;
  const real = env.DB as any;
  const DB = new Proxy(real, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          if (/^DELETE FROM notes WHERE/.test(sql)) armed = true;
          return target.prepare(sql);
        };
      }
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          const hook = armed ? waiting : undefined;
          if (hook) {
            waiting = undefined;
            await hook();
          }
          return target.batch(statements);
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as D1Database;
  return { ...env, DB };
}

/** Uploads a small picture that nothing refers to yet; answers its id. */
async function upload(env: any, token: string, bytes: Uint8Array): Promise<string> {
  const up = await call(env, "POST", "/v1/assets", { token, body: { sha256: await sha(bytes), bytes: bytes.byteLength, content_type: "image/png" } });
  await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } });
  const done = await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token });
  if (done.status !== 204) throw new Error("upload failed " + done.text);
  return up.json.asset_id;
}

// ---------------------------------------------------------------- K41

describe("K41: the note's files, the item it came out of, the calendar and the counts", () => {
  it("K41: a file only the note used is gone at once (no quota, no export, 404); a file an item or another note uses is not touched; the item, the calendar and the counts are as they were", async () => {
    const env = makeEnv();
    const { ann, helper } = await withHelper(env);
    const [item] = await analysed(env, ann, helper, ["Green tea likes cooler water."]);
    // The item is marked, and was in the queue until the note took it out.
    expect((await call(env, "PUT", `/v1/items/${item}/signal`, { token: ann.token, body: { signal: "seen" } })).status).toBe(204);
    expect((await call(env, "PUT", `/v1/deep-read-queue/${item}`, { token: ann.token })).status).toBe(200);

    const bytes = { only: PNG([1, 4, 8]), ofItem: PNG([2, 4, 8, 8]), ofNotes: PNG([3, 4, 8, 8, 8]) };
    const only = await upload(env, ann.token, bytes.only);
    const ofItem = await saveImage(env, ann.token, bytes.ofItem);
    const ofNotes = await upload(env, ann.token, bytes.ofNotes);
    const other = await paste(env, ann.token, { title: "The other note", body: "It has a picture too.", asset_ids: [ofNotes] });
    const note = await paste(env, ann.token, { title: "What I kept", body: "Three pictures.", item_id: item, asset_ids: [only, ofItem, ofNotes] });
    expect(await db(env, "SELECT item_id FROM deep_read_queue")).toEqual([]);

    const all = bytes.only.byteLength + bytes.ofItem.byteLength + bytes.ofNotes.byteLength;
    const used = async () => (await call(env, "GET", "/v1/settings", { token: ann.token })).json.storage.used_bytes;
    const onDisk = async () => (await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes;
    const held = () => db(env, "SELECT id, refs, status FROM assets WHERE user_id = ? ORDER BY bytes", ann.userId);
    const object = async (b: Uint8Array) => (await env.FILES.get(`u/${ann.userId}/${await sha(b)}`)) !== null;
    const files = async () => (await exported(env, ann.token)).files.map((f: any) => f.id).sort();
    expect(await held()).toEqual([{ id: only, refs: 1, status: "stored" }, { id: ofItem, refs: 2, status: "stored" }, { id: ofNotes, refs: 2, status: "stored" }]);
    expect(await used()).toBe(all);
    expect(await onDisk()).toBe(all);
    expect(await files()).toEqual([only, ofItem, ofNotes].sort());
    for (const id of [only, ofItem, ofNotes]) expect((await call(env, "GET", `/v1/assets/${id}`, { token: ann.token })).status, id).toBe(200);
    expect(await object(bytes.only)).toBe(true);

    // What must not move: the item, as its owner reads it and as its row and its analysis are; the calendar and the counts.
    const unmoved = async () => ({
      item: (await call(env, "GET", `/v1/items/${item}`, { token: ann.token })).json,
      row: await db(env, "SELECT signal, pinned, expiry_days, expires_at, hard_expires_at, queue_holds, digest_day, analysed_at, archived_at FROM items WHERE id = ?", item),
      analysis: await db(env, "SELECT * FROM analyses WHERE item_id = ?", item),
      queue: await db(env, "SELECT item_id FROM deep_read_queue"),
      calendar: (await call(env, "GET", `/v1/calendar?month=${MONTH}`, { token: ann.token })).json,
      stats: (await call(env, "GET", "/v1/stats?days=7", { token: ann.token })).json,
      counts: await db(env, "SELECT * FROM daily_counts WHERE user_id = ? ORDER BY day, source", ann.userId),
    });
    const before = await unmoved();
    expect(before.item).toMatchObject({ signal: "seen", in_queue: false });
    expect(before.analysis).toHaveLength(1);
    expect(before.calendar.days.find((d: any) => d.day === DIGEST_DAY).mark).toBe("note");
    expect(before.calendar.counts.notes).toBe(2);

    await gone(env, ann.token, note.id);

    // The file only this note used: its row, its object, its bytes in the quota and on disk, its line in the export, at once.
    expect(await held()).toEqual([{ id: ofItem, refs: 1, status: "stored" }, { id: ofNotes, refs: 1, status: "stored" }]);
    expect((await call(env, "GET", `/v1/assets/${only}`, { token: ann.token })).status).toBe(404);
    expect(await object(bytes.only)).toBe(false);
    expect(await used()).toBe(all - bytes.only.byteLength);
    expect(await onDisk()).toBe(all - bytes.only.byteLength);
    expect(await files()).toEqual([ofItem, ofNotes].sort());
    // The two that something else uses: there, readable, counted.
    for (const id of [ofItem, ofNotes]) expect((await call(env, "GET", `/v1/assets/${id}`, { token: ann.token })).status, id).toBe(200);
    expect(await object(bytes.ofItem)).toBe(true);
    expect(await object(bytes.ofNotes)).toBe(true);
    expect((await call(env, "GET", `/v1/notes/${other.id}`, { token: ann.token })).json.asset_ids).toEqual([ofNotes]);
    // The item it came out of is not touched, and it is not put back into the queue; the calendar's mark and the numbers stay.
    expect(await unmoved()).toEqual(before);

    // The hourly job a day later has nothing more to take, and takes neither of the two.
    advance(25 * HOUR_MS);
    await runHourly(env);
    expect(await held()).toEqual([{ id: ofItem, refs: 1, status: "stored" }, { id: ofNotes, refs: 1, status: "stored" }]);
    expect(await used()).toBe(all - bytes.only.byteLength);
  });

  it("K41: deleting an item, or the end of its term, does not delete the notes that came out of it: they keep the title and the address they remembered (the clock is moved)", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const link = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "link", url: "https://blog.example.org/brewing" }, idem: idem() });
    expect(link.status).toBe(201);
    const text = await saveText(env, ann.token, "Steep it for two minutes.", "Steeping times");
    const ofLink = await paste(env, ann.token, { title: "From the page", body: "Eighty degrees.", item_id: link.json.item_id });
    const ofText = await paste(env, ann.token, { title: "From my own words", body: "Two minutes.", item_id: text });
    expect(ofLink.origin).toMatchObject({ item_id: link.json.item_id, item_url: "https://blog.example.org/brewing" });
    expect(ofText.origin).toMatchObject({ item_id: text, item_title: "Steeping times", item_url: null });
    const read = async (id: string) => (await call(env, "GET", `/v1/notes/${id}`, { token: ann.token })).json;

    // The user deletes the first item.
    expect((await call(env, "DELETE", `/v1/items/${link.json.item_id}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "GET", `/v1/items/${link.json.item_id}`, { token: ann.token })).status).toBe(404);
    expect(await read(ofLink.id)).toEqual(ofLink);
    expect(await noteIds(env, ann.token, `?item_id=${link.json.item_id}`)).toEqual([ofLink.id]);

    // The second reaches the end of its own term: a minute before it is there, then the hourly job takes it.
    const [{ expires_at }] = await db(env, "SELECT expires_at FROM items WHERE id = ?", text);
    advance(expires_at - MINUTE - now());
    await runHourly(env);
    expect((await call(env, "GET", `/v1/items/${text}`, { token: ann.token })).status).toBe(200);
    advance(MINUTE);
    await runHourly(env);
    expect((await call(env, "GET", `/v1/items/${text}`, { token: ann.token })).status).toBe(404);
    expect(await read(ofText.id)).toEqual(ofText);
    expect(await read(ofLink.id)).toEqual(ofLink);
    expect((await noteIds(env, ann.token)).sort()).toEqual([ofLink.id, ofText.id].sort());
    expect(await db(env, "SELECT COUNT(*) AS n FROM notes")).toEqual([{ n: 2 }]);

    // And a note whose item is gone is deleted like any other.
    await gone(env, ann.token, ofText.id);
    expect(await noteIds(env, ann.token)).toEqual([ofLink.id]);
  });
});

// ---------------------------------------------------------------- K42 (and the built-in answers of K40)

/** The answerer says this in its first sentence; the three built-in jobs do not. */
const ASK_MARK = "in a reading app.";
/** What the stand-in answers every question with: quotation marks, a backslash, other scripts, a line break. */
const SAID = 'The text says "cooler water" \\ 茶 🍵.\nSecond line.';

/** The stand-in model: the three built-in jobs as everywhere else, and `SAID` for a question about an item. */
function model(calls: any[]): Outbound {
  const jobs = builtinModel(calls);
  const asked = modelStub(() => SAID, calls);
  return (url, init) => (String(init?.body).includes(ASK_MARK) ? asked(url, init) : jobs(url, init));
}
const given = (calls: any[]) => {
  const last = calls.filter((c) => c.request.system.includes(ASK_MARK)).at(-1);
  return JSON.parse(last.request.messages[0].content.find((b: any) => b.type === "text").text).context.memory.notes as { title: string }[];
};
const thread = async (env: any, token: string, id: string) => (await call(env, "GET", `/v1/items/${id}/thread`, { token })).json.turns as any[];
let turns = 0;
/** The next question of a conversation, as a page sends it: after the last turn it has seen. Answers the turn. */
async function ask(env: any, token: string, id: string, question: string) {
  const seen = (await thread(env, token, id)).at(-1)?.id ?? null;
  const r = await call(env, "POST", `/v1/items/${id}/thread`, { token, body: { turn_id: `turn-made-up-${String(++turns).padStart(6, "0")}`, after: seen, question } });
  if (r.status !== 200 || r.json.turns.at(-1).status !== "answered") throw new Error("question failed " + r.text);
  return r.json.turns.at(-1);
}
const keep = async (env: any, token: string, id: string, turn: string) => {
  const r = await call(env, "POST", `/v1/items/${id}/thread/${turn}`, { token, body: { action: "keep", attempt: 1 } });
  expect(r.status).toBe(200);
  return r.json.turns.find((t: any) => t.id === turn).note_id as string | null;
};
/** Every stored turn, as the database has it. */
const stored = (env: any) => db(env, "SELECT seq, user_id, item_id, id, question, status, attempt, deadline, answer, failure, note_id, created_at FROM item_thread_turns ORDER BY seq");
/** What a stored turn must be once the note `id` is deleted: the same, without the note's entry in `read.notes`, and not naming it. */
function without(row: any, id: string) {
  const answer = JSON.parse(row.answer);
  answer.read.notes = answer.read.notes.filter((n: any) => n.id !== id);
  return { ...row, answer: JSON.stringify(answer), note_id: row.note_id === id ? null : row.note_id };
}
const listing = (rows: any[], id: string) => rows.filter((r) => JSON.parse(r.answer).read.notes.some((n: any) => n.id === id));

describe("K42: the conversations after a note is deleted", () => {
  it("K40: a question asked after the delete is not given the note, and its answer does not list it among what was read", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const ann = await signIn(env);
    const tea = await saveText(env, ann.token, "Green tea likes cooler water. Steep it for two minutes.", "Brewing green tea");
    await runMinute(env);
    const note = await paste(env, ann.token, { title: "Plumthrush kettle", body: "Plumthrush: eighty degrees was right.", item_id: tea });
    advance(1000);
    const stays = await paste(env, ann.token, { title: "Pearfinch kettle", body: "Pearfinch: two minutes was right.", item_id: tea });

    const first = await ask(env, ann.token, tea, "Does this fit what I found?");
    expect(first.answer.read.notes).toEqual([{ id: stays.id, title: "Pearfinch kettle" }, { id: note.id, title: "Plumthrush kettle" }]);
    expect(given(calls).map((n) => n.title)).toEqual(["Pearfinch kettle", "Plumthrush kettle"]);

    await gone(env, ann.token, note.id);
    const second = await ask(env, ann.token, tea, "And now?");
    expect(second.answer.read.notes).toEqual([{ id: stays.id, title: "Pearfinch kettle" }]);
    expect(given(calls).map((n) => n.title)).toEqual(["Pearfinch kettle"]);
  });

  it("K42: every conversation of the user stops listing the note (id and title), the other entries keep their order, no word of a question or an answer changes, and another user's conversations are not touched", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const ann = await signIn(env);
    const tea = await saveText(env, ann.token, "Green tea likes cooler water. Steep it for two minutes.", "Brewing green tea");
    const kettle = await saveText(env, ann.token, "A kettle with a thermometer shows how hot the water is.", "Kettle thermometer");
    const cups = await saveText(env, ann.token, "Thin cups cool the tea sooner.", "Cups");
    const bob = await signIn(env, "bob@example.com");
    const bobsItem = await saveText(env, bob.token, "Bob keeps his oolong in a tin.", "Oolong tin");
    await runMinute(env);

    const note = await paste(env, ann.token, { title: "Plumthrush reading", body: "Plumthrush: the kettle thermometer read eighty degrees.", item_id: tea });
    advance(1000);
    const stays = await paste(env, ann.token, { title: "Pearfinch reading", body: "Pearfinch: the kettle thermometer read seventy degrees.", item_id: tea });
    advance(1000);
    const bobs = await paste(env, bob.token, { title: "Plumthrush reading", body: "Plumthrush: Bob's tin.", item_id: bobsItem });

    // Three conversations of Ann's list the note: the one about its own item (twice, the second time after a newer
    // note was kept from the first answer), one about another item where it is found by the words of the question
    // together with the other note, and one where it is the only note given.
    const t1 = await ask(env, ann.token, tea, "What did the thermometer read?");
    const kept = await keep(env, ann.token, tea, t1.id);
    expect(kept).toMatch(/^note_/);
    advance(1000);
    await ask(env, ann.token, tea, "And the second time?");
    await ask(env, ann.token, kettle, "What did my kettle thermometer read?");
    const alone = await ask(env, ann.token, cups, "What was plumthrush about?");
    expect(alone.answer.read.notes).toEqual([{ id: note.id, title: "Plumthrush reading" }]);
    // Bob's conversation lists his own note of the same title.
    const bobsTurn = await ask(env, bob.token, bobsItem, "What was plumthrush about?");
    expect(bobsTurn.answer.read.notes).toEqual([{ id: bobs.id, title: "Plumthrush reading" }]);

    const before = await stored(env);
    expect(before).toHaveLength(5);
    const lists = before.map((r) => JSON.parse(r.answer).read.notes.map((n: any) => n.id));
    // Where the note stands in the lists before: last of two, last of three, among others, alone; not in Bob's.
    expect(lists[0]).toEqual([stays.id, note.id]);
    expect(lists[1]).toEqual([kept, stays.id, note.id]);
    expect(lists[2]).toContain(note.id);
    expect(lists[2]).toContain(stays.id);
    expect(lists[3]).toEqual([note.id]);
    expect(lists[4]).toEqual([bobs.id]);
    expect(listing(before, note.id)).toHaveLength(4);
    const views = { tea: await thread(env, ann.token, tea), kettle: await thread(env, ann.token, kettle), cups: await thread(env, ann.token, cups), bob: await thread(env, bob.token, bobsItem) };

    await gone(env, ann.token, note.id);

    // Every stored turn is what it was, to the letter, but for the note's entry: the questions, the answers with
    // their quotation marks, backslash and line break, who signed them, the other notes in their order, the numbers.
    const after = await stored(env);
    expect(after).toEqual(before.map((r) => without(r, note.id)));
    expect(listing(after, note.id)).toEqual([]);
    // Neither the id nor the title is left in any list of Ann's; Bob's note of the same title is still listed in his.
    const ofAnn = after.filter((r) => r.user_id === ann.userId).flatMap((r) => JSON.parse(r.answer).read.notes);
    expect(ofAnn.filter((n: any) => n.id === note.id || n.title === "Plumthrush reading")).toEqual([]);
    expect(JSON.parse(after[3].answer).read.notes).toEqual([]);
    expect(after[4]).toEqual(before[4]);
    // As the conversations are read: the same turns, with the same words.
    const strip = (list: any[]) => list.map((t) => ({ ...t, answer: { ...t.answer, read: { ...t.answer.read, notes: t.answer.read.notes.filter((n: any) => n.id !== note.id) } } }));
    expect(await thread(env, ann.token, tea)).toEqual(strip(views.tea));
    expect(await thread(env, ann.token, kettle)).toEqual(strip(views.kettle));
    expect(await thread(env, ann.token, cups)).toEqual(strip(views.cups));
    expect(await thread(env, bob.token, bobsItem)).toEqual(views.bob);
    for (const t of await thread(env, ann.token, tea)) expect(t.answer.answer).toBe(SAID);
    // The turn that was kept as a note still names its own note: the deleted one was another.
    expect((await thread(env, ann.token, tea))[0].note_id).toBe(kept);
    expect((await call(env, "GET", `/v1/notes/${bobs.id}`, { token: bob.token })).status).toBe(200);
  });

  it("K42: the turn the deleted note was kept from has no note again, and its answer can be kept once more: the note is there again and the turn names it", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const ann = await signIn(env);
    const tea = await saveText(env, ann.token, "Green tea likes cooler water. Steep it for two minutes.", "Brewing green tea");
    await runMinute(env);
    const t1 = await ask(env, ann.token, tea, "What does the text say?");
    const kept = (await keep(env, ann.token, tea, t1.id))!;
    expect(kept).toMatch(/^note_/);
    advance(1000);
    // A later answer of the same conversation was given the kept note, so it lists it.
    const t2 = await ask(env, ann.token, tea, "And then?");
    expect(t2.answer.read.notes).toEqual([{ id: kept, title: "Brewing green tea" }]);
    const second = (await keep(env, ann.token, tea, t2.id))!;
    const before = await stored(env);
    expect(before.map((r) => r.note_id)).toEqual([kept, second]);

    await gone(env, ann.token, kept);
    // The first turn names no note; the second, kept as another note, still names its own; no word changed.
    const after = await stored(env);
    expect(after).toEqual(before.map((r) => without(r, kept)));
    expect(after.map((r) => r.note_id)).toEqual([null, second]);
    const view = await thread(env, ann.token, tea);
    expect(view.map((t) => [t.id, t.note_id, t.question, t.answer.answer])).toEqual([[t1.id, null, "What does the text say?", SAID], [t2.id, second, "And then?", SAID]]);
    expect(view[1].answer.read.notes).toEqual([]);
    expect(await noteIds(env, ann.token)).toEqual([second]);

    // Kept once more: a note of that answer is there again, and the turn names it.
    const again = (await keep(env, ann.token, tea, t1.id))!;
    expect(again).toMatch(/^note_/);
    expect((await thread(env, ann.token, tea))[0].note_id).toBe(again);
    const note = await call(env, "GET", `/v1/notes/${again}`, { token: ann.token });
    expect(note.status).toBe(200);
    expect(note.json).toMatchObject({ id: again, title: "Brewing green tea", question: "What does the text say?", body: `> Question: What does the text say?\n\n${SAID}`, origin: { item_id: tea } });
    expect((await noteIds(env, ann.token)).sort()).toEqual([again, second].sort());
    // Keeping it a second time now is one note, as before.
    expect(await keep(env, ann.token, tea, t1.id)).toBe(again);
    expect(await db(env, "SELECT COUNT(*) AS n FROM notes")).toEqual([{ n: 2 }]);
  });

  it("K42: an answer whose stored text cannot be read, or whose list is not a list of notes, is left as it is and does not stop the delete", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const ann = await signIn(env);
    const tea = await saveText(env, ann.token, "Green tea likes cooler water. Steep it for two minutes.", "Brewing green tea");
    const cups = await saveText(env, ann.token, "Thin cups cool the tea sooner.", "Cups");
    await runMinute(env);
    const note = await paste(env, ann.token, { title: "Plumthrush reading", body: "Plumthrush: eighty degrees.", item_id: tea });
    const good = await ask(env, ann.token, tea, "What was plumthrush about?");
    const odd = await ask(env, ann.token, cups, "What was plumthrush about?");
    // No request stores these: they stand for a row that went wrong.
    const third = await saveText(env, ann.token, "A third made-up text.", "Third");
    await runMinute(env);
    const broken = await ask(env, ann.token, third, "What was plumthrush about?");
    const oddAnswer = JSON.stringify({ answer: "x", read: { notes: [note.id, { id: note.id, title: "Plumthrush reading" }] } });
    await db(env, "UPDATE item_thread_turns SET answer = ? WHERE id = ?", oddAnswer, odd.id);
    await db(env, "UPDATE item_thread_turns SET answer = ? WHERE id = ?", '{"answer": "cut off', broken.id);

    await gone(env, ann.token, note.id);
    const rows = Object.fromEntries((await stored(env)).map((r) => [r.id, r.answer]));
    expect(JSON.parse(rows[good.id]).read.notes).toEqual([]);
    expect(rows[odd.id]).toBe(oddAnswer);
    expect(rows[broken.id]).toBe('{"answer": "cut off');
  });
});

// ---------------------------------------------------------------- K43

describe("K43: the answer kept under the Idempotency-Key a note was saved with", () => {
  it("K43: while the note is there the same key gives the first answer and stores nothing more; after the delete the same key saves a new note, and the deleted note's stored answer is not in the database", async () => {
    const env = makeEnv();
    const { ann, helper } = await withHelper(env);
    const item = await saveText(env, ann.token, "A made-up text that stays.");
    const pasted = { title: "Plumthrush kettle", body: "Plumthrush: eighty degrees was right." };
    const handed = { title: "Pearfinch kettle", body: "Pearfinch: two minutes was right." };
    const keys = { pasted: idem(), handed: idem(), stays: idem() };
    const sendPasted = () => call(env, "POST", "/v1/notes", { token: ann.token, body: pasted, idem: keys.pasted });
    const sendHanded = () => call(env, "POST", "/v1/assistant/notes", { token: helper.access, body: handed, idem: keys.handed });
    const sendStays = () => call(env, "POST", "/v1/notes", { token: ann.token, body: { title: "A note that stays", body: "Its answer stays too." }, idem: keys.stays });
    /** The stored answers of saved notes, in the order of these words: which scope, and which note each is the answer of. */
    const answers = async () =>
      (await db(env, "SELECT scope, status, body FROM idempotency WHERE user_id = ? AND (scope = 'pasteNote' OR scope LIKE 'saveNote:%')", ann.userId))
        .map((r) => `${r.scope.split(":")[0]} ${r.status} ${JSON.parse(r.body).title}`)
        .sort();
    const otherKeys = () => db(env, "SELECT scope, COUNT(*) AS n FROM idempotency WHERE user_id = ? AND scope NOT IN ('pasteNote') AND scope NOT LIKE 'saveNote:%' GROUP BY scope ORDER BY scope", ann.userId);

    const first = { pasted: await sendPasted(), handed: await sendHanded(), stays: await sendStays() };
    for (const r of Object.values(first)) {
      expect(r.status).toBe(201);
      expect(r.headers.get("idempotent-replay")).toBeNull();
    }
    // The same keys again while the notes are there: the first answers, marked as such, and no more notes.
    for (const [name, send] of [["pasted", sendPasted], ["handed", sendHanded], ["stays", sendStays]] as const) {
      const again = await send();
      expect(again.status, name).toBe(201);
      expect(again.json, name).toEqual(first[name].json);
      expect(again.headers.get("idempotent-replay"), name).toBe("true");
    }
    expect(await db(env, "SELECT COUNT(*) AS n FROM notes")).toEqual([{ n: 3 }]);
    expect(await answers()).toEqual(["pasteNote 201 A note that stays", "pasteNote 201 Plumthrush kettle", "saveNote 201 Pearfinch kettle"]);
    const others = await otherKeys();
    expect(others).toEqual([{ scope: "saveItem", n: 1 }]);

    await gone(env, ann.token, first.pasted.json.id);
    await gone(env, ann.token, first.handed.json.id);
    // The two stored answers went with their notes: the words of the notes are in no row of the table. The answer of
    // the note that stays, and the answers of other requests, are where they were.
    expect(await answers()).toEqual(["pasteNote 201 A note that stays"]);
    expect(await otherKeys()).toEqual(others);
    expect(await db(env, "SELECT COUNT(*) AS n FROM idempotency WHERE body LIKE '%Plumthrush%' OR body LIKE '%Pearfinch%'")).toEqual([{ n: 0 }]);
    expect((await call(env, "GET", `/v1/items/${item}`, { token: ann.token })).status).toBe(200);

    // The same keys again: each saves a new note, not the deleted one.
    for (const [name, send, was] of [["pasted", sendPasted, pasted], ["handed", sendHanded, handed]] as const) {
      const anew = await send();
      expect(anew.status, name).toBe(201);
      expect(anew.headers.get("idempotent-replay"), name).toBeNull();
      expect(anew.json.id, name).not.toBe(first[name].json.id);
      expect(anew.json, name).toMatchObject(was);
      expect((await call(env, "GET", `/v1/notes/${anew.json.id}`, { token: ann.token })).json, name).toEqual(anew.json);
      expect((await call(env, "GET", `/v1/notes/${first[name].json.id}`, { token: ann.token })).status, name).toBe(404);
      // And from here on the key answers with the new note.
      const replay = await send();
      expect(replay.json, name).toEqual(anew.json);
      expect(replay.headers.get("idempotent-replay"), name).toBe("true");
    }
    // The key of the note that stays still answers with it.
    const kept = await sendStays();
    expect(kept.json).toEqual(first.stays.json);
    expect(kept.headers.get("idempotent-replay")).toBe("true");
    expect(await db(env, "SELECT COUNT(*) AS n FROM notes")).toEqual([{ n: 3 }]);
    expect(await answers()).toEqual(["pasteNote 201 A note that stays", "pasteNote 201 Plumthrush kettle", "saveNote 201 Pearfinch kettle"]);
  });
});

// ---------------------------------------------------------------- K44

async function writeDigest(env: any, helper: Connected, worth: string[]) {
  await refresh(env, helper);
  const c = await claim(env, helper.access, "digest");
  const r = await submit(env, helper.access, c.claim_id, [{ kind: "digest", day: DIGEST_DAY, summary: "A day about tea.", question: "Why tea?", worth: worth.map((id) => ({ item_id: id, line: `Line for ${id}` })) }]);
  if (r.status !== 200) throw new Error("digest failed " + r.text);
}
/** Ann, her helper, and the day's digest in which every item is worth a deep dive. */
async function withDigest(env: any, texts: string[]): Promise<{ ann: Session; helper: Connected; itemIds: string[] }> {
  const { ann, helper } = await withHelper(env);
  const itemIds = await analysed(env, ann, helper, texts);
  advance(9 * HOUR_MS); // 21:10
  await writeDigest(env, helper, itemIds);
  return { ann, helper, itemIds };
}
const digest = async (env: any, token: string) => (await call(env, "GET", `/v1/digests/${DIGEST_DAY}`, { token })).json;
const mark = async (env: any, token: string, id: string, signal = "seen") => expect((await call(env, "PUT", `/v1/items/${id}/signal`, { token, body: { signal } })).status).toBe(204);
const queue = async (env: any, token: string, id: string) => expect((await call(env, "PUT", `/v1/deep-read-queue/${id}`, { token })).status).toBe(200);
const removeItem = async (env: any, token: string, id: string) => expect((await call(env, "DELETE", `/v1/items/${id}`, { token })).status).toBe(204);
/** A line whose item is gone: in the rest, cannot be opened, nothing to restore; `signal` is the mark it had when it went. */
const goneLine = (id: string, signal: string | null) => expect.objectContaining({ item_id: id, signal, in_queue: false, available: false, can_restore: false });

/** The two settings of what a user's deletion does to the item's row. */
const DELETES: [string, "true" | "false"][] = [
  ['DELETE_COPIES_ON_USER_DELETE = "true" (the default): the row is removed', "true"],
  ['DELETE_COPIES_ON_USER_DELETE = "false": the row is archived', "false"],
];

describe("K44: the lines of a digest whose items are gone, and the line of an item whose last note is deleted", () => {
  it.each(DELETES)("K44: a line whose item was deleted or reached the end of its term is in the rest with `available` false and is not counted, whatever had been done with it, also nothing; deleting its note leaves it there (the clock is moved) [%s]", async (_name, copies) => {
    const env = makeEnv({ DELETE_COPIES_ON_USER_DELETE: copies });
    const { ann, helper, itemIds } = await withDigest(env, ["First.", "Second.", "Third.", "Fourth.", "Fifth.", "Sixth.", "Seventh.", "Eighth."]);
    const [marked, queued, noted, never, endMarked, endNoted, endNever, stays] = itemIds;
    // The last one keeps the longest term there is, so it is still there when the others' terms end.
    expect((await call(env, "PATCH", `/v1/items/${stays}`, { token: ann.token, body: { expiry_days: LIMITS.item_expiry_max_days } })).status).toBe(200);
    expect((await digest(env, ann.token)).counts).toEqual({ saved: 8, worth: 8 });
    await mark(env, ann.token, marked, "seen");
    await queue(env, ann.token, queued);
    const ofNoted = await paste(env, ann.token, { title: "Out of the third", body: "Words.", item_id: noted });
    await mark(env, ann.token, endMarked, "not_interested");
    const ofEndNoted = await handIn(env, helper, { title: "Out of the sixth", body: "Words.", item_id: endNoted });
    let d = await digest(env, ann.token);
    expect(ids(d.worth)).toEqual([never, endNever, stays]);
    expect(d.counts).toEqual({ saved: 8, worth: 3 });

    // Four are deleted by the user: marked, queued, with a note, and one nothing was ever done with.
    for (const id of [marked, queued, noted, never]) await removeItem(env, ann.token, id);
    d = await digest(env, ann.token);
    expect(ids(d.worth)).toEqual([endNever, stays]);
    expect(d.counts).toEqual({ saved: 8, worth: 2 });
    expect(byId(d.rest)[marked]).toEqual(goneLine(marked, "seen"));
    expect(byId(d.rest)[queued]).toEqual(goneLine(queued, null));
    expect(byId(d.rest)[noted]).toEqual(goneLine(noted, null));
    expect(byId(d.rest)[never]).toEqual(goneLine(never, null));
    for (const w of d.worth) expect(w.available, w.item_id).toBe(true);

    // Three reach the end of their term (they were saved at one instant, with one term): marked, with a note, untouched.
    const [{ expires_at }] = await db(env, "SELECT expires_at FROM items WHERE id = ?", endNever);
    advance(expires_at - MINUTE - now());
    await runHourly(env);
    expect((await call(env, "GET", `/v1/items/${endNever}`, { token: ann.token })).status).toBe(200);
    expect(ids((await digest(env, ann.token)).worth)).toEqual([endNever, stays]);
    advance(MINUTE);
    await runHourly(env);
    for (const id of [endMarked, endNoted, endNever]) expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).status, id).toBe(404);
    expect((await call(env, "GET", `/v1/items/${stays}`, { token: ann.token })).status).toBe(200);
    d = await digest(env, ann.token);
    expect(ids(d.worth)).toEqual([stays]);
    expect(d.worth).toEqual([expect.objectContaining({ item_id: stays, line: `Line for ${stays}`, available: true, in_queue: false })]);
    expect(d.counts).toEqual({ saved: 8, worth: 1 });
    // Every line is still there, in the order the digest has them; the seven whose items are gone are in the rest.
    expect(ids(d.rest)).toEqual([marked, queued, noted, never, endMarked, endNoted, endNever]);
    expect(byId(d.rest)[endMarked]).toEqual(goneLine(endMarked, "not_interested"));
    expect(byId(d.rest)[endNoted]).toEqual(goneLine(endNoted, null));
    expect(byId(d.rest)[endNever]).toEqual(goneLine(endNever, null));
    for (const line of d.rest) expect(line.available, line.item_id).toBe(false);

    // The notes of the two items that are gone are deleted: their lines stay in the rest, and nothing is counted again.
    await gone(env, ann.token, ofNoted.id);
    await gone(env, ann.token, ofEndNoted.id);
    expect(await digest(env, ann.token)).toEqual(d);
  });

  it("K44: the item still there, not marked and not queued: deleting its last note brings the line back under worth and it is counted again; marked or queued, the line stays in the rest and can be restored", async () => {
    const env = makeEnv();
    const { ann, helper, itemIds } = await withDigest(env, ["First.", "Second.", "Third.", "Fourth."]);
    const [plain, twice, marked, queued] = itemIds;
    const ofPlain = await paste(env, ann.token, { title: "Out of the first", body: "Words.", item_id: plain });
    const one = await paste(env, ann.token, { title: "Out of the second", body: "Words.", item_id: twice });
    const two = await handIn(env, helper, { title: "Out of the second, again", body: "Words.", item_id: twice });
    await mark(env, ann.token, marked, "seen");
    const ofMarked = await paste(env, ann.token, { title: "Out of the third", body: "Words.", item_id: marked });
    // A note takes its item out of the queue, so this one is queued after its note.
    const ofQueued = await paste(env, ann.token, { title: "Out of the fourth", body: "Words.", item_id: queued });
    await queue(env, ann.token, queued);

    const NOTED = { signal: null, in_queue: false, available: true, can_restore: false };
    let d = await digest(env, ann.token);
    expect(d.worth).toEqual([]);
    expect(d.counts).toEqual({ saved: 4, worth: 0 });
    expect(byId(d.rest)[plain]).toMatchObject(NOTED);
    expect(byId(d.rest)[twice]).toMatchObject(NOTED);
    expect(byId(d.rest)[marked]).toMatchObject({ signal: "seen", in_queue: false, available: true, can_restore: false });
    expect(byId(d.rest)[queued]).toMatchObject({ signal: null, in_queue: true, available: true, can_restore: false });

    // The only note of an item nothing else was done with: the line is under worth again, and counted.
    await gone(env, ann.token, ofPlain.id);
    d = await digest(env, ann.token);
    expect(d.worth).toEqual([expect.objectContaining({ item_id: plain, line: `Line for ${plain}`, available: true, in_queue: false })]);
    expect(d.counts).toEqual({ saved: 4, worth: 1 });

    // One of two notes: the line stays. The last one: it comes back.
    await gone(env, ann.token, one.id);
    d = await digest(env, ann.token);
    expect(ids(d.worth)).toEqual([plain]);
    expect(byId(d.rest)[twice]).toMatchObject(NOTED);
    expect(d.counts).toEqual({ saved: 4, worth: 1 });
    await gone(env, ann.token, two.id);
    d = await digest(env, ann.token);
    expect(ids(d.worth)).toEqual([plain, twice]);
    expect(d.counts).toEqual({ saved: 4, worth: 2 });

    // Marked, or in the queue: the line stays in the rest, and what keeps it there can now be taken back.
    await gone(env, ann.token, ofMarked.id);
    await gone(env, ann.token, ofQueued.id);
    d = await digest(env, ann.token);
    expect(ids(d.worth)).toEqual([plain, twice]);
    expect(d.counts).toEqual({ saved: 4, worth: 2 });
    expect(byId(d.rest)[marked]).toMatchObject({ signal: "seen", in_queue: false, available: true, can_restore: true });
    expect(byId(d.rest)[queued]).toMatchObject({ signal: null, in_queue: true, available: true, can_restore: true });
    // Deleting the notes put nothing back into the queue and took no mark away.
    expect(await db(env, "SELECT item_id FROM deep_read_queue")).toEqual([{ item_id: queued }]);

    // Restored, both are under worth again.
    expect((await call(env, "DELETE", `/v1/items/${marked}/signal`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "DELETE", `/v1/deep-read-queue/${queued}`, { token: ann.token })).status).toBe(204);
    d = await digest(env, ann.token);
    expect(ids(d.worth)).toEqual([plain, twice, marked, queued]);
    expect(d.rest).toEqual([]);
    expect(d.counts).toEqual({ saved: 4, worth: 4 });
    for (const w of d.worth) expect(w.available, w.item_id).toBe(true);
  });
});
