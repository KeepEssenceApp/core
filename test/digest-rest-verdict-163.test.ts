// core#163: a line of a digest's `rest[]` carries the verdict the digest wrote down for its item, as a line of
// `worth[]` already does. A line whose item got no verdict (its content could not be read) carries none.
// Every item and every sentence here is made up.
import { describe, expect, it } from "vitest";
import { advance } from "../src/clock";
import { analysis, call, claim, coreTriage, HOUR_MS, makeEnv, refresh, saveText, submit, withHelper } from "./helpers";

const DIGEST_DAY = "2026-11-24";
const digest = async (env: any, token: string) => (await call(env, "GET", `/v1/digests/${DIGEST_DAY}`, { token })).json;
const byId = (list: any[]) => Object.fromEntries(list.map((x) => [x.item_id, x]));

/**
 * Ann's day and the digest about it. Four items:
 *  - `worth`: judged worth a deep dive, and the digest gives it a line;
 *  - `known`: judged good to know, no line;
 *  - `skip`: judged skippable, no line;
 *  - `unread`: its content could not be read, so its analysis has no verdict; no line.
 */
async function withDay(env: any) {
  const { ann, helper } = await withHelper(env);
  const worth = await saveText(env, ann.token, "Green tea likes cooler water.", "Cooler water");
  const known = await saveText(env, ann.token, "Oolong sits between green and black.", "Oolong");
  const skip = await saveText(env, ann.token, "A teapot was on sale last week.", "Teapot");
  const unread = await saveText(env, ann.token, "A page that would not open.", "Would not open");
  await coreTriage(env);
  const c = await claim(env, helper.access, "analysis");
  const handed = await submit(env, helper.access, c.claim_id, [
    analysis(worth),
    analysis(known, { verdict: "good_to_know" }),
    analysis(skip, { verdict: "skippable" }),
    { kind: "analysis", item_id: unread, unavailable: true },
  ]);
  if (handed.status !== 200 || handed.json.outcomes.some((o: any) => !o.accepted)) throw new Error("analysis failed " + handed.text);
  advance(9 * HOUR_MS); // 21:10
  await refresh(env, helper);
  const d = await claim(env, helper.access, "digest");
  const written = await submit(env, helper.access, d.claim_id, [{ kind: "digest", day: DIGEST_DAY, summary: "A day about tea.", question: "Why tea?", worth: [{ item_id: worth, line: "The one about water." }] }]);
  if (written.status !== 200) throw new Error("digest failed " + written.text);
  return { ann, worth, known, skip, unread };
}

/** The worth line as it was before core#163, every field of it. `site` came with core#166: null here, every item of this file is a text and has no source. */
const worthLine = (id: string) => ({ item_id: id, title: "Cooler water", site: null, line: "The one about water.", verdict: "worth_deep_dive", available: true, in_queue: false });

const mark = async (env: any, token: string, id: string) => expect((await call(env, "PUT", `/v1/items/${id}/signal`, { token, body: { signal: "seen" } })).status).toBe(204);
const unmark = async (env: any, token: string, id: string) => expect((await call(env, "DELETE", `/v1/items/${id}/signal`, { token })).status).toBe(204);
const remove = async (env: any, token: string, id: string) => expect((await call(env, "DELETE", `/v1/items/${id}`, { token })).status).toBe(204);

describe("core#163: a line of a digest's rest carries the verdict of its item", () => {
  it("a line whose item has a verdict carries it; a line whose item has none carries no `verdict` at all; the worth line is as it was", async () => {
    const env = makeEnv();
    const { ann, worth, known, skip, unread } = await withDay(env);
    const d = await digest(env, ann.token);
    expect(d.counts).toEqual({ saved: 4, worth: 1 });
    expect(d.worth).toEqual([worthLine(worth)]);
    expect(Object.keys(d.worth[0])).toEqual(["item_id", "title", "site", "line", "verdict", "available", "in_queue"]);

    const rest = byId(d.rest);
    expect(Object.keys(rest).sort()).toEqual([known, skip, unread].sort());
    // With a verdict: the line says it.
    expect(rest[known]).toEqual({ item_id: known, title: "Oolong", site: null, signal: null, verdict: "good_to_know", in_queue: false, available: true, can_restore: false });
    expect(rest[skip]).toEqual({ item_id: skip, title: "Teapot", site: null, signal: null, verdict: "skippable", in_queue: false, available: true, can_restore: false });
    // Without one: the field is not there (not null, not an empty string).
    expect(rest[unread]).toEqual({ item_id: unread, title: "Would not open", site: null, signal: null, in_queue: false, available: true, can_restore: false });
    expect(rest[unread]).not.toHaveProperty("verdict");
    // The same answer by "latest".
    expect((await call(env, "GET", "/v1/digests/latest", { token: ann.token })).json).toEqual(d);
  });

  it("a worth line the user dealt with is in the rest with its verdict; taken back, it is the worth line it was", async () => {
    const env = makeEnv();
    const { ann, worth } = await withDay(env);
    await mark(env, ann.token, worth);
    let d = await digest(env, ann.token);
    expect(d.worth).toEqual([]);
    expect(byId(d.rest)[worth]).toEqual({ item_id: worth, title: "Cooler water", site: null, signal: "seen", verdict: "worth_deep_dive", in_queue: false, available: true, can_restore: true });

    await unmark(env, ann.token, worth);
    d = await digest(env, ann.token);
    expect(d.worth).toEqual([worthLine(worth)]);
    expect(byId(d.rest)[worth]).toBeUndefined();
  });

  describe.each([
    ['DELETE_COPIES_ON_USER_DELETE = "true" (the default): the row is removed', "true"],
    ['DELETE_COPIES_ON_USER_DELETE = "false": the row is archived', "false"],
  ] as const)("%s", (_name, copies) => {
    it("a line whose item was deleted keeps the verdict the digest wrote down; one that had none still has none", async () => {
      const env = makeEnv({ DELETE_COPIES_ON_USER_DELETE: copies });
      const { ann, worth, known, skip, unread } = await withDay(env);
      // The worth line is dealt with first, so that it is a line of the rest when its item goes.
      await mark(env, ann.token, worth);
      for (const id of [worth, known, unread]) await remove(env, ann.token, id);
      const d = await digest(env, ann.token);
      expect(d.counts).toEqual({ saved: 4, worth: 0 });
      expect(d.worth).toEqual([]);
      const rest = byId(d.rest);
      expect(rest[worth]).toEqual({ item_id: worth, title: "Cooler water", site: null, signal: "seen", verdict: "worth_deep_dive", in_queue: false, available: false, can_restore: false });
      expect(rest[known]).toEqual({ item_id: known, title: "Oolong", site: null, signal: null, verdict: "good_to_know", in_queue: false, available: false, can_restore: false });
      expect(rest[unread]).toEqual({ item_id: unread, title: "Would not open", site: null, signal: null, in_queue: false, available: false, can_restore: false });
      expect(rest[unread]).not.toHaveProperty("verdict");
      // The one that is still there is untouched.
      expect(rest[skip]).toEqual({ item_id: skip, title: "Teapot", site: null, signal: null, verdict: "skippable", in_queue: false, available: true, can_restore: false });
    });

    it("a worth line not dealt with whose item was deleted is a line of the rest too, with the verdict the digest wrote down (core#148)", async () => {
      const env = makeEnv({ DELETE_COPIES_ON_USER_DELETE: copies });
      const { ann, worth } = await withDay(env);
      await remove(env, ann.token, worth);
      const d = await digest(env, ann.token);
      // Before core#148 it stayed a worth line with `available: false` (acceptance K44 puts every line whose item is gone in the rest).
      expect(d.worth).toEqual([]);
      expect(byId(d.rest)[worth]).toEqual({ item_id: worth, title: "Cooler water", site: null, signal: null, verdict: "worth_deep_dive", in_queue: false, available: false, can_restore: false });
    });
  });
});
