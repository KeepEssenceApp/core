// A CONSTRAINT THAT MUST NOT REGRESS (web#139; the rule is a row of the table of rules in `blueprint/ke-blueprint.md`,
// Cheney's principle 30f3f1fe: whoever hands something over hears "received" at once; received and processed are said
// apart; no run ends without a word). The web page's group at the top of Today stands on this: the moment
// POST /v1/items has answered 201, the same account's GET /v1/items?state=today holds the item, with `stage` "saved".
// Nothing may come between the answer and the list: no job, no minute, no second request.
//
// If a change turns one of these red, the change is what is wrong, not the test.
import { describe, expect, it } from "vitest";
import { call, idem, makeEnv, PNG, sha, signIn } from "./helpers";

const today = async (env: any, token: string) => (await call(env, "GET", "/v1/items?state=today", { token })).json.items as { id: string; kind: string; stage: string; analysis: unknown }[];
const save = (env: any, token: string, body: unknown) => call(env, "POST", "/v1/items", { token, body, idem: idem() });

async function storedImage(env: any, token: string): Promise<string> {
  const bytes = PNG([1, 2, 3]);
  const up = await call(env, "POST", "/v1/assets", { token, body: { sha256: await sha(bytes), bytes: bytes.byteLength, content_type: "image/png" } });
  await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } });
  expect((await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token })).status).toBe(204);
  return up.json.asset_id;
}

describe("MUST NOT REGRESS (web#139): what was just saved is in Today's list at once, as `saved`", () => {
  it("MUST NOT REGRESS: a link answered 201 is in GET /v1/items?state=today in the very next request, stage `saved`, not analysed", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const saved = await save(env, ann.token, { kind: "link", url: "https://example.org/a", title: "A page" });
    expect(saved.status).toBe(201);
    expect(await today(env, ann.token)).toMatchObject([{ id: saved.json.item_id, kind: "link", stage: "saved", analysis: null }]);
  });

  it("MUST NOT REGRESS: a text answered 201 is in the list in the very next request, stage `saved`", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const saved = await save(env, ann.token, { kind: "text", text: "A thought to keep." });
    expect(saved.status).toBe(201);
    expect(await today(env, ann.token)).toMatchObject([{ id: saved.json.item_id, kind: "text", stage: "saved", analysis: null }]);
  });

  it("MUST NOT REGRESS: an image answered 201 is in the list in the very next request, stage `saved`", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const saved = await save(env, ann.token, { kind: "image", asset_id: await storedImage(env, ann.token) });
    expect(saved.status).toBe(201);
    expect(await today(env, ann.token)).toMatchObject([{ id: saved.json.item_id, kind: "image", stage: "saved", analysis: null }]);
  });

  it("MUST NOT REGRESS: each of several saves is there after its own answer, with the ones before it", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      const saved = await save(env, ann.token, { kind: "text", text: `Thought number ${n}.` });
      ids.push(saved.json.item_id);
      expect((await today(env, ann.token)).map((i) => i.id).sort()).toEqual([...ids].sort());
    }
  });

  it("MUST NOT REGRESS: a duplicate answered 200 adds no second item to the list", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const first = await save(env, ann.token, { kind: "link", url: "https://example.org/a" });
    const again = await save(env, ann.token, { kind: "link", url: "https://example.org/a" });
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ status: "duplicate", item_id: first.json.item_id });
    const list = await today(env, ann.token);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: first.json.item_id, stage: "saved" });
    // The same for a text.
    const text = await save(env, ann.token, { kind: "text", text: "Said twice." });
    expect((await save(env, ann.token, { kind: "text", text: "Said twice." })).json.status).toBe("duplicate");
    expect((await today(env, ann.token)).map((i) => i.id).sort()).toEqual([first.json.item_id, text.json.item_id].sort());
  });
});
