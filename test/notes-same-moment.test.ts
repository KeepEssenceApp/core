// core#45: notes created at the same moment come in one order on every read of the list, so the pages of a
// quick find hold each note once, also when one page is read from the index and the next falls back to LIKE.
// QA's case (core#48, comment 7377417994) and the same without `item_id`. Synthetic account and text only.
import { describe, expect, it } from "vitest";
import { advance } from "../src/clock";
import { call, idem, makeEnv, saveText, signIn } from "./helpers";

/** Which read each page of a quick find gets: the index, the LIKE fallback, or one and then the other. */
type Reads = "index" | "like" | "index then like" | "like then index";

/**
 * The same core and the same data, with the quick-find index unreadable for the pages `down` names: that
 * read throws, as it does when the index is missing, and the lookup falls back to LIKE. Nothing is dropped.
 */
function withIndexDown(env: any, down: () => boolean) {
  const seen = { fromIndex: 0, refused: 0 };
  const DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare")
        return (sql: string) => {
          if (sql.includes("notes_fts MATCH")) {
            if (down()) {
              seen.refused++;
              throw new Error("fixture: the quick-find index cannot be read");
            }
            seen.fromIndex++;
          }
          return target.prepare(sql);
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { env: { ...env, DB }, seen };
}

/** Follows `next_cursor` one note a page until there is none, and says what each page held. */
async function pages(env: any, token: string, params: Record<string, string>, reads: Reads) {
  let page = 0;
  const likeNow = () => reads === "like" || (reads === "index then like" && page > 0) || (reads === "like then index" && page === 0);
  const fixture = withIndexDown(env, likeNow);
  const ids: string[] = [];
  let cursor: string | null = null;
  for (; page < 20; page++) {
    const query = new URLSearchParams({ ...params, limit: "1", ...(cursor ? { cursor } : {}) });
    const r = await call(fixture.env, "GET", "/v1/notes?" + query, { token });
    if (r.status !== 200) throw new Error("list failed " + r.status + " " + r.text);
    expect(r.json.notes).toHaveLength(1);
    ids.push(r.json.notes[0].id);
    cursor = r.json.next_cursor;
    if (!cursor) break;
  }
  return { ids, last: cursor, ...fixture.seen };
}

async function paste(env: any, token: string, title: string, itemId?: string): Promise<{ id: string; at: string }> {
  const r = await call(env, "POST", "/v1/notes", { token, body: { title, body: "The kettle, again.", ...(itemId ? { item_id: itemId } : {}) }, idem: idem() });
  if (r.status !== 201) throw new Error("note failed " + r.text);
  return { id: r.json.id, at: r.json.created_at };
}

/** One older note, then three saved while the clock stands still. What every read must give: the three by id, then the older one. */
async function sameMoment(env: any, token: string, itemId?: string) {
  const older = await paste(env, token, "Older", itemId);
  advance(1000);
  const tied = [await paste(env, token, "A", itemId), await paste(env, token, "B", itemId), await paste(env, token, "C", itemId)];
  // The case is only a case when the three really share their moment.
  expect(new Set(tied.map((n) => n.at)).size).toBe(1);
  expect(tied[0]!.at).not.toBe(older.at);
  return [...tied.map((n) => n.id).sort(), older.id];
}

async function everyRead(env: any, token: string, params: Record<string, string>, expected: string[]) {
  const index = await pages(env, token, params, "index");
  expect(index).toMatchObject({ ids: expected, last: null, fromIndex: expected.length, refused: 0 });
  const like = await pages(env, token, params, "like");
  expect(like).toMatchObject({ ids: expected, last: null, fromIndex: 0, refused: expected.length });
  // QA's case: the first page from the index, the rest from LIKE. And the other way round.
  const switched = await pages(env, token, params, "index then like");
  expect(switched).toMatchObject({ ids: expected, last: null, fromIndex: 1, refused: expected.length - 1 });
  const back = await pages(env, token, params, "like then index");
  expect(back).toMatchObject({ ids: expected, last: null, fromIndex: expected.length - 1, refused: 1 });
  // The list without `q` is the order the two quick-find reads now share.
  const { q: _q, ...plain } = params;
  expect((await pages(env, token, plain, "index")).ids).toEqual(expected);
}

describe("K15 notes created at the same moment (core#45)", () => {
  it("K15 notes: with item_id and q, each same-moment note is on one page only, whichever read a page gets", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const item = await saveText(env, ann.token, "Synthetic source", "Source");
    const other = await saveText(env, ann.token, "Another synthetic source", "Other source");
    const expected = await sameMoment(env, ann.token, item);
    // Notes of another item saved at the same moment, with the same words, stay out of it.
    await paste(env, ann.token, "Other item", other);
    await everyRead(env, ann.token, { item_id: item, q: "kettle" }, expected);
  });

  it("K15 notes: with q alone, each same-moment note is on one page only, whichever read a page gets", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const expected = await sameMoment(env, ann.token);
    await everyRead(env, ann.token, { q: "kettle" }, expected);
  });
});
