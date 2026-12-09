// core#129: an item says whether an assistant holds it now (`Item.working`): a claim that has not run out, for
// sorting or for analysis. The list, the single item and the search all say the same, from the same two columns
// the row already has. Today's "analysing" label reads this and nothing else (web#245).
import { describe, expect, it } from "vitest";
import { advance, MINUTE, now } from "../src/clock";
import { expireItems } from "../src/cron";
import { builtinActor } from "../src/services/accounts";
import { claimHeld, ITEM_FROM, ITEM_SELECT } from "../src/services/items";
import { claimWork } from "../src/services/work";
import { analysis, call, claim, coreTriage, db, makeEnv, saveText, signIn, submit, withHelper, type Session } from "./helpers";

/** What the three places that give an `Item` say of one item: the list, the item itself, the search. */
async function working(env: any, ann: Session, id: string, word = "tea") {
  const list = await call(env, "GET", "/v1/items?state=today&limit=100", { token: ann.token });
  const one = await call(env, "GET", `/v1/items/${id}`, { token: ann.token });
  const search = await call(env, "GET", `/v1/items/search?q=${word}`, { token: ann.token });
  expect([list.status, one.status, search.status]).toEqual([200, 200, 200]);
  const of = (items: any[]) => items.find((i) => i.id === id)?.working;
  return { list: of(list.json.items), one: one.json.working, search: of(search.json.items) };
}
const ALL = (value: boolean) => ({ list: value, one: value, search: value });

/** Two texts, sorted by the core's defaults and waiting for the helper's analysis. */
async function waiting(env: any) {
  const { ann, helper } = await withHelper(env);
  const a = await saveText(env, ann.token, "Green tea wants cooler water.");
  const b = await saveText(env, ann.token, "Black tea takes boiling water.");
  await coreTriage(env);
  return { ann, helper, a, b };
}

describe("core#129 gate 1: an item that is held says so, in the list, alone and in the search", () => {
  it("nobody has taken it: false, a boolean, everywhere, whether just saved or sorted and waiting", async () => {
    const env = makeEnv();
    const { ann } = await withHelper(env);
    const id = await saveText(env, ann.token, "Green tea wants cooler water.");
    expect(await working(env, ann, id)).toEqual(ALL(false));
    await coreTriage(env);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.stage).toBe("triaged");
    expect(await working(env, ann, id)).toEqual(ALL(false));
  });

  it("claimed for analysis: true for the items of the claim, false for the one left", async () => {
    const env = makeEnv();
    const { ann, helper, a, b } = await waiting(env);
    const c = await claim(env, helper.access, "analysis", 1);
    const held = c.work[0].ref as string;
    const free = held === a ? b : a;
    expect(await working(env, ann, held)).toEqual(ALL(true));
    expect(await working(env, ann, free)).toEqual(ALL(false));
    // `stage` says nothing of it: both are sorted and waiting.
    const list = (await call(env, "GET", "/v1/items?state=today", { token: ann.token })).json.items;
    expect(list.map((i: any) => i.stage)).toEqual(["triaged", "triaged"]);
  });

  it("claimed for sorting: true, as for analysis", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const id = await saveText(env, ann.token, "Green tea wants cooler water.");
    const sorter = (await builtinActor(env, ann.userId, "dispatch"))!;
    const c = await claimWork(env, sorter, "triage", 5);
    expect(c.work.map((w) => w.ref)).toEqual([id]);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.stage).toBe("saved");
    expect(await working(env, ann, id)).toEqual(ALL(true));
  });
});

describe("core#129 gate 2: an item nobody holds any more says false", () => {
  it("the analysis is handed in: false, and the item is analysed", async () => {
    const env = makeEnv();
    const { ann, helper, a, b } = await waiting(env);
    const c = await claim(env, helper.access, "analysis");
    expect(await working(env, ann, a)).toEqual(ALL(true));
    // One of the two is handed in: it is done, and the other is still held under the same claim.
    const r = await submit(env, helper.access, c.claim_id, [analysis(a)]);
    expect(r.status).toBe(200);
    expect((await call(env, "GET", `/v1/items/${a}`, { token: ann.token })).json.stage).toBe("analysed");
    expect(await working(env, ann, a)).toEqual(ALL(false));
    expect((await working(env, ann, b)).one).toBe(true);
  });

  it("the claim is put back (`release_claim`): false", async () => {
    const env = makeEnv();
    const { ann, helper, a, b } = await waiting(env);
    const c = await claim(env, helper.access, "analysis");
    expect(await working(env, ann, a)).toEqual(ALL(true));
    expect((await call(env, "DELETE", `/v1/assistant/claims/${c.claim_id}`, { token: helper.access })).status).toBe(204);
    expect(await working(env, ann, a)).toEqual(ALL(false));
    expect(await working(env, ann, b)).toEqual(ALL(false));
  });

  it("thirty minutes pass and the claim was not renewed: true until the last minute, false from the moment it runs out, though the row still names the claim", async () => {
    const env = makeEnv();
    const { ann, helper, a } = await waiting(env);
    await claim(env, helper.access, "analysis");
    advance(29 * MINUTE);
    expect(await working(env, ann, a)).toEqual(ALL(true));
    advance(MINUTE);
    // Nothing has swept the row yet: it still names the claim, and the item is not held.
    expect((await db(env, "SELECT claim_id FROM items WHERE id = ?", a))[0].claim_id).not.toBeNull();
    expect(await working(env, ann, a)).toEqual(ALL(false));
    advance(MINUTE);
    expect(await working(env, ann, a)).toEqual(ALL(false));
  });

  it("renewed, it is held for thirty minutes more", async () => {
    const env = makeEnv();
    const { ann, helper, a } = await waiting(env);
    const c = await claim(env, helper.access, "analysis");
    advance(25 * MINUTE);
    expect((await call(env, "POST", `/v1/assistant/claims/${c.claim_id}/renew`, { token: helper.access })).status).toBe(200);
    advance(20 * MINUTE);
    expect(await working(env, ann, a)).toEqual(ALL(true));
    advance(11 * MINUTE);
    expect(await working(env, ann, a)).toEqual(ALL(false));
  });

  it("the assistant that holds it is disconnected: false", async () => {
    const env = makeEnv();
    const { ann, helper, a, b } = await waiting(env);
    await claim(env, helper.access, "analysis");
    expect(await working(env, ann, a)).toEqual(ALL(true));
    expect((await call(env, "DELETE", `/v1/assistants/${helper.assistantId}`, { token: ann.token })).status).toBe(204);
    expect(await working(env, ann, a)).toEqual(ALL(false));
    expect(await working(env, ann, b)).toEqual(ALL(false));
  });

  it("the item is deleted while held: it is given nowhere, and nothing of it is left to be held", async () => {
    const env = makeEnv();
    const { ann, helper, a, b } = await waiting(env);
    await claim(env, helper.access, "analysis");
    expect((await call(env, "DELETE", `/v1/items/${a}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "GET", `/v1/items/${a}`, { token: ann.token })).status).toBe(404);
    const list = (await call(env, "GET", "/v1/items?state=today", { token: ann.token })).json.items;
    expect(list.map((i: any) => i.id)).toEqual([b]);
    expect(await db(env, "SELECT id FROM items WHERE id = ? AND archived_at IS NULL", a)).toEqual([]);
    // The other item of the claim is still held.
    expect(await working(env, ann, b)).toEqual(ALL(true));
  });

  it("the item is put away (its time ran out) while its row still named a claim: it is given nowhere, and the sweep that puts it away takes the claim off the row", async () => {
    const env = makeEnv();
    const { ann, helper, a, b } = await waiting(env);
    await claim(env, helper.access, "analysis");
    // Its time is made to have run out, and the hour's sweep that puts items away runs.
    await db(env, "UPDATE items SET expires_at = ?, hard_expires_at = ? WHERE id = ?", now() - 1, now() - 1, a);
    expect(await expireItems(env)).toBe(1);
    expect((await call(env, "GET", `/v1/items/${a}`, { token: ann.token })).status).toBe(404);
    expect((await call(env, "GET", "/v1/items?state=today", { token: ann.token })).json.items.map((i: any) => i.id)).toEqual([b]);
    expect(await db(env, "SELECT claim_id, claim_expires_at FROM items WHERE id = ?", a)).toEqual([{ claim_id: null, claim_expires_at: null }]);
  });
});

describe("core#129 gate 3: an item that has its analysis never says true", () => {
  it("a row that is analysed and still names a live claim (it cannot come about by the interface) says false", async () => {
    const env = makeEnv();
    const { ann, helper, a } = await waiting(env);
    const c = await claim(env, helper.access, "analysis");
    expect((await submit(env, helper.access, c.claim_id, [analysis(a)])).status).toBe(200);
    await db(env, "UPDATE items SET claim_id = 'clm_left_over', claim_expires_at = ? WHERE id = ?", now() + 20 * MINUTE, a);
    expect(await working(env, ann, a)).toEqual(ALL(false));
  });
});

describe("core#129: one judgement, and no query more", () => {
  it("held is: names a claim, and the claim has not run out; at the very moment it runs out it is not held", () => {
    const t = 1_000_000;
    expect(claimHeld({ claim_id: null, claim_expires_at: null }, t)).toBe(false);
    expect(claimHeld({ claim_id: "c", claim_expires_at: null }, t)).toBe(false);
    expect(claimHeld({ claim_id: "c", claim_expires_at: t + 1 }, t)).toBe(true);
    expect(claimHeld({ claim_id: "c", claim_expires_at: t }, t)).toBe(false);
    expect(claimHeld({ claim_id: null, claim_expires_at: t + 1 }, t)).toBe(false);
  });

  it("gate 5: the two columns come with the row the list already reads: the statement names them, and the list is still one statement over the items", () => {
    expect(ITEM_SELECT).toMatch(/\bi\.claim_id\b/);
    expect(ITEM_SELECT).toMatch(/\bi\.claim_expires_at\b/);
    // Neither is a query of its own, and the claims table is not joined for it.
    expect(`${ITEM_SELECT} ${ITEM_FROM}`).not.toMatch(/\bclaims\b/);
    expect((ITEM_SELECT.match(/\bSELECT\b/g) ?? []).length).toBe(2); // the pictures of the item, as before, and nothing new
  });

  it("the deep-read queue says “reading” by the same judgement as before", async () => {
    const env = makeEnv();
    const { ann, helper } = await withHelper(env);
    const id = await saveText(env, ann.token, "Green tea wants cooler water.");
    await coreTriage(env);
    const c = await claim(env, helper.access, "analysis");
    expect((await submit(env, helper.access, c.claim_id, [analysis(id)])).status).toBe(200);
    expect((await call(env, "PUT", `/v1/deep-read-queue/${id}`, { token: ann.token })).status).toBeLessThan(300);
    const state = async () => (await call(env, "GET", `/v1/deep-read-queue/${id}`, { token: ann.token })).json.deep_read;
    expect(await state()).toBe("waiting");
    await claim(env, helper.access, "deep_read");
    expect(await state()).toBe("reading");
    advance(31 * MINUTE);
    expect(await state()).toBe("waiting");
    // The item itself is analysed: it is not "working", whoever reads it deeply.
    expect(await working(env, ann, id)).toEqual(ALL(false));
  });
});
