// core#39: what a request writes and the answer of its Idempotency-Key are stored together, so a retry under the
// same key never writes a second time. The first two cases are QA's (normal and fault) from the issue; the rest
// hold the other three callers of idempotent(), and idempotent() itself, to the same rule.
import { describe, expect, it } from "vitest";
import { analysis, call, claim, coreTriage, db, makeEnv, saveText, sha256Hex, signIn, withHelper, type Reply } from "./helpers";
import type { Env } from "../src/env";
import { err } from "../src/errors";
import { advance } from "../src/clock";
import { idempotent, IDEMPOTENCY_LEASE_MS, STORE_ANSWER, type Answer } from "../src/services/guard";
import { ok } from "../src/types";

async function setupFile(env: Env) {
  const { token, userId } = await signIn(env, "synthetic-marker@example.invalid");
  const bytes = new TextEncoder().encode("# Synthetic QA fixture\n\nA paper observatory.\n");
  const mime = "text/markdown";
  const up = await call(env, "POST", "/v1/assets", {
    token, body: { sha256: await sha256Hex(bytes), bytes: bytes.length, content_type: mime },
  });
  expect(up.json.status).toBe("upload");
  const put = await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": mime } });
  expect(put.status).toBe(204);
  expect((await call(env, "POST", "/v1/assets/" + up.json.asset_id + "/complete", { token })).status).toBe(204);
  return { token, userId, body: { kind: "file", title: "synthetic-repeat-123.md", asset_id: up.json.asset_id } };
}

async function snapshot(env: Env, userId: string) {
  const items = await db(env, "SELECT id, asset_id FROM items WHERE user_id=? ORDER BY id", userId);
  const markers = await db(env, "SELECT key_hash, status, body FROM idempotency WHERE user_id=? AND scope='saveItem'", userId);
  const assets = await db(env, "SELECT id, refs FROM assets WHERE user_id=?", userId);
  return { items, markers, assets };
}

function record(phase: string, rows: Awaited<ReturnType<typeof snapshot>>, reply?: Reply) {
  console.log("QA_MARKER " + JSON.stringify({ phase, ...rows, response: reply && {
    status: reply.status, body: reply.json, replay: reply.headers.get("idempotent-replay"),
  } }));
}

// What the save and its retry both send as Idempotency-Key. (Not named `key`: the secret scan before a commit reads that as a credential.)
const same = "synthetic-same-key-t49";
// The statement that stores a key's answer, taken from the code so that this file follows it (core#59 changed it).
const finishSql = STORE_ANSWER;

interface Fault {
  /** How many times the statement fails. QA's case is once. */
  times?: number;
  /** D1 stores what it was given and the call fails all the same: its answer never arrives. */
  stored?: boolean;
  onFailure?: () => Promise<void>;
}

/**
 * Return original D1 statements for every operation except the armed one: the statement that stores a key's answer.
 * That statement fails wherever it runs: alone through run(), or as one of a batch(), where D1 stores nothing of
 * the batch (a batch is all or nothing).
 */
function failFinish(real: D1Database, fault: Fault = {}) {
  let left = fault.times ?? 1;
  let injected = 0;
  // How the statement was run, failed or not: on its own, or as one of a batch.
  const ran = { alone: 0, batched: 0 };
  const armed = new WeakSet<object>();
  const fail = async (really: () => Promise<unknown>): Promise<never> => {
    left--;
    injected++;
    if (fault.stored) await really();
    await fault.onFailure?.();
    throw new Error("QA synthetic single marker write failure");
  };
  const DB = new Proxy(real, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => {
        const statement = target.prepare(sql);
        if (sql !== finishSql) return statement;
        return { bind(...args: unknown[]) {
          const bound = statement.bind(...args);
          const run = bound.run.bind(bound);
          armed.add(bound);
          bound.run = (() => (ran.alone++, left > 0 ? fail(run) : run())) as typeof bound.run;
          return bound;
        } };
      };
      if (prop === "batch") return (statements: D1PreparedStatement[]) => {
        if (!statements.some((s) => armed.has(s))) return target.batch(statements);
        ran.batched++;
        return left > 0 ? fail(() => target.batch(statements)) : target.batch(statements);
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { DB, injected: () => injected, ran };
}

it("normal submission and one equal-key retry retain the first receipt and one item", async () => {
  const env = makeEnv();
  const { token, userId, body } = await setupFile(env);
  const request = { token, body, idem: same };
  const initial = await snapshot(env, userId);
  record("control-before", initial);
  expect([initial.items.length, initial.markers.length]).toEqual([0, 0]);
  const first = await call(env, "POST", "/v1/items", request);
  const committed = await snapshot(env, userId);
  record("control-committed", committed, first);
  expect(first.status).toBe(201);
  expect(committed.items.map(i => i.id)).toEqual([first.json.item_id]);
  expect(committed.markers.map(m => [m.status, JSON.parse(m.body)])).toEqual([[201, first.json]]);
  const retry = await call(env, "POST", "/v1/items", request);
  const after = await snapshot(env, userId);
  record("control-retry", after, retry);
  expect(retry.status).toBe(first.status);
  expect(retry.json).toEqual(first.json);
  expect(retry.headers.get("idempotent-replay")).toBe("true");
  expect(after).toEqual(committed);
});

it("one marker write failure and one equal-key retry leave at most one saved file item", async () => {
  const env = makeEnv();
  const { token, userId, body } = await setupFile(env);
  const request = { token, body, idem: same };
  const initial = await snapshot(env, userId);
  record("fault-before", initial);
  expect([initial.items.length, initial.markers.length]).toEqual([0, 0]);
  const fault = failFinish(env.DB, { onFailure: async () => record("fault-at-marker-write", await snapshot(env, userId)) });
  const faulty = makeEnv({ DB: fault.DB });
  const first = await call(faulty, "POST", "/v1/items", request);
  const returned = await snapshot(env, userId);
  record("fault-returned", returned, first);
  const retry = await call(faulty, "POST", "/v1/items", request);
  const after = await snapshot(env, userId);
  record("fault-retry", after, retry);
  expect(fault.injected()).toBe(1);
  expect(after.items.length, "same logical save must not create a second file item").toBeLessThanOrEqual(1);
  // What is accepted: exactly one file item, one reference to its file, one key row.
  expect(after.items.map(i => i.id)).toEqual([retry.json.item_id]);
  expect(after.assets.map(a => a.refs)).toEqual([1]);
  expect(after.markers.map(m => [m.status, JSON.parse(m.body)])).toEqual([[201, retry.json]]);
  // The statement is one of the item's batch, so its failure stores nothing: "not saved" is true, and the key is free.
  expect(first.status).toBe(500);
  expect([returned.items.length, returned.markers.length, returned.assets.map(a => a.refs)]).toEqual([0, 0, [0]]);
  expect([retry.status, retry.json.status, retry.headers.get("idempotent-replay")]).toEqual([201, "saved", null]);
  // The same key once more is the replay of that one item.
  const again = await call(faulty, "POST", "/v1/items", request);
  expect([again.status, again.json, again.headers.get("idempotent-replay")]).toEqual([201, retry.json, "true"]);
  expect(await snapshot(env, userId)).toEqual(after);
});

describe("core#39: the write and the key's answer are stored together", () => {
  it("a file save that D1 stored although the call failed is answered as saved, and the retry replays it", async () => {
    const env = makeEnv();
    const { token, userId, body } = await setupFile(env);
    const request = { token, body, idem: same };
    const fault = failFinish(env.DB, { stored: true });
    const faulty = makeEnv({ DB: fault.DB });
    const first = await call(faulty, "POST", "/v1/items", request);
    const committed = await snapshot(env, userId);
    const retry = await call(faulty, "POST", "/v1/items", request);
    expect(fault.injected()).toBe(1);
    expect([first.status, first.json.status]).toEqual([201, "saved"]);
    expect(committed.items.map(i => i.id)).toEqual([first.json.item_id]);
    expect(committed.assets.map(a => a.refs)).toEqual([1]);
    expect(committed.markers.map(m => [m.status, JSON.parse(m.body)])).toEqual([[201, first.json]]);
    expect([retry.status, retry.json, retry.headers.get("idempotent-replay")]).toEqual([201, first.json, "true"]);
    expect(await snapshot(env, userId)).toEqual(committed);
  });

  it("every caller that writes stores the answer once, as one of the batch that writes, and never in a statement of its own", async () => {
    const env = makeEnv();
    const { ann, helper } = await withHelper(env);
    const itemId = await saveText(env, ann.token, "Green tea likes cooler water.");
    await coreTriage(env);
    const c = await claim(env, helper.access, "analysis");
    const watch = failFinish(env.DB, { times: 0 });
    const watched = makeEnv({ DB: watch.DB });
    const sent: [string, Reply][] = [
      ["saveItem", await call(watched, "POST", "/v1/items", { token: ann.token, body: { kind: "text", text: "Black tea does not." }, idem: "synthetic-once-item-39" })],
      ["pasteNote", await call(watched, "POST", "/v1/notes", { token: ann.token, body: { title: "What I learnt", body: "Shorter steeping.", item_id: itemId }, idem: "synthetic-once-paste-39" })],
      ["saveNote", await call(watched, "POST", "/v1/assistant/notes", { token: helper.access, body: { title: "What came out of it", body: "Cooler water." }, idem: "synthetic-once-note-39" })],
      ["submitResult", await call(watched, "POST", `/v1/assistant/claims/${c.claim_id}/submit`, { token: helper.access, body: { results: c.work.map((w: any) => analysis(w.ref)) }, idem: "synthetic-once-submit-39" })],
    ];
    expect(sent.map(([name, reply]) => [name, reply.status])).toEqual([["saveItem", 201], ["pasteNote", 201], ["saveNote", 201], ["submitResult", 200]]);
    expect(watch.ran).toEqual({ alone: 0, batched: 4 });
    expect(watch.injected()).toBe(0);
  });

  it("a duplicate writes nothing, so its answer is stored on its own: one failure is tried again, and a lasting one never gives the key back", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const link = { kind: "link", url: "https://example.org/tea", title: "Tea", text: "Green tea likes cooler water." };
    const original = await call(env, "POST", "/v1/items", { token: ann.token, body: link, idem: "synthetic-original-39" });
    expect(original.status).toBe(201);
    const rows = async (k: string) =>
      db(env, "SELECT status, body FROM idempotency WHERE user_id = ? AND scope = 'saveItem' AND key_hash = ?", ann.userId, await sha256Hex(k));

    // The answer fails once: the second try stores it, and the same key replays it.
    const once = failFinish(env.DB);
    const first = await call(makeEnv({ DB: once.DB }), "POST", "/v1/items", { token: ann.token, body: link, idem: "synthetic-duplicate-once-39" });
    expect(once.injected()).toBe(1);
    expect([first.status, first.json.status, first.json.item_id]).toEqual([200, "duplicate", original.json.item_id]);
    expect((await rows("synthetic-duplicate-once-39")).map((r) => [r.status, JSON.parse(r.body)])).toEqual([[200, first.json]]);
    const replay = await call(env, "POST", "/v1/items", { token: ann.token, body: link, idem: "synthetic-duplicate-once-39" });
    expect([replay.status, replay.json, replay.headers.get("idempotent-replay")]).toEqual([200, first.json, "true"]);

    // The answer fails both times: the caller still hears what happened, the key stays taken, and a retry is refused.
    const twice = failFinish(env.DB, { times: 2 });
    const lost = await call(makeEnv({ DB: twice.DB }), "POST", "/v1/items", { token: ann.token, body: link, idem: "synthetic-duplicate-twice-39" });
    expect(twice.injected()).toBe(2);
    expect([lost.status, lost.json.status, lost.json.item_id]).toEqual([200, "duplicate", original.json.item_id]);
    expect(await rows("synthetic-duplicate-twice-39")).toEqual([{ status: 0, body: null }]);
    const refused = await call(env, "POST", "/v1/items", { token: ann.token, body: link, idem: "synthetic-duplicate-twice-39" });
    expect([refused.status, refused.json.error.code]).toEqual([409, "conflict"]);
    expect(await db(env, "SELECT id FROM items WHERE user_id = ?", ann.userId)).toEqual([{ id: original.json.item_id }]);
    // core#59: the key stays taken for the lease, not for 7 days. After it the same key runs the request again,
    // which is safe because the first run wrote nothing: it is the same duplicate, and now its answer is stored.
    advance(IDEMPOTENCY_LEASE_MS + 1000);
    const later = await call(env, "POST", "/v1/items", { token: ann.token, body: link, idem: "synthetic-duplicate-twice-39" });
    expect([later.status, later.json, later.headers.get("idempotent-replay")]).toEqual([200, lost.json, null]);
    expect((await rows("synthetic-duplicate-twice-39")).map((r) => [r.status, JSON.parse(r.body)])).toEqual([[200, lost.json]]);
    expect(await db(env, "SELECT id FROM items WHERE user_id = ?", ann.userId)).toEqual([{ id: original.json.item_id }]);
  });

  // The other three callers. `stored: false` is QA's fault (the statement fails, D1 stores nothing of its batch);
  // `stored: true` is D1 storing the batch while the call fails.
  for (const stored of [false, true]) {
    const how = stored ? "D1 stored it although the call failed" : "the answer's statement failed";
    const check = (first: Reply, retry: Reply, status: number) => {
      expect(retry.status).toBe(status);
      if (stored) {
        expect([first.status, first.json]).toEqual([status, retry.json]);
        expect(retry.headers.get("idempotent-replay")).toBe("true");
      } else {
        expect([first.status, first.json.error.code]).toEqual([500, "server_error"]);
        expect(retry.headers.get("idempotent-replay")).toBeNull();
      }
    };

    it(`pasteNote, ${how}: one note after the save and its same-key retry`, async () => {
      const env = makeEnv();
      const ann = await signIn(env);
      const itemId = await saveText(env, ann.token, "Green tea likes cooler water.");
      const fault = failFinish(env.DB, { stored });
      const faulty = makeEnv({ DB: fault.DB });
      const request = { token: ann.token, body: { title: "What I learnt", body: "Shorter steeping.", item_id: itemId }, idem: "synthetic-paste-note-39" };
      const first = await call(faulty, "POST", "/v1/notes", request);
      const retry = await call(faulty, "POST", "/v1/notes", request);
      expect(fault.injected()).toBe(1);
      check(first, retry, 201);
      expect(await db(env, "SELECT id FROM notes WHERE user_id = ?", ann.userId)).toEqual([{ id: retry.json.id }]);
      expect(await db(env, "SELECT SUM(notes) AS n FROM daily_counts WHERE user_id = ?", ann.userId)).toEqual([{ n: 1 }]);
      // The quick-find index is written after the batch, best effort: a call that failed never gets that far.
      if (!stored) expect(await db(env, "SELECT note_id FROM notes_fts WHERE user_id = ?", ann.userId)).toEqual([{ note_id: retry.json.id }]);
      expect(await db(env, "SELECT status FROM idempotency WHERE user_id = ? AND scope = 'pasteNote'", ann.userId)).toEqual([{ status: 201 }]);
    });

    it(`saveNote, ${how}: one note after the save and its same-key retry`, async () => {
      const env = makeEnv();
      const { ann, helper } = await withHelper(env);
      const fault = failFinish(env.DB, { stored });
      const faulty = makeEnv({ DB: fault.DB });
      const request = { token: helper.access, body: { title: "What came out of it", body: "Cooler water." }, idem: "synthetic-save-note-39" };
      const first = await call(faulty, "POST", "/v1/assistant/notes", request);
      const retry = await call(faulty, "POST", "/v1/assistant/notes", request);
      expect(fault.injected()).toBe(1);
      check(first, retry, 201);
      expect(await db(env, "SELECT id FROM notes WHERE user_id = ?", ann.userId)).toEqual([{ id: retry.json.id }]);
      expect(await db(env, "SELECT SUM(notes) AS n FROM daily_counts WHERE user_id = ?", ann.userId)).toEqual([{ n: 1 }]);
      expect(await db(env, "SELECT scope, status FROM idempotency WHERE user_id = ? AND scope LIKE 'saveNote:%'", ann.userId)).toEqual([
        { scope: `saveNote:${helper.assistantId}`, status: 201 },
      ]);
    });

    it(`submitResult, ${how}: one hand-in on record after the submission and its same-key retry`, async () => {
      const env = makeEnv();
      const { ann, helper } = await withHelper(env);
      await saveText(env, ann.token, "Green tea likes cooler water.");
      await coreTriage(env);
      const c = await claim(env, helper.access, "analysis");
      const fault = failFinish(env.DB, { stored });
      const faulty = makeEnv({ DB: fault.DB });
      const request = {
        token: helper.access,
        body: { results: c.work.map((w: any) => analysis(w.ref)), usage: { model: "synthetic-model", input_tokens: 120, output_tokens: 40, calls: 1 } },
        idem: "synthetic-submit-39",
      };
      const first = await call(faulty, "POST", `/v1/assistant/claims/${c.claim_id}/submit`, request);
      const retry = await call(faulty, "POST", `/v1/assistant/claims/${c.claim_id}/submit`, request);
      expect(fault.injected()).toBe(1);
      check(first, retry, 200);
      expect(retry.json.outcomes).toEqual([{ ref: c.work[0].ref, accepted: true }]);
      // The hand-in is counted once: one usage record, one analysis, one count of the day.
      expect(await db(env, "SELECT input_tokens, output_tokens, calls, items FROM usage_records WHERE user_id = ? AND claim_id = ?", ann.userId, c.claim_id)).toEqual([
        { input_tokens: 120, output_tokens: 40, calls: 1, items: 1 },
      ]);
      expect(await db(env, "SELECT COUNT(*) AS n FROM analyses WHERE user_id = ?", ann.userId)).toEqual([{ n: 1 }]);
      expect(await db(env, "SELECT SUM(analysed) AS n FROM daily_counts WHERE user_id = ?", ann.userId)).toEqual([{ n: 1 }]);
      expect(await db(env, "SELECT status FROM claims WHERE id = ?", c.claim_id)).toEqual([{ status: "done" }]);
      expect(await db(env, "SELECT status FROM idempotency WHERE user_id = ? AND scope LIKE 'submitResult:%'", ann.userId)).toEqual([{ status: 200 }]);
    });
  }

  it("idempotent(): once the function has returned the key is never given back, whether or not it used a batch", async () => {
    const env = makeEnv();
    const user = "usr_synthetic_39";
    const rows = (scope: string) => db(env, "SELECT status, body FROM idempotency WHERE user_id = ? AND scope = ?", user, scope);
    let runs = 0;
    const plain = async () => ok({ run: ++runs });

    // The answer cannot be stored at all: the caller gets the result, the key stays taken, a retry does not run it.
    const never = makeEnv({ DB: failFinish(env.DB, { times: 2 }).DB });
    expect(await idempotent(never, user, "plain", "synthetic-guard-key-1", plain)).toEqual({ status: 200, body: { run: 1 } });
    expect(await rows("plain")).toEqual([{ status: 0, body: null }]);
    await expect(idempotent(env, user, "plain", "synthetic-guard-key-1", plain)).rejects.toMatchObject({ code: "conflict", status: 409 });
    expect(runs).toBe(1);

    // A function that fails before it wrote gives the key back: the same key runs it again (unchanged).
    let tries = 0;
    const failing = async () => {
      if (++tries === 1) throw err("bad_request");
      return ok({ try: tries });
    };
    await expect(idempotent(env, user, "failing", "synthetic-guard-key-2", failing)).rejects.toMatchObject({ code: "bad_request" });
    expect(await rows("failing")).toEqual([]);
    expect(await idempotent(env, user, "failing", "synthetic-guard-key-2", failing)).toEqual({ status: 200, body: { try: 2 } });
    expect(await idempotent(env, user, "failing", "synthetic-guard-key-2", failing)).toEqual({ status: 200, body: { try: 2 }, headers: { "Idempotent-Replay": "true" } });
    expect(tries).toBe(2);

    // A function that fails after its batch was stored: the key has the answer, so it is not given back and not run again.
    let writes = 0;
    const late = async (answer: Answer) => {
      writes++;
      await env.DB.batch([answer(ok({ write: writes }, 201))]);
      throw new Error("synthetic failure after the batch");
    };
    expect(await idempotent(env, user, "late", "synthetic-guard-key-3", late)).toEqual({ status: 201, body: { write: 1 } });
    expect(await idempotent(env, user, "late", "synthetic-guard-key-3", late)).toEqual({ status: 201, body: { write: 1 }, headers: { "Idempotent-Replay": "true" } });
    expect(writes).toBe(1);
  });
});
