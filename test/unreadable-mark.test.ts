// A row of the deep-read queue and a line of the daily digest say `unreadable` when the item could not
// be read: nothing of it was fetched (`items.content_unavailable`), or its analysis says so
// (`analyses.unavailable`). The title cannot say it: an untitled item is named by its kind either way.
// Synthetic accounts and text only.
import { describe, expect, it } from "vitest";
import { advance } from "../src/clock";
import { CONTRACT } from "../src/generated/contract";
import { call, claim, coreTriage, db, HOUR_MS, makeEnv, refresh, saveText, submit, withHelper, type Connected, type Session } from "./helpers";

const UNTITLED = CONTRACT.sharedRules.notifications.one_untitled_text.en;
const DAY = "2026-11-24";
const entries = async (env: any, token: string) => (await call(env, "GET", "/v1/deep-read-queue", { token })).json.entries as any[];
const one = async (env: any, token: string, id: string) => (await call(env, "GET", `/v1/deep-read-queue/${id}`, { token })).json;
const add = (env: any, token: string, id: string) => call(env, "PUT", `/v1/deep-read-queue/${id}`, { token });
const digest = async (env: any, token: string) => (await call(env, "GET", `/v1/digests/${DAY}`, { token })).json;
const byId = (list: any[]) => Object.fromEntries(list.map((x) => [x.item_id, x]));

/**
 * Five texts. `read`: read. `failed` and `failedBare`: the content is there and the analysis says it could not
 * be read (the built-in assistant hands in the same after three tries). `gone` and `goneBare`: nothing of the
 * item was fetched, set on the row as a failed fetch leaves it. The two `Bare` ones have no title.
 */
async function five(env: any, ann: Session) {
  const read = await saveText(env, ann.token, "A synthetic text about tea.", "Tea and water");
  const failed = await saveText(env, ann.token, "A text nobody could make sense of.", "Bread");
  const failedBare = await saveText(env, ann.token, "Another text nobody could make sense of.");
  const gone = await saveText(env, ann.token, "placeholder", "Salt");
  const goneBare = await saveText(env, ann.token, "placeholder two");
  await db(env, "UPDATE items SET title = '' WHERE id IN (?, ?)", failedBare, goneBare);
  await db(env, "UPDATE items SET content_unavailable = 1 WHERE id IN (?, ?)", gone, goneBare);
  return { read, failed, failedBare, gone, goneBare };
}

/** The helper analyses all five: the first is read, the other four are handed back as not read. */
async function analyse(env: any, helper: Connected, ids: Awaited<ReturnType<typeof five>>) {
  await coreTriage(env);
  const c = await claim(env, helper.access, "analysis");
  const results = c.work.map((w: any) =>
    w.ref === ids.read
      ? { kind: "analysis", item_id: w.ref, summary: "A short note on brewing tea.", key_fact: "Text, 6 words", points: ["Cooler water for green tea."], verdict: "worth_deep_dive" }
      : { kind: "analysis", item_id: w.ref, unavailable: true, summary: "" },
  );
  const r = await submit(env, helper.access, c.claim_id, results);
  expect(r.json.outcomes.every((o: any) => o.accepted), r.text).toBe(true);
}

describe("`unreadable` on a row of the deep-read queue", () => {
  it("is true for an item nothing was fetched of and for one whose analysis says it could not be read, titled or not; false for one that was read or is not analysed yet; the single read gives the same", async () => {
    const env = makeEnv();
    const { ann, helper } = await withHelper(env);
    const ids = await five(env, ann);
    for (const id of Object.values(ids)) expect((await add(env, ann.token, id)).status).toBe(200);
    // Before any analysis: only the item's own flag can say it.
    let rows = byId(await entries(env, ann.token));
    expect(Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, rows[id].unreadable]))).toEqual({ read: false, failed: false, failedBare: false, gone: true, goneBare: true });
    // What PUT answers is the same row.
    expect((await add(env, ann.token, ids.gone)).json).toEqual(rows[ids.gone]);

    await analyse(env, helper, ids);
    expect(await db(env, "SELECT COUNT(*) AS n FROM deep_read_queue")).toEqual([{ n: 5 }]);
    rows = byId(await entries(env, ann.token));
    expect(Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, rows[id].unreadable]))).toEqual({ read: false, failed: true, failedBare: true, gone: true, goneBare: true });
    // The title does not tell the two untitled ones from an untitled item that was read.
    expect(rows[ids.failed].title).toBe("Bread");
    expect(rows[ids.gone].title).toBe("Salt");
    expect(rows[ids.failedBare].title).toBe(UNTITLED);
    expect(rows[ids.goneBare].title).toBe(UNTITLED);
    for (const id of Object.values(ids)) expect(await one(env, ann.token, id)).toEqual(rows[id]);

    // Each of the two alone is enough, and it is read as it is now.
    await db(env, "UPDATE analyses SET unavailable = 0 WHERE item_id = ?", ids.goneBare);
    expect((await one(env, ann.token, ids.goneBare)).unreadable).toBe(true);
    await db(env, "UPDATE items SET content_unavailable = 0 WHERE id = ?", ids.goneBare);
    expect((await one(env, ann.token, ids.goneBare)).unreadable).toBe(false);
    await db(env, "UPDATE analyses SET unavailable = 0 WHERE item_id = ?", ids.failed);
    expect((await one(env, ann.token, ids.failed)).unreadable).toBe(false);
  });
});

describe("`unreadable` on a line of the daily digest", () => {
  /** The day's digest over the five; `worth` names which of them get a line. */
  async function withDigest(worth: (ids: Awaited<ReturnType<typeof five>>) => string[], extra: Record<string, unknown> = {}) {
    const env = makeEnv(extra);
    const { ann, helper } = await withHelper(env);
    const ids = await five(env, ann);
    await analyse(env, helper, ids);
    advance(9 * HOUR_MS);
    await refresh(env, helper);
    const c = await claim(env, helper.access, "digest");
    const r = await submit(env, helper.access, c.claim_id, [{ kind: "digest", day: DAY, summary: "A day about tea.", question: "Why tea?", worth: worth(ids).map((id) => ({ item_id: id, line: `Line for ${id}` })) }]);
    expect(r.status, r.text).toBe(200);
    return { env, ann, ids };
  }
  const marks = (ids: Record<string, string>, list: any[]) => {
    const rows = byId(list);
    return Object.fromEntries(Object.entries(ids).filter(([, id]) => rows[id]).map(([k, id]) => [k, rows[id].unreadable]));
  };

  it("in `rest`: true for the four that could not be read, titled or not, false for the one that was read", async () => {
    const { env, ann, ids } = await withDigest(() => []);
    const d = await digest(env, ann.token);
    expect(d.worth).toEqual([]);
    expect(marks(ids, d.rest)).toEqual({ read: false, failed: true, failedBare: true, gone: true, goneBare: true });
    const rows = byId(d.rest);
    expect([rows[ids.failed].title, rows[ids.gone].title]).toEqual(["Bread", "Salt"]);
    expect([rows[ids.failedBare].title, rows[ids.goneBare].title]).toEqual([UNTITLED, UNTITLED]);
  });

  it("in `worth`: the same, and each of the two flags alone is enough", async () => {
    const { env, ann, ids } = await withDigest((all) => Object.values(all));
    let d = await digest(env, ann.token);
    expect(d.rest).toEqual([]);
    expect(marks(ids, d.worth)).toEqual({ read: false, failed: true, failedBare: true, gone: true, goneBare: true });
    expect(byId(d.worth)[ids.failedBare].title).toBe(UNTITLED);
    // The item's flag without the analysis's, and neither.
    await db(env, "UPDATE analyses SET unavailable = 0 WHERE item_id IN (?, ?)", ids.gone, ids.failed);
    d = await digest(env, ann.token);
    expect(marks(ids, d.worth)).toEqual({ read: false, failed: false, failedBare: true, gone: true, goneBare: true });
    // Queued, the line moves to the rest and still says it.
    expect((await add(env, ann.token, ids.goneBare)).status).toBe(200);
    d = await digest(env, ann.token);
    expect(byId(d.rest)[ids.goneBare]).toMatchObject({ in_queue: true, unreadable: true });
    expect(byId(d.worth)[ids.goneBare]).toBeUndefined();
  });

  for (const copies of ["true", "false"] as const) {
    it(`a line whose item is gone carries no \`unreadable\` (DELETE_COPIES_ON_USER_DELETE = "${copies}": the row is ${copies === "true" ? "removed" : "archived"})`, async () => {
      const { env, ann, ids } = await withDigest((all) => [all.failed, all.read], { DELETE_COPIES_ON_USER_DELETE: copies } as any);
      for (const id of [ids.failed, ids.gone]) expect((await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
      expect(await db(env, "SELECT COUNT(*) AS n FROM items WHERE id IN (?, ?)", ids.failed, ids.gone)).toEqual([{ n: copies === "true" ? 0 : 2 }]);
      const d = await digest(env, ann.token);
      const worth = byId(d.worth);
      const rest = byId(d.rest);
      expect(worth[ids.failed]).toMatchObject({ available: false });
      expect("unreadable" in worth[ids.failed]).toBe(false);
      expect(rest[ids.gone]).toMatchObject({ available: false });
      expect("unreadable" in rest[ids.gone]).toBe(false);
      // The ones still there say it as before.
      expect(worth[ids.read].unreadable).toBe(false);
      expect(rest[ids.goneBare].unreadable).toBe(true);
    });
  }
});
