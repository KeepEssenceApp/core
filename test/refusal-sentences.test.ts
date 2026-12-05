import { describe, expect, it } from "vitest";
import { advance, HOUR, MINUTE } from "../src/clock";
import { runHourly } from "../src/cron";
import { LIMITS } from "../src/env";
import { call, db, idem, makeEnv, PNG, sha, signIn } from "./helpers";

// QA #155: four sentences a save or an upload is refused with. The web page, the extension and the iOS app show the
// core's sentence as the reason of "没存入：{reason}" / "Not saved: {reason}", so each one says, in the words of the
// person saving, what happened and what to do next. The words are given (QA #155, comment 7434585888); the tests
// hold the core to them, in both languages, and to what each sentence promises about saving again.
const SENTENCES = {
  address: { zh: "这个网址认不出来，核对一下再存。", en: "This link doesn’t look right. Check it, then save it again." },
  gone: { zh: "刚才没传上来，再存一次就好。", en: "It didn’t come through. Just save it again." },
  pending: { zh: "还在上传，等几秒再存一次。", en: "It’s still uploading. Wait a few seconds, then save it again." },
  tooLarge: { zh: "这个文件太大了，最大能存 3 MB。", en: "This file is too large. Files can be up to 3 MB." },
};
const LANGS = ["zh", "en"] as const;
type Lang = (typeof LANGS)[number];

const refusal = (sentence: string, code = "bad_request") => ({ error: { code, message: sentence } });

function save(env: any, token: string, lang: Lang, body: Record<string, unknown>, key = idem()) {
  return call(env, "POST", "/v1/items", { token, body, headers: { "accept-language": lang }, idem: key });
}

async function ask(env: any, token: string, bytes: Uint8Array, lang: Lang = "en", size = bytes.byteLength, type = "image/png") {
  return call(env, "POST", "/v1/assets", { token, body: { sha256: await sha(bytes), bytes: size, content_type: type }, headers: { "accept-language": lang } });
}

/** Sends the bytes and completes the upload; answers the row's status afterwards. */
async function finish(env: any, token: string, up: { json: any }, bytes: Uint8Array): Promise<string | undefined> {
  await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } });
  await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token });
  return (await db(env, "SELECT status FROM assets WHERE id = ?", up.json.asset_id))[0]?.status;
}

/** What a save leaves behind: the item, and an answer kept under its key. */
const written = async (env: any, userId: string) => ({
  items: (await db(env, "SELECT id FROM items WHERE user_id = ?", userId)).length,
  keys: (await db(env, "SELECT status FROM idempotency WHERE user_id = ?", userId)).length,
});

describe("QA #155: the sentences a refused save is told", () => {
  it("an address the core cannot take is not saved, in both languages, and saved again as it is, it is refused again", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    // It starts with https:// and has no space, which is all a client looks at; its port is not one an address can have.
    const url = "https://example.com:99999/a";
    for (const lang of LANGS) {
      const refused = await save(env, ann.token, lang, { kind: "link", url });
      expect(refused.status).toBe(400);
      expect(refused.json).toEqual(refusal(SENTENCES.address[lang]));
    }
    const key = idem();
    expect((await save(env, ann.token, "en", { kind: "link", url }, key)).status).toBe(400);
    expect((await save(env, ann.token, "en", { kind: "link", url }, key)).json).toEqual(refusal(SENTENCES.address.en));
    expect(await written(env, ann.userId)).toEqual({ items: 0, keys: 0 });
    // "Check it": the address put right goes in.
    const fixed = await save(env, ann.token, "en", { kind: "link", url: "https://example.com:9999/a" }, key);
    expect(fixed.status).toBe(201);
    expect(fixed.json).toMatchObject({ status: "saved", message_key: "saved" });
  });

  it("a file that is no longer there when the item is saved: nothing is saved, and saved again (uploaded again) it goes in under the same key", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG([1, 2, 3]);
    const first = await ask(env, ann.token, bytes);
    expect(first.json.status).toBe("upload");
    // The upload was never finished, and the hourly job took its row away.
    advance(HOUR + MINUTE);
    await runHourly(env);
    expect(await db(env, "SELECT id FROM assets")).toEqual([]);
    const key = idem();
    for (const lang of LANGS) {
      const refused = await save(env, ann.token, lang, { kind: "image", asset_id: first.json.asset_id }, key);
      expect(refused.status).toBe(400);
      expect(refused.json).toEqual(refusal(SENTENCES.gone[lang]));
      expect(refused.headers.get("idempotent-replay")).toBeNull();
    }
    expect(await written(env, ann.userId)).toEqual({ items: 0, keys: 0 });
    // "Just save it again": a client saving again asks for the upload again, sends the bytes, and saves.
    const second = await ask(env, ann.token, bytes);
    expect(second.json.status).toBe("upload");
    expect(await finish(env, ann.token, second, bytes)).toBe("stored");
    const saved = await save(env, ann.token, "en", { kind: "image", asset_id: second.json.asset_id }, key);
    expect(saved.status).toBe(201);
    expect(saved.json).toMatchObject({ status: "saved", message_key: "saved", image_stored: true });
    expect(await written(env, ann.userId)).toEqual({ items: 1, keys: 1 });
  });

  it("a file whose upload is still under way: nothing is saved, and once the bytes are in, the same save goes in under the same key", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG([4, 5, 6]);
    const up = await ask(env, ann.token, bytes);
    expect(up.json.status).toBe("upload");
    const key = idem();
    for (const lang of LANGS) {
      const refused = await save(env, ann.token, lang, { kind: "image", asset_id: up.json.asset_id }, key);
      expect(refused.status).toBe(400);
      expect(refused.json).toEqual(refusal(SENTENCES.pending[lang]));
      expect(refused.headers.get("idempotent-replay")).toBeNull();
    }
    expect(await written(env, ann.userId)).toEqual({ items: 0, keys: 0 });
    expect(await db(env, "SELECT status, refs FROM assets WHERE id = ?", up.json.asset_id)).toEqual([{ status: "pending", refs: 0 }]);
    // "Wait a few seconds, then save it again": the upload finishes, and the same request is taken.
    expect(await finish(env, ann.token, up, bytes)).toBe("stored");
    const saved = await save(env, ann.token, "en", { kind: "image", asset_id: up.json.asset_id }, key);
    expect(saved.status).toBe(201);
    expect(saved.json).toMatchObject({ status: "saved", message_key: "saved", image_stored: true });
    expect(await written(env, ann.userId)).toEqual({ items: 1, keys: 1 });
  });

  it("a file over the limit is refused when the upload is asked for, and the sentence names the limit the contract sets", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const max = (await call(env, "GET", "/v1/meta")).json.limits.asset_max_bytes as number;
    expect(max).toBe(LIMITS.asset_max_bytes);
    const bytes = PNG([7, 8, 9]);
    for (const lang of LANGS) {
      const refused = await ask(env, ann.token, bytes, lang, max + 1);
      expect(refused.status).toBe(413);
      expect(refused.json).toEqual(refusal(SENTENCES.tooLarge[lang], "too_large"));
      // The number is the limit itself, counted in units of 1,048,576 bytes: a limit that changes in the contract
      // fails here until the sentence is changed with it.
      expect(refused.json.error.message).toContain(`${max / (1024 * 1024)} MB`);
    }
    expect(await db(env, "SELECT id FROM assets")).toEqual([]);
    // One byte less is the largest file there can be, and it is not refused.
    const fits = await ask(env, ann.token, bytes, "en", max);
    expect(fits.status).toBe(200);
    expect(fits.json.status).toBe("upload");
  });

  it("each sentence reads after a client's own 'Not saved: ' and ends as a sentence", async () => {
    // A sentence that opened with the client's words would say them twice.
    const env = makeEnv();
    const failed = (await call(env, "GET", "/v1/meta")).json.shared_rules.save_messages.failed;
    for (const lang of LANGS) {
      const lead = failed[lang].split("{reason}")[0].trim().replace(/[:：]$/, "");
      expect(lead.length).toBeGreaterThan(0);
      for (const sentence of Object.values(SENTENCES).map((s) => s[lang])) {
        expect(sentence.startsWith(lead)).toBe(false);
        expect(sentence.startsWith("没存入")).toBe(false);
        expect(sentence.toLowerCase().startsWith("not saved")).toBe(false);
        expect(sentence.endsWith(lang === "zh" ? "。" : ".")).toBe(true);
      }
    }
  });
});
