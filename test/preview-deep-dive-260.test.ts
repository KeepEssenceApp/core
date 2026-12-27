// core#260: GET /v1/deep-dive-requests/preview (`previewDeepDive`) answers what `startDeepDive` would answer for one
// item and one assistant, and records nothing: no deep-dive request, nothing on the item's row in the queue. The four
// fields of the answer are made in one place for both operations (`deepDiveEntry`, src/handlers/reading.ts), and both
// refuse in one place (`deepDiveParties`). Also here: an `entry` that is empty or blanks only is no entry on either
// (cto on spec PR 115); what counts as empty, where it is stored and the queue's own ways out are in
// test/entry-empty-260.test.ts. Synthetic accounts and text only.
import { describe, expect, it } from "vitest";
import { advance, DAY, MINUTE, now, SECOND } from "../src/clock";
import { runHourly } from "../src/cron";
import { LIMITS } from "../src/env";
import { CONTRACT } from "../src/generated/contract";
import { call, claim, connectAssistant, connectDevice, db, makeEnv, makeKey, saveText, signIn, submit, watchedDb, type Connected, type Session } from "./helpers";

/** What is asked beside the item: the assistant, when one is named, and what `Accept-Language` says (the helper `call` says English when nothing is given). */
interface Ask {
  assistant?: string;
  lang?: string;
}

const said = (ask: Ask) => (ask.lang ? { "accept-language": ask.lang } : undefined);

const preview = (env: any, token: string | null, itemId: string | undefined, ask: Ask = {}) => {
  const q = new URLSearchParams();
  if (itemId !== undefined) q.set("item_id", itemId);
  if (ask.assistant !== undefined) q.set("assistant_id", ask.assistant);
  return call(env, "GET", `/v1/deep-dive-requests/preview?${q}`, { token, headers: said(ask) });
};

const start = (env: any, token: string | null, itemId: string | undefined, ask: Ask = {}) =>
  call(env, "POST", "/v1/deep-dive-requests", {
    token,
    body: { ...(itemId === undefined ? {} : { item_id: itemId }), ...(ask.assistant === undefined ? {} : { assistant_id: ask.assistant }) },
    headers: said(ask),
  });

/** The four fields of `DeepDiveEntry`. */
const FIELDS = ["assistant", "opening_line", "open_url", "entry"] as const;

const ENTRY = "https://assistant.example/chat/42";

/**
 * The three places where "the user went" is written, each read from its table by itself: the deep-dive requests of the
 * account (every column of every row), `went_at` and `went_to` of its rows in the queue, and `last_activity_at` of
 * both. Not a picture of the whole database: a request with a device's credential may move that device's
 * `last_used_at`, which has a case of its own below.
 */
async function places(env: any, userId: string) {
  return {
    requests: await db(env, "SELECT * FROM deep_dive_requests WHERE user_id = ? ORDER BY item_id, assistant_id", userId),
    went: await db(env, "SELECT item_id, went_at, went_to FROM deep_read_queue WHERE user_id = ? ORDER BY item_id", userId),
    activity: {
      queue: await db(env, "SELECT item_id, last_activity_at FROM deep_read_queue WHERE user_id = ? ORDER BY item_id", userId),
      requests: await db(env, "SELECT item_id, assistant_id, last_activity_at FROM deep_dive_requests WHERE user_id = ? ORDER BY item_id, assistant_id", userId),
    },
  };
}

type Places = Awaited<ReturnType<typeof places>>;

/** Each of the three places is what it was, said place by place. */
function unchanged(after: Places, before: Places, when: string) {
  expect(after.requests, `${when}: the rows of deep_dive_requests`).toEqual(before.requests);
  expect(after.went, `${when}: went_at and went_to`).toEqual(before.went);
  expect(after.activity, `${when}: last_activity_at`).toEqual(before.activity);
}

/**
 * Puts each item in the queue and has the assistant hand in its deep-read report with the entry given for it
 * (`undefined`: a report that comes without one).
 */
async function report(env: any, ann: Session, helper: Connected, entries: Record<string, string | undefined>) {
  const ids = Object.keys(entries);
  for (const id of ids) expect((await call(env, "PUT", `/v1/deep-read-queue/${id}`, { token: ann.token })).status).toBe(200);
  const c = await claim(env, helper.access, "deep_read", ids.length);
  expect(c.work.map((w: any) => w.ref).sort()).toEqual([...ids].sort());
  const results = ids.map((id) => ({
    kind: "deep_read",
    item_id: id,
    read: "It says water matters.",
    found: "Two other made-up sources agree.",
    questions: ["Which water?"],
    ...(entries[id] === undefined ? {} : { entry: entries[id] }),
  }));
  expect((await submit(env, helper.access, c.claim_id, results)).json.outcomes).toEqual(ids.map((id) => ({ ref: id, accepted: true })));
}

interface World {
  ann: Session;
  helper: Connected;
  talker: Connected;
  /** In the queue, with Helper's report, which came with an entry. */
  queued: string;
  /** Not in the queue. */
  plain: string;
}

/**
 * Ann with two assistants she can deep dive with: Helper, scheduled, the account's deep-read assistant and (unless
 * `noDefault`) its default for a deep dive; Talker, a chat assistant. And two items: one in the queue with Helper's
 * report and the entry it came with, one that is not in the queue.
 */
async function world(env: any, opts: { noDefault?: boolean } = {}): Promise<World> {
  const ann = await signIn(env);
  const helper = await connectAssistant(env, ann, { name: "Helper", kind: "scheduled", steps: ["deep_read", "deep_dive"] });
  const talker = await connectAssistant(env, ann, { name: "Talker", kind: "chat", scope: "deep_dive" });
  const roles = { deep_read: helper.assistantId, ...(opts.noDefault ? {} : { deep_dive: helper.assistantId }) };
  expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles } })).status).toBe(200);
  const queued = await saveText(env, ann.token, "Made-up words about tea and water.", "Tea and water");
  const plain = await saveText(env, ann.token, "Made-up words about bread.", "Bread");
  await report(env, ann, helper, { [queued]: ENTRY });
  return { ann, helper, talker, queued, plain };
}

const refused = (r: { status: number; json: any }) => `${r.status} ${r.json?.error?.code}`;

describe("core#260: previewDeepDive reads how to start a deep dive and records nothing", () => {
  it("core#260 preview: it answers what going would answer, and the three places where going is written are as they were, before the user has ever gone and after", async () => {
    const env = makeEnv();
    const w = await world(env);
    // Never gone: no request, and the entry of the queue says nobody went.
    const never = await places(env, w.ann.userId);
    expect(never.requests).toEqual([]);
    expect(never.went).toEqual([{ item_id: w.queued, went_at: null, went_to: null }]);
    // The clock moves before every call here: a write made by it would carry a time nothing has yet.
    advance(3 * MINUTE);
    const first = await preview(env, w.ann.token, w.queued);
    expect(first.status).toBe(200);
    expect(first.json).toEqual({ assistant: { id: w.helper.assistantId, name: "Helper" }, opening_line: "Deep dive into this item: Tea and water", open_url: ENTRY, entry: ENTRY });
    unchanged(await places(env, w.ann.userId), never, "a preview before the user has gone");

    // The user goes. All three places say so: these readings do move when something is recorded.
    advance(3 * MINUTE);
    const wentAt = now();
    const went = await start(env, w.ann.token, w.queued);
    expect(went.status).toBe(201);
    const gone = await places(env, w.ann.userId);
    expect(gone.requests).toHaveLength(1);
    expect(gone.requests[0]).toMatchObject({ item_id: w.queued, assistant_id: w.helper.assistantId, created_at: wentAt, last_activity_at: wentAt });
    expect(gone.went).toEqual([{ item_id: w.queued, went_at: wentAt, went_to: w.helper.assistantId }]);
    expect(gone.activity).toEqual({
      queue: [{ item_id: w.queued, last_activity_at: wentAt }],
      requests: [{ item_id: w.queued, assistant_id: w.helper.assistantId, last_activity_at: wentAt }],
    });

    // Later, a preview of the same: the same answer, and none of the three has moved from where going left it.
    advance(3 * MINUTE);
    const second = await preview(env, w.ann.token, w.queued);
    expect(second.status).toBe(200);
    expect(second.json).toEqual(first.json);
    expect(second.json).toEqual(went.json);
    unchanged(await places(env, w.ann.userId), gone, "a preview after the user has gone");
  });

  it("core#260 preview: called any number of times, for one assistant after another and one item after another, it still records nothing", async () => {
    const env = makeEnv();
    const w = await world(env);
    // The user has gone to Helper for the item in the queue: there is a request, and the entry names who they went to.
    expect((await start(env, w.ann.token, w.queued)).status).toBe(201);
    const entryOf = async () => (await call(env, "GET", `/v1/deep-read-queue/${w.queued}`, { token: w.ann.token })).json;
    const before = await places(env, w.ann.userId);
    const read = await entryOf();
    expect(read.went_to).toEqual({ id: w.helper.assistantId, name: "Helper" });
    const asks: { item: string; assistant?: string; name: string }[] = [
      { item: w.queued, name: "Helper" }, // left out: the default
      { item: w.queued, assistant: w.talker.assistantId, name: "Talker" },
      { item: w.queued, assistant: w.helper.assistantId, name: "Helper" },
      { item: w.plain, assistant: w.talker.assistantId, name: "Talker" },
      { item: w.plain, name: "Helper" },
    ];
    for (let round = 1; round <= 3; round++) {
      for (const [i, ask] of asks.entries()) {
        advance(2 * MINUTE);
        const r = await preview(env, w.ann.token, ask.item, { assistant: ask.assistant });
        expect(`${r.status} ${r.json?.assistant?.name}`, `round ${round}, ask ${i}`).toBe(`200 ${ask.name}`);
        unchanged(await places(env, w.ann.userId), before, `round ${round}, ask ${i}`);
      }
    }
    // What a client reads of the entry is what it read before: it still names the assistant the user went to, at the
    // time they went, and not one that was only looked at since.
    expect(await entryOf()).toEqual(read);
  });

  it("core#260 preview: like any call it marks the device as used, at most once a minute, and that is the only statement of it that writes", async () => {
    const env = makeEnv();
    const w = await world(env);
    const usedAt = async () => (await db(env, "SELECT last_used_at FROM devices WHERE id = ?", w.ann.deviceId))[0].last_used_at;
    const writes = (seen: string[]) => seen.filter((sql) => !/^\s*SELECT\b/i.test(sql));
    // More than a minute after the device was last used: the call is written on the device's row, and nowhere else.
    advance(2 * MINUTE);
    const t = now();
    const watched = watchedDb(env);
    expect((await preview(watched.env, w.ann.token, w.queued)).status).toBe(200);
    expect(await usedAt()).toBe(t);
    expect(writes(watched.seen)).toEqual(["UPDATE devices SET last_used_at = ? WHERE id = ? AND user_id = ?"]);
    // Within that minute: not written again, and then the call writes nothing at all.
    advance(30 * SECOND);
    const again = watchedDb(env);
    expect((await preview(again.env, w.ann.token, w.queued, { assistant: w.talker.assistantId })).status).toBe(200);
    expect(await usedAt()).toBe(t);
    expect(writes(again.seen)).toEqual([]);
    expect(again.seen.length).toBeGreaterThan(0); // the watch does see what the request asks the database
    // The same watch on going, within the same minute: it sees the request recorded and the entry of the queue marked.
    const going = watchedDb(env);
    expect((await start(going.env, w.ann.token, w.queued)).status).toBe(201);
    expect(writes(going.seen).map((sql) => (/deep_dive_requests/.test(sql) ? "the request" : /went_at/.test(sql) ? "went" : /last_activity_at/.test(sql) ? "activity" : sql))).toEqual(["the request", "activity", "went"]);
  });

  it("core#260 preview: it is not activity: an entry of the queue and a deep-dive request that are only previewed leave after queue_idle_days; going keeps them", async () => {
    const env = makeEnv();
    const w = await world(env);
    const visited = await saveText(env, w.ann.token, "Made-up words about rice.", "Rice");
    expect((await call(env, "PUT", `/v1/deep-read-queue/${visited}`, { token: w.ann.token })).status).toBe(200);
    // A request recorded on the first day, for the item that is not in the queue.
    expect((await start(env, w.ann.token, w.plain, { assistant: w.talker.assistantId })).status).toBe(201);
    const requests = async () => (await db(env, "SELECT item_id, assistant_id FROM deep_dive_requests WHERE user_id = ? ORDER BY created_at", w.ann.userId)).map((r) => `${r.item_id} ${r.assistant_id}`);
    const inQueue = async () => ((await call(env, "GET", "/v1/deep-read-queue", { token: w.ann.token })).json.entries as any[]).map((e) => e.item_id).sort();
    expect(await requests()).toEqual([`${w.plain} ${w.talker.assistantId}`]);
    expect(await inQueue()).toEqual([w.queued, visited].sort());

    advance((LIMITS.queue_idle_days - 2) * DAY);
    // Looked at, again and again: the entry of the queue and the request recorded earlier.
    for (let i = 1; i <= 3; i++) {
      expect((await preview(env, w.ann.token, w.queued)).status).toBe(200);
      expect((await preview(env, w.ann.token, w.plain, { assistant: w.talker.assistantId })).status).toBe(200);
      advance(MINUTE);
    }
    // Gone to: the other entry of the queue.
    expect((await start(env, w.ann.token, visited)).status).toBe(201);
    advance(2 * DAY + MINUTE);
    await runHourly(env);
    // The idle days of what was only previewed ran on as they were: both are gone. What the user went to stays.
    expect(await inQueue()).toEqual([visited]);
    expect(await requests()).toEqual([`${visited} ${w.helper.assistantId}`]);
    // The item itself is still there, and can still be previewed.
    expect((await preview(env, w.ann.token, w.queued)).json).toMatchObject({ assistant: { name: "Helper" }, entry: null, open_url: null });
  });
});

describe("core#260: a preview and going answer with the same four fields", () => {
  it("core#260 same answer: for one item and one assistant, a preview before going, going, and a preview after give the same four fields, field by field", async () => {
    const env = makeEnv();
    const w = await world(env);
    const helper = { id: w.helper.assistantId, name: "Helper" };
    const talker = { id: w.talker.assistantId, name: "Talker" };
    const line = (title: string) => ({ en: `Deep dive into this item: ${title}`, zh: `深挖这一条：${title}` });
    const pairs = [
      { what: "the item in the queue and the assistant whose report came with an entry", item: w.queued, assistant: helper, line: line("Tea and water"), open_url: ENTRY, entry: ENTRY },
      { what: "the item in the queue and another assistant", item: w.queued, assistant: talker, line: line("Tea and water"), open_url: null, entry: null },
      { what: "an item that is not in the queue", item: w.plain, assistant: helper, line: line("Bread"), open_url: null, entry: null },
      { what: "an item that is not in the queue and the other assistant", item: w.plain, assistant: talker, line: line("Bread"), open_url: null, entry: null },
    ];
    // In English first, when the user has gone nowhere yet; then in Chinese, when they have gone to every one of them.
    for (const lang of ["en", "zh"] as const) {
      for (const p of pairs) {
        const label = `${p.what}, ${lang}`;
        const ask = { assistant: p.assistant.id, lang };
        advance(MINUTE);
        const before = await preview(env, w.ann.token, p.item, ask);
        advance(MINUTE);
        const went = await start(env, w.ann.token, p.item, ask);
        advance(MINUTE);
        const after = await preview(env, w.ann.token, p.item, ask);
        expect([before.status, went.status, after.status], label).toEqual([200, 201, 200]);
        const expected = { assistant: p.assistant, opening_line: p.line[lang], open_url: p.open_url, entry: p.entry };
        for (const field of FIELDS) {
          expect(went.json[field], `${label}: ${field}, going`).toEqual(expected[field]);
          expect(before.json[field], `${label}: ${field}, the preview before going`).toEqual(went.json[field]);
          expect(after.json[field], `${label}: ${field}, the preview after going`).toEqual(went.json[field]);
        }
        // The four fields and no other, on all three.
        for (const r of [before, went, after]) expect(Object.keys(r.json).sort(), label).toEqual([...FIELDS].sort());
      }
    }
    // Going was recorded once for each pair, whatever was previewed around it.
    expect(await db(env, "SELECT COUNT(*) AS n FROM deep_dive_requests WHERE user_id = ?", w.ann.userId)).toEqual([{ n: pairs.length }]);
  });

  it("core#260 same answer: `assistant_id` left out is the account's default deep-dive assistant; with no default set it is 409, on a preview as on going", async () => {
    const env = makeEnv();
    const w = await world(env, { noDefault: true });
    const setDefault = async (id: string | null) => expect((await call(env, "PATCH", "/v1/settings", { token: w.ann.token, body: { roles: { deep_dive: id } } })).status).toBe(200);
    // No default: nothing to fall back on.
    const none = await preview(env, w.ann.token, w.queued);
    const noneGoing = await start(env, w.ann.token, w.queued);
    expect([refused(none), refused(noneGoing)]).toEqual(["409 conflict", "409 conflict"]);
    expect(none.json).toEqual(noneGoing.json);
    expect(none.json.error.message).toBe("There is no assistant to deep dive with yet: connect one, or choose a default in the assistant settings.");
    // Named, an assistant answers though no default is set.
    expect((await preview(env, w.ann.token, w.queued, { assistant: w.talker.assistantId })).json.assistant).toEqual({ id: w.talker.assistantId, name: "Talker" });
    // With a default, leaving it out is naming the default: the same answer, whichever assistant that is.
    for (const [chosen, name, entry] of [
      [w.talker.assistantId, "Talker", null],
      [w.helper.assistantId, "Helper", ENTRY],
    ] as const) {
      await setDefault(chosen);
      const left = await preview(env, w.ann.token, w.queued);
      expect(left.status).toBe(200);
      expect(left.json).toMatchObject({ assistant: { id: chosen, name }, entry, open_url: entry });
      expect(left.json).toEqual((await preview(env, w.ann.token, w.queued, { assistant: chosen })).json);
    }
    // Nothing above went anywhere.
    expect(await db(env, "SELECT COUNT(*) AS n FROM deep_dive_requests")).toEqual([{ n: 0 }]);
    // Going with it left out goes to the default, and answers what the preview did.
    const left = await preview(env, w.ann.token, w.queued);
    const going = await start(env, w.ann.token, w.queued);
    expect(going.status).toBe(201);
    expect(going.json).toEqual(left.json);
    // The default is disconnected: the account has no default any more, and both say 409 again.
    expect((await call(env, "DELETE", `/v1/assistants/${w.helper.assistantId}`, { token: w.ann.token })).status).toBe(204);
    const after = await preview(env, w.ann.token, w.queued);
    expect(refused(after)).toBe("409 conflict");
    expect(after.json).toEqual((await start(env, w.ann.token, w.queued)).json);
  });

  it("core#260 same answer: the opening line is in the language of the request, its sentence and the title of an item that has none of its own; with neither language named, in the account's", async () => {
    const env = makeEnv();
    const LINES = {
      en: { titled: "Deep dive into this item: Tea and water", untitled: "Deep dive into this item: Text" },
      zh: { titled: "深挖这一条：Tea and water", untitled: "深挖这一条：文字" },
    };
    for (const account of ["en", "zh"] as const) {
      const ann = await signIn(env, `${account}@example.com`, account);
      const talker = await connectAssistant(env, ann, { name: `Talker ${account}`, kind: "chat", scope: "deep_dive" });
      expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { deep_dive: talker.assistantId } } })).status).toBe(200);
      const titled = await saveText(env, ann.token, "Made-up words about tea.", "Tea and water");
      const untitled = await saveText(env, ann.token, "Made-up words with no title of their own.");
      await db(env, "UPDATE items SET title = '' WHERE id = ?", untitled);
      // What the request names, and the language its answer is in. French names neither: the account's.
      for (const [named, lang] of [
        ["en", "en"],
        ["zh", "zh"],
        ["zh;q=0.2, en;q=0.9", "en"],
        ["fr", account],
      ] as const) {
        for (const [which, id] of [
          ["titled", titled],
          ["untitled", untitled],
        ] as const) {
          const label = `${account} account, the request says ${named}, the ${which} item`;
          const looked = await preview(env, ann.token, id, { lang: named });
          expect(looked.json.opening_line, label).toBe(LINES[lang][which]);
          const going = await start(env, ann.token, id, { lang: named });
          expect(looked.json, label).toEqual(going.json);
        }
      }
    }
  });
});

describe("core#260: a preview refuses what going refuses, and who may call it is what the contract says", () => {
  it("core#260 refusals: the item first (404), then the assistant (409), each with the status, the code and the words going answers with", async () => {
    const env = makeEnv();
    const w = await world(env);
    const bob = await signIn(env, "bob@example.com");
    const bobsItem = await saveText(env, bob.token, "Made-up words of another account.", "Not Ann's");
    const bobsTalker = await connectAssistant(env, bob, { name: "Bob's talker", kind: "chat", scope: "deep_dive" });
    const sorter = await connectAssistant(env, w.ann, { name: "Sorter", kind: "scheduled", steps: ["analysis"] });
    const left = await connectAssistant(env, w.ann, { name: "Left", kind: "chat", scope: "deep_dive" });
    expect((await call(env, "DELETE", `/v1/assistants/${left.assistantId}`, { token: w.ann.token })).status).toBe(204);
    const deleted = await saveText(env, w.ann.token, "Made-up words that are deleted.", "Deleted");
    expect((await call(env, "DELETE", `/v1/items/${deleted}`, { token: w.ann.token })).status).toBe(204);
    const expired = await saveText(env, w.ann.token, "Made-up words whose term ends.", "Expired");
    expect((await call(env, "PATCH", `/v1/items/${expired}`, { token: w.ann.token, body: { expiry_days: 7 } })).status).toBe(200);
    advance(8 * DAY);
    await runHourly(env);
    expect((await call(env, "GET", `/v1/items/${expired}`, { token: w.ann.token })).status).toBe(404);
    // The item the assistants are tried with is Ann's and is still there.
    expect((await call(env, "GET", `/v1/items/${w.plain}`, { token: w.ann.token })).status).toBe(200);

    const NO_ITEM = "itm_made_up_no_such_item";
    const NO_ASSISTANT = "ast_made_up_no_such_assistant";
    const rows: { what: string; item: string | undefined; assistant?: string; answer: string }[] = [
      { what: "no such item", item: NO_ITEM, answer: "404 not_found" },
      { what: "another account's item", item: bobsItem, answer: "404 not_found" },
      { what: "an item that was deleted", item: deleted, answer: "404 not_found" },
      { what: "an item whose term has ended", item: expired, answer: "404 not_found" },
      { what: "an empty item id", item: "", answer: "404 not_found" },
      { what: "no such assistant", item: w.plain, assistant: NO_ASSISTANT, answer: "409 conflict" },
      { what: "another account's assistant", item: w.plain, assistant: bobsTalker.assistantId, answer: "409 conflict" },
      { what: "an assistant that was disconnected", item: w.plain, assistant: left.assistantId, answer: "409 conflict" },
      { what: "an assistant without the step deep_dive", item: w.plain, assistant: sorter.assistantId, answer: "409 conflict" },
      { what: "an empty assistant id", item: w.plain, assistant: "", answer: "409 conflict" },
      // The item is looked at first: with neither to be had, the answer is the item's.
      { what: "no such item and no such assistant", item: NO_ITEM, assistant: NO_ASSISTANT, answer: "404 not_found" },
      { what: "another account's item and that account's assistant", item: bobsItem, assistant: bobsTalker.assistantId, answer: "404 not_found" },
      { what: "a deleted item and an assistant without the step", item: deleted, assistant: sorter.assistantId, answer: "404 not_found" },
    ];
    for (const lang of ["en", "zh"] as const) {
      for (const row of rows) {
        const label = `${row.what}, ${lang}`;
        const looked = await preview(env, w.ann.token, row.item, { assistant: row.assistant, lang });
        const going = await start(env, w.ann.token, row.item, { assistant: row.assistant, lang });
        expect(refused(looked), `${label}: the preview`).toBe(row.answer);
        expect(refused(going), `${label}: going`).toBe(row.answer);
        // The whole answer, so the sentence too, in the language of the request.
        expect(looked.json, label).toEqual(going.json);
      }
    }
    // No item named at all: 400 on both. The sentence is each one's own, one is a parameter and the other a body.
    expect(refused(await preview(env, w.ann.token, undefined))).toBe("400 bad_request");
    expect(refused(await start(env, w.ann.token, undefined))).toBe("400 bad_request");
    // The sentences are the ones going has had: the general one for what is not there, its own for no assistant.
    expect((await preview(env, w.ann.token, NO_ITEM)).json).toEqual({ error: { code: "not_found", message: "There is no such thing." } });
    expect((await preview(env, w.ann.token, w.plain, { assistant: NO_ASSISTANT, lang: "zh" })).json.error.message).toBe("还没有可以深挖的助手：先接入一只，或在助手设置里选一只缺省的。");
    // Not one of the refused calls recorded anything, on either operation, for either account.
    expect(await db(env, "SELECT COUNT(*) AS n FROM deep_dive_requests")).toEqual([{ n: 0 }]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM deep_read_queue WHERE went_at IS NOT NULL OR went_to IS NOT NULL")).toEqual([{ n: 0 }]);
  });

  it("core#260 who may call: a device that may read is let in; a device that only saves, a key of either kind, an assistant's credential and no credential are not", async () => {
    const env = makeEnv();
    const w = await world(env);
    // What the router goes by is the contract's own marks for the operation: read tier, and no key.
    const op = CONTRACT.operations.find((o) => o.operationId === "previewDeepDive")!;
    expect({ method: op.method, path: op.path, auth: op.auth, tier: op.tier, key: op.key, keySwitch: op.keySwitch, tool: op.tool }).toEqual({
      method: "GET",
      path: "/v1/deep-dive-requests/preview",
      auth: "device",
      tier: "read",
      key: null,
      keySwitch: null,
      tool: null,
    });
    const reader = await connectDevice(env, w.ann, "read");
    const saver = await connectDevice(env, w.ann, "save");
    const writer = await makeKey(env, w.ann, "writer");
    const analyzer = await makeKey(env, w.ann, "analyzer");
    const manage = await preview(env, w.ann.token, w.queued);
    expect(manage.status).toBe(200);
    const read = await preview(env, reader.token, w.queued);
    expect(read.status).toBe(200);
    expect(read.json).toEqual(manage.json);
    expect((await preview(env, saver.token, w.queued)).json).toEqual({ error: { code: "forbidden", message: "This device isn’t allowed to do that. Try again on a device with Manage permission." } });
    for (const key of [writer.key, analyzer.key]) {
      const r = await preview(env, key, w.queued);
      expect(r.status).toBe(403);
      expect(r.json).toEqual({ error: { code: "forbidden", message: "This credential's permission does not allow this." } });
    }
    for (const token of [w.helper.access, w.talker.access, "a-made-up-value-that-is-no-credential", null]) {
      expect(refused(await preview(env, token, w.queued))).toBe("401 unauthorized");
    }
    // POST on the address of the preview is no operation.
    expect((await call(env, "POST", "/v1/deep-dive-requests/preview", { token: w.ann.token, body: { item_id: w.queued } })).status).toBe(405);
    expect(await db(env, "SELECT COUNT(*) AS n FROM deep_dive_requests")).toEqual([{ n: 0 }]);
  });
});

describe("core#260: an entry that is empty or only blanks is no entry", () => {
  it("core#260 entry: `entry` and `open_url` are null for it, on a preview as on going; an address, an address with blanks around it and other words are given as before; an empty one is stored as none, any other as it was handed in", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const helper = await connectAssistant(env, ann, { name: "Helper", kind: "scheduled", steps: ["deep_read", "deep_dive"] });
    const talker = await connectAssistant(env, ann, { name: "Talker", kind: "chat", scope: "deep_dive" });
    expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { deep_read: helper.assistantId, deep_dive: helper.assistantId } } })).status).toBe(200);
    const WORDS = "Say hello to Helper in its own app.";
    const INSIDE = `Open ${ENTRY} and say hello.`;
    const TWO = `${ENTRY} ${ENTRY}/more`;
    const CAPITALS = "HTTPS://ASSISTANT.EXAMPLE/CHAT/42";
    const OTHER_SCHEME = "ftp://assistant.example/chat/42";
    const cases: { what: string; handed: string | undefined; entry: string | null; open_url: string | null }[] = [
      // Nothing in it: no entry.
      { what: "an empty string", handed: "", entry: null, open_url: null },
      { what: "one blank", handed: " ", entry: null, open_url: null },
      { what: "blanks, a tab, a line break and a wide blank", handed: "  \t\n\u3000 ", entry: null, open_url: null },
      { what: "a report that came without an entry", handed: undefined, entry: null, open_url: null },
      // Something in it: given as it always was.
      { what: "an address", handed: ENTRY, entry: ENTRY, open_url: ENTRY },
      { what: "an address with blanks around it", handed: `  ${ENTRY}\n`, entry: `  ${ENTRY}\n`, open_url: ENTRY },
      { what: "an address in capitals", handed: CAPITALS, entry: CAPITALS, open_url: CAPITALS },
      { what: "words that are no address", handed: WORDS, entry: WORDS, open_url: null },
      { what: "words with an address in them", handed: INSIDE, entry: INSIDE, open_url: null },
      { what: "two addresses", handed: TWO, entry: TWO, open_url: null },
      { what: "an address that is not http(s)", handed: OTHER_SCHEME, entry: OTHER_SCHEME, open_url: null },
    ];
    const ids: string[] = [];
    for (const [i] of cases.entries()) ids.push(await saveText(env, ann.token, `Made-up words, number ${i + 1}.`, `Item ${i + 1}`));
    // One claim takes ten items at most (`claim_max_items`): the reports are handed in six at a time.
    for (let i = 0; i < cases.length; i += 6) await report(env, ann, helper, Object.fromEntries(cases.slice(i, i + 6).map((c, k) => [ids[i + k]!, c.handed])));
    const stored = async (id: string) => (await db(env, "SELECT entry FROM deep_read_queue WHERE item_id = ?", id))[0].entry;
    const gave = (r: { json: any }) => ({ entry: r.json.entry, open_url: r.json.open_url });
    for (const [i, c] of cases.entries()) {
      const id = ids[i]!;
      // What is kept is what is given: none for an empty one, by the same rule that is asked here; any other as it was handed in.
      expect(await stored(id), `${c.what}: stored`).toBe(c.entry);
      const looked = await preview(env, ann.token, id);
      expect(looked.status, c.what).toBe(200);
      expect(gave(looked), `${c.what}: the preview`).toEqual({ entry: c.entry, open_url: c.open_url });
      const going = await start(env, ann.token, id);
      expect(going.status, c.what).toBe(201);
      expect(gave(going), `${c.what}: going`).toEqual({ entry: c.entry, open_url: c.open_url });
      expect(looked.json, c.what).toEqual(going.json);
      // Whatever came with the report, it is not the other assistant's: asked about that one, there is no entry.
      const others = [await preview(env, ann.token, id, { assistant: talker.assistantId }), await start(env, ann.token, id, { assistant: talker.assistantId })];
      expect(others.map((r) => r.status), c.what).toEqual([200, 201]);
      for (const r of others) expect(gave(r), `${c.what}: the other assistant`).toEqual({ entry: null, open_url: null });
      expect(await stored(id), `${c.what}: stored, after going`).toBe(c.entry);
    }
    // In the queue with no report yet: nobody has attached anything.
    const waiting = await saveText(env, ann.token, "Made-up words that nobody has read closely yet.", "Waiting");
    expect((await call(env, "PUT", `/v1/deep-read-queue/${waiting}`, { token: ann.token })).status).toBe(200);
    expect(await stored(waiting)).toBeNull();
    const looked = await preview(env, ann.token, waiting);
    expect(gave(looked)).toEqual({ entry: null, open_url: null });
    expect(looked.json).toEqual((await start(env, ann.token, waiting)).json);
  });
});
