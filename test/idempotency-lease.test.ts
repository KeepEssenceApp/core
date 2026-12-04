// core#59: a request killed between taking its Idempotency-Key and writing leaves the key "in progress" with nobody
// to give it back. The claim is a lease: once it is older than IDEMPOTENCY_LEASE_MS a retry takes the key over. And a
// request that is in fact still at work when its key is taken over does not write a second time: the batch that
// holds its write and its answer is refused as a whole.
import { describe, expect, it } from "vitest";
import { advance } from "../src/clock";
import type { Env } from "../src/env";
import { err } from "../src/errors";
import { idempotent, IDEMPOTENCY_LEASE_MS, type Answer } from "../src/services/guard";
import { ok, type Result } from "../src/types";
import { call, db, makeEnv, sha256Hex, signIn } from "./helpers";

const REPLAY = { "Idempotent-Replay": "true" };
// What the requests of one test all send as Idempotency-Key. (Not named `key`: the secret scan reads that as a credential.)
const same = "synthetic-same-key-59";

/** A place where a request waits until the test lets it go on, and the test learns that it got there. */
function hold() {
  let open!: () => void;
  let arrive!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  const reached = new Promise<void>((r) => (arrive = r));
  return { wait, open, reached, arrive };
}

/** Takes the key and never goes on: what a kill between the claim and the write leaves behind. */
async function killedAfterClaim(env: Env, userId: string, scope: string, key: string): Promise<void> {
  await new Promise<void>((claimed) => {
    void idempotent(env, userId, scope, key, () => {
      claimed();
      return new Promise<never>(() => {});
    });
  });
}

async function fileToSave(env: Env) {
  const { token, userId } = await signIn(env, "synthetic-lease@example.invalid");
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 9]);
  const up = await call(env, "POST", "/v1/assets", { token, body: { sha256: await sha256Hex(bytes), bytes: bytes.length, content_type: "image/png" } });
  expect((await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } })).status).toBe(204);
  expect((await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token })).status).toBe(204);
  // An image has no address and no text to be recognised by: nothing but the key keeps a second save out.
  return { token, userId, request: { token, body: { kind: "image", title: "synthetic-lease-59", asset_id: up.json.asset_id }, idem: same } };
}

async function saved(env: Env, userId: string) {
  return {
    items: (await db(env, "SELECT id FROM items WHERE user_id = ? ORDER BY id", userId)).map((i) => i.id),
    refs: (await db(env, "SELECT refs FROM assets WHERE user_id = ?", userId)).map((a) => a.refs),
    counted: (await db(env, "SELECT COALESCE(SUM(saved), 0) AS n FROM daily_counts WHERE user_id = ?", userId))[0].n,
    keys: (await db(env, "SELECT status, body FROM idempotency WHERE user_id = ? AND scope = 'saveItem'", userId)).map((k) => [k.status, k.body ? JSON.parse(k.body) : null]),
  };
}

describe("core#59: a save whose key was left in progress", () => {
  it("is refused under the same key during the lease, and saved once after it", async () => {
    const env = makeEnv();
    const { userId, request } = await fileToSave(env);
    await killedAfterClaim(env, userId, "saveItem", same);
    expect(await saved(env, userId)).toEqual({ items: [], refs: [0], counted: 0, keys: [[0, null]] });

    const during = await call(env, "POST", "/v1/items", request);
    expect([during.status, during.json.error.code]).toEqual([409, "conflict"]);
    advance(IDEMPOTENCY_LEASE_MS - 1000);
    expect((await call(env, "POST", "/v1/items", request)).status).toBe(409);
    expect(await saved(env, userId)).toEqual({ items: [], refs: [0], counted: 0, keys: [[0, null]] });

    advance(2000);
    const first = await call(env, "POST", "/v1/items", request);
    expect([first.status, first.json.status, first.headers.get("idempotent-replay")]).toEqual([201, "saved", null]);
    const after = await saved(env, userId);
    expect(after).toEqual({ items: [first.json.item_id], refs: [1], counted: 1, keys: [[201, first.json]] });

    // An answer is not a lease: it is replayed after the lease as it was before.
    advance(10 * IDEMPOTENCY_LEASE_MS);
    const replay = await call(env, "POST", "/v1/items", request);
    expect([replay.status, replay.json, replay.headers.get("idempotent-replay")]).toEqual([201, first.json, "true"]);
    expect(await saved(env, userId)).toEqual(after);
  });

  it("is saved once when the first request was not dead but slow: it loses the key, writes nothing, and answers what the retry stored", async () => {
    const env = makeEnv();
    const { userId, request } = await fileToSave(env);
    // The first request has taken the key and is held just before the batch that writes the item.
    const write = hold();
    let batches = 0;
    const slow = makeEnv({
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              if (++batches === 2) {
                write.arrive();
                await write.wait;
              }
              return target.batch(statements);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    });
    const first = call(slow, "POST", "/v1/items", request);
    await write.reached;
    expect(await saved(env, userId)).toEqual({ items: [], refs: [0], counted: 0, keys: [[0, null]] });

    advance(IDEMPOTENCY_LEASE_MS + 1000);
    const retry = await call(env, "POST", "/v1/items", request);
    expect([retry.status, retry.json.status, retry.headers.get("idempotent-replay")]).toEqual([201, "saved", null]);
    const after = await saved(env, userId);
    expect(after).toEqual({ items: [retry.json.item_id], refs: [1], counted: 1, keys: [[201, retry.json]] });

    write.open();
    const late = await first;
    expect([late.status, late.json, late.headers.get("idempotent-replay")]).toEqual([201, retry.json, "true"]);
    expect(await saved(env, userId)).toEqual(after);
  });
});

describe("core#59: idempotent() when a key changes hands", () => {
  const user = "usr_synthetic_59";
  const keyRows = (env: Env, scope: string) => db(env, "SELECT status, body, created_at FROM idempotency WHERE user_id = ? AND scope = ?", user, scope);
  /** Who got a write through, in the order of their names. */
  const writers = async (env: Env, scope: string) =>
    (await db(env, "SELECT key FROM rate_limits WHERE key LIKE ? ORDER BY key", `synthetic-59:${scope}:%`)).map((r) => (r.key as string).split(":")[2]);
  /** A request as the callers of idempotent() make them: one write and the key's answer in one batch. It waits at `at` first. */
  const request = (env: Env, scope: string, who: string, at?: ReturnType<typeof hold>) => async (answer: Answer): Promise<Result> => {
    at?.arrive();
    await at?.wait;
    const result = ok({ by: who }, 201);
    await env.DB.batch([env.DB.prepare("INSERT INTO rate_limits (key, win, count, expires_at) VALUES (?, 0, 1, 0)").bind(`synthetic-59:${scope}:${who}`), answer(result)]);
    return result;
  };

  it("a retry inside the lease is refused, a retry after it runs, and two retries after it run once between them", async () => {
    const env = makeEnv();
    await killedAfterClaim(env, user, "dead", same);
    await expect(idempotent(env, user, "dead", same, request(env, "dead", "early"))).rejects.toMatchObject({ code: "conflict", status: 409 });
    advance(IDEMPOTENCY_LEASE_MS);
    await expect(idempotent(env, user, "dead", same, request(env, "dead", "early"))).rejects.toMatchObject({ code: "conflict", status: 409 });
    expect(await writers(env, "dead")).toEqual([]);
    advance(1);
    const both = await Promise.allSettled([idempotent(env, user, "dead", same, request(env, "dead", "one")), idempotent(env, user, "dead", same, request(env, "dead", "other"))]);
    const [winner, ...more] = await writers(env, "dead");
    expect(more).toEqual([]);
    expect(["one", "other"]).toContain(winner);
    // The one that did not run was refused, or came late enough to get the winner's answer.
    for (const outcome of both) {
      if (outcome.status === "fulfilled") expect(outcome.value).toMatchObject({ status: 201, body: { by: winner } });
      else expect(outcome.reason).toMatchObject({ code: "conflict", status: 409 });
    }
    expect((await keyRows(env, "dead")).map((k) => [k.status, JSON.parse(k.body)])).toEqual([[201, { by: winner }]]);
  });

  it("a request that lost its key to a retry still at work is refused, writes nothing, and leaves the retry's claim alone", async () => {
    const env = makeEnv();
    const a = hold();
    const b = hold();
    const first = idempotent(env, user, "both", same, request(env, "both", "first", a));
    await a.reached;
    advance(IDEMPOTENCY_LEASE_MS + 1000);
    const second = idempotent(env, user, "both", same, request(env, "both", "second", b));
    await b.reached;
    const claim = await keyRows(env, "both");
    expect(claim.map((k) => k.status)).toEqual([0]);

    a.open();
    await expect(first).rejects.toMatchObject({ code: "conflict", status: 409 });
    expect(await keyRows(env, "both")).toEqual(claim);
    expect(await writers(env, "both")).toEqual([]);

    b.open();
    expect(await second).toEqual({ status: 201, body: { by: "second" } });
    expect(await writers(env, "both")).toEqual(["second"]);
    expect((await keyRows(env, "both")).map((k) => [k.status, JSON.parse(k.body)])).toEqual([[201, { by: "second" }]]);
  });

  it("a request whose key was taken over and given back writes once, and its answer is under the key", async () => {
    const env = makeEnv();
    const a = hold();
    const first = idempotent(env, user, "back", same, request(env, "back", "first", a));
    await a.reached;
    advance(IDEMPOTENCY_LEASE_MS + 1000);
    // The retry takes the key over, fails before it writes, and gives the key back: there is no row now.
    await expect(
      idempotent(env, user, "back", same, async () => {
        throw err("bad_request");
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(await keyRows(env, "back")).toEqual([]);

    a.open();
    expect(await first).toEqual({ status: 201, body: { by: "first" } });
    expect(await writers(env, "back")).toEqual(["first"]);
    // The write is in, so the key must hold its answer: the next request under the key does not run.
    expect(await idempotent(env, user, "back", same, request(env, "back", "third"))).toEqual({ status: 201, body: { by: "first" }, headers: REPLAY });
    expect(await writers(env, "back")).toEqual(["first"]);
  });

  it("a request that lost its key after the retry had answered gets the retry's answer", async () => {
    const env = makeEnv();
    const a = hold();
    const first = idempotent(env, user, "late", same, request(env, "late", "first", a));
    await a.reached;
    advance(IDEMPOTENCY_LEASE_MS + 1000);
    expect(await idempotent(env, user, "late", same, request(env, "late", "second"))).toEqual({ status: 201, body: { by: "second" } });
    a.open();
    expect(await first).toEqual({ status: 201, body: { by: "second" }, headers: REPLAY });
    expect(await writers(env, "late")).toEqual(["second"]);
  });
});
