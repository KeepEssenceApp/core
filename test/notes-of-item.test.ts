// core#45: GET /v1/notes?item_id= gives the notes that came out of one item, and each summary says its item.
// Synthetic accounts and text only.
import { describe, expect, it } from "vitest";
import { advance } from "../src/clock";
import { call, connectAssistant, idem, makeEnv, saveText, signIn } from "./helpers";

/** A note pasted back by the user, one second after the one before it, so "newest first" has one answer. */
async function paste(env: any, token: string, title: string, body: string, itemId?: string): Promise<string> {
  advance(1000);
  const r = await call(env, "POST", "/v1/notes", { token, body: { title, body, ...(itemId ? { item_id: itemId } : {}) }, idem: idem() });
  if (r.status !== 201) throw new Error("note failed " + r.text);
  return r.json.id;
}

async function list(env: any, token: string, params: Record<string, string> = {}) {
  const query = new URLSearchParams(params).toString();
  const r = await call(env, "GET", "/v1/notes" + (query ? "?" + query : ""), { token });
  if (r.status !== 200) throw new Error("list failed " + r.status + " " + r.text);
  return { titles: r.json.notes.map((n: any) => n.title) as string[], notes: r.json.notes as any[], cursor: r.json.next_cursor as string | null };
}

/** Ann with three items: A has two notes, B one, C none; and one note that came out of no item. */
async function fixture(env: any) {
  const ann = await signIn(env);
  const a = await saveText(env, ann.token, "Synthetic source A", "Source A");
  const b = await saveText(env, ann.token, "Synthetic source B", "Source B");
  const c = await saveText(env, ann.token, "Synthetic source C", "Source C");
  const a1 = await paste(env, ann.token, "A first", "Green tea wants cooler water in the kettle.", a);
  const a2 = await paste(env, ann.token, "A second", "Bread wants time; the kettle can wait.", a);
  const b1 = await paste(env, ann.token, "B only", "Black tea takes the kettle at a full boil.", b);
  const free = await paste(env, ann.token, "No item", "A thought about tea that came out of nothing saved.");
  return { ann, a, b, c, a1, a2, b1, free };
}

describe("K15 notes of one item (core#45)", () => {
  it("K15 notes: with item_id the list holds only the notes that came out of that item, newest first: none, one, two", async () => {
    const env = makeEnv();
    const { ann, a, b, c, a1, a2, b1, free } = await fixture(env);
    // Without the filter nothing changes: every note, newest first.
    expect((await list(env, ann.token)).titles).toEqual(["No item", "B only", "A second", "A first"]);
    const none = await list(env, ann.token, { item_id: c });
    expect(none).toMatchObject({ titles: [], cursor: null });
    expect((await list(env, ann.token, { item_id: b })).notes.map((n) => n.id)).toEqual([b1]);
    const two = await list(env, ann.token, { item_id: a });
    expect(two.notes.map((n) => n.id)).toEqual([a2, a1]);
    expect(two.cursor).toBeNull();
    // Each summary says the item it came out of; null when it came out of none. Beside it only `question`, which is
    // null for a note that was not kept from a conversation about an item (project#8).
    expect(two.notes.map((n) => n.item_id)).toEqual([a, a]);
    const all = await list(env, ann.token);
    expect(Object.fromEntries(all.notes.map((n) => [n.id, n.item_id]))).toEqual({ [free]: null, [b1]: b, [a2]: a, [a1]: a });
    expect(Object.keys(all.notes[0]).sort()).toEqual(["created_at", "excerpt", "id", "item_id", "question", "title"]);
    // The same link the note itself has always carried.
    expect((await call(env, "GET", `/v1/notes/${a2}`, { token: ann.token })).json.origin.item_id).toBe(a);
  });

  it("K15 notes: another user's item, and an id that names nothing, give an empty list and not 404", async () => {
    const env = makeEnv();
    const { ann, a } = await fixture(env);
    const bob = await signIn(env, "bob@example.com");
    const theirs = await saveText(env, bob.token, "Synthetic source of another account", "Bob's source");
    const note = await paste(env, bob.token, "Bob's note", "Tea, as the other account sees it.", theirs);
    for (const [who, id] of [[ann, theirs], [ann, "itm_no_such_item"], [ann, "'; DROP TABLE notes; --"], [bob, a]] as const) {
      const r = await call(env, "GET", "/v1/notes?" + new URLSearchParams({ item_id: id }), { token: who.token });
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ notes: [], next_cursor: null });
    }
    // Nor with words that would match the other account's note.
    expect((await list(env, ann.token, { item_id: theirs, q: "other account" })).titles).toEqual([]);
    // Each account still reads its own.
    expect((await list(env, bob.token, { item_id: theirs })).notes.map((n) => n.id)).toEqual([note]);
    expect((await list(env, ann.token, { item_id: a })).titles).toEqual(["A second", "A first"]);
    // An empty value is not "no filter": it is refused, so a client that lost the id is not given every note.
    const empty = await call(env, "GET", "/v1/notes?item_id=", { token: ann.token });
    expect(empty.status).toBe(400);
    expect(empty.json.error.code).toBe("bad_request");
  });

  it("K15 notes: with q as well, a note must come out of the item and hold the words, by the index and by plain matching", async () => {
    const env = makeEnv();
    const { ann, a, b, c } = await fixture(env);
    const find = async (itemId: string, q: string) => (await list(env, ann.token, { item_id: itemId, q })).titles;
    // Three characters and more go by the index; two go by plain matching. Both keep to the item.
    expect(await find(a, "kettle")).toEqual(["A second", "A first"]); // B's note holds it too
    expect(await find(a, "ke")).toEqual(["A second", "A first"]);
    expect(await find(a, "cooler water")).toEqual(["A first"]);
    expect(await find(a, "te")).toEqual(["A first"]); // "tea" is in A first, B only and the free note
    expect(await find(a, "boil")).toEqual([]); // only B's note holds it
    expect(await find(b, "boil")).toEqual(["B only"]);
    expect(await find(c, "kettle")).toEqual([]);
    expect(await find(a, "A second")).toEqual(["A second"]); // titles count as before
    // Words alone are as before: every note that holds them.
    expect((await list(env, ann.token, { q: "kettle" })).titles).toEqual(["B only", "A second", "A first"]);
    // Blank words are no words: the item's notes.
    expect(await find(a, "   ")).toEqual(["A second", "A first"]);
    // Without the index the plain matching keeps to the item too.
    await env.DB.exec("DROP TABLE notes_fts");
    expect(await find(a, "kettle")).toEqual(["A second", "A first"]);
    expect(await find(a, "boil")).toEqual([]);
  });

  it("K15 notes: the notes of one item are paged like the whole list", async () => {
    const env = makeEnv();
    const { ann, a, b } = await fixture(env);
    await paste(env, ann.token, "B second", "More about the kettle, from B.", b);
    await paste(env, ann.token, "A third", "The kettle again, from A.", a);
    const pages: string[][] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof list>> = await list(env, ann.token, { item_id: a, limit: "1", ...(cursor ? { cursor } : {}) });
      pages.push(page.titles);
      cursor = page.cursor;
    } while (cursor && pages.length < 10);
    expect(pages).toEqual([["A third"], ["A second"], ["A first"]]);
    const first = await list(env, ann.token, { item_id: a, limit: "2" });
    expect(first.titles).toEqual(["A third", "A second"]);
    const second = await list(env, ann.token, { item_id: a, limit: "2", cursor: first.cursor! });
    expect(second).toMatchObject({ titles: ["A first"], cursor: null });
    // With words as well.
    const found = await list(env, ann.token, { item_id: a, q: "kettle", limit: "2" });
    expect(found.titles).toEqual(["A third", "A second"]);
    expect((await list(env, ann.token, { item_id: a, q: "kettle", limit: "2", cursor: found.cursor! }))).toMatchObject({ titles: ["A first"], cursor: null });
    // An item with exactly one page has no next page.
    expect((await list(env, ann.token, { item_id: b, limit: "2" })).cursor).toBeNull();
  });

  it("K15 notes: the note an assistant hands back takes the item out of the queue, and the item still leads to it; so does an item that is gone", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const chat = await connectAssistant(env, ann, { name: "Talker", kind: "chat", scope: "deep_dive" });
    const id = await saveText(env, ann.token, "A synthetic thought to dig into.", "Tea and water");
    expect((await call(env, "PUT", `/v1/deep-read-queue/${id}`, { token: ann.token })).status).toBe(200);
    expect((await list(env, ann.token, { item_id: id })).titles).toEqual([]);
    const note = await call(env, "POST", "/v1/assistant/notes", { token: chat.access, body: { title: "What came out of it", body: "Cooler water.", item_id: id }, idem: idem() });
    expect(note.status).toBe(201);
    // The item has left the queue; the list of its notes is how a client gets from the item to the note.
    expect((await call(env, "GET", "/v1/deep-read-queue", { token: ann.token })).json.entries).toEqual([]);
    const mine = await list(env, ann.token, { item_id: id });
    expect(mine.notes).toEqual([expect.objectContaining({ id: note.json.id, title: "What came out of it", item_id: id })]);
    // A note stands on its own: it keeps its item id after the item is deleted.
    expect((await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).status).not.toBe(200);
    expect((await list(env, ann.token, { item_id: id })).notes.map((n) => n.id)).toEqual([note.json.id]);
  });
});
