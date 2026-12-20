// How long a name among the devices may be (core#207): every entry of `listDevices` says it (`name_max`), and the
// number an entry says is the number `updateDevice` holds that entry to. A page limits its rename field to it and
// does not work out which sort of entry it has: a `writer` key the user made and a device with the save tier are
// both client entries with `key_id`, held to 40 and to 60.
//
// Every key here is made by the core while the test runs. No key is written in this file.
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import raw from "../contract/openapi.yaml?raw";
import { LIMITS, type Env } from "../src/env";
import { CONTRACT } from "../src/generated/contract";
import { check } from "../src/validate";
import { call, connectAssistant, connectDevice, invite, loginCode, makeEnv, makeKey, signIn, TZ, type Session } from "./helpers";

const doc = parse(raw);

function deref(node: any, seen: string[] = []): any {
  if (Array.isArray(node)) return node.map((n) => deref(n, seen));
  if (node === null || typeof node !== "object") return node;
  if (typeof node.$ref === "string") {
    if (seen.includes(node.$ref)) throw new Error("circular $ref " + node.$ref);
    const target = node.$ref.replace(/^#\//, "").split("/").reduce((o: any, k: string) => o[k], doc);
    return deref(target, [...seen, node.$ref]);
  }
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, deref(v, seen)]));
}

/** What the contract says a device is. */
const DEVICE = deref(doc.components.schemas.Device);

/** The body of `updateDevice` as the core holds requests against it: the one place the 60 of a device's name is. */
const BODY_NAME = CONTRACT.operations.find((op) => op.operationId === "updateDevice")!.body!.properties.name;

/** One entry of each sort `listDevices` has, on one account. */
async function world() {
  const env = makeEnv();
  const ann = await signIn(env); // the browser signed in: a device with the manage tier
  const reader = await connectDevice(env, ann, "read"); // a device that is no key
  const old = await connectDevice(env, ann, "save", "shortcut"); // a device connected earlier, listed as a `writer` key
  const writer = await makeKey(env, ann, "writer"); // made with `createKey`: an entry under the id of the key
  const analyzer = await makeKey(env, ann, "analyzer"); // made with `createKey`: its entry is the assistant
  const helper = await connectAssistant(env, ann, { name: "Helper" }); // an assistant that is no key
  const ids = {
    browser: ann.deviceId,
    reader: reader.deviceId,
    old: old.deviceId,
    writer: writer.id,
    analyzer: analyzer.view.assistant_id as string,
    helper: helper.assistantId,
  };
  return { env, ann, ids };
}

type Sort = keyof Awaited<ReturnType<typeof world>>["ids"];
const SORTS: Sort[] = ["browser", "reader", "old", "writer", "analyzer", "helper"];

async function entries(env: Env, ann: Session, ids: Record<Sort, string>): Promise<Record<Sort, any>> {
  const r = await call(env, "GET", "/v1/devices", { token: ann.token });
  expect(r.status).toBe(200);
  expect(r.json.devices).toHaveLength(SORTS.length);
  return Object.fromEntries(SORTS.map((s) => [s, r.json.devices.find((d: any) => d.id === ids[s])])) as Record<Sort, any>;
}

const rename = (env: Env, ann: Session, id: string, name: string) => call(env, "PATCH", `/v1/devices/${id}`, { token: ann.token, body: { name } });

/** A name of `n` characters, each of three bytes, and not the name of another sort of entry. */
const named = (sort: Sort, n: number) => "甲乙丙丁戊己"[SORTS.indexOf(sort)].repeat(n);

describe("K30 name_max: an entry among the devices says how long its name may be", () => {
  it("K30 name_max: a key made with createKey says 40 and a device says 60, though the two are alike in every other field", async () => {
    const { env, ann, ids } = await world();
    const of = await entries(env, ann, ids);
    // The two a page cannot tell apart: client entries with the save tier and `key_id`.
    expect(of.old).toMatchObject({ category: "client", tier: "save", key_id: ids.old, client: "shortcut", name_max: 60 });
    expect(of.writer).toMatchObject({ category: "client", tier: "save", key_id: ids.writer, name_max: 40 });
    // The assistant that stands for an `analyzer` key is a key made with `createKey` too.
    expect(of.analyzer).toMatchObject({ category: "assistant", name_max: 40 });
    expect(of.analyzer.key_id).toMatch(/^key_/);
    // Every other entry: a device that is no key, and an assistant that is no key.
    expect(of.browser).toMatchObject({ category: "client", tier: "manage", this_device: true, name_max: 60 });
    expect(of.reader).toMatchObject({ category: "client", tier: "read", name_max: 60 });
    expect(of.helper).toMatchObject({ category: "assistant", name_max: 60 });
    expect(of.helper.key_id ?? null).toBeNull();
    expect(Object.fromEntries(SORTS.map((s) => [s, of[s].name_max]))).toEqual({ browser: 60, reader: 60, old: 60, writer: 40, analyzer: 40, helper: 60 });
    // The two numbers are the contract's: the limit of a key's name, and the limit of the body of `updateDevice`.
    expect([LIMITS.key_name_max_chars, BODY_NAME.maxLength]).toEqual([40, 60]);
  });

  it("K30 name_max: a name of exactly name_max characters is taken and one more character is 400, for every sort of entry", async () => {
    const { env, ann, ids } = await world();
    const before = await entries(env, ann, ids);
    for (const sort of SORTS) {
      const max: number = before[sort].name_max;
      const full = named(sort, max);
      const taken = await rename(env, ann, ids[sort], full);
      expect([sort, taken.status, taken.json.name, taken.json.name_max]).toEqual([sort, 200, full, max]);
      const over = await rename(env, ann, ids[sort], full + full[0]);
      expect([sort, over.status, over.json.error?.code]).toEqual([sort, 400, "bad_request"]);
    }
    // What was refused changed nothing: every entry has the longest name it may have, and says the same limit.
    const after = await entries(env, ann, ids);
    expect(Object.fromEntries(SORTS.map((s) => [s, after[s].name]))).toEqual(Object.fromEntries(SORTS.map((s) => [s, named(s, before[s].name_max)])));
    expect(Object.fromEntries(SORTS.map((s) => [s, after[s].name_max]))).toEqual(Object.fromEntries(SORTS.map((s) => [s, before[s].name_max])));
  });

  it("K30 name_max: the number is not written twice: moving a limit of the contract moves what an entry says and what is refused together", async () => {
    const { env, ann, ids } = await world();
    const said = async () => {
      const of = await entries(env, ann, ids);
      return Object.fromEntries(SORTS.map((s) => [s, of[s].name_max]));
    };
    const edge = async (sort: Sort, max: number) => {
      const taken = await rename(env, ann, ids[sort], named(sort, max));
      const over = await rename(env, ann, ids[sort], named(sort, max + 1));
      return [taken.status, over.status];
    };
    const key = LIMITS.key_name_max_chars;
    const body = BODY_NAME.maxLength;
    try {
      // The limit of a key's name: only the entries of keys made with `createKey` follow it.
      LIMITS.key_name_max_chars = 12;
      expect(await said()).toEqual({ browser: 60, reader: 60, old: 60, writer: 12, analyzer: 12, helper: 60 });
      expect([await edge("writer", 12), await edge("analyzer", 12), await edge("old", 60)]).toEqual([[200, 400], [200, 400], [200, 400]]);
      LIMITS.key_name_max_chars = key;
      // The limit of the body: every other entry follows it, and a key made with `createKey` keeps its shorter one.
      BODY_NAME.maxLength = 50;
      expect(await said()).toEqual({ browser: 50, reader: 50, old: 50, writer: 40, analyzer: 40, helper: 50 });
      expect([await edge("old", 50), await edge("helper", 50), await edge("browser", 50), await edge("writer", 40)]).toEqual([[200, 400], [200, 400], [200, 400], [200, 400]]);
      // Shorter than the limit of a key's name, the body is what holds a key made with `createKey` as well.
      BODY_NAME.maxLength = 30;
      expect(await said()).toEqual({ browser: 30, reader: 30, old: 30, writer: 30, analyzer: 30, helper: 30 });
      expect([await edge("writer", 30), await edge("analyzer", 30)]).toEqual([[200, 400], [200, 400]]);
    } finally {
      LIMITS.key_name_max_chars = key;
      BODY_NAME.maxLength = body;
    }
    expect(await said()).toEqual({ browser: 60, reader: 60, old: 60, writer: 40, analyzer: 40, helper: 60 });
  });

  it("K30 name_max: every answer that is a device carries it, as the contract's Device asks", async () => {
    const env = makeEnv();
    const seen: [string, any][] = [];
    // Signing in.
    await invite(env, "ann@example.com");
    const session = await call(env, "POST", "/v1/auth/sessions", { body: { email: "ann@example.com", code: await loginCode(env, "ann@example.com"), device_name: "Browser", client: "web", timezone: TZ } });
    expect(session.status).toBe(201);
    seen.push(["createSession", session.json.device]);
    const token: string = session.json.credential;
    // The device asking about itself.
    seen.push(["getThisDevice", (await call(env, "GET", "/v1/devices/me", { token })).json.device]);
    // A short code: the answer of approving it, and the grant the new device polls.
    const code = await call(env, "POST", "/v1/device-codes", { body: { device_name: "Shortcut", client: "shortcut", requested_tier: "save" } });
    seen.push(["approveDeviceCode", (await call(env, "POST", `/v1/device-codes/${code.json.code}/approve`, { token, body: {} })).json]);
    const polled = await call(env, "GET", `/v1/device-codes/${code.json.code}`, { token: code.json.poll_secret });
    seen.push(["pollDeviceCode", polled.json.grant.device]);
    // Renaming, and the list.
    seen.push(["updateDevice", (await rename(env, { token } as Session, polled.json.grant.device.id, "Phone shortcut")).json]);
    for (const d of (await call(env, "GET", "/v1/devices", { token })).json.devices) seen.push(["listDevices", d]);
    expect(seen.map(([from, device]) => [from, check(device, DEVICE)?.text.en ?? "ok", device?.name_max])).toEqual([
      ["createSession", "ok", 60],
      ["getThisDevice", "ok", 60],
      ["approveDeviceCode", "ok", 60],
      ["pollDeviceCode", "ok", 60],
      ["updateDevice", "ok", 60],
      ["listDevices", "ok", 60],
      ["listDevices", "ok", 60],
    ]);
    // The contract's Device does ask for it: without the field, or with one that is not a whole number, it is not a device.
    const { name_max: _gone, ...without } = seen[0][1];
    expect(check(without, DEVICE)?.path).toContain("name_max");
    expect(check({ ...without, name_max: "60" }, DEVICE)?.path).toContain("name_max");
  });
});
