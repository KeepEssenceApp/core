// The answers of the operations of keys and device rows (core#186), held against the contract (spec#66): every
// answer the core really gives is checked against the schema the contract has for that operation and that status,
// and may hold no field the schema does not describe. The contract was written by hand before there was an
// implementation; this is the implementation run against it.
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import raw from "../contract/openapi.yaml?raw";
import { advance, MINUTE } from "../src/clock";
import type { Env } from "../src/env";
import { check } from "../src/validate";
import { b64url } from "../src/util";
import { call, connectDevice, idem, loginCode, makeEnv, saveText, signIn, type Reply } from "./helpers";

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

function operation(operationId: string): any {
  for (const item of Object.values<any>(doc.paths)) for (const op of Object.values<any>(item)) if (op?.operationId === operationId) return op;
  throw new Error("no operation " + operationId);
}

/** The variant of a schema a value is: itself, or the first of its `oneOf` / `anyOf` the value fits. */
function variantFor(value: unknown, schema: any): any {
  const variants = schema.oneOf ?? schema.anyOf;
  if (!variants) return schema;
  return variants.find((v: any) => v.type !== "null" && check(value, v) === null) ?? variants[0];
}

/** The fields of an answer the schema does not describe, by their path. */
function undescribed(value: unknown, schema: any, path = ""): string[] {
  if (value === null || typeof value !== "object" || !schema) return [];
  const s = variantFor(value, schema);
  if (Array.isArray(value)) return value.flatMap((v, i) => undescribed(v, s.items, `${path}[${i}]`));
  const properties: Record<string, any> = Object.assign({}, s.properties, ...((s.allOf ?? []) as any[]).map((p) => p.properties ?? {}));
  if (Object.keys(properties).length === 0) return []; // a free-form object
  const out: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    if (!(k in properties)) out.push(`${path}.${k}`);
    else out.push(...undescribed(v, properties[k], `${path}.${k}`));
  }
  return out;
}

/**
 * The refusals the contract says once, in its opening, for every operation, and not again under each: 400 for a
 * request that does not fit, 401 without a valid credential, 403 with one that does not allow the operation.
 */
const GENERAL = [400, 401, 403];

/** Holds one answer against the contract. What is wrong with it, or "ok". */
function against(operationId: string, r: Reply): string {
  const op = operation(operationId);
  const response = op.responses[String(r.status)] ?? (GENERAL.includes(r.status) ? { $ref: "#/components/responses/Error" } : undefined);
  if (!response) return `${operationId}: the contract has no ${r.status} (it has ${Object.keys(op.responses).join(", ")})`;
  const schema = deref(response).content?.["application/json"]?.schema;
  if (!schema) return r.text === "" || r.status >= 400 ? "ok" : `${operationId} ${r.status}: an answer with content where the contract has none`;
  const problem = check(r.json, schema);
  if (problem) return `${operationId} ${r.status}: ${problem.path} ${problem.text.en}`;
  const extra = undescribed(r.json, schema);
  return extra.length > 0 ? `${operationId} ${r.status}: not in the contract: ${extra.join(", ")}` : "ok";
}

const copyOn = () => makeEnv({ KEY_COPY: "1", KEY_MASTER_KEYS: `1:${b64url(crypto.getRandomValues(new Uint8Array(32)))}`, ANALYZER_KEY_DELETE: "1", KEY_DELETE_KEEPS_TITLE: "1" } as Partial<Env>);

describe("K29 keys: the answers are the contract's", () => {
  it("K29 contract: the checker itself notices a wrong type, a missing field and a field the contract does not have", () => {
    const good = { id: "dg_1", name: "n", type: "web", created_at: "2026-11-24T04:00:00.000Z", last_used_at: null, this_device: true, group_count: 1, stale: false, expired: false };
    const reply = (json: any, status = 200): Reply => ({ status, json, text: JSON.stringify(json), headers: new Headers() });
    expect(against("renameDeviceGroup", reply(good))).toBe("ok");
    expect(against("renameDeviceGroup", reply({ ...good, group_count: "1" }))).toContain("group_count");
    const { stale: _stale, ...missing } = good;
    expect(against("renameDeviceGroup", reply(missing))).toContain("stale");
    expect(against("renameDeviceGroup", reply({ ...good, secret: "x" }))).toBe("renameDeviceGroup 200: not in the contract: .secret");
    expect(against("renameDeviceGroup", reply(good, 201))).toContain("the contract has no 201");
  });

  it("K29 contract: making, listing, renaming, copying and revoking keys; the record; the old lists with keys in them", async () => {
    const env = copyOn();
    const off = makeEnv();
    const ann = await signIn(env);
    const old = await connectDevice(env, ann, "save", "shortcut");
    const seen: string[] = [];
    const hold = async (operationId: string, e: Env, method: string, path: string, opts: any = {}) => {
      const r = await call(e, method, path, { token: ann.token, ...opts });
      seen.push(`${operationId} ${r.status}: ${against(operationId, r)}`);
      return r;
    };
    const plain = await hold("createKey", off, "POST", "/v1/keys", { body: { kind: "writer", name: "Clipper" } }); // the key in the answer
    advance(MINUTE);
    const kept = await hold("createKey", env, "POST", "/v1/keys", { body: { kind: "analyzer", name: "Reader" } }); // a copy is kept instead
    await hold("createKey", env, "POST", "/v1/keys", { body: { kind: "writer", name: "名".repeat(41) } });
    const copied = await hold("copyKey", env, "POST", `/v1/keys/${kept.json.id}/copy`);
    await hold("copyKey", off, "POST", `/v1/keys/${kept.json.id}/copy`);
    await hold("copyKey", env, "POST", "/v1/keys/key_nope/copy");
    const key: string = copied.json.key;
    // A record with every sort of line: merged, single, a copy, a delete with its title kept.
    const id = await saveText(env, ann.token, "A thought.", "Thought");
    await call(env, "GET", "/v1/items?state=today", { token: key, headers: { "user-agent": "Agent/1" } });
    await call(env, "PUT", `/v1/items/${id}/pin`, { token: key });
    await call(env, "DELETE", `/v1/items/${id}`, { token: key });
    await call(env, "POST", "/v1/items", { token: plain.json.key, body: { kind: "text", text: "Saved." }, idem: idem() });
    await call(env, "POST", "/v1/items", { token: old.token, body: { kind: "text", text: "From the shortcut." }, idem: idem() });
    const lines = await hold("listKeyActivity", env, "GET", `/v1/keys/${kept.json.id}/activity`);
    expect(lines.json.entries.map((e: any) => `${e.type} ${e.action}`).sort()).toEqual(["daily read", "single copy", "single delete", "single mark"]);
    await hold("listKeyActivity", env, "GET", `/v1/keys/${kept.json.id}/activity?limit=1`);
    await hold("listKeyActivity", env, "GET", `/v1/keys/${old.deviceId}/activity`);
    await hold("listKeyActivity", env, "GET", "/v1/keys/key_nope/activity");
    await hold("renameKey", env, "PATCH", `/v1/keys/${kept.json.id}`, { body: { name: "Night reader" } });
    await hold("renameKey", env, "PATCH", `/v1/keys/${old.deviceId}`, { body: { name: "Phone shortcut" } });
    await hold("renameKey", env, "PATCH", `/v1/keys/${kept.json.id}`, { body: { name: "名".repeat(41) } });
    await hold("listDevices", env, "GET", "/v1/devices");
    await hold("updateDevice", env, "PATCH", `/v1/devices/${plain.json.id}`, { body: { name: "Clip" } });
    await hold("updateDevice", env, "PATCH", `/v1/devices/${kept.json.assistant_id}`, { body: { name: "Reader again" } });
    await hold("updateDevice", env, "PATCH", `/v1/devices/${old.deviceId}`, { body: { name: "Shortcut" } });
    await hold("listAssistants", env, "GET", "/v1/assistants");
    await hold("updateAssistant", env, "PATCH", `/v1/assistants/${kept.json.assistant_id}`, { body: { name: "Reader" } });
    await hold("clearKeyActivityEntry", env, "DELETE", `/v1/keys/${kept.json.id}/activity/${lines.json.entries[0].id}`);
    await hold("clearKeyActivityEntry", env, "DELETE", `/v1/keys/${kept.json.id}/activity/kal_nope`);
    await hold("revokeKey", env, "DELETE", `/v1/keys/${plain.json.id}`);
    await hold("revokeKey", env, "DELETE", `/v1/keys/${old.deviceId}`);
    await hold("renameKey", env, "PATCH", `/v1/keys/${plain.json.id}`, { body: { name: "Too late" } });
    await hold("copyKey", env, "POST", `/v1/keys/${plain.json.id}/copy`);
    const all = await hold("listKeys", env, "GET", "/v1/keys"); // a made key, a revoked one, a revoked device
    expect(all.json.keys.map((k: any) => [k.source, k.revoked_at !== null]).sort()).toEqual([["key", false], ["key", true], ["shortcut", true]]);
    await hold("clearKeyActivity", env, "DELETE", `/v1/keys/${kept.json.id}/activity`);
    await hold("listKeys", off, "GET", "/v1/keys");
    await hold("revokeKey", env, "DELETE", "/v1/keys/key_nope");
    await hold("listKeys", env, "GET", "/v1/keys", { token: key }); // a key asks: 403
    expect(seen).toEqual([
      "createKey 201: ok",
      "createKey 201: ok",
      "createKey 400: ok",
      "copyKey 200: ok",
      "copyKey 409: ok",
      "copyKey 404: ok",
      "listKeyActivity 200: ok",
      "listKeyActivity 200: ok",
      "listKeyActivity 200: ok",
      "listKeyActivity 404: ok",
      "renameKey 200: ok",
      "renameKey 200: ok",
      "renameKey 400: ok",
      "listDevices 200: ok",
      "updateDevice 200: ok",
      "updateDevice 200: ok",
      "updateDevice 200: ok",
      "listAssistants 200: ok",
      "updateAssistant 200: ok",
      "clearKeyActivityEntry 204: ok",
      "clearKeyActivityEntry 404: ok",
      "revokeKey 204: ok",
      "revokeKey 204: ok",
      "renameKey 409: ok",
      "copyKey 409: ok",
      "listKeys 200: ok",
      "clearKeyActivity 204: ok",
      "listKeys 200: ok",
      "revokeKey 404: ok",
      "listKeys 403: ok",
    ]);
  });

  it("K36 contract: the rows of devices, and the limits of making and copying", async () => {
    const env = copyOn();
    const ann = await signIn(env);
    const again = async (name: string) => (await call(env, "POST", "/v1/auth/sessions", { body: { email: ann.email, code: await loginCode(env, ann.email), device_name: name, client: "web", timezone: "Asia/Shanghai" } })).json;
    await again("Test browser");
    await again("Old laptop");
    const seen: string[] = [];
    const hold = async (operationId: string, method: string, path: string, opts: any = {}) => {
      const r = await call(env, method, path, { token: ann.token, ...opts });
      seen.push(`${operationId} ${r.status}: ${against(operationId, r)}`);
      return r;
    };
    const rows = await hold("listDeviceGroups", "GET", "/v1/device-groups");
    const laptop = rows.json.groups.find((g: any) => g.name === "Old laptop");
    const renamed = await hold("renameDeviceGroup", "PATCH", `/v1/device-groups/${laptop.id}`, { body: { name: "Laptop" } });
    await hold("renameDeviceGroup", "PATCH", `/v1/device-groups/${laptop.id}`, { body: { name: "Gone" } });
    await hold("renameDeviceGroup", "PATCH", `/v1/device-groups/${renamed.json.id}`, { body: { name: "" } });
    await hold("revokeStaleDeviceGroups", "POST", "/v1/device-groups/stale/revoke", { body: { ids: [renamed.json.id] } });
    await hold("revokeStaleDeviceGroups", "POST", "/v1/device-groups/stale/revoke", { body: { ids: [] } });
    await hold("revokeDeviceGroup", "DELETE", `/v1/device-groups/${renamed.json.id}`);
    await hold("revokeDeviceGroup", "DELETE", `/v1/device-groups/${renamed.json.id}`);
    // The 429 of the two limits.
    let made: Reply | null = null;
    for (let i = 0; i < 21; i++) made = await call(env, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: `Key ${i}` } });
    seen.push(`createKey ${made!.status}: ${against("createKey", made!)}`);
    const first = (await call(env, "GET", "/v1/keys", { token: ann.token })).json.keys[0].id;
    let copied: Reply | null = null;
    for (let i = 0; i < 31; i++) copied = await call(env, "POST", `/v1/keys/${first}/copy`, { token: ann.token });
    seen.push(`copyKey ${copied!.status}: ${against("copyKey", copied!)}`);
    expect(seen).toEqual([
      "listDeviceGroups 200: ok",
      "renameDeviceGroup 200: ok",
      "renameDeviceGroup 404: ok",
      "renameDeviceGroup 400: ok",
      "revokeStaleDeviceGroups 200: ok",
      "revokeStaleDeviceGroups 400: ok",
      "revokeDeviceGroup 200: ok",
      "revokeDeviceGroup 404: ok",
      "createKey 429: ok",
      "copyKey 429: ok",
    ]);
  });
});
