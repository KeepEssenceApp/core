import { describe, expect, it } from "vitest";
import { advance, DAY, MINUTE, now } from "../src/clock";
import { runHourly } from "../src/cron";
import { LIMITS } from "../src/env";
import { analysed, analysis, call, claim, connectAssistant, coreTriage, db, HOUR_MS, leap, makeEnv, refresh, saveText, signIn, submit, withHelper, type Connected, type Session } from "./helpers";

const DIGEST_DAY = "2026-11-24";
/** The same digest every time, by its day. */
const digest = async (env: any, token: string) => (await call(env, "GET", `/v1/digests/${DIGEST_DAY}`, { token })).json;
const byId = (list: any[]) => Object.fromEntries(list.map((x) => [x.item_id, x]));

async function writeDigest(env: any, helper: Connected, worth: string[]) {
  await refresh(env, helper);
  const c = await claim(env, helper.access, "digest");
  const r = await submit(env, helper.access, c.claim_id, [{ kind: "digest", day: DIGEST_DAY, summary: "A day about tea.", question: "Why tea?", worth: worth.map((id) => ({ item_id: id, line: `Line for ${id}` })) }]);
  if (r.status !== 200) throw new Error("digest failed " + r.text);
}

/** Ann, her helper (it may deep dive), and the day's digest. Every item is worth a deep dive unless `pick` names some. */
async function withDigest(env: any, texts: string[], pick: (ids: string[]) => string[] = (ids) => ids) {
  const { ann, helper } = await withHelper(env);
  const itemIds = await analysed(env, ann, helper, texts);
  advance(9 * HOUR_MS); // 21:10
  await writeDigest(env, helper, pick(itemIds));
  return { ann, helper, itemIds };
}

const mark = async (env: any, token: string, id: string, signal = "seen") => expect((await call(env, "PUT", `/v1/items/${id}/signal`, { token, body: { signal } })).status).toBe(204);
const unmark = async (env: any, token: string, id: string) => expect((await call(env, "DELETE", `/v1/items/${id}/signal`, { token })).status).toBe(204);
const queue = async (env: any, token: string, id: string) => expect((await call(env, "PUT", `/v1/deep-read-queue/${id}`, { token })).status).toBe(200);
const unqueue = async (env: any, token: string, id: string) => expect((await call(env, "DELETE", `/v1/deep-read-queue/${id}`, { token })).status).toBe(204);

/** The two settings of what a user's deletion does to the row. */
const DELETES: [string, "true" | "false"][] = [
  ['DELETE_COPIES_ON_USER_DELETE = "true" (the default): the row is removed', "true"],
  ['DELETE_COPIES_ON_USER_DELETE = "false": the row is archived', "false"],
];

/** The user deletes the item; the row shows which of the two the core really did. */
async function remove(env: any, token: string, id: string) {
  expect((await call(env, "DELETE", `/v1/items/${id}`, { token })).status).toBe(204);
  expect((await call(env, "GET", `/v1/items/${id}`, { token })).status).toBe(404);
  const rows = await db(env, "SELECT archived_at IS NOT NULL AS archived FROM items WHERE id = ?", id);
  expect(rows).toEqual(env.DELETE_COPIES_ON_USER_DELETE === "false" ? [{ archived: 1 }] : []);
  expect(await db(env, "SELECT item_id FROM deep_read_queue WHERE item_id = ?", id)).toEqual([]);
}

/** The item's own term as the core set it: its days counted from when it was saved, and the hard limit. Nothing below assumes a number of days. */
async function term(env: any, id: string): Promise<{ expiry_days: number; expires_at: number; hard_expires_at: number; created_at: number }> {
  const [r] = await db(env, "SELECT expiry_days, expires_at, hard_expires_at, created_at FROM items WHERE id = ?", id);
  expect(r.expires_at).toBe(r.created_at + r.expiry_days * DAY);
  expect(r.hard_expires_at).toBe(r.created_at + LIMITS.item_expiry_max_days * DAY);
  return r;
}

/**
 * Moves the clock to the instant `at` and lets the hourly job run: a minute before, the item is
 * still there; at `at` it is archived, by the job and by nothing else. Returns how far the clock moved.
 */
async function expireAt(env: any, token: string, id: string, at: number): Promise<number> {
  const from = now();
  advance(at - MINUTE - from);
  await runHourly(env);
  expect((await call(env, "GET", `/v1/items/${id}`, { token })).status).toBe(200);
  advance(MINUTE);
  await runHourly(env);
  expect((await call(env, "GET", `/v1/items/${id}`, { token })).status).toBe(404);
  expect(await db(env, "SELECT archived_at FROM items WHERE id = ?", id)).toEqual([{ archived_at: at }]);
  expect(await db(env, "SELECT item_id FROM deep_read_queue WHERE item_id = ?", id)).toEqual([]);
  return now() - from;
}

/** A worth line the user had dealt with before its item went: in the rest, cannot be opened, nothing to take back. */
const dealtWith = (id: string, signal: string | null) => expect.objectContaining({ item_id: id, signal, in_queue: false, available: false, can_restore: false });
/**
 * A worth line the user had not dealt with when its item went. Since core#148 (acceptance K44) it is in the rest as
 * well, with no mark: before, it stayed under worth with `available: false` and was counted.
 */
const gone = (id: string) => dealtWith(id, null);

describe("QA #130: a worth line the user had dealt with stays in the rest when its item is deleted or expires", () => {
  describe.each(DELETES)("%s", (_name, copies) => {
    it("QA #130 ①: marked seen or not interested, then deleted by the user", async () => {
      const env = makeEnv({ DELETE_COPIES_ON_USER_DELETE: copies });
      const { ann, itemIds } = await withDigest(env, ["First thought.", "Second thought."]);
      const [a, b] = itemIds;
      expect((await digest(env, ann.token)).counts).toEqual({ saved: 2, worth: 2 });
      await mark(env, ann.token, a, "seen");
      await mark(env, ann.token, b, "not_interested");
      let d = await digest(env, ann.token);
      expect(d.counts).toEqual({ saved: 2, worth: 0 });
      expect(byId(d.rest)[a]).toMatchObject({ signal: "seen", available: true, can_restore: true });

      await remove(env, ann.token, a);
      d = await digest(env, ann.token);
      expect(d.counts).toEqual({ saved: 2, worth: 0 });
      expect(d.worth).toEqual([]);
      expect(byId(d.rest)[a]).toEqual(dealtWith(a, "seen"));
      expect(byId(d.rest)[b]).toMatchObject({ signal: "not_interested", available: true, can_restore: true });

      await remove(env, ann.token, b);
      d = await digest(env, ann.token);
      expect(d.counts).toEqual({ saved: 2, worth: 0 });
      expect(d.worth).toEqual([]);
      expect(byId(d.rest)[a]).toEqual(dealtWith(a, "seen"));
      expect(byId(d.rest)[b]).toEqual(dealtWith(b, "not_interested"));
    });

    it("QA #130 ③b: only in the deep-read queue, no mark, then deleted by the user", async () => {
      const env = makeEnv({ DELETE_COPIES_ON_USER_DELETE: copies });
      const { ann, itemIds } = await withDigest(env, ["First thought.", "Second thought."]);
      const [a, b] = itemIds;
      await queue(env, ann.token, a);
      let d = await digest(env, ann.token);
      expect(d.counts).toEqual({ saved: 2, worth: 1 });
      expect(byId(d.rest)[a]).toMatchObject({ signal: null, in_queue: true, available: true, can_restore: true });

      await remove(env, ann.token, a);
      d = await digest(env, ann.token);
      expect(d.counts).toEqual({ saved: 2, worth: 1 });
      expect(d.rest).toEqual([dealtWith(a, null)]);
      expect(d.worth).toEqual([expect.objectContaining({ item_id: b, available: true })]);
    });

    it("QA #130 ⑤: the mark was taken back, or the item taken out of the queue, before the user deleted it: nothing is written down for it; the line is in the rest with no mark and is not counted (core#148)", async () => {
      const env = makeEnv({ DELETE_COPIES_ON_USER_DELETE: copies });
      const { ann, itemIds } = await withDigest(env, ["First thought.", "Second thought.", "Third thought."]);
      const [a, b, c] = itemIds;
      await mark(env, ann.token, a, "seen");
      await queue(env, ann.token, b);
      await mark(env, ann.token, c, "not_interested");
      await queue(env, ann.token, c);
      expect((await digest(env, ann.token)).counts).toEqual({ saved: 3, worth: 0 });
      // Everything the user had done is taken back while the items are still there.
      await unmark(env, ann.token, a);
      await unqueue(env, ann.token, b);
      await unmark(env, ann.token, c);
      await unqueue(env, ann.token, c);
      expect((await digest(env, ann.token)).counts).toEqual({ saved: 3, worth: 3 });

      const stored = (await db(env, "SELECT entries FROM digests"))[0].entries;
      for (const id of itemIds) await remove(env, ann.token, id);
      // What was taken back is not written down: the stored lines are as they were.
      expect((await db(env, "SELECT entries FROM digests"))[0].entries).toBe(stored);
      const d = await digest(env, ann.token);
      expect(d.worth).toEqual([]);
      expect(d.counts).toEqual({ saved: 3, worth: 0 });
      expect(d.rest).toEqual(itemIds.map((id) => gone(id)));
    });

    it("QA #130 ⑥: never marked, never queued, no note, then deleted by the user: the line is in the rest with no mark and is not counted (core#148)", async () => {
      const env = makeEnv({ DELETE_COPIES_ON_USER_DELETE: copies });
      const { ann, itemIds } = await withDigest(env, ["First thought.", "Second thought."]);
      const [a, b] = itemIds;
      await remove(env, ann.token, a);
      const d = await digest(env, ann.token);
      expect(d.rest).toEqual([gone(a)]);
      expect(d.counts).toEqual({ saved: 2, worth: 1 });
      expect(d.worth).toEqual([expect.objectContaining({ item_id: b, available: true })]);
    });

    it("QA #130: a line that never was a worth line is as before: marked, then deleted, it carries no mark, and nothing is written for it", async () => {
      const env = makeEnv({ DELETE_COPIES_ON_USER_DELETE: copies });
      const { ann, itemIds } = await withDigest(env, ["First thought.", "Second thought."], (ids) => [ids[0]]);
      const [a, b] = itemIds;
      await mark(env, ann.token, b, "seen");
      let d = await digest(env, ann.token);
      expect(d.counts).toEqual({ saved: 2, worth: 1 });
      expect(d.rest).toEqual([expect.objectContaining({ item_id: b, signal: "seen", available: true, can_restore: false })]);
      const stored = (await db(env, "SELECT entries FROM digests"))[0].entries;
      await remove(env, ann.token, b);
      expect((await db(env, "SELECT entries FROM digests"))[0].entries).toBe(stored);
      d = await digest(env, ann.token);
      expect(d.counts).toEqual({ saved: 2, worth: 1 });
      expect(d.rest).toEqual([expect.objectContaining({ item_id: b, signal: null, in_queue: false, available: false, can_restore: false })]);
      expect(d.worth.map((w: any) => w.item_id)).toEqual([a]);
    });
  });

  it("QA #130 ②: marked, then the item reaches its own expires_at", async () => {
    const env = makeEnv();
    const { ann, itemIds } = await withDigest(env, ["First thought.", "Second thought."]);
    const [a, b] = itemIds;
    await mark(env, ann.token, a, "seen");
    await mark(env, ann.token, b, "not_interested");
    expect((await digest(env, ann.token)).counts).toEqual({ saved: 2, worth: 0 });

    const t = await term(env, a);
    await expireAt(env, ann.token, a, t.expires_at);
    const d = await digest(env, ann.token);
    expect(d.counts).toEqual({ saved: 2, worth: 0 });
    expect(d.worth).toEqual([]);
    expect(byId(d.rest)[a]).toEqual(dealtWith(a, "seen"));
    expect(byId(d.rest)[b]).toEqual(dealtWith(b, "not_interested"));
  });

  it("QA #130 ③: only in the deep-read queue, held past its own term, archived at its hard_expires_at", async () => {
    const env = makeEnv();
    const { ann, itemIds } = await withDigest(env, ["First thought.", "Second thought."]);
    const [a, b] = itemIds;
    await queue(env, ann.token, a);
    await call(env, "PATCH", `/v1/items/${b}`, { token: ann.token, body: { expiry_days: LIMITS.item_expiry_max_days } });
    const t = await term(env, a);
    expect(t.hard_expires_at).toBeGreaterThan(t.expires_at);

    // The user keeps going back to it (an entry nobody touches for 7 days leaves the queue by itself); the hourly job runs all along.
    while (t.hard_expires_at - now() > (LIMITS.queue_idle_days - 1) * DAY) {
      advance((LIMITS.queue_idle_days - 1) * DAY);
      expect((await call(env, "POST", "/v1/deep-dive-requests", { token: ann.token, body: { item_id: a } })).status).toBe(201);
      await runHourly(env);
    }
    // Long past its own term, and still there: the queue holds it.
    expect(now()).toBeGreaterThan(t.expires_at);
    expect((await call(env, "GET", `/v1/items/${a}`, { token: ann.token })).json).toMatchObject({ in_queue: true, signal: null });
    let d = await digest(env, ann.token);
    expect(d.counts).toEqual({ saved: 2, worth: 1 });
    expect(byId(d.rest)[a]).toMatchObject({ signal: null, in_queue: true, available: true, can_restore: true });

    await expireAt(env, ann.token, a, t.hard_expires_at);
    // The other item was given the longest term there is, which ends at this same instant: it is gone too. Nothing
    // had been done with it, and since core#148 its line is in the rest as well (before: under worth, and counted).
    expect((await call(env, "GET", `/v1/items/${b}`, { token: ann.token })).status).toBe(404);
    d = await digest(env, ann.token);
    expect(d.counts).toEqual({ saved: 2, worth: 0 });
    expect(d.rest).toEqual([dealtWith(a, null), gone(b)]);
    expect(d.worth).toEqual([]);
  });

  it("QA #130 ④: after ②, the archived row is cleaned up ARCHIVE_RETENTION_DAYS later", async () => {
    const env = makeEnv({ ARCHIVE_RETENTION_DAYS: "30" });
    const { ann, itemIds } = await withDigest(env, ["First thought.", "Second thought."]);
    const [a, b] = itemIds;
    await mark(env, ann.token, a, "seen");
    await call(env, "PATCH", `/v1/items/${b}`, { token: ann.token, body: { expiry_days: LIMITS.item_expiry_max_days } });
    const t = await term(env, a);
    await expireAt(env, ann.token, a, t.expires_at);
    const expired = await digest(env, ann.token);
    expect(expired.counts).toEqual({ saved: 2, worth: 1 });
    expect(expired.rest).toEqual([dealtWith(a, "seen")]);

    // The archived row is kept for the days the setting says, then removed: a minute before it is there, then it is not.
    const keep = Number(env.ARCHIVE_RETENTION_DAYS) * DAY;
    advance(keep - MINUTE);
    await runHourly(env);
    expect(await db(env, "SELECT id FROM items WHERE id = ?", a)).toEqual([{ id: a }]);
    advance(MINUTE);
    await runHourly(env);
    expect(await db(env, "SELECT id FROM items WHERE id = ?", a)).toEqual([]);
    const cleaned = await digest(env, ann.token);
    expect(cleaned.counts).toEqual({ saved: 2, worth: 1 });
    expect(cleaned.rest).toEqual([dealtWith(a, "seen")]);
    expect(cleaned.worth.map((w: any) => w.item_id)).toEqual([b]);
  });

  it("QA #130 ④: a queued item the user deleted (the row archived), then cleaned up, stays in the rest too", async () => {
    const env = makeEnv({ DELETE_COPIES_ON_USER_DELETE: "false", ARCHIVE_RETENTION_DAYS: "30" });
    const { ann, itemIds } = await withDigest(env, ["First thought.", "Second thought."]);
    const [a, b] = itemIds;
    await queue(env, ann.token, a);
    await call(env, "PATCH", `/v1/items/${b}`, { token: ann.token, body: { expiry_days: LIMITS.item_expiry_max_days } });
    await remove(env, ann.token, a);
    advance(Number(env.ARCHIVE_RETENTION_DAYS) * DAY);
    await runHourly(env);
    expect(await db(env, "SELECT id FROM items WHERE id = ?", a)).toEqual([]);
    const d = await digest(env, ann.token);
    expect(d.counts).toEqual({ saved: 2, worth: 1 });
    expect(d.rest).toEqual([dealtWith(a, null)]);
  });

  it("QA #130 ④: a row archived before this change, its mark still on it and nothing written in the digest, is read the same way and survives the clean-up", async () => {
    const env = makeEnv({ ARCHIVE_RETENTION_DAYS: "30" });
    const { ann, itemIds } = await withDigest(env, ["First thought.", "Second thought."]);
    const [a, b] = itemIds;
    await mark(env, ann.token, a, "seen");
    await call(env, "PATCH", `/v1/items/${b}`, { token: ann.token, body: { expiry_days: LIMITS.item_expiry_max_days } });
    // No request does this: it is what an expiry left behind before this change (the row archived, the digest untouched).
    const snapshot = (await db(env, "SELECT entries FROM digests"))[0].entries;
    await db(env, "UPDATE items SET archived_at = ? WHERE id = ?", now(), a);
    expect((await db(env, "SELECT entries FROM digests"))[0].entries).toBe(snapshot);
    let d = await digest(env, ann.token);
    expect(d.counts).toEqual({ saved: 2, worth: 1 });
    expect(d.rest).toEqual([dealtWith(a, "seen")]);

    advance(Number(env.ARCHIVE_RETENTION_DAYS) * DAY);
    await runHourly(env);
    expect(await db(env, "SELECT id FROM items WHERE id = ?", a)).toEqual([]);
    d = await digest(env, ann.token);
    expect(d.counts).toEqual({ saved: 2, worth: 1 });
    expect(d.rest).toEqual([dealtWith(a, "seen")]);
  });

  it("QA #130 ⑤: the mark was taken back, or the item taken out of the queue, before it expired: the line is in the rest with no mark and is not counted (core#148)", async () => {
    const env = makeEnv();
    const { ann, itemIds } = await withDigest(env, ["First thought.", "Second thought."]);
    const [a, b] = itemIds;
    await mark(env, ann.token, a, "seen");
    await queue(env, ann.token, b);
    expect((await digest(env, ann.token)).counts).toEqual({ saved: 2, worth: 0 });
    await unmark(env, ann.token, a);
    await unqueue(env, ann.token, b);
    expect((await digest(env, ann.token)).counts).toEqual({ saved: 2, worth: 2 });

    const t = await term(env, a);
    await expireAt(env, ann.token, a, t.expires_at);
    expect((await call(env, "GET", `/v1/items/${b}`, { token: ann.token })).status).toBe(404);
    const d = await digest(env, ann.token);
    expect(d.worth).toEqual([]);
    expect(d.counts).toEqual({ saved: 2, worth: 0 });
    expect(d.rest).toEqual([gone(a), gone(b)]);
  });

  it("QA #130 ⑥: never marked, never queued, no note, then it expires: the line is in the rest with no mark and is not counted (core#148)", async () => {
    const env = makeEnv();
    const { ann, itemIds } = await withDigest(env, ["First thought.", "Second thought."]);
    const [a, b] = itemIds;
    const t = await term(env, a);
    await expireAt(env, ann.token, a, t.expires_at);
    const d = await digest(env, ann.token);
    expect(d.worth).toEqual([]);
    expect(d.counts).toEqual({ saved: 2, worth: 0 });
    expect(d.rest).toEqual([gone(a), gone(b)]);
  });

  it("QA #130 the reported case: two lines marked seen read 2/0; one deleted, still 2/0; the other expires, still 2/0", async () => {
    const env = makeEnv();
    const { ann, itemIds } = await withDigest(env, ["First thought.", "Second thought."]);
    const [a, b] = itemIds;
    await mark(env, ann.token, a);
    await mark(env, ann.token, b);
    expect((await digest(env, ann.token)).counts).toEqual({ saved: 2, worth: 0 });

    await remove(env, ann.token, a);
    expect((await digest(env, ann.token)).counts).toEqual({ saved: 2, worth: 0 });

    // The user does nothing more. The other item's term is the default, counted from when it was saved.
    const t = await term(env, b);
    expect(t.expiry_days).toBe(LIMITS.item_expiry_default_days);
    const moved = await expireAt(env, ann.token, b, t.expires_at);
    // 30 days from saving, less the 9 h 10 min 1 s that had passed when the digest was read: 29 d 14 h 49 min 59 s.
    expect(t.expiry_days).toBe(30);
    expect(moved).toBe(2_558_999_000);
    const d = await digest(env, ann.token);
    expect(d.worth).toEqual([]);
    expect(d.counts).toEqual({ saved: 2, worth: 0 });
    expect(byId(d.rest)[a]).toEqual(dealtWith(a, "seen"));
    expect(byId(d.rest)[b]).toEqual(dealtWith(b, "seen"));
  });

  it("QA #130: what the digest stored is otherwise untouched: the same lines in the same order, titles as they were, and nothing written for a line the user had not dealt with", async () => {
    const env = makeEnv();
    const texts = ["Plain first thought.", '茶与“水温”：a "quoted" back\\slash & <b>tag</b> 🍵', "Third thought.", "Fourth thought.", "Fifth thought.", "Sixth thought."];
    const { ann, itemIds } = await withDigest(env, texts);
    const [a, b, c, d4, e, f] = itemIds;
    const stored = async () => (await db(env, "SELECT worth, entries FROM digests"))[0];
    const first = await stored();
    const before = await digest(env, ann.token);
    const order = [...before.worth, ...before.rest].map((x: any) => x.item_id);
    const titles = Object.fromEntries([...before.worth, ...before.rest].map((x: any) => [x.item_id, x.title]));
    expect(titles[b]).toContain("🍵");

    await mark(env, ann.token, a, "seen"); // stays, marked
    await mark(env, ann.token, b, "not_interested"); // deleted, marked
    await queue(env, ann.token, d4); // deleted, queued
    await mark(env, ann.token, e, "seen"); // deleted, marked and queued
    await queue(env, ann.token, e);
    // c is deleted untouched; f stays untouched.
    for (const id of [e, b, c, d4]) await remove(env, ann.token, id);

    const after = await digest(env, ann.token);
    // c was deleted untouched: since core#148 its line is in the rest too, and only f is counted (before: c and f).
    expect(after.counts).toEqual({ saved: 6, worth: 1 });
    expect(after.worth.map((w: any) => w.item_id)).toEqual([f]);
    expect(after.rest.map((r: any) => r.item_id)).toEqual(order.filter((id: string) => [a, b, c, d4, e].includes(id)));
    for (const x of [...after.worth, ...after.rest]) expect(x.title).toBe(titles[x.item_id]);
    const rest = byId(after.rest);
    expect(rest[a]).toMatchObject({ signal: "seen", available: true, can_restore: true });
    expect(rest[b]).toEqual(dealtWith(b, "not_interested"));
    expect(rest[d4]).toEqual(dealtWith(d4, null));
    expect(rest[e]).toEqual(dealtWith(e, "seen"));
    expect(rest[c]).toEqual(gone(c));

    // The stored snapshot: the worth lines are not rewritten; the entries differ only by what was noted on b, d4 and e.
    const last = await stored();
    expect(last.worth).toBe(first.worth);
    const strip = (entries: any[]) => entries.map(({ item_id, title, verdict }) => ({ item_id, title, verdict }));
    expect(strip(JSON.parse(last.entries))).toEqual(JSON.parse(first.entries));
    const noted = JSON.parse(last.entries).filter((x: any) => Object.keys(x).length > 3).map((x: any) => x.item_id);
    expect(noted.sort()).toEqual([b, d4, e].sort());
  });

  it("QA #130: one hourly run settles several lines of one digest and the lines of another person's digest, each from its own item", async () => {
    const env = makeEnv();
    const people: { user: Session; helper: Connected; ids: string[] }[] = [];
    for (const [email, texts] of [
      ["ann@example.com", ["Ann's first.", "Ann's second.", "Ann's third."]],
      ["bob@example.com", ["Bob's first.", "Bob's second."]],
    ] as [string, string[]][]) {
      const user = await signIn(env, email);
      const helper = await connectAssistant(env, user, { name: "Helper", kind: "scheduled", steps: ["analysis", "digest", "deep_read", "deep_dive"] });
      const roles = { analysis: helper.assistantId, digest: helper.assistantId, deep_read: helper.assistantId, deep_dive: helper.assistantId };
      expect((await call(env, "PATCH", "/v1/settings", { token: user.token, body: { roles } })).status).toBe(200);
      const ids: string[] = [];
      for (const text of texts) ids.push(await saveText(env, user.token, text));
      people.push({ user, helper, ids });
    }
    await coreTriage(env);
    for (const p of people) {
      const c = await claim(env, p.helper.access, "analysis");
      expect((await submit(env, p.helper.access, c.claim_id, c.work.map((w: any) => analysis(w.ref)))).status).toBe(200);
    }
    advance(9 * HOUR_MS);
    for (const p of people) await writeDigest(env, p.helper, p.ids);
    const [ann, bob] = people;
    const [a1, a2, a3] = ann.ids;
    const [b1, b2] = bob.ids;
    await mark(env, ann.user.token, a1, "seen");
    await mark(env, ann.user.token, a2, "not_interested");
    await mark(env, bob.user.token, b1, "seen");
    expect((await digest(env, ann.user.token)).counts).toEqual({ saved: 3, worth: 1 });
    expect((await digest(env, bob.user.token)).counts).toEqual({ saved: 2, worth: 1 });

    // All five were saved at the same instant with the same term: one run of the hourly job archives them all.
    const t = await term(env, a1);
    expect((await term(env, b2)).expires_at).toBe(t.expires_at);
    await expireAt(env, ann.user.token, a1, t.expires_at);
    expect(await db(env, "SELECT COUNT(*) AS n FROM items WHERE archived_at = ?", t.expires_at)).toEqual([{ n: 5 }]);

    // The third of Ann's and the second of Bob's were never dealt with: since core#148 their lines are in the rest
    // as well, with no mark, and are not counted (before: under worth, counted).
    const da = await digest(env, ann.user.token);
    expect(da.counts).toEqual({ saved: 3, worth: 0 });
    expect(byId(da.rest)[a1]).toEqual(dealtWith(a1, "seen"));
    expect(byId(da.rest)[a2]).toEqual(dealtWith(a2, "not_interested"));
    expect(byId(da.rest)[a3]).toEqual(gone(a3));
    expect(da.worth).toEqual([]);
    const dbob = await digest(env, bob.user.token);
    expect(dbob.counts).toEqual({ saved: 2, worth: 0 });
    expect(dbob.rest).toEqual([dealtWith(b1, "seen"), gone(b2)]);
    expect(dbob.worth).toEqual([]);
  });
});
