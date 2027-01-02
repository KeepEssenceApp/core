import { describe, expect, it } from "vitest";
import { advance, MINUTE } from "../src/clock";
import { runMinute } from "../src/cron";
import { analysed, analysis, call, claim, coreTriage, db, HOUR_MS, idem, makeEnv, refresh, saveText, signIn, submit, withHelper } from "./helpers";

const digest = async (env: any, token: string) => (await call(env, "GET", "/v1/digests/latest", { token })).json;
const ids = (list: any[]) => list.map((x) => x.item_id);

/** Ann, her helper (it may deep dive), and the day's digest in which every item is worth a deep dive. */
async function withDigest(env: any, texts: string[]) {
  const { ann, helper } = await withHelper(env);
  const itemIds = await analysed(env, ann, helper, texts);
  advance(9 * HOUR_MS); // 21:10
  await refresh(env, helper);
  const c = await claim(env, helper.access, "digest");
  const r = await submit(env, helper.access, c.claim_id, [{ kind: "digest", day: "2026-11-24", summary: "A day about tea.", question: "Why tea?", worth: itemIds.map((id) => ({ item_id: id, line: `Line for ${id}` })) }]);
  if (r.status !== 200) throw new Error("digest failed " + r.text);
  return { ann, helper, itemIds };
}

/** The assistant hands a note back, the way a deep dive ends. Synthetic text, the test helper's own credential. */
async function handBack(env: any, helper: { access: string }, itemId?: string) {
  const r = await call(env, "POST", "/v1/assistant/notes", { token: helper.access, body: { title: "What came out of it", body: "Cooler water.", ...(itemId ? { item_id: itemId } : {}) }, idem: idem() });
  if (r.status !== 201) throw new Error("note failed " + r.text);
  return r.json;
}

/** The user pastes the result back themselves. */
async function pasteBack(env: any, token: string, itemId?: string) {
  const r = await call(env, "POST", "/v1/notes", { token, body: { title: "What I learnt", body: "Shorter steeping.", ...(itemId ? { item_id: itemId } : {}) }, idem: idem() });
  if (r.status !== 201) throw new Error("paste failed " + r.text);
  return r.json;
}

/** A line the rest holds only because a note came out of its item: no mark, not queued, nothing to take back. */
const NOTED = { signal: null, in_queue: false, available: true, can_restore: false };

describe("QA #128: an item a note came out of has been handled, so its digest line is in the rest and is not counted", () => {
  it("QA #128: a queued item whose deep dive hands back a note stays in the rest when the note takes it out of the queue", async () => {
    const env = makeEnv();
    const { ann, helper, itemIds } = await withDigest(env, ["A thought to dig into."]);
    const [a] = itemIds;
    expect((await digest(env, ann.token)).counts).toEqual({ saved: 1, worth: 1 });
    expect((await call(env, "PUT", `/v1/deep-read-queue/${a}`, { token: ann.token })).status).toBe(200);
    let d = await digest(env, ann.token);
    expect(d.counts).toEqual({ saved: 1, worth: 0 });
    expect(d.rest).toEqual([expect.objectContaining({ item_id: a, in_queue: true, can_restore: true })]);

    const note = await handBack(env, helper, a);
    expect(note.origin.item_id).toBe(a);
    // The note took the item out of the queue, as before.
    expect((await call(env, "GET", "/v1/deep-read-queue", { token: ann.token })).json.entries).toEqual([]);
    expect(await db(env, "SELECT item_id FROM deep_read_queue")).toEqual([]);
    d = await digest(env, ann.token);
    expect(d.worth).toEqual([]);
    expect(d.counts).toEqual({ saved: 1, worth: 0 });
    expect(d.rest).toEqual([expect.objectContaining({ item_id: a, ...NOTED })]);
    // The item itself carries no mark: the note is the only reason.
    expect((await call(env, "GET", `/v1/items/${a}`, { token: ann.token })).json).toMatchObject({ signal: null, in_queue: false });
  });

  it("QA #128: starting a deep dive, or the assistant fetching the context, leaves the line counted; the note handed back moves it", async () => {
    const env = makeEnv();
    const { ann, helper, itemIds } = await withDigest(env, ["A thought to dig into."]);
    const [a] = itemIds;
    const started = await call(env, "POST", "/v1/deep-dive-requests", { token: ann.token, body: { item_id: a } });
    expect(started.status).toBe(201);
    expect(await db(env, "SELECT item_id FROM deep_dive_requests")).toEqual([{ item_id: a }]);
    expect(await db(env, "SELECT item_id FROM deep_read_queue")).toEqual([]); // starting does not queue it
    let d = await digest(env, ann.token);
    expect(ids(d.worth)).toEqual([a]);
    expect(d.rest).toEqual([]);
    expect(d.counts).toEqual({ saved: 1, worth: 1 });

    // The assistant comes for the content and registers the deep dive: still only "it went", no result.
    expect((await call(env, "GET", `/v1/assistant/items/${a}/context?for=deep_dive`, { token: helper.access })).status).toBe(200);
    expect((await call(env, "POST", "/v1/assistant/deep-dive-requests", { token: helper.access, body: { item_id: a } })).json).toEqual({ item_id: a });
    d = await digest(env, ann.token);
    expect(ids(d.worth)).toEqual([a]);
    expect(d.counts).toEqual({ saved: 1, worth: 1 });

    await handBack(env, helper, a);
    d = await digest(env, ann.token);
    expect(d.worth).toEqual([]);
    expect(d.counts).toEqual({ saved: 1, worth: 0 });
    expect(d.rest).toEqual([expect.objectContaining({ item_id: a, ...NOTED })]);
  });

  it("QA #128: a note the user pastes back counts the same as one the assistant hands in", async () => {
    const env = makeEnv();
    const { ann, itemIds } = await withDigest(env, ["A thought to dig into."]);
    const [a] = itemIds;
    expect((await call(env, "POST", "/v1/deep-dive-requests", { token: ann.token, body: { item_id: a } })).status).toBe(201);
    let d = await digest(env, ann.token);
    expect(ids(d.worth)).toEqual([a]);
    expect(d.counts).toEqual({ saved: 1, worth: 1 });

    const note = await pasteBack(env, ann.token, a);
    expect(note.assistant.submitted_by_user).toBe(true);
    d = await digest(env, ann.token);
    expect(d.worth).toEqual([]);
    expect(d.counts).toEqual({ saved: 1, worth: 0 });
    expect(d.rest).toEqual([expect.objectContaining({ item_id: a, ...NOTED })]);
  });

  it("QA #128: a note about no item, a note about another item and somebody else's note do not move a line", async () => {
    const env = makeEnv();
    const { ann, helper, itemIds } = await withDigest(env, ["First thought.", "Second thought."]);
    const [a, b] = itemIds;
    const untouched = async () => {
      const d = await digest(env, ann.token);
      expect(ids(d.worth)).toEqual([a, b]);
      expect(d.rest).toEqual([]);
      expect(d.counts).toEqual({ saved: 2, worth: 2 });
    };

    // Notes that came out of no item, from the assistant and from the user.
    expect((await handBack(env, helper)).origin).toBeNull();
    expect((await pasteBack(env, ann.token)).origin).toBeNull();
    await untouched();

    // Bob's note about his own item; and Bob cannot attach a note to Ann's item at all.
    const bob = await signIn(env, "bob@example.com");
    const bobs = await saveText(env, bob.token, "Bob's own thought.");
    await pasteBack(env, bob.token, bobs);
    expect((await call(env, "POST", "/v1/notes", { token: bob.token, body: { title: "t", body: "b", item_id: a }, idem: idem() })).status).toBe(404);
    await untouched();
    // No request can store this row; it is put there to show the lookup reads only the reader's own notes.
    await db(env, "INSERT INTO notes (id, user_id, title, body, item_id, created_at) VALUES ('note_foreign', ?, 't', 'b', ?, 1)", bob.userId, a);
    expect(await db(env, "SELECT user_id FROM notes WHERE item_id = ?", a)).toEqual([{ user_id: bob.userId }]);
    await untouched();

    // A note about the second item moves the second line and only that one.
    await handBack(env, helper, b);
    const d = await digest(env, ann.token);
    expect(ids(d.worth)).toEqual([a]);
    expect(d.counts).toEqual({ saved: 2, worth: 1 });
    expect(d.rest).toEqual([expect.objectContaining({ item_id: b, ...NOTED })]);
  });

  it("QA #128: a mark or a queue place on an item that has a note cannot be taken back from the digest, since the line would stay", async () => {
    const env = makeEnv();
    const { ann, helper, itemIds } = await withDigest(env, ["First thought.", "Second thought.", "Third thought."]);
    const [a, b, c] = itemIds;
    // a: marked, then a note. b: a note, then queued again. c: marked only, as before.
    await call(env, "PUT", `/v1/items/${a}/signal`, { token: ann.token, body: { signal: "seen" } });
    await call(env, "PUT", `/v1/items/${c}/signal`, { token: ann.token, body: { signal: "not_interested" } });
    await pasteBack(env, ann.token, a);
    await handBack(env, helper, b);
    expect((await call(env, "PUT", `/v1/deep-read-queue/${b}`, { token: ann.token })).status).toBe(200);
    let d = await digest(env, ann.token);
    expect(d.worth).toEqual([]);
    expect(d.counts).toEqual({ saved: 3, worth: 0 });
    let rest = Object.fromEntries(d.rest.map((r: any) => [r.item_id, r]));
    expect(rest[a]).toMatchObject({ signal: "seen", in_queue: false, can_restore: false });
    expect(rest[b]).toMatchObject({ signal: null, in_queue: true, can_restore: false });
    expect(rest[c]).toMatchObject({ signal: "not_interested", in_queue: false, can_restore: true });

    // Taking the mark and the queue place back elsewhere: the two lines with a note stay, the one without returns.
    expect((await call(env, "DELETE", `/v1/items/${a}/signal`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "DELETE", `/v1/deep-read-queue/${b}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "DELETE", `/v1/items/${c}/signal`, { token: ann.token })).status).toBe(204);
    d = await digest(env, ann.token);
    expect(ids(d.worth)).toEqual([c]);
    expect(d.counts).toEqual({ saved: 3, worth: 1 });
    rest = Object.fromEntries(d.rest.map((r: any) => [r.item_id, r]));
    expect(rest[a]).toMatchObject(NOTED);
    expect(rest[b]).toMatchObject(NOTED);
  });

  it("QA #128: the note stands after its item is deleted, so the line stays in the rest and does not come back to be counted; a deleted item without a note is in the rest too (core#148)", async () => {
    const env = makeEnv();
    const { ann, helper, itemIds } = await withDigest(env, ["First thought.", "Second thought."]);
    const [a, b] = itemIds;
    await handBack(env, helper, a);
    expect((await call(env, "DELETE", `/v1/items/${a}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "DELETE", `/v1/items/${b}`, { token: ann.token })).status).toBe(204);
    const d = await digest(env, ann.token);
    // b had no note. Since core#148 the line of an item that is gone is in the rest whatever was done with it
    // (acceptance K44): before, it kept its place under worth, could not be opened, and was counted.
    expect(d.worth).toEqual([]);
    expect(d.rest).toEqual([
      expect.objectContaining({ item_id: a, signal: null, in_queue: false, available: false, can_restore: false }),
      expect.objectContaining({ item_id: b, signal: null, in_queue: false, available: false, can_restore: false }),
    ]);
    expect(d.counts).toEqual({ saved: 2, worth: 0 });
  });

  it("QA #128: in a digest of more than 80 items a note about a later item is found too", async () => {
    const env = makeEnv();
    const { ann, helper } = await withHelper(env);
    const all: string[] = [];
    for (let i = 0; i < 85; i++) all.push(await saveText(env, ann.token, `Thought number ${i} about tea.`));
    // The core sorts 40 waiting items a minute, and an assistant takes at most 10 at a time.
    await coreTriage(env);
    for (let run = 0; run < 2; run++) {
      advance(MINUTE);
      await runMinute({ ...env, LLM_API_KEY: undefined });
    }
    for (let done = 0; done < all.length; ) {
      const c = await claim(env, helper.access, "analysis", 10);
      expect(c.work.length).toBeGreaterThan(0);
      expect((await submit(env, helper.access, c.claim_id, c.work.map((w: any) => analysis(w.ref)))).status).toBe(200);
      done += c.work.length;
    }
    advance(9 * HOUR_MS);
    await refresh(env, helper);
    const c = await claim(env, helper.access, "digest");
    const [early, middle, late] = [all[2], all[40], all[84]];
    expect((await submit(env, helper.access, c.claim_id, [{ kind: "digest", day: "2026-11-24", summary: "A day about tea.", question: "Why tea?", worth: [early, middle, late].map((id) => ({ item_id: id, line: `Line for ${id}` })) }])).status).toBe(200);
    let d = await digest(env, ann.token);
    expect(d.counts).toEqual({ saved: 85, worth: 3 });
    // The items are looked up 80 at a time: `late` is in the second lot.
    const snapshot = JSON.parse((await db(env, "SELECT entries FROM digests"))[0].entries).map((e: any) => e.item_id);
    expect(snapshot.indexOf(late)).toBeGreaterThanOrEqual(80);
    await handBack(env, helper, early);
    await pasteBack(env, ann.token, late);
    d = await digest(env, ann.token);
    expect(ids(d.worth)).toEqual([middle]);
    expect(d.counts).toEqual({ saved: 85, worth: 1 });
    expect(d.rest).toHaveLength(84);
    const rest = Object.fromEntries(d.rest.map((r: any) => [r.item_id, r]));
    expect(rest[early]).toMatchObject(NOTED);
    expect(rest[late]).toMatchObject(NOTED);
  });
});
