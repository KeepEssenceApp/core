// core#220: the sentence a device is told when its permission is below what the operation asks for. The words are
// given (core#220). They are true of a device and of nothing else, so the tests hold two things: every refusal of a
// device for its permission says them, in both languages; and the two other places that answer 403 before anything
// is done keep the one sentence of the code: a key that may not call an operation (it is not a device), and the
// gate of adding to the item just saved (a device with the Manage permission is refused there too).
//
// Every key here is made by the core while the test runs. No key is written in this file.
import { describe, expect, it } from "vitest";
import { CONTRACT } from "../src/generated/contract";
import { keyMay } from "../src/services/keys";
import type { Env } from "../src/env";
import { call, connectDevice, idem, makeEnv, makeKey, saveText, signIn } from "./helpers";

const LANGS = ["zh", "en"] as const;
type Lang = (typeof LANGS)[number];
type Op = (typeof CONTRACT.operations)[number];

const SENTENCES = {
  /** A device whose permission is not enough. */
  device: { zh: "这台设备没有做这件事的权限。在一台有「管理」权限的设备上再试。", en: "This device isn’t allowed to do that. Try again on a device with Manage permission." },
  /** Every other 403 that has no sentence of its own: the one sentence of the code, as it was. */
  code: { zh: "这个凭据的权限不允许这样做。", en: "This credential's permission does not allow this." },
};

const refusal = (sentence: string) => ({ error: { code: "forbidden", message: sentence } });
const said = (lang: Lang) => ({ "accept-language": lang });
const addressOf = (op: Op) => op.path.replace("{day}", "2026-11-24").replace(/\{\w+\}/g, "x1");
const RANK = { save: 1, read: 2, manage: 3 } as const;
const DEVICE_OPS = CONTRACT.operations.filter((o) => o.auth === "device");
/** Every operation that asks for a credential of a device or of an assistant: what a key can be refused at. */
const GUARDED = CONTRACT.operations.filter((o) => (o.auth === "device" || o.auth === "assistant") && o.operationId !== "assistantEndpoint");

describe("core#220: what a device is told when its permission is not enough", () => {
  it("every operation above a device's permission refuses it in the device's sentence, in both languages; a device with the Manage permission is let in", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    for (const tier of ["read", "save"] as const) {
      const device = await connectDevice(env, ann, tier);
      const above = DEVICE_OPS.filter((o) => RANK[(o.tier ?? "manage") as keyof typeof RANK] > RANK[tier]);
      // The operations that ask for Manage; for a device that only saves, those that ask for Read as well.
      expect(above.some((o) => o.operationId === "createKey"), tier).toBe(true);
      expect(above.some((o) => o.operationId === "listItems"), tier).toBe(tier === "save");
      for (const op of above) {
        for (const lang of LANGS) {
          const r = await call(env, op.method, addressOf(op), { token: device.token, headers: said(lang) });
          expect(r.status, `${tier} ${op.operationId} ${lang}`).toBe(403);
          expect(r.json, `${tier} ${op.operationId} ${lang}`).toEqual(refusal(SENTENCES.device[lang]));
        }
      }
    }
    // "Try again on a device with Manage permission": the same requests from one are not refused.
    expect((await call(env, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: "Made-up key" } })).status).toBe(201);
    expect((await call(env, "GET", "/v1/items?state=today", { token: ann.token })).status).toBe(200);
    // And nothing was made by a refused one: the one key made just now, and the device that only saves, which is listed as a key.
    expect((await call(env, "GET", "/v1/keys", { token: ann.token })).json.keys.map((k: any) => k.name)).toEqual(["Made-up key", "save device"]);
  });

  it("a key that may not call an operation is not a device: it is told the one sentence of the code, as before, in both languages", async () => {
    const env: Env = makeEnv();
    const ann = await signIn(env);
    for (const kind of ["writer", "analyzer"] as const) {
      const key = await makeKey(env, ann, kind);
      const refused = GUARDED.filter((o) => !keyMay(env, o, kind));
      // All four reasons a key is refused for are among them.
      const names = refused.map((o) => o.operationId);
      expect(names, kind).toContain("createKey"); // not for keys at all
      expect(names.includes("listItems"), kind).toBe(kind === "writer"); // for analyzer keys only
      expect(names.includes("claimWork"), kind).toBe(kind === "writer"); // an operation of assistants
      expect(names.includes("deleteItem"), kind).toBe(true); // behind a switch that is off
      for (const op of refused) {
        for (const lang of LANGS) {
          const r = await call(env, op.method, addressOf(op), { token: key.key, headers: said(lang) });
          expect(r.status, `${kind} ${op.operationId} ${lang}`).toBe(403);
          expect(r.json, `${kind} ${op.operationId} ${lang}`).toEqual(refusal(SENTENCES.code[lang]));
        }
      }
    }
    // Why not the device's sentence: an operation of assistants is refused to a device with the Manage permission too.
    expect((await call(env, "POST", "/v1/assistant/claims", { token: ann.token, body: { kind: "analysis" } })).status).toBe(401);
  });

  it("the gate of adding to the item just saved keeps the one sentence of the code, for a device with the Manage permission too, in both languages", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const phone = await connectDevice(env, ann, "save", "shortcut");
    const earlier = await saveText(env, ann.token, "An earlier made-up text.");
    const last = await saveText(env, ann.token, "The last made-up text.");
    const attach = (token: string, id: string, lang: Lang) => call(env, "POST", `/v1/items/${id}/attachments`, { token, body: { clip_text: "Made-up words." }, idem: idem(), headers: said(lang) });
    for (const lang of LANGS) {
      // The device that saved them has the Manage permission: no other device would be let through here.
      for (const [why, r] of [
        ["not the item its last answer named", await attach(ann.token, earlier, lang)],
        ["its last save, a text, which takes no text", await attach(ann.token, last, lang)],
        ["a device that only saves, an item it did not save", await attach(phone.token, last, lang)],
      ] as const) {
        expect(r.status, `${why} ${lang}`).toBe(403);
        expect(r.json, `${why} ${lang}`).toEqual(refusal(SENTENCES.code[lang]));
      }
    }
  });
});
