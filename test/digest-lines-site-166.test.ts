// core#166: a line of a digest, in `worth[]` and in `rest[]`, says where its item came from: `site`, the same value the
// item itself gives in `Item.site` (the name the page gave for its site, else the host; never the raw address). A line
// whose item has no source carries null, and so does a line whose item is gone.
// Every item, every page and every sentence here is made up.
import { describe, expect, it } from "vitest";
import { advance } from "../src/clock";
import { analysis, call, claim, coreTriage, db, HOUR_MS, idem, makeEnv, refresh, saveText, submit, withHelper, type Outbound } from "./helpers";

const DIGEST_DAY = "2026-11-24";
const digest = async (env: any, token: string) => (await call(env, "GET", `/v1/digests/${DIGEST_DAY}`, { token })).json;
const item = async (env: any, token: string, id: string) => (await call(env, "GET", `/v1/items/${id}`, { token })).json;
const byId = (list: any[]) => Object.fromEntries(list.map((x) => [x.item_id, x]));

const page = (title: string, words: string, head = "") =>
  new Response(`<html><head><title>${title}</title>${head}</head><body><article><h1>${title}</h1><p>${words}</p></article></body></html>`, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });

// A page that names its site, and one that does not: the first item's site is that name, the second's is the host.
const NAMED = "https://blog.example.org/tea/water?from=feed";
const HOSTED = "https://www.example.net/notes/oolong";
const WORDS = "Water at eighty degrees works best for green tea, and two minutes of steeping is enough for most leaves.";
const outbound: Outbound = async (url) => {
  if (url === NAMED) return page("Cooler water", WORDS, '<meta property="og:site_name" content="The Tea Blog">');
  if (url === HOSTED) return page("Oolong", WORDS);
  return new Response("not found", { status: 404 });
};

async function saveLink(env: any, token: string, url: string): Promise<string> {
  const r = await call(env, "POST", "/v1/items", { token, body: { kind: "link", url }, idem: idem() });
  if (r.status !== 201) throw new Error("save failed " + r.text);
  return r.json.item_id;
}

/**
 * Ann's day and the digest about it. Five items; the digest gives a line to the first two:
 *  - `named`: a link whose page names its site; worth a deep dive, with a line;
 *  - `plain`: a text, so no source; worth a deep dive, with a line;
 *  - `hosted`: a link whose page names no site; good to know, no line;
 *  - `note`: a text, so no source; skippable, no line;
 *  - `unread`: a link whose page could not be had; its analysis has no verdict; no line.
 */
async function withDay(env: any) {
  const { ann, helper } = await withHelper(env);
  const named = await saveLink(env, ann.token, NAMED);
  const plain = await saveText(env, ann.token, "Green tea likes cooler water.", "A thought of my own");
  const hosted = await saveLink(env, ann.token, HOSTED);
  const note = await saveText(env, ann.token, "A teapot was on sale last week.", "Teapot");
  const unread = await saveLink(env, ann.token, "https://shop.example.com/gone");
  await coreTriage(env);
  const c = await claim(env, helper.access, "analysis");
  const handed = await submit(env, helper.access, c.claim_id, [
    analysis(named),
    analysis(plain),
    analysis(hosted, { verdict: "good_to_know" }),
    analysis(note, { verdict: "skippable" }),
    { kind: "analysis", item_id: unread, unavailable: true },
  ]);
  if (handed.status !== 200 || handed.json.outcomes.some((o: any) => !o.accepted)) throw new Error("analysis failed " + handed.text);
  advance(9 * HOUR_MS); // 21:10
  await refresh(env, helper);
  const d = await claim(env, helper.access, "digest");
  const written = await submit(env, helper.access, d.claim_id, [
    { kind: "digest", day: DIGEST_DAY, summary: "A day about tea.", question: "Why tea?", worth: [{ item_id: named, line: "The one about water." }, { item_id: plain, line: "Your own thought." }] },
  ]);
  if (written.status !== 200) throw new Error("digest failed " + written.text);
  return { ann, named, plain, hosted, note, unread };
}

const mark = async (env: any, token: string, id: string) => expect((await call(env, "PUT", `/v1/items/${id}/signal`, { token, body: { signal: "seen" } })).status).toBe(204);
const unmark = async (env: any, token: string, id: string) => expect((await call(env, "DELETE", `/v1/items/${id}/signal`, { token })).status).toBe(204);
const remove = async (env: any, token: string, id: string) => expect((await call(env, "DELETE", `/v1/items/${id}`, { token })).status).toBe(204);

describe("core#166: a line of a digest says the site of its item", () => {
  it("a line whose item has a source carries its site, a line whose item has none carries null, in `worth[]` and in `rest[]` alike", async () => {
    const env = makeEnv({ OUTBOUND: outbound });
    const { ann, named, plain, hosted, note, unread } = await withDay(env);
    const d = await digest(env, ann.token);
    expect(d.counts).toEqual({ saved: 5, worth: 2 });

    // Every field of the two kinds of line, in their order: `site` is new, the rest is as it was.
    const worth = byId(d.worth);
    expect(Object.keys(worth).sort()).toEqual([named, plain].sort());
    expect(worth[named]).toEqual({ item_id: named, title: "Cooler water", site: "The Tea Blog", line: "The one about water.", verdict: "worth_deep_dive", available: true, in_queue: false });
    expect(worth[plain]).toEqual({ item_id: plain, title: "A thought of my own", site: null, line: "Your own thought.", verdict: "worth_deep_dive", available: true, in_queue: false });
    expect(Object.keys(worth[named])).toEqual(["item_id", "title", "site", "line", "verdict", "available", "in_queue"]);

    const rest = byId(d.rest);
    expect(Object.keys(rest).sort()).toEqual([hosted, note, unread].sort());
    // The page named no site: the host, without "www.".
    expect(rest[hosted]).toEqual({ item_id: hosted, title: "Oolong", site: "example.net", signal: null, verdict: "good_to_know", in_queue: false, available: true, can_restore: false });
    expect(rest[note]).toEqual({ item_id: note, title: "Teapot", site: null, signal: null, verdict: "skippable", in_queue: false, available: true, can_restore: false });
    // A page that could not be had still has a host to go by.
    expect(rest[unread]).toMatchObject({ item_id: unread, site: "shop.example.com", available: true });
    expect(rest[unread]).not.toHaveProperty("verdict");
    expect(Object.keys(rest[hosted])).toEqual(["item_id", "title", "site", "signal", "verdict", "in_queue", "available", "can_restore"]);

    // Null is said, not left out: a line without a source has the key.
    for (const line of [worth[plain], rest[note]]) expect(line).toHaveProperty("site", null);
    // The same value the item itself gives, line by line, and never an address.
    for (const line of [...d.worth, ...d.rest]) {
      expect(line.site, line.title).toBe((await item(env, ann.token, line.item_id)).site);
      if (line.site !== null) expect(line.site).not.toMatch(/[/:?]/);
    }
    // The same answer by "latest".
    expect((await call(env, "GET", "/v1/digests/latest", { token: ann.token })).json).toEqual(d);
  });

  it("a worth line the user dealt with takes its site along to the rest, and back", async () => {
    const env = makeEnv({ OUTBOUND: outbound });
    const { ann, named, plain } = await withDay(env);
    await mark(env, ann.token, named);
    await mark(env, ann.token, plain);
    let d = await digest(env, ann.token);
    expect(d.worth).toEqual([]);
    expect(byId(d.rest)[named]).toEqual({ item_id: named, title: "Cooler water", site: "The Tea Blog", signal: "seen", verdict: "worth_deep_dive", in_queue: false, available: true, can_restore: true });
    expect(byId(d.rest)[plain]).toEqual({ item_id: plain, title: "A thought of my own", site: null, signal: "seen", verdict: "worth_deep_dive", in_queue: false, available: true, can_restore: true });

    await unmark(env, ann.token, named);
    d = await digest(env, ann.token);
    expect(d.worth).toEqual([{ item_id: named, title: "Cooler water", site: "The Tea Blog", line: "The one about water.", verdict: "worth_deep_dive", available: true, in_queue: false }]);
    expect(byId(d.rest)[named]).toBeUndefined();
  });

  it("the site is the item's own, as it is now: when the item's changes, the line's does", async () => {
    const env = makeEnv({ OUTBOUND: outbound });
    const { ann, named, hosted } = await withDay(env);
    // What a later reading of the page would do: the item's site is written anew.
    await db(env, "UPDATE items SET site = ? WHERE id = ?", "Tea Weekly", named);
    await db(env, "UPDATE items SET site = ? WHERE id = ?", "Example Notes", hosted);
    const d = await digest(env, ann.token);
    expect(byId(d.worth)[named].site).toBe("Tea Weekly");
    expect(byId(d.rest)[hosted].site).toBe("Example Notes");
    expect((await item(env, ann.token, named)).site).toBe("Tea Weekly");
    expect((await item(env, ann.token, hosted)).site).toBe("Example Notes");
  });

  describe.each([
    ['DELETE_COPIES_ON_USER_DELETE = "true" (the default): the row is removed', "true"],
    ['DELETE_COPIES_ON_USER_DELETE = "false": the row is archived', "false"],
  ] as const)("%s", (_name, copies) => {
    it("a line whose item was deleted carries null, whether it was a worth line or not: both are in `rest[]` (core#148); the lines whose items are still there say theirs", async () => {
      const env = makeEnv({ OUTBOUND: outbound, DELETE_COPIES_ON_USER_DELETE: copies });
      const { ann, named, plain, hosted, note, unread } = await withDay(env);
      // One worth line whose item goes, one line of the rest whose item goes.
      await remove(env, ann.token, named);
      await remove(env, ann.token, hosted);
      const d = await digest(env, ann.token);
      // Since core#148 the worth line whose item is gone is in the rest and is not counted (before: under worth, `available: false`, counted).
      expect(d.counts).toEqual({ saved: 5, worth: 1 });
      const worth = byId(d.worth);
      const rest = byId(d.rest);
      // Gone: the line stays, says it cannot be opened, and names no site any more (the key is there, with null).
      expect(worth[named]).toBeUndefined();
      expect(rest[named]).toEqual({ item_id: named, title: "Cooler water", site: null, signal: null, verdict: "worth_deep_dive", in_queue: false, available: false, can_restore: false });
      expect(rest[hosted]).toEqual({ item_id: hosted, title: "Oolong", site: null, signal: null, verdict: "good_to_know", in_queue: false, available: false, can_restore: false });
      // Still there: untouched.
      expect(worth[plain]).toEqual({ item_id: plain, title: "A thought of my own", site: null, line: "Your own thought.", verdict: "worth_deep_dive", available: true, in_queue: false });
      expect(rest[note]).toEqual({ item_id: note, title: "Teapot", site: null, signal: null, verdict: "skippable", in_queue: false, available: true, can_restore: false });
      expect(rest[unread]).toMatchObject({ item_id: unread, site: "shop.example.com", available: true });
    });

    it("a worth line the user had dealt with, whose item was then deleted, is in the rest with null", async () => {
      const env = makeEnv({ OUTBOUND: outbound, DELETE_COPIES_ON_USER_DELETE: copies });
      const { ann, named } = await withDay(env);
      await mark(env, ann.token, named);
      expect(byId((await digest(env, ann.token)).rest)[named].site).toBe("The Tea Blog");
      await remove(env, ann.token, named);
      const d = await digest(env, ann.token);
      expect(byId(d.worth)[named]).toBeUndefined();
      expect(byId(d.rest)[named]).toEqual({ item_id: named, title: "Cooler water", site: null, signal: "seen", verdict: "worth_deep_dive", in_queue: false, available: false, can_restore: false });
    });
  });
});
