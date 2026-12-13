// core#141: taking a save back ("undo") really deletes. What DELETE /v1/items/{id} leaves of an item that was just
// saved (nothing: not the row, not what hangs on it, not its file), and the ten seconds after a save in which
// nothing of the item leaves the core, so that one taken back within them was never sent anywhere.
// Every text, address, page and file here is made up; the model and the pages are stand-ins.
import { describe, expect, it } from "vitest";
import { advance, MINUTE, now, SECOND } from "../src/clock";
import { runMinute } from "../src/cron";
import type { Env } from "../src/env";
import { saveHold } from "../src/services/items";
import { applyTriageDefaults, claimWork, listWork, submitResults } from "../src/services/work";
import type { AssistantActor, UserRow } from "../src/types";
import { analysis, builtinModel, call, claim, connectAssistant, db, idem, LLM, makeEnv, PNG, saveText, sha, signIn, submit, type Outbound, type Session } from "./helpers";

/** What was on the clipboard: it must be nowhere once the save is taken back. */
const COPIED = "quartz zebra umbrella seven";
const LINK = "https://blog.example.org/quartz-zebra";

const page = (title: string, body: string) => new Response(`<html><head><title>${title}</title></head><body>${body}</body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } });
const TEA = "Steep green tea for two minutes in water of about eighty degrees, and taste it before the second cup, because the leaves give more each time they are steeped.";

/** Every table that holds `word` in any row, by name: asked of each table, not of a list the core keeps. */
async function tablesHolding(env: Env, word: string): Promise<string[]> {
  const names = (await db(env, "SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => r.name as string).filter((n) => !/^(sqlite_|_cf_|d1_)/i.test(n));
  const out: string[] = [];
  for (const name of names) {
    const rows = await db(env, `SELECT * FROM "${name}"`);
    if (JSON.stringify(rows).includes(word)) out.push(name);
  }
  return out.sort();
}

const listed = async (env: Env, token: string): Promise<string[]> => (await call(env, "GET", "/v1/items?state=today", { token })).json.items.map((i: any) => i.id).sort();

/** Whether the file store holds bytes under this key. */
async function stored(env: Env, key: string): Promise<boolean> {
  const object = await env.FILES.get(key);
  if (object) await object.arrayBuffer();
  return object !== null;
}

/** Uploads a file the way a client does. */
async function upload(env: Env, token: string, bytes: Uint8Array): Promise<string> {
  const up = await call(env, "POST", "/v1/assets", { token, body: { sha256: await sha(bytes), bytes: bytes.byteLength, content_type: "image/png" } });
  await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } });
  const done = await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token });
  if (done.status !== 204) throw new Error("upload failed " + done.text);
  return up.json.asset_id;
}

/** The file as its owner's client reaches it: the address GET /v1/assets/{id} hands out, and what answers there. */
async function addressOf(env: Env, token: string, file: string): Promise<string> {
  const r = await call(env, "GET", `/v1/assets/${file}`, { token });
  expect(r.status).toBe(200);
  return r.json.download_url;
}

describe("core#141: an item that was saved and deleted is not to be found", () => {
  it("a text: read back by its id it is 404, the list does not have it, and no table holds a word of it", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const kept = await saveText(env, ann.token, "A note about tea that stays.");
    const id = await saveText(env, ann.token, `${COPIED} is what was copied.`);
    // It is there to be found before: the question below can see it.
    const found = async (q: string) => (await call(env, "GET", `/v1/items/search?q=${encodeURIComponent(q)}`, { token: ann.token })).json.items.map((i: any) => i.id);
    expect(await tablesHolding(env, COPIED)).toEqual(["items"]);
    expect(await listed(env, ann.token)).toEqual([id, kept].sort());
    expect(await found("umbrella")).toEqual([id]);

    expect((await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);

    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).status).toBe(404);
    expect(await listed(env, ann.token)).toEqual([kept]);
    expect(await found("umbrella")).toEqual([]);
    expect(await found("tea")).toEqual([kept]);
    expect(await tablesHolding(env, COPIED)).toEqual([]);
    // Nothing that names the item is left but the answer its save was given (ids and the fixed sentence, for a
    // repeat of the same request) and the device's note of its last save: no word of the item in either.
    const naming = (await tablesHolding(env, id)).filter((t) => !["idempotency", "devices"].includes(t));
    expect(naming).toEqual([]);
    // Deleting it again finds nothing to delete.
    expect((await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(404);
  });

  it("a picture: the item is 404, the file is 404, its address is 404, and its bytes are gone from the store", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG([7, 7, 7, 1, 4, 1]);
    const file = await upload(env, ann.token, bytes);
    const saved = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "image", asset_id: file }, idem: idem() });
    expect(saved.status).toBe(201);
    const address = await addressOf(env, ann.token, file);
    expect((await call(env, "GET", address, { token: null })).status).toBe(200);
    const key = `u/${ann.userId}/${await sha(bytes)}`;
    expect(await stored(env, key)).toBe(true);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(bytes.byteLength);

    expect((await call(env, "DELETE", `/v1/items/${saved.json.item_id}`, { token: ann.token })).status).toBe(204);

    expect((await call(env, "GET", `/v1/items/${saved.json.item_id}`, { token: ann.token })).status).toBe(404);
    expect(await listed(env, ann.token)).toEqual([]);
    expect((await call(env, "GET", `/v1/assets/${file}`, { token: ann.token })).status).toBe(404);
    // The address handed out before the delete has minutes left on its signature: it answers 404 all the same.
    expect((await call(env, "GET", address, { token: null })).status).toBe(404);
    expect(await stored(env, key)).toBe(false);
    expect(await db(env, "SELECT id FROM assets WHERE user_id = ?", ann.userId)).toEqual([]);
    expect(await db(env, "SELECT item_id FROM item_attachments WHERE user_id = ?", ann.userId)).toEqual([]);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(0);
  });

  it("a text saved with a picture: both go, at once, without the hourly job", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG([9, 2, 6, 5, 3]);
    const picture = await upload(env, ann.token, bytes);
    const saved = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "text", text: `${COPIED} with a screenshot.`, attachment_ids: [picture] }, idem: idem() });
    expect(saved.status).toBe(201);
    const address = await addressOf(env, ann.token, picture);
    expect((await call(env, "GET", address, { token: null })).status).toBe(200);

    expect((await call(env, "DELETE", `/v1/items/${saved.json.item_id}`, { token: ann.token })).status).toBe(204);

    expect((await call(env, "GET", `/v1/items/${saved.json.item_id}`, { token: ann.token })).status).toBe(404);
    expect((await call(env, "GET", `/v1/assets/${picture}`, { token: ann.token })).status).toBe(404);
    expect((await call(env, "GET", address, { token: null })).status).toBe(404);
    expect(await stored(env, `u/${ann.userId}/${await sha(bytes)}`)).toBe(false);
    expect(await tablesHolding(env, COPIED)).toEqual([]);
  });

  it("a file another item still holds stays for that item, and goes with the last of them", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG([3, 1, 4, 1, 5, 9, 2]);
    const file = await upload(env, ann.token, bytes);
    const own = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "image", asset_id: file }, idem: idem() });
    const beside = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "text", text: "A note that shows the same picture.", attachment_ids: [file] }, idem: idem() });
    expect([own.status, beside.status]).toEqual([201, 201]);

    expect((await call(env, "DELETE", `/v1/items/${own.json.item_id}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "GET", `/v1/assets/${file}`, { token: ann.token })).status).toBe(200);

    expect((await call(env, "DELETE", `/v1/items/${beside.json.item_id}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "GET", `/v1/assets/${file}`, { token: ann.token })).status).toBe(404);
    expect(await stored(env, `u/${ann.userId}/${await sha(bytes)}`)).toBe(false);
  });
});

/**
 * The delete lands after the step has read the item and before it writes: `then` runs once, right before the batch
 * that follows the first statement holding `write` (the analysis's own row, or the tags sorting puts on an item).
 */
function deletedBeforeTheWrite(env: Env, then: () => Promise<unknown>, write = "INTO analyses"): Env {
  let reading = false;
  let ran = false;
  return {
    ...env,
    DB: {
      prepare: (sql: string) => {
        if (sql.includes(write)) reading = true;
        return env.DB.prepare(sql);
      },
      batch: async (statements: any[]) => {
        if (reading && !ran) {
          ran = true;
          await then();
        }
        return env.DB.batch(statements);
      },
    },
  } as unknown as Env;
}

describe("core#141: an analysis handed in as its item is deleted", () => {
  it("leaves no analysis of an item that is gone", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const helper = await connectAssistant(env, ann, { name: "Helper", kind: "scheduled", steps: ["analysis"] });
    expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { analysis: helper.assistantId } } })).status).toBe(200);
    const id = await saveText(env, ann.token, "Green tea wants cooler water.");
    advance(10 * MINUTE + SECOND);
    await runMinute(env); // the core's own defaults: the item is the helper's to analyse
    const c = await claim(env, helper.access, "analysis");
    expect(c.work.map((w: any) => w.ref)).toEqual([id]);

    let deleted = 0;
    const racing = deletedBeforeTheWrite(env, async () => {
      deleted = (await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status;
    });
    const r = await submit(racing, helper.access, c.claim_id, [analysis(id, { summary: `What ${COPIED} says about tea.` })]);

    expect(deleted).toBe(204);
    expect(r.status).toBe(200);
    expect(await db(env, "SELECT item_id FROM analyses WHERE user_id = ?", ann.userId)).toEqual([]);
    expect(await tablesHolding(env, COPIED)).toEqual([]);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).status).toBe(404);
  });

  it("is written as before for an item that is there", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const helper = await connectAssistant(env, ann, { name: "Helper", kind: "scheduled", steps: ["analysis"] });
    expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { analysis: helper.assistantId } } })).status).toBe(200);
    const id = await saveText(env, ann.token, "Green tea wants cooler water.");
    advance(10 * MINUTE + SECOND);
    await runMinute(env);
    const c = await claim(env, helper.access, "analysis");
    const r = await submit(env, helper.access, c.claim_id, [analysis(id)]);
    expect(r.json.outcomes).toEqual([{ ref: id, accepted: true }]);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.analysis.summary).toBe("A short note on brewing tea.");
    expect(await db(env, "SELECT summary, assistant_id, claim_id FROM analyses WHERE item_id = ?", id)).toEqual([{ summary: "A short note on brewing tea.", assistant_id: helper.assistantId, claim_id: c.claim_id }]);
  });
});

describe("core#141: sorting finished as its item is deleted", () => {
  // Sorting writes two tags on an item (who analyses it, how long it is kept). They hold no word of the item, only
  // a number of days and an assistant's id; all the same nothing is to hang on an item that is gone.
  const tagsOf = (env: Env, userId: string) => db(env, "SELECT item_id, kind, set_by FROM item_tags WHERE user_id = ? ORDER BY kind", userId);

  /** The core's own sorting assistant, as the built-in step acts. */
  async function sorterOf(env: Env, ann: Session): Promise<AssistantActor> {
    const own = (await db(env, "SELECT id, name FROM assistants WHERE user_id = ? AND built_in = 'dispatch'", ann.userId))[0]!;
    return { userId: ann.userId, assistantId: own.id as string, name: own.name as string, kind: "scheduled", steps: ["triage"], builtIn: "dispatch" };
  }

  /** Ann, a helper that analyses for her, and one saved text the sorting step has taken. */
  async function taken(env: Env) {
    const ann = await signIn(env);
    const helper = await connectAssistant(env, ann, { name: "Helper", kind: "scheduled", steps: ["analysis"] });
    expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { analysis: helper.assistantId } } })).status).toBe(200);
    const sorter = await sorterOf(env, ann);
    const id = await saveText(env, ann.token, `${COPIED} is what was copied.`);
    const c = await claimWork(env, sorter, "triage", 10);
    expect(c.work.map((w) => w.ref)).toEqual([id]);
    return { ann, helper, sorter, id, claimId: c.claim_id! };
  }

  it("handed in by the sorting step: no tag is left on an item that is gone", async () => {
    const env = makeEnv();
    const { ann, sorter, id, claimId } = await taken(env);

    let deleted = 0;
    const racing = deletedBeforeTheWrite(env, async () => (deleted = (await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status), "INTO item_tags");
    await submitResults(racing, sorter, claimId, [{ kind: "triage", item_id: id, assistant: "Helper" }], undefined, "en");

    expect(deleted).toBe(204);
    expect(await tagsOf(env, ann.userId)).toEqual([]);
    expect(await tablesHolding(env, COPIED)).toEqual([]);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).status).toBe(404);
  });

  it("done by the core itself when nothing sorted in time: none is left either", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const id = await saveText(env, ann.token, `${COPIED} is what was copied.`);
    const user = (await db(env, "SELECT * FROM users WHERE id = ?", ann.userId))[0] as unknown as UserRow;

    let deleted = 0;
    const racing = deletedBeforeTheWrite(env, async () => (deleted = (await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status), "INTO item_tags");
    expect(await applyTriageDefaults(racing, user, 0)).toBe(1);

    expect(deleted).toBe(204);
    expect(await tagsOf(env, ann.userId)).toEqual([]);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).status).toBe(404);
  });

  it("the tags are written as before on an item that is there, and one the user set is still left alone", async () => {
    const env = makeEnv();
    const { ann, helper, sorter, id, claimId } = await taken(env);
    const out = await submitResults(env, sorter, claimId, [{ kind: "triage", item_id: id, assistant: "Helper" }], undefined, "en");
    expect(out.outcomes).toEqual([{ ref: id, accepted: true }]);
    // (The save itself put a tag on the item, where it came from: that one is not sorting's.)
    expect((await tagsOf(env, ann.userId)).filter((t) => t.kind !== "source")).toEqual([
      { item_id: id, kind: "assistant", set_by: "triage" },
      { item_id: id, kind: "expiry", set_by: "core" },
    ]);
    expect(await db(env, "SELECT value FROM item_tags WHERE item_id = ? AND kind = 'assistant'", id)).toEqual([{ value: helper.assistantId }]);
    expect((await db(env, "SELECT dispatch_to, triaged_at IS NOT NULL AS sorted FROM items WHERE id = ?", id))[0]).toEqual({ dispatch_to: helper.assistantId, sorted: 1 });

    // A second item: the user sets how long it is kept before sorting is handed in; sorting does not write over it.
    const second = await saveText(env, ann.token, "A second note, about oolong.");
    const c = await claimWork(env, sorter, "triage", 10);
    expect(c.work.map((w) => w.ref)).toEqual([second]);
    await db(env, "INSERT INTO item_tags (item_id, user_id, kind, value, set_by) VALUES (?, ?, 'expiry', '7', 'user')", second, ann.userId);
    await submitResults(env, sorter, c.claim_id!, [{ kind: "triage", item_id: second }], undefined, "en");
    expect(await db(env, "SELECT value, set_by FROM item_tags WHERE item_id = ? AND kind = 'expiry'", second)).toEqual([{ value: "7", set_by: "user" }]);
  });
});

describe("core#141: for ten seconds after a save nothing of the item leaves the core", () => {
  type Asked = { url: string; at: number };

  /** Pages and the model behind one stand-in: every request that leaves the core is written down, with the time. */
  function world(asked: Asked[], calls: any[] = []): Outbound {
    const model = builtinModel(calls);
    return async (url, init) => {
      asked.push({ url, at: now() });
      if (url.endsWith("/v1/messages")) return model(url, init);
      return page("Quartz zebras and tea", `<p>${TEA}</p><p>${TEA}</p>`);
    };
  }

  /**
   * The wait of the hold, in a test: nothing sleeps. `meanwhile` is what happens while the save's fetch waits, and
   * then the clock is moved by as long as the wait was asked to be.
   */
  function waiting(waits: number[], meanwhile: () => Promise<unknown> = async () => {}): (ms: number) => Promise<void> {
    return async (ms) => {
      waits.push(ms);
      await meanwhile();
      advance(ms);
    };
  }

  const saveLink = (env: Env, ann: Session) => call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "link", url: LINK }, idem: idem() });

  it("the hold is ten seconds when nothing is set, and 0 turns it off", async () => {
    expect(saveHold(makeEnv({ SAVE_HOLD_SECONDS: undefined }))).toBe(10 * SECOND);
    expect(saveHold(makeEnv({ SAVE_HOLD_SECONDS: "" }))).toBe(10 * SECOND);
    expect(saveHold(makeEnv({ SAVE_HOLD_SECONDS: "0" }))).toBe(0);
    expect(saveHold(makeEnv({ SAVE_HOLD_SECONDS: "-5" }))).toBe(0);
    expect(saveHold(makeEnv({ SAVE_HOLD_SECONDS: "abc" }))).toBe(10 * SECOND);
  });

  it("a link taken back within them: no page was asked for, by anyone, and the item is gone", async () => {
    const asked: Asked[] = [];
    const waits: number[] = [];
    let env!: Env;
    let ann!: Session;
    let seen: any = null;
    let deleted = 0;
    env = makeEnv({
      SAVE_HOLD_SECONDS: "10",
      OUTBOUND: world(asked),
      // Seven seconds into the wait the person presses "undo".
      WAIT: waiting(waits, async () => {
        advance(7 * SECOND);
        seen = (await db(env, "SELECT fetch_state FROM items WHERE user_id = ?", ann.userId))[0];
        const [{ id }] = await db(env, "SELECT id FROM items WHERE user_id = ?", ann.userId);
        deleted = (await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status;
      }),
    });
    ann = await signIn(env);
    const t0 = now();

    const saved = await saveLink(env, ann);

    expect(saved.status).toBe(201);
    // The save's own fetch waited the whole hold, and the item was still waiting for its page when it was deleted.
    expect(waits).toEqual([10 * SECOND]);
    expect(seen).toEqual({ fetch_state: "pending" });
    expect(deleted).toBe(204);
    // Nothing went out: not when the wait was over, and not when the minute job ran after it.
    expect(asked).toEqual([]);
    advance(2 * MINUTE);
    await runMinute(env);
    expect(asked).toEqual([]);
    expect(now() - t0).toBeGreaterThan(2 * MINUTE);
    expect((await call(env, "GET", `/v1/items/${saved.json.item_id}`, { token: ann.token })).status).toBe(404);
    expect(await tablesHolding(env, "quartz-zebra")).toEqual([]);
  });

  it("a link that is kept: its page is asked for when the ten seconds are over, not before", async () => {
    const asked: Asked[] = [];
    const waits: number[] = [];
    let before = -1;
    const env = makeEnv({ SAVE_HOLD_SECONDS: "10", OUTBOUND: world(asked), WAIT: waiting(waits, async () => void (before = asked.length)) });
    const ann = await signIn(env);
    const t0 = now();

    const saved = await saveLink(env, ann);

    expect(waits).toEqual([10 * SECOND]);
    expect(before).toBe(0);
    expect(asked.map((a) => a.url)).toEqual([LINK]);
    expect(asked[0]!.at - t0).toBe(10 * SECOND);
    expect((await call(env, "GET", `/v1/items/${saved.json.item_id}`, { token: ann.token })).json).toMatchObject({ title: "Quartz zebras and tea", content_unavailable: false });
  });

  it("a link whose page somebody else already settled during the wait is not asked for again", async () => {
    const asked: Asked[] = [];
    let env!: Env;
    env = makeEnv({
      SAVE_HOLD_SECONDS: "10",
      OUTBOUND: world(asked),
      WAIT: waiting([], () => db(env, "UPDATE items SET fetch_state = 'failed' WHERE fetch_state = 'pending'")),
    });
    const ann = await signIn(env);
    expect((await saveLink(env, ann)).status).toBe(201);
    expect(asked).toEqual([]);
  });

  it("with the hold at 0 the page is asked for at once, as before, and nothing waits", async () => {
    const asked: Asked[] = [];
    const waits: number[] = [];
    const env = makeEnv({ SAVE_HOLD_SECONDS: "0", OUTBOUND: world(asked), WAIT: waiting(waits) });
    const ann = await signIn(env);
    const t0 = now();
    expect((await saveLink(env, ann)).status).toBe(201);
    expect(waits).toEqual([]);
    expect(asked).toEqual([{ url: LINK, at: t0 }]);
  });

  it("the minute job does not take a link's page within the hold either, however long the hold is", async () => {
    const asked: Asked[] = [];
    // The save's own fetch never comes back from its wait (the process that saved it stopped): the minute job is
    // the one that reads the page. Normally a minute after the save; never sooner than the hold.
    const env = makeEnv({ SAVE_HOLD_SECONDS: "150", OUTBOUND: world(asked), WAIT: () => Promise.reject(new Error("the process stopped")) });
    const ann = await signIn(env);
    const saved = await saveLink(env, ann);
    expect(saved.status).toBe(201);

    advance(MINUTE + SECOND);
    await runMinute(env);
    expect(asked).toEqual([]);
    advance(MINUTE + 28 * SECOND); // 149 s after the save
    await runMinute(env);
    expect(asked).toEqual([]);
    advance(SECOND); // 150 s
    await runMinute(env);
    expect(asked.map((a) => a.url)).toEqual([LINK]);

    // And with the ten seconds: the minute after the save, as it always was.
    const again: Asked[] = [];
    const usual = makeEnv({ SAVE_HOLD_SECONDS: "10", OUTBOUND: world(again), WAIT: () => Promise.reject(new Error("the process stopped")) });
    expect((await call(usual, "POST", "/v1/items", { token: ann.token, body: { kind: "link", url: LINK + "-2" }, idem: idem() })).status).toBe(201);
    advance(59 * SECOND);
    await runMinute(usual);
    expect(again).toEqual([]);
    advance(SECOND);
    await runMinute(usual);
    expect(again.map((a) => a.url)).toEqual([LINK + "-2"]);
  });

  it("a text taken back within them: the model was never sent it, then or later", async () => {
    const asked: Asked[] = [];
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, SAVE_HOLD_SECONDS: "10", OUTBOUND: world(asked, calls) });
    const ann = await signIn(env);
    const id = await saveText(env, ann.token, `${COPIED} is what was copied.`);

    // The minute job runs right after the save, and again nine seconds in: the built-in assistants take nothing.
    await runMinute(env);
    advance(9 * SECOND);
    await runMinute(env);
    expect(asked).toEqual([]);
    expect(await db(env, "SELECT claim_id, triaged_at, analysed_at FROM items WHERE id = ?", id)).toEqual([{ claim_id: null, triaged_at: null, analysed_at: null }]);
    expect(await db(env, "SELECT id FROM claims WHERE user_id = ?", ann.userId)).toEqual([]);

    expect((await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);

    advance(MINUTE);
    await runMinute(env);
    advance(11 * MINUTE);
    await runMinute(env);
    expect(asked).toEqual([]);
    expect(calls).toEqual([]);
    expect(await tablesHolding(env, COPIED)).toEqual([]);
  });

  it("a text that is kept: the built-in assistants take it once the ten seconds are over", async () => {
    const asked: Asked[] = [];
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, SAVE_HOLD_SECONDS: "10", OUTBOUND: world(asked, calls) });
    const ann = await signIn(env);
    const t0 = now();
    const id = await saveText(env, ann.token, "Green tea wants cooler water than black tea.");

    advance(10 * SECOND - 1);
    await runMinute(env);
    expect(calls).toEqual([]);
    advance(1);
    await runMinute(env);

    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(asked.every((a) => a.at - t0 >= 10 * SECOND)).toBe(true);
    expect(calls[0].request.system.startsWith("You sort")).toBe(true);
    expect(JSON.stringify(calls[0].request)).toContain(id);
    expect((await db(env, "SELECT triaged_at IS NOT NULL AS sorted, analysed_at IS NOT NULL AS analysed FROM items WHERE id = ?", id))[0]).toEqual({ sorted: 1, analysed: 1 });
  });

  it("the sorting step asked for it directly is handed nothing within them: none to sort, none listed as waiting", async () => {
    // Sorting is the core's own step; the case above reaches it through the minute job. Here the two places that
    // hand work out are asked themselves, as the core's sorting assistant asks them.
    const env = makeEnv({ SAVE_HOLD_SECONDS: "10" });
    const ann = await signIn(env);
    const own = (await db(env, "SELECT id, name FROM assistants WHERE user_id = ? AND built_in = 'dispatch'", ann.userId))[0]!;
    const sorter: AssistantActor = { userId: ann.userId, assistantId: own.id as string, name: own.name as string, kind: "scheduled", steps: ["triage"], builtIn: "dispatch" };
    const waiting = async () => (await listWork(env, sorter)).work.map((w) => `${w.kind}:${w.count}`);
    const older = await saveText(env, ann.token, "An older note about oolong.");
    advance(MINUTE);
    const id = await saveText(env, ann.token, `${COPIED} is what was copied.`);

    advance(9 * SECOND);
    expect(await waiting()).toEqual(["triage:1"]);
    expect((await claimWork(env, sorter, "triage", 10)).work.map((w) => w.ref)).toEqual([older]);
    expect((await claimWork(env, sorter, "triage", 10)).claim_id).toBeNull();

    advance(SECOND); // ten seconds after the save
    expect(await waiting()).toEqual(["triage:1"]);
    expect((await claimWork(env, sorter, "triage", 10)).work.map((w) => w.ref)).toEqual([id]);
  });

  it("is not named among the related items that go out with another item of the same site, until they are over", async () => {
    // What an assistant is given to analyse one item names the latest other items of the same site, by id and title.
    // (The page is not what this case is about: the save's wait is ended, as a stop ends it.)
    const env = makeEnv({ SAVE_HOLD_SECONDS: "10", WAIT: async () => Promise.reject(new Error("ended")) });
    const ann = await signIn(env);
    const helper = await connectAssistant(env, ann, { name: "Helper", kind: "scheduled", steps: ["analysis"] });
    const link = async (url: string, title: string) => (await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "link", url, title }, idem: idem() })).json.item_id as string;
    const older = await link(LINK, "Quartz zebras and tea");
    const before = await link(LINK + "-earlier", "An earlier page of the same site");
    advance(MINUTE);
    const id = await link(LINK + "-copied", `${COPIED} is what was copied`);
    expect([older, before, id].every((x) => typeof x === "string" && x.length > 0)).toBe(true);
    // The oldest is this assistant's to analyse, and it has taken it.
    expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { analysis: helper.assistantId } } })).status).toBe(200);
    await db(env, "UPDATE items SET triaged_at = ?, dispatch_to = ?, fetch_state = 'done' WHERE id = ?", now(), helper.assistantId, older);
    expect((await claim(env, helper.access, "analysis")).work.map((w: any) => w.ref)).toEqual([older]);
    const related = async () => {
      const r = await call(env, "GET", `/v1/assistant/items/${older}/context?for=analysis`, { token: helper.access });
      expect(r.status).toBe(200);
      return { refs: r.json.related.filter((x: any) => x.kind === "item").map((x: any) => x.ref), all: JSON.stringify(r.json) };
    };

    advance(9 * SECOND);
    const within = await related();
    expect(within.refs).toEqual([before]);
    expect(within.all).not.toContain(COPIED);
    expect(within.all).not.toContain(id);

    advance(SECOND); // ten seconds after the save
    expect((await related()).refs).toEqual([id, before]);
  });

  it("an assistant the person connected is handed nothing within them: none to analyse, none listed as waiting", async () => {
    const env = makeEnv({ SAVE_HOLD_SECONDS: "10" });
    const ann = await signIn(env);
    // (A connected assistant never sorts: that step is the core's own, and the case above is about it.)
    const helper = await connectAssistant(env, ann, { name: "Helper", kind: "scheduled", steps: ["analysis"] });
    expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { analysis: helper.assistantId } } })).status).toBe(200);
    const work = async () => (await call(env, "GET", "/v1/assistant/work", { token: helper.access })).json.work.map((w: any) => `${w.kind}:${w.count}`);
    const older = await saveText(env, ann.token, "An older note about oolong.");
    advance(MINUTE);
    const id = await saveText(env, ann.token, `${COPIED} is what was copied.`);

    // Nine seconds in, both are sorted and this assistant's to analyse (as when the person picks the assistant by
    // hand right after saving): the older one is there to take, the new one is passed by.
    advance(9 * SECOND);
    await db(env, "UPDATE items SET triaged_at = ?, dispatch_to = ? WHERE user_id = ?", now(), helper.assistantId, ann.userId);
    expect(await work()).toEqual(["analysis:1"]);
    expect((await claim(env, helper.access, "analysis")).work.map((w: any) => w.ref)).toEqual([older]);
    expect((await claim(env, helper.access, "analysis")).claim_id).toBeNull();

    advance(SECOND); // ten seconds after the save
    expect(await work()).toEqual(["analysis:1"]);
    expect((await claim(env, helper.access, "analysis")).work.map((w: any) => w.ref)).toEqual([id]);
  });
});
