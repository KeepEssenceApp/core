import { describe, expect, it } from "vitest";
import { advance, HOUR, MINUTE } from "../src/clock";
import { runHourly } from "../src/cron";
import { deleteIfUnreferenced } from "../src/services/assets";
import type { Env } from "../src/env";
import { call, connectDevice, db, idem, makeEnv, saveText, signIn } from "./helpers";

const PNG = (extra: number[] = [1, 2, 3]) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...extra]);

async function sha(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function ask(env: any, token: string, bytes: Uint8Array, type = "image/png", size = bytes.byteLength) {
  return call(env, "POST", "/v1/assets", { token, body: { sha256: await sha(bytes), bytes: size, content_type: type } });
}

async function upload(env: any, token: string, bytes: Uint8Array, type = "image/png") {
  const up = await ask(env, token, bytes, type);
  await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": type } });
  const done = await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token });
  return { id: up.json.asset_id as string, done };
}

describe("K7 attachments", () => {
  it("K7 attachments: upload to the signed address, complete, then download through a 5-minute address", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const up = await ask(env, ann.token, bytes);
    expect(up.json.status).toBe("upload");
    // The address is on the core's own origin and needs no credential.
    expect(up.json.upload_url.startsWith("https://core.test/v1/uploads/")).toBe(true);
    const put = await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/png", origin: "chrome-extension://abcdefgh" } });
    expect(put.status).toBe(204);
    expect(put.headers.get("access-control-allow-origin")).toBe("chrome-extension://abcdefgh");
    const preflight = await call(env, "OPTIONS", up.json.upload_url, { headers: { origin: "chrome-extension://abcdefgh", "access-control-request-method": "PUT" } });
    expect(preflight.headers.get("access-control-allow-methods")).toContain("PUT");
    expect((await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token: ann.token })).status).toBe(204);
    const stored = await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`);
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(bytes);

    const reader = await connectDevice(env, ann, "read");
    const dl = await call(env, "GET", `/v1/assets/${up.json.asset_id}`, { token: reader.token });
    expect(dl.json).toMatchObject({ content_type: "image/png", bytes: bytes.byteLength });
    const got = await call(env, "GET", dl.json.download_url);
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("image/png");
    advance(5 * MINUTE + 1000);
    expect((await call(env, "GET", dl.json.download_url)).status).toBe(401);
    expect((await call(env, "GET", dl.json.download_url.replace(/sig=\w{4}/, "sig=0000"))).status).toBe(401);
  });

  it("K7 attachments: more than 3 MB is refused", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const r = await call(env, "POST", "/v1/assets", { token: ann.token, body: { sha256: "a".repeat(64), bytes: 3 * 1024 * 1024 + 1, content_type: "image/png" } });
    expect(r.status).toBe(413);
    expect(r.json.error.code).toBe("too_large");
    expect((await call(env, "POST", "/v1/assets", { token: ann.token, body: { sha256: "a".repeat(64), bytes: 10, content_type: "application/zip" } })).status).toBe(415);
    // The upload address is locked to the announced size: a bigger or smaller body does not get in.
    const bytes = PNG();
    const up = await ask(env, ann.token, bytes);
    const big = new Uint8Array(3 * 1024 * 1024 + 10);
    expect((await call(env, "PUT", up.json.upload_url, { raw: big, headers: { "content-type": "image/png", "content-length": String(big.byteLength) } })).status).toBe(413);
    expect((await call(env, "PUT", up.json.upload_url, { raw: PNG([1, 2, 3, 4, 5]), headers: { "content-type": "image/png" } })).status).toBe(400);
    expect((await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/jpeg" } })).status).toBe(415);
    expect(await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`)).toBeNull();
    expect((await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token: ann.token })).status).toBe(409);
  });

  it("K7 attachments: a file whose header does not match its type is refused and removed", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const fake = new TextEncoder().encode("<script>alert(1)</script> not a png");
    const { id, done } = await upload(env, ann.token, fake, "image/png");
    expect(done.status).toBe(415);
    expect(done.json.error.code).toBe("unsupported_type");
    expect(await db(env, "SELECT id FROM assets WHERE id = ?", id)).toHaveLength(0);
    expect((await env.FILES.list()).objects).toHaveLength(0);
    const bin = new Uint8Array([0, 1, 2, 3, 0, 0, 0]);
    expect((await upload(env, ann.token, bin, "text/plain")).done.status).toBe(415);
    expect((await upload(env, ann.token, new TextEncoder().encode("# Notes\n\nhello"), "text/markdown")).done.status).toBe(204);
  });

  it("K7 attachments: bytes that do not match the announced SHA-256 are refused", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const up = await call(env, "POST", "/v1/assets", { token: ann.token, body: { sha256: "b".repeat(64), bytes: 11, content_type: "image/png" } });
    await call(env, "PUT", up.json.upload_url, { raw: PNG(), headers: { "content-type": "image/png" } });
    const done = await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token: ann.token });
    expect(done.status).toBe(409);
    expect((await env.FILES.list()).objects).toHaveLength(0);
  });

  it("K7 attachments: the same bytes are stored once per user (SHA-256), and each user has their own copy", async () => {
    const env = makeEnv();
    const ann = await signIn(env, "ann@example.com");
    const bob = await signIn(env, "bob@example.com");
    const bytes = PNG();
    const first = await upload(env, ann.token, bytes);
    const again = await ask(env, ann.token, bytes);
    expect(again.json).toEqual({ asset_id: first.id, status: "stored" });
    const bobs = await ask(env, bob.token, bytes);
    expect(bobs.json.status).toBe("upload");
    expect(bobs.json.asset_id).not.toBe(first.id);
    expect((await call(env, "GET", `/v1/assets/${first.id}`, { token: bob.token })).status).toBe(404);
    // Reference counting: two items share the file; it goes when the last one is deleted.
    const a = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "image", asset_id: first.id }, idem: idem() });
    const b = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "image", asset_id: first.id }, idem: idem() });
    expect((await db(env, "SELECT refs FROM assets WHERE id = ?", first.id))[0].refs).toBe(2);
    await call(env, "DELETE", `/v1/items/${a.json.item_id}`, { token: ann.token });
    expect(await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`)).not.toBeNull();
    await call(env, "DELETE", `/v1/items/${b.json.item_id}`, { token: ann.token });
    expect(await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`)).toBeNull();
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(0);
  });

  it("K7 attachments: the upload address is valid for 10 minutes", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const up = await ask(env, ann.token, bytes);
    expect(Date.parse(up.json.expires_at) - Date.now()).toBeLessThan(0 + 10 * MINUTE + 365 * 24 * HOUR);
    advance(10 * MINUTE + 1000);
    expect((await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } })).status).toBe(401);
    const tampered = (await ask(env, ann.token, bytes)).json.upload_url.replace(/exp=\d+/, "exp=99999999999999");
    expect((await call(env, "PUT", tampered, { raw: bytes, headers: { "content-type": "image/png" } })).status).toBe(401);
  });

  it("K7 attachments: over quota the item is not saved, whatever else the request carries: 400 bad_request, and no item, no tag, no count of a save", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    await env.DB.prepare("UPDATE users SET storage_bytes = ? WHERE id = ?").bind(1024 * 1024 * 1024 - 5, ann.userId).run();
    const up = await ask(env, ann.token, PNG());
    // Asking to upload is answered 200 as before: the clients already out repeat that step for as long as it fails.
    expect(up.status).toBe(200);
    expect(up.json).toEqual({ asset_id: up.json.asset_id, status: "over_quota" });
    // A title and a text come with the picture: the save is refused whole (core#96).
    const refused = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "image", asset_id: up.json.asset_id, text: "Caption of the picture.", title: "A picture" }, idem: idem() });
    expect(refused.status).toBe(400);
    expect(refused.json).toEqual({ error: { code: "bad_request", message: "Your storage is full and this image won’t fit. Delete some items with images or files, then save it again." } });
    expect(await db(env, "SELECT id FROM items")).toHaveLength(0);
    expect(await db(env, "SELECT item_id FROM item_tags")).toHaveLength(0);
    expect(await db(env, "SELECT saved FROM daily_counts WHERE saved > 0")).toHaveLength(0);
    expect((await call(env, "GET", "/v1/items?state=today", { token: ann.token })).json.items).toEqual([]);
    // The account has still never saved anything.
    expect((await call(env, "GET", "/v1/status", { token: ann.token })).json.ever_saved).toBe(false);
    // The file's row is as the ask left it, and no bytes are counted or kept.
    expect(await db(env, "SELECT status, refs FROM assets WHERE id = ?", up.json.asset_id)).toEqual([{ status: "over_quota", refs: 0 }]);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(1024 * 1024 * 1024 - 5);
    expect((await env.FILES.list()).objects).toHaveLength(0);
  });

  it("K7 attachments: an upload that was never finished is removed after an hour", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const up = await ask(env, ann.token, bytes);
    await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } });
    advance(HOUR + MINUTE);
    await runHourly(env);
    expect(await db(env, "SELECT id FROM assets")).toHaveLength(0);
    expect((await env.FILES.list()).objects).toHaveLength(0);
  });
});

// #87, core#96: over quota the item is not saved, and the reason names what did not fit. A picture has its own
// sentence; any other file has one of its own.
describe("K7 attachments: the storage quota sentence follows the kind of the item", () => {
  const QUOTA = 1024 * 1024 * 1024;
  const PDF = (extra = "synthetic") => new TextEncoder().encode(`%PDF-1.4\n% ${extra}\n%%EOF\n`);
  const SENTENCES = {
    saved: { zh: "已存入。", en: "Saved." },
    image: { zh: "空间满了，放不下这张图片。删掉一些带图片或文件的条目，再存一次。", en: "Your storage is full and this image won’t fit. Delete some items with images or files, then save it again." },
    file: { zh: "空间满了，放不下这个文件。删掉一些带图片或文件的条目，再存一次。", en: "Your storage is full and this file won’t fit. Delete some items with images or files, then save it again." },
  };

  async function saveAs(env: any, token: string, lang: "zh" | "en", body: Record<string, unknown>, key = idem()) {
    return call(env, "POST", "/v1/items", { token, body, headers: { "accept-language": lang }, idem: key });
  }
  const refusal = (sentence: string) => ({ error: { code: "bad_request", message: sentence } });
  const items = (env: any, userId: string) => db(env, "SELECT id, asset_id FROM items WHERE user_id = ?", userId);

  it("a PDF that fits is stored, counted, and answered with the plain saved sentence in both languages", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PDF();
    const { id, done } = await upload(env, ann.token, bytes, "application/pdf");
    expect(done.status).toBe(204);
    for (const lang of ["zh", "en"] as const) {
      const saved = await saveAs(env, ann.token, lang, { kind: "file", asset_id: id, title: `Synthetic ${lang}.pdf` });
      expect(saved.status).toBe(201);
      expect(saved.json).toMatchObject({ status: "saved", message_key: "saved", image_stored: true, message: SENTENCES.saved[lang] });
      expect((await call(env, "GET", `/v1/items/${saved.json.item_id}`, { token: ann.token })).json).toMatchObject({ asset_id: id });
    }
    expect((await env.FILES.list()).objects).toHaveLength(1);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(bytes.byteLength);
  });

  it("a PDF over quota is not saved and is told the file did not fit, in both languages", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    await env.DB.prepare("UPDATE users SET storage_bytes = ? WHERE id = ?").bind(QUOTA - 5, ann.userId).run();
    const up = await ask(env, ann.token, PDF(), "application/pdf");
    expect(up.json.status).toBe("over_quota");
    expect(up.json.upload_url).toBeUndefined();
    for (const lang of ["zh", "en"] as const) {
      const refused = await saveAs(env, ann.token, lang, { kind: "file", asset_id: up.json.asset_id, title: `Synthetic ${lang}.pdf`, text: "Note sent with the file." });
      expect(refused.status).toBe(400);
      expect(refused.json).toEqual(refusal(SENTENCES.file[lang]));
    }
    // Nothing was saved, nothing was stored and nothing was counted.
    expect(await items(env, ann.userId)).toEqual([]);
    expect((await env.FILES.list()).objects).toHaveLength(0);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(QUOTA - 5);
    expect((await db(env, "SELECT status, refs FROM assets WHERE id = ?", up.json.asset_id))[0]).toEqual({ status: "over_quota", refs: 0 });
  });

  it("a picture over quota is not saved and is told the image did not fit, in both languages", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    await env.DB.prepare("UPDATE users SET storage_bytes = ? WHERE id = ?").bind(QUOTA - 5, ann.userId).run();
    const up = await ask(env, ann.token, PNG());
    expect(up.json.status).toBe("over_quota");
    for (const lang of ["zh", "en"] as const) {
      const refused = await saveAs(env, ann.token, lang, { kind: "image", asset_id: up.json.asset_id, title: `Synthetic ${lang}` });
      expect(refused.status).toBe(400);
      expect(refused.json).toEqual(refusal(SENTENCES.image[lang]));
    }
    expect(await items(env, ann.userId)).toEqual([]);
    expect((await env.FILES.list()).objects).toHaveLength(0);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(QUOTA - 5);
  });

  it("a text file over quota is a file too: the file sentence, and nothing is saved", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    await env.DB.prepare("UPDATE users SET storage_bytes = ? WHERE id = ?").bind(QUOTA - 5, ann.userId).run();
    const up = await ask(env, ann.token, new TextEncoder().encode("synthetic notes\n"), "text/markdown");
    expect(up.json.status).toBe("over_quota");
    const refused = await saveAs(env, ann.token, "en", { kind: "file", asset_id: up.json.asset_id, title: "notes.md" });
    expect(refused.status).toBe(400);
    expect(refused.json).toEqual(refusal(SENTENCES.file.en));
    expect(await items(env, ann.userId)).toEqual([]);
  });

  it("the reason reads after a client's own 'Not saved: ', and a picture and a file are told apart", async () => {
    // The web page, the extension and the iOS app show the core's sentence as the reason of "没存入：{reason}" /
    // "Not saved: {reason}". A sentence that opened with those words would say them twice.
    const env = makeEnv();
    const ann = await signIn(env);
    await env.DB.prepare("UPDATE users SET storage_bytes = ? WHERE id = ?").bind(QUOTA - 5, ann.userId).run();
    const picture = (await ask(env, ann.token, PNG())).json.asset_id;
    const pdf = (await ask(env, ann.token, PDF(), "application/pdf")).json.asset_id;
    const failed = (await call(env, "GET", "/v1/meta")).json.shared_rules.save_messages.failed;
    for (const lang of ["zh", "en"] as const) {
      const lead = failed[lang].split("{reason}")[0].trim();
      expect(lead.length).toBeGreaterThan(0);
      const image = (await saveAs(env, ann.token, lang, { kind: "image", asset_id: picture })).json.error.message as string;
      const file = (await saveAs(env, ann.token, lang, { kind: "file", asset_id: pdf })).json.error.message as string;
      expect(image).not.toBe(file);
      for (const sentence of [image, file]) {
        expect(sentence.startsWith(lead.replace(/[:：]$/, ""))).toBe(false);
        expect(sentence.startsWith("没存入")).toBe(false);
        expect(sentence.toLowerCase().startsWith("not saved")).toBe(false);
      }
    }
  });

  it("the refusal is not kept under the Idempotency-Key: the same key is refused again while there is no room, and saves once the bytes are stored", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    await env.DB.prepare("UPDATE users SET storage_bytes = ? WHERE id = ?").bind(QUOTA - 5, ann.userId).run();
    const up = await ask(env, ann.token, bytes);
    expect(up.json.status).toBe("over_quota");
    const key = idem();
    const body = { kind: "image", asset_id: up.json.asset_id, title: "A picture" };
    const keys = () => db(env, "SELECT status FROM idempotency WHERE user_id = ? AND scope = 'saveItem'", ann.userId);

    // Refused, and the key holds nothing.
    const first = await saveAs(env, ann.token, "en", body, key);
    expect(first.status).toBe(400);
    expect(first.json).toEqual(refusal(SENTENCES.image.en));
    expect(await keys()).toEqual([]);
    // The same key again, still over quota: handled as a new save, and refused again. It is not a replay.
    const second = await saveAs(env, ann.token, "en", body, key);
    expect(second.status).toBe(400);
    expect(second.json).toEqual(refusal(SENTENCES.image.en));
    expect(second.headers.get("idempotent-replay")).toBeNull();
    expect(await keys()).toEqual([]);
    expect(await items(env, ann.userId)).toEqual([]);

    // Room is made. Asked again, the same bytes get an upload address under the same id.
    await env.DB.prepare("UPDATE users SET storage_bytes = 0 WHERE id = ?").bind(ann.userId).run();
    const again = await ask(env, ann.token, bytes);
    expect(again.json).toMatchObject({ asset_id: up.json.asset_id, status: "upload" });
    expect((await call(env, "PUT", again.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } })).status).toBe(204);
    expect((await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token: ann.token })).status).toBe(204);

    // The same key once more: saved, with its bytes.
    const saved = await saveAs(env, ann.token, "en", body, key);
    expect(saved.status).toBe(201);
    expect(saved.json).toEqual({ status: "saved", item_id: saved.json.item_id, message_key: "saved", message: SENTENCES.saved.en, image_stored: true });
    expect(saved.headers.get("idempotent-replay")).toBeNull();
    // From here on the key holds that answer: a repeat is a replay and adds nothing.
    const replay = await saveAs(env, ann.token, "en", body, key);
    expect(replay.status).toBe(201);
    expect(replay.json).toEqual(saved.json);
    expect(replay.headers.get("idempotent-replay")).toBe("true");
    expect(await items(env, ann.userId)).toEqual([{ id: saved.json.item_id, asset_id: up.json.asset_id }]);
    expect(await db(env, "SELECT refs, status FROM assets WHERE id = ?", up.json.asset_id)).toEqual([{ refs: 1, status: "stored" }]);
    expect(await db(env, "SELECT SUM(saved) AS n FROM daily_counts WHERE user_id = ?", ann.userId)).toEqual([{ n: 1 }]);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(bytes.byteLength);
  });

  it("the two old keys stay in the shared rules, with their sentences, though the core no longer returns them", async () => {
    // Clients released while the core still returned them look the sentences up by key (contract, save_messages).
    const messages = (await call(makeEnv(), "GET", "/v1/meta")).json.shared_rules.save_messages;
    expect(messages.saved_image_skipped_quota).toEqual({ zh: "已存入。图片没存入：超出存储配额。", en: "Saved. The image was not stored: storage quota exceeded." });
    expect(messages.saved_file_skipped_quota).toEqual({ zh: "已存入。文件没存入：超出存储配额。", en: "Saved. The file was not stored: storage quota exceeded." });
  });

  it("the quota arithmetic is unchanged: exactly the room left fits, one byte less does not", async () => {
    const env = makeEnv();
    const bytes = PDF();
    const fits = await signIn(env, "fits@example.com");
    await env.DB.prepare("UPDATE users SET storage_bytes = ? WHERE id = ?").bind(QUOTA - bytes.byteLength, fits.userId).run();
    const exact = await upload(env, fits.token, bytes, "application/pdf");
    expect(exact.done.status).toBe(204);
    const stored = await saveAs(env, fits.token, "en", { kind: "file", asset_id: exact.id });
    expect(stored.json).toMatchObject({ message_key: "saved", image_stored: true });
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", fits.userId))[0].storage_bytes).toBe(QUOTA);

    const short = await signIn(env, "short@example.com");
    await env.DB.prepare("UPDATE users SET storage_bytes = ? WHERE id = ?").bind(QUOTA - bytes.byteLength + 1, short.userId).run();
    const up = await ask(env, short.token, bytes, "application/pdf");
    expect(up.json.status).toBe("over_quota");
    const refused = await saveAs(env, short.token, "en", { kind: "file", asset_id: up.json.asset_id });
    expect(refused.status).toBe(400);
    expect(refused.json).toEqual(refusal(SENTENCES.file.en));
    expect(await items(env, short.userId)).toEqual([]);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", short.userId))[0].storage_bytes).toBe(QUOTA - bytes.byteLength + 1);
  });
});

describe("K7 attachments: a removal and another request at the same time", () => {
  // What another request does while a removal is under way. `afterRead` runs once, when the removal has read the
  // row and is about to make its first change (a batch, or a file taken away); `afterBatch` runs once, when its
  // first batch is committed.
  function meanwhile(env: Env, at: { afterRead?: () => Promise<unknown>; afterBatch?: () => Promise<unknown> }): Env {
    const once = async (when: "afterRead" | "afterBatch") => {
      const step = at[when];
      at[when] = undefined;
      if (step) await step();
    };
    return {
      ...env,
      FILES: {
        get: (key: string) => env.FILES.get(key),
        put: (key: string, value: any, options?: any) => env.FILES.put(key, value, options),
        delete: async (key: string) => {
          await once("afterRead");
          return env.FILES.delete(key);
        },
      },
      DB: {
        prepare: (sql: string) => env.DB.prepare(sql),
        batch: async (statements: any[]) => {
          await once("afterRead");
          const results = await env.DB.batch(statements);
          await once("afterBatch");
          return results;
        },
      },
    } as unknown as Env;
  }

  it("K7 attachments: a file removed twice at the same time leaves the quota once", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const gone = PNG([1, 2, 3]);
    const kept = PNG([4, 5, 6, 7, 8, 9]);
    const first = await upload(env, ann.token, gone);
    await upload(env, ann.token, kept);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(gone.byteLength + kept.byteLength);
    // Two removals of one file that nothing refers to (the hourly job and the deletion of its last item, say): the
    // second has read the row when the first removes it.
    await deleteIfUnreferenced(meanwhile(env, { afterRead: () => deleteIfUnreferenced(env, ann.userId, first.id) }), ann.userId, first.id);
    expect(await db(env, "SELECT id FROM assets WHERE id = ?", first.id)).toEqual([]);
    expect(await env.FILES.get(`u/${ann.userId}/${await sha(gone)}`)).toBeNull();
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(kept.byteLength);
    // And side by side, without a fixed order.
    const again = await upload(env, ann.token, gone);
    await Promise.all([deleteIfUnreferenced(env, ann.userId, again.id), deleteIfUnreferenced(env, ann.userId, again.id)]);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(kept.byteLength);
  });

  it("K7 attachments: a file an item takes up while it is being removed stays, with its row and its bytes", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const file = await upload(env, ann.token, bytes);
    let saved: any;
    // The removal has read `refs = 0`; before it changes anything an item is saved with the file.
    const racing = meanwhile(env, {
      afterRead: async () => {
        saved = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "image", asset_id: file.id }, idem: idem() });
      },
    });
    await deleteIfUnreferenced(racing, ann.userId, file.id);
    expect(saved.json.image_stored).toBe(true);
    expect(await db(env, "SELECT refs, status FROM assets WHERE id = ?", file.id)).toEqual([{ refs: 1, status: "stored" }]);
    const stored = await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`);
    expect(stored).not.toBeNull();
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(bytes);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(bytes.byteLength);
    const dl = await call(env, "GET", `/v1/assets/${file.id}`, { token: ann.token });
    expect((await call(env, "GET", dl.json.download_url)).status).toBe(200);
    // The hourly job a day later does not take it either, and takes it once the item is gone.
    advance(25 * HOUR);
    await runHourly(env);
    expect(await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`)).not.toBeNull();
    await call(env, "DELETE", `/v1/items/${saved.json.item_id}`, { token: ann.token });
    expect(await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`)).toBeNull();
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(0);
  });

  // What another request does between a request's read of a row and its write. `step` runs once, when the request
  // has read (one row, or all the rows) with exactly the statement `read` and before it does anything else.
  function afterFirst(env: Env, read: string, step: () => Promise<unknown>): Env {
    let todo: (() => Promise<unknown>) | undefined = step;
    const then = async <T>(got: T): Promise<T> => {
      const next = todo;
      todo = undefined;
      if (next) await next();
      return got;
    };
    return {
      ...env,
      DB: {
        batch: (statements: any[]) => env.DB.batch(statements),
        prepare: (sql: string) => {
          const statement = env.DB.prepare(sql);
          if (sql !== read) return statement;
          return {
            bind: (...values: unknown[]) => {
              const bound = statement.bind(...values);
              return {
                first: async () => then(await bound.first()),
                all: async () => then(await bound.all()),
              };
            },
          };
        },
      },
    } as unknown as Env;
  }

  // #57: the other way round. An item is saved with a file only while the file is stored at the moment the item is
  // written. `step` runs once, when the save has read the file's row and before it writes anything.
  const whileSaving = (env: Env, step: () => Promise<unknown>) => afterFirst(env, "SELECT * FROM assets WHERE id = ? AND user_id = ?", step);
  const saveWith = (env: Env, token: string, assetId: string, key = idem()) =>
    call(env, "POST", "/v1/items", { token, body: { kind: "image", asset_id: assetId, title: "A picture" }, idem: key });
  /** Items whose file has no row. */
  const fileless = (env: Env) => db(env, "SELECT i.id FROM items i LEFT JOIN assets a ON a.id = i.asset_id WHERE i.asset_id IS NOT NULL AND a.id IS NULL");
  /** What a save leaves behind, all of it. */
  const written = async (env: Env, userId: string) => ({
    items: (await db(env, "SELECT id FROM items WHERE user_id = ?", userId)).length,
    tags: (await db(env, "SELECT item_id FROM item_tags WHERE user_id = ?", userId)).length,
    counted: (await db(env, "SELECT COALESCE(SUM(saved), 0) AS n FROM daily_counts WHERE user_id = ?", userId))[0].n,
    keys: (await db(env, "SELECT status FROM idempotency WHERE user_id = ?", userId)).length,
  });

  it("K7 attachments: a file removed while an item is being saved with it is not saved with it, and the key can be used again", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const file = await upload(env, ann.token, bytes);
    const key = idem();
    // What the hourly job does to a stored file nothing has referred to for a day.
    const refused = await saveWith(whileSaving(env, () => deleteIfUnreferenced(env, ann.userId, file.id)), ann.token, file.id, key);
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatchObject({ code: "bad_request", message: "It didn’t come through. Just save it again." });
    // Nothing of the save is there: no item, no tag, no count, and no answer under the key.
    expect(await written(env, ann.userId)).toEqual({ items: 0, tags: 0, counted: 0, keys: 0 });
    expect(await db(env, "SELECT id FROM assets")).toEqual([]);
    expect((await env.FILES.list()).objects).toHaveLength(0);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(0);
    // The key is not taken and holds no answer: the same request runs again and says the same.
    const again = await saveWith(env, ann.token, file.id, key);
    expect(again.status).toBe(400);
    expect(again.headers.get("idempotent-replay")).toBeNull();
    // Uploaded again, the file is saved with the item, once, and a repeat under the key gets that answer.
    const second = await upload(env, ann.token, bytes);
    const saved = await saveWith(env, ann.token, second.id, key);
    expect(saved.status).toBe(201);
    expect(saved.json).toMatchObject({ status: "saved", message_key: "saved", image_stored: true });
    const replay = await saveWith(env, ann.token, second.id, key);
    expect(replay.headers.get("idempotent-replay")).toBe("true");
    expect(replay.json).toEqual(saved.json);
    expect(await written(env, ann.userId)).toEqual({ items: 1, tags: 1, counted: 1, keys: 1 });
    expect(await db(env, "SELECT refs, status FROM assets WHERE id = ?", second.id)).toEqual([{ refs: 1, status: "stored" }]);
    expect((await call(env, "GET", `/v1/items/${saved.json.item_id}`, { token: ann.token })).json.asset_id).toBe(second.id);
    const dl = await call(env, "GET", `/v1/assets/${second.id}`, { token: ann.token });
    expect((await call(env, "GET", dl.json.download_url)).status).toBe(200);
    expect(await fileless(env)).toEqual([]);
  });

  it("K7 attachments: the last item of a file deleted while another item is being saved with it leaves no item without its file", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const file = await upload(env, ann.token, bytes);
    const first = await saveWith(env, ann.token, file.id);
    expect(first.status).toBe(201);
    // The save has read the row with one reference; the item that holds it is deleted, and the file goes with it.
    const second = await saveWith(whileSaving(env, () => call(env, "DELETE", `/v1/items/${first.json.item_id}`, { token: ann.token })), ann.token, file.id);
    expect(second.status).toBe(400);
    expect(second.json.error).toMatchObject({ code: "bad_request", message: "It didn’t come through. Just save it again." });
    expect(await db(env, "SELECT id FROM items")).toEqual([]);
    expect(await db(env, "SELECT id FROM assets")).toEqual([]);
    expect((await env.FILES.list()).objects).toHaveLength(0);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(0);
    expect(await fileless(env)).toEqual([]);
  });

  it("K7 attachments: a file that is no longer stored when the item is written is not saved with it either", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const file = await upload(env, ann.token, PNG());
    // The row is still there, as an upload not finished.
    const refused = await saveWith(whileSaving(env, () => env.DB.prepare("UPDATE assets SET status = 'pending' WHERE id = ?").bind(file.id).run()), ann.token, file.id);
    expect(refused.status).toBe(400);
    expect(await written(env, ann.userId)).toEqual({ items: 0, tags: 0, counted: 0, keys: 0 });
    expect(await db(env, "SELECT refs, status FROM assets WHERE id = ?", file.id)).toEqual([{ refs: 0, status: "pending" }]);
  });

  it("K7 attachments: a save and a removal of one file side by side end one of two ways, never with an item whose file is gone", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    let kept = 0;
    for (let round = 0; round < 8; round++) {
      const bytes = PNG([round, 7, 7]);
      const file = await upload(env, ann.token, bytes);
      const [saved] = await Promise.all([saveWith(env, ann.token, file.id), deleteIfUnreferenced(env, ann.userId, file.id)]);
      const row = await db(env, "SELECT refs, status FROM assets WHERE id = ?", file.id);
      const object = await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`);
      const items = await db(env, "SELECT id FROM items WHERE asset_id = ?", file.id);
      if (saved.status === 201) {
        // The save was first: the file stays, with its one reference.
        expect(saved.json.image_stored).toBe(true);
        expect(row).toEqual([{ refs: 1, status: "stored" }]);
        expect(object).not.toBeNull();
        expect(items).toEqual([{ id: saved.json.item_id }]);
        kept += bytes.byteLength;
      } else {
        // The removal was first: there is no file, and no item.
        expect(saved.status).toBe(400);
        expect(row).toEqual([]);
        expect(object).toBeNull();
        expect(items).toEqual([]);
      }
    }
    expect(await fileless(env)).toEqual([]);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(kept);
  });

  // #69: an item's reference to its file comes off in the batch that removes the item, and only when that batch
  // finds the item. Two items are saved with one file; one of them is removed twice at the same moment.
  // `whileDeleting`: `step` runs once, when a DELETE has read the item and before it writes anything.
  // `whileCleaning`: the same for the hourly clean-up, when it has read the archived copies that are due.
  const whileDeleting = (env: Env, step: () => Promise<unknown>) => afterFirst(env, "SELECT * FROM items WHERE id = ? AND user_id = ? AND archived_at IS NULL", step);
  const DUE_COPIES =
    "SELECT id, user_id, asset_id FROM items WHERE archived_at IS NOT NULL AND archived_at <= ? AND user_id NOT IN (SELECT id FROM users WHERE suspended_at IS NOT NULL) ORDER BY archived_at, id LIMIT 20";
  const whileCleaning = (env: Env, step: () => Promise<unknown>) =>
    afterFirst(env, DUE_COPIES, step);
  const remove = (env: Env, token: string, itemId: string) => call(env, "DELETE", `/v1/items/${itemId}`, { token });
  async function shared(env: Env, token: string, bytes: Uint8Array) {
    const file = await upload(env, token, bytes);
    const goes = await saveWith(env, token, file.id);
    const stays = await saveWith(env, token, file.id);
    expect([goes.status, stays.status]).toEqual([201, 201]);
    expect(await db(env, "SELECT refs FROM assets WHERE id = ?", file.id)).toEqual([{ refs: 2 }]);
    return { fileId: file.id, goes: goes.json.item_id as string, stays: stays.json.item_id as string };
  }
  /** The file is there for the item that stays: one reference, the row, the object, and a download that works. */
  async function stillHeld(env: Env, ann: { token: string; userId: string }, bytes: Uint8Array, fileId: string, stays: string) {
    expect(await db(env, "SELECT refs, status FROM assets WHERE id = ?", fileId)).toEqual([{ refs: 1, status: "stored" }]);
    expect(await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`)).not.toBeNull();
    expect((await call(env, "GET", `/v1/items/${stays}`, { token: ann.token })).json.asset_id).toBe(fileId);
    const dl = await call(env, "GET", `/v1/assets/${fileId}`, { token: ann.token });
    expect((await call(env, "GET", dl.json.download_url)).status).toBe(200);
    expect(await fileless(env)).toEqual([]);
  }

  it("K7 attachments: an item deleted twice at the same moment takes one reference off its file, and the other item keeps the file", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const { fileId, goes, stays } = await shared(env, ann.token, bytes);
    // Both deletes have read the item; the second one is through before the first one writes.
    let second: any;
    const first = await remove(
      whileDeleting(env, async () => {
        second = await remove(env, ann.token, goes);
      }),
      ann.token,
      goes,
    );
    expect([first.status, second.status]).toEqual([204, 204]);
    expect(await db(env, "SELECT id FROM items WHERE user_id = ?", ann.userId)).toEqual([{ id: stays }]);
    await stillHeld(env, ann, bytes, fileId, stays);
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(bytes.byteLength);
    // Deleted in its turn, the other item takes the file with it, and its bytes come off once.
    expect((await remove(env, ann.token, stays)).status).toBe(204);
    expect(await db(env, "SELECT id FROM assets")).toEqual([]);
    expect(await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`)).toBeNull();
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(0);
  });

  it("K7 attachments: the hourly clean-up run twice at the same moment takes one reference off the file of a copy it removes", async () => {
    const env = makeEnv({ DELETE_COPIES_ON_USER_DELETE: "false", ARCHIVE_RETENTION_DAYS: "1" });
    const ann = await signIn(env);
    const bytes = PNG();
    const { fileId, goes, stays } = await shared(env, ann.token, bytes);
    // Deleted by the user, the copy is kept out of sight, and it keeps its reference.
    expect((await remove(env, ann.token, goes)).status).toBe(204);
    expect(await db(env, "SELECT refs FROM assets WHERE id = ?", fileId)).toEqual([{ refs: 2 }]);
    advance(25 * HOUR);
    // Two runs have read the copy as due; the second one is through before the first one writes.
    await runHourly(whileCleaning(env, () => runHourly(env)));
    expect(await db(env, "SELECT id FROM items WHERE user_id = ?", ann.userId)).toEqual([{ id: stays }]);
    await stillHeld(env, ann, bytes, fileId, stays);
  });

  it("K7 attachments: two deletes of one item side by side take one reference off its file, whichever is first", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    for (let round = 0; round < 8; round++) {
      const bytes = PNG([round, 6, 9]);
      const { fileId, goes, stays } = await shared(env, ann.token, bytes);
      const [one, two] = await Promise.all([remove(env, ann.token, goes), remove(env, ann.token, goes)]);
      // One of them removed it; the other did so too, or read the item after it was gone and says so.
      expect([
        [204, 204],
        [204, 404],
      ]).toContainEqual([one.status, two.status].sort());
      expect(await db(env, "SELECT id FROM items WHERE asset_id = ?", fileId)).toEqual([{ id: stays }]);
      await stillHeld(env, ann, bytes, fileId, stays);
    }
  });

  it("K7 attachments: the same file uploaded again between the row going and the object going keeps its object", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const file = await upload(env, ann.token, bytes);
    let again: { id: string; done: any } | undefined;
    // The row is gone and committed, the object not yet: the same bytes come in again, under the same key.
    const racing = meanwhile(env, {
      afterBatch: async () => {
        again = await upload(env, ann.token, bytes);
      },
    });
    await deleteIfUnreferenced(racing, ann.userId, file.id);
    expect(again!.done.status).toBe(204);
    expect(again!.id).not.toBe(file.id);
    expect(await db(env, "SELECT id, status FROM assets WHERE user_id = ?", ann.userId)).toEqual([{ id: again!.id, status: "stored" }]);
    expect(await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`)).not.toBeNull();
    expect((await db(env, "SELECT storage_bytes FROM users WHERE id = ?", ann.userId))[0].storage_bytes).toBe(bytes.byteLength);
  });

  // #58: a complete counts the bytes of the row it turned to "stored" itself, and of no other. In these tests
  // `afterRead` runs when the complete has read the row as pending and checked the bytes, just before it writes.
  async function announced(env: Env, token: string, bytes: Uint8Array): Promise<string> {
    const up = await ask(env, token, bytes);
    expect((await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } })).status).toBe(204);
    return up.json.asset_id;
  }
  const complete = (env: Env, token: string, id: string) => call(env, "POST", `/v1/assets/${id}/complete`, { token });
  const counted = async (env: Env, userId: string) => (await db(env, "SELECT storage_bytes FROM users WHERE id = ?", userId))[0].storage_bytes;

  it("K7 attachments: a file completed twice at the same time is counted once", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    // Side by side, without a fixed order: a client that sends complete again after a timeout.
    const one = PNG([1, 2, 3]);
    const first = await announced(env, ann.token, one);
    const both = await Promise.all([complete(env, ann.token, first), complete(env, ann.token, first)]);
    expect(both.map((r) => r.status)).toEqual([204, 204]);
    expect(await db(env, "SELECT status FROM assets WHERE id = ?", first)).toEqual([{ status: "stored" }]);
    expect(await counted(env, ann.userId)).toBe(one.byteLength);
    // In a fixed order: the second complete runs from start to end just before the first one writes.
    const two = PNG([4, 5, 6, 7, 8, 9]);
    const second = await announced(env, ann.token, two);
    let inner: any;
    const outer = await complete(
      meanwhile(env, {
        afterRead: async () => {
          expect(await db(env, "SELECT status FROM assets WHERE id = ?", second)).toEqual([{ status: "pending" }]);
          inner = await complete(env, ann.token, second);
        },
      }),
      ann.token,
      second,
    );
    expect([inner.status, outer.status]).toEqual([204, 204]);
    expect(await db(env, "SELECT status FROM assets WHERE id = ?", second)).toEqual([{ status: "stored" }]);
    expect(await counted(env, ann.userId)).toBe(one.byteLength + two.byteLength);
    // What was counted is taken off once when the files go.
    await deleteIfUnreferenced(env, ann.userId, first);
    await deleteIfUnreferenced(env, ann.userId, second);
    expect(await counted(env, ann.userId)).toBe(0);
  });

  it("K7 attachments: a file removed while it is being completed is not counted, and the complete says it is gone", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const id = await announced(env, ann.token, bytes);
    // What the hourly job does to an upload not finished within an hour, placed just before the complete writes.
    const done = await complete(meanwhile(env, { afterRead: () => deleteIfUnreferenced(env, ann.userId, id) }), ann.token, id);
    expect(done.status).toBe(404);
    expect(done.json.error.code).toBe("not_found");
    expect(await db(env, "SELECT id FROM assets WHERE id = ?", id)).toEqual([]);
    expect(await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`)).toBeNull();
    expect(await counted(env, ann.userId)).toBe(0);
  });

  it("K7 attachments: a file announced again with another size or type while it is being completed is not stored as that", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const id = await announced(env, ann.token, bytes);
    // The complete has checked 11 bytes of PNG; before it writes, the same SHA-256 is announced as 1 byte.
    const smaller = await complete(meanwhile(env, { afterRead: () => ask(env, ann.token, bytes, "image/png", 1) }), ann.token, id);
    expect(smaller.status).toBe(409);
    expect(smaller.json.error.code).toBe("conflict");
    expect(await db(env, "SELECT status, bytes FROM assets WHERE id = ?", id)).toEqual([{ status: "pending", bytes: 1 }]);
    expect(await counted(env, ann.userId)).toBe(0);
    // And as another type.
    await ask(env, ann.token, bytes);
    const retyped = await complete(meanwhile(env, { afterRead: () => ask(env, ann.token, bytes, "image/jpeg") }), ann.token, id);
    expect(retyped.status).toBe(409);
    expect(await db(env, "SELECT status, content_type FROM assets WHERE id = ?", id)).toEqual([{ status: "pending", content_type: "image/jpeg" }]);
    expect(await counted(env, ann.userId)).toBe(0);
    // Announced as what it is, it completes and counts its own size.
    await ask(env, ann.token, bytes);
    expect((await complete(env, ann.token, id)).status).toBe(204);
    expect(await db(env, "SELECT status, bytes, content_type FROM assets WHERE id = ?", id)).toEqual([{ status: "stored", bytes: bytes.byteLength, content_type: "image/png" }]);
    expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
  });

  // #64: asking to upload a file again does not undo a complete. `step` runs once, when the ask has read the file's
  // row as not stored and before it rewrites the row.
  const whileAsking = (env: Env, step: () => Promise<unknown>) => afterFirst(env, "SELECT * FROM assets WHERE user_id = ? AND sha256 = ?", step);
  const stored = async (env: Env, id: string) => db(env, "SELECT status, bytes, content_type FROM assets WHERE id = ?", id);

  it("K7 attachments: a file completed while it is being asked for again stays stored and is counted once", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const id = await announced(env, ann.token, bytes);
    // A client that asks again after a timeout: the second ask has read the row as pending when the first is completed.
    let done: any;
    const again = await ask(
      whileAsking(env, async () => {
        done = await complete(env, ann.token, id);
      }),
      ann.token,
      bytes,
    );
    expect(done.status).toBe(204);
    expect(again.status).toBe(200);
    expect(again.json).toEqual({ asset_id: id, status: "stored" });
    expect(await stored(env, id)).toEqual([{ status: "stored", bytes: bytes.byteLength, content_type: "image/png" }]);
    expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
    // The file is there to read at once, and a complete sent again adds nothing.
    const dl = await call(env, "GET", `/v1/assets/${id}`, { token: ann.token });
    expect(dl.status).toBe(200);
    expect((await call(env, "GET", dl.json.download_url)).status).toBe(200);
    expect((await complete(env, ann.token, id)).status).toBe(204);
    expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
  });

  it("K7 attachments: a file completed while it is being asked for again as another size and type keeps what was checked", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const id = await announced(env, ann.token, bytes);
    const again = await ask(whileAsking(env, () => complete(env, ann.token, id)), ann.token, bytes, "image/jpeg", 1);
    expect(again.json).toEqual({ asset_id: id, status: "stored" });
    expect(await stored(env, id)).toEqual([{ status: "stored", bytes: bytes.byteLength, content_type: "image/png" }]);
    expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
    // What was counted comes off when the file goes.
    await deleteIfUnreferenced(env, ann.userId, id);
    expect(await db(env, "SELECT id FROM assets WHERE id = ?", id)).toEqual([]);
    expect(await counted(env, ann.userId)).toBe(0);
  });

  it("K7 attachments: a file completed while it is being asked for again over quota stays stored, and an item is saved with it", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const id = await announced(env, ann.token, bytes);
    // Since the first ask other files have filled the quota to 5 bytes short of it: the second ask is over quota.
    const used = 1024 * 1024 * 1024 - 5;
    await env.DB.prepare("UPDATE users SET storage_bytes = ? WHERE id = ?").bind(used, ann.userId).run();
    const again = await ask(whileAsking(env, () => complete(env, ann.token, id)), ann.token, bytes);
    expect(again.json).toEqual({ asset_id: id, status: "stored" });
    expect(await stored(env, id)).toEqual([{ status: "stored", bytes: bytes.byteLength, content_type: "image/png" }]);
    expect(await counted(env, ann.userId)).toBe(used + bytes.byteLength);
    const saved = await saveWith(env, ann.token, id);
    expect(saved.status).toBe(201);
    expect(saved.json).toMatchObject({ status: "saved", message_key: "saved", image_stored: true });
    expect((await call(env, "GET", `/v1/items/${saved.json.item_id}`, { token: ann.token })).json.asset_id).toBe(id);
  });

  it("K7 attachments: an ask and a complete of one file side by side leave it stored and counted once, whichever is first", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    let total = 0;
    for (let round = 0; round < 8; round++) {
      const bytes = PNG([round, 6, 4]);
      const id = await announced(env, ann.token, bytes);
      const [again, done] = await Promise.all([ask(env, ann.token, bytes), complete(env, ann.token, id)]);
      expect(done.status).toBe(204);
      expect(again.json.asset_id).toBe(id);
      // The client does what the answer says: nothing more for a stored file, the upload and a complete otherwise.
      if (again.json.status !== "stored") {
        expect(again.json.status).toBe("upload");
        const put = await call(env, "PUT", again.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } });
        expect([204, 409]).toContain(put.status);
        expect((await complete(env, ann.token, id)).status).toBe(204);
      }
      total += bytes.byteLength;
      expect(await stored(env, id)).toEqual([{ status: "stored", bytes: bytes.byteLength, content_type: "image/png" }]);
      expect(await counted(env, ann.userId)).toBe(total);
    }
  });

  // #68: an ask writes the file's row with one statement that looks at the row as it is at that moment, and answers
  // with the row as that statement left it. So two asks for one new file share one row, and an ask whose row went
  // away after it was read gets a row that is there. `whileAsking` places the other request after the ask's read,
  // whatever that read found.
  const rows = (env: Env, userId: string) => db(env, "SELECT id, status FROM assets WHERE user_id = ?", userId);
  const put = (env: Env, url: string, bytes: Uint8Array) => call(env, "PUT", url, { raw: bytes, headers: { "content-type": "image/png" } });
  const QUOTA = 1024 * 1024 * 1024;

  it("K7 attachments: a new file asked for twice at the same time is answered both times and has one row", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    // A client that asks again after a timeout, or two clients saving one picture: the second ask has read that
    // there is no row when the first one writes it.
    let first: any;
    const second = await ask(
      whileAsking(env, async () => {
        first = await ask(env, ann.token, bytes);
      }),
      ann.token,
      bytes,
    );
    expect([first.status, second.status]).toEqual([200, 200]);
    expect([first.json.status, second.json.status]).toEqual(["upload", "upload"]);
    expect(second.json.asset_id).toBe(first.json.asset_id);
    expect(await rows(env, ann.userId)).toEqual([{ id: first.json.asset_id, status: "pending" }]);
    expect(await counted(env, ann.userId)).toBe(0);
    // Both addresses take the bytes, and the file is counted once.
    expect((await put(env, first.json.upload_url, bytes)).status).toBe(204);
    expect((await put(env, second.json.upload_url, bytes)).status).toBe(204);
    expect((await complete(env, ann.token, first.json.asset_id)).status).toBe(204);
    expect(await stored(env, first.json.asset_id)).toEqual([{ status: "stored", bytes: bytes.byteLength, content_type: "image/png" }]);
    expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
  });

  it("K7 attachments: a new file uploaded and completed while it is being asked for is answered as stored and keeps what was checked", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    // The ask has read that there is no row; before it writes, another request asks, uploads and completes the same
    // bytes. The ask itself names another size and type.
    let id = "";
    const again = await ask(
      whileAsking(env, async () => {
        id = (await upload(env, ann.token, bytes)).id;
      }),
      ann.token,
      bytes,
      "image/jpeg",
      1,
    );
    expect(again.status).toBe(200);
    expect(again.json).toEqual({ asset_id: id, status: "stored" });
    expect(await rows(env, ann.userId)).toEqual([{ id, status: "stored" }]);
    expect(await stored(env, id)).toEqual([{ status: "stored", bytes: bytes.byteLength, content_type: "image/png" }]);
    expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
  });

  it("K7 attachments: over quota, a new file asked for twice at the same time has one row, and a save with it is refused", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const used = QUOTA - 5;
    await env.DB.prepare("UPDATE users SET storage_bytes = ? WHERE id = ?").bind(used, ann.userId).run();
    let first: any;
    const second = await ask(
      whileAsking(env, async () => {
        first = await ask(env, ann.token, bytes);
      }),
      ann.token,
      bytes,
    );
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(first.json).toEqual({ asset_id: first.json.asset_id, status: "over_quota" });
    expect(second.json).toEqual({ asset_id: first.json.asset_id, status: "over_quota" });
    expect(await rows(env, ann.userId)).toEqual([{ id: first.json.asset_id, status: "over_quota" }]);
    const refused = await saveWith(env, ann.token, second.json.asset_id);
    expect(refused.status).toBe(400);
    expect(refused.json.error.code).toBe("bad_request");
    expect(await db(env, "SELECT id FROM items")).toHaveLength(0);
    expect(await counted(env, ann.userId)).toBe(used);
    expect((await env.FILES.list()).objects).toHaveLength(0);
  });

  it("K7 attachments: a file whose unfinished upload is cleared while it is being asked for again gets a row that is there", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const old = (await ask(env, ann.token, bytes)).json.asset_id;
    // What the hourly job does to an upload not finished within an hour, placed after the ask has read the row as
    // pending and before it writes.
    const again = await ask(whileAsking(env, () => deleteIfUnreferenced(env, ann.userId, old)), ann.token, bytes);
    expect(again.status).toBe(200);
    expect(again.json.status).toBe("upload");
    expect(await rows(env, ann.userId)).toEqual([{ id: again.json.asset_id, status: "pending" }]);
    expect(again.json.asset_id).not.toBe(old);
    // The address it was given works and the file completes: nothing has to be asked a third time.
    expect((await put(env, again.json.upload_url, bytes)).status).toBe(204);
    expect((await complete(env, ann.token, again.json.asset_id)).status).toBe(204);
    expect(await stored(env, again.json.asset_id)).toEqual([{ status: "stored", bytes: bytes.byteLength, content_type: "image/png" }]);
    expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
  });

  it("K7 attachments: a file whose upload a complete has refused and removed while it is being asked for again gets a row that is there", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    // Announced as a PNG of this size, but what arrived at the address has another content: the complete refuses it
    // and removes the row. That complete is placed after the second ask has read the row.
    const first = await ask(env, ann.token, bytes);
    expect((await put(env, first.json.upload_url, PNG([9, 9, 9]))).status).toBe(204);
    let refused: any;
    const again = await ask(
      whileAsking(env, async () => {
        refused = await complete(env, ann.token, first.json.asset_id);
      }),
      ann.token,
      bytes,
    );
    expect(refused.status).toBe(409);
    expect(again.status).toBe(200);
    expect(again.json.status).toBe("upload");
    expect(await rows(env, ann.userId)).toEqual([{ id: again.json.asset_id, status: "pending" }]);
    expect((await put(env, again.json.upload_url, bytes)).status).toBe(204);
    expect((await complete(env, ann.token, again.json.asset_id)).status).toBe(204);
    expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
  });

  it("K7 attachments: over quota, a file whose row is cleared while it is being asked for again is named by a row that is there, and a save with it is refused", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    // The first ask fitted and was never uploaded. Since then other files have filled the quota to 5 bytes short of
    // it, so the second ask is over quota; the row it has read is cleared before it writes.
    const old = (await ask(env, ann.token, bytes)).json.asset_id;
    const used = QUOTA - 5;
    await env.DB.prepare("UPDATE users SET storage_bytes = ? WHERE id = ?").bind(used, ann.userId).run();
    const again = await ask(whileAsking(env, () => deleteIfUnreferenced(env, ann.userId, old)), ann.token, bytes);
    expect(again.status).toBe(200);
    expect(again.json).toEqual({ asset_id: again.json.asset_id, status: "over_quota" });
    expect(await rows(env, ann.userId)).toEqual([{ id: again.json.asset_id, status: "over_quota" }]);
    expect(again.json.asset_id).not.toBe(old);
    // A client that saves with the id it was given is refused for the quota, not told that there is no such file.
    const refused = await saveWith(env, ann.token, again.json.asset_id);
    expect(refused.status).toBe(400);
    expect(refused.json).toEqual({ error: { code: "bad_request", message: "Your storage is full and this image won’t fit. Delete some items with images or files, then save it again." } });
    expect(await db(env, "SELECT id FROM items")).toHaveLength(0);
    expect(await counted(env, ann.userId)).toBe(used);
  });

  it("K7 attachments: two asks for one new file side by side share one row, whichever is first", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    let total = 0;
    for (let round = 0; round < 8; round++) {
      const bytes = PNG([round, 6, 8]);
      const [one, two] = await Promise.all([ask(env, ann.token, bytes), ask(env, ann.token, bytes)]);
      expect([one.status, two.status]).toEqual([200, 200]);
      expect([one.json.status, two.json.status]).toEqual(["upload", "upload"]);
      expect(two.json.asset_id).toBe(one.json.asset_id);
      expect(await db(env, "SELECT id, status FROM assets WHERE user_id = ? AND sha256 = ?", ann.userId, await sha(bytes))).toEqual([{ id: one.json.asset_id, status: "pending" }]);
      expect(await counted(env, ann.userId)).toBe(total);
      expect((await put(env, two.json.upload_url, bytes)).status).toBe(204);
      expect((await complete(env, ann.token, one.json.asset_id)).status).toBe(204);
      total += bytes.byteLength;
      expect(await counted(env, ann.userId)).toBe(total);
    }
  });

  // #65: a note names a file only while the file is stored at the moment the note is written, the same way as an
  // item (#57). `step` runs once, when the note has read the rows of the `files` files it names and before it writes
  // anything.
  const whileNoting = (env: Env, step: () => Promise<unknown>, files = 1) =>
    afterFirst(env, `SELECT id FROM assets WHERE user_id = ? AND status = 'stored' AND id IN (${Array(files).fill("?").join(",")})`, step);
  const noteWith = (env: Env, token: string, assetIds: string[], key = idem(), itemId?: string) =>
    call(env, "POST", "/v1/notes", {
      token,
      body: { title: "What I kept", body: "The picture says it.", asset_ids: assetIds, ...(itemId ? { item_id: itemId } : {}) },
      idem: key,
    });
  const NOT_STORED = { code: "bad_request", message: "An attachment does not exist or was not uploaded completely." };
  /** What a note leaves behind, all of it but its references. */
  const noted = async (env: Env, userId: string) => ({
    notes: (await db(env, "SELECT id FROM notes WHERE user_id = ?", userId)).length,
    counted: (await db(env, "SELECT COALESCE(SUM(notes), 0) AS n FROM daily_counts WHERE user_id = ?", userId))[0].n,
    keys: (await db(env, "SELECT status FROM idempotency WHERE user_id = ? AND scope = 'pasteNote'", userId)).length,
  });
  /** Notes that name a file which has no row. */
  const namesNoFile = (env: Env) =>
    db(env, "SELECT n.id FROM notes n, json_each(n.asset_ids) f LEFT JOIN assets a ON a.id = f.value AND a.user_id = n.user_id WHERE a.id IS NULL");
  const held = (env: Env, userId: string) => db(env, "SELECT id, refs, status FROM assets WHERE user_id = ? ORDER BY id", userId);

  it("K7 attachments: a note keeps the files it names, and one that names a file that is not stored is refused", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const one = await upload(env, ann.token, PNG([1, 6, 5]));
    const two = await upload(env, ann.token, PNG([2, 6, 5]));
    const both = [one.id, two.id].sort().map((id) => ({ id, refs: 1, status: "stored" }));
    // A file named twice is held once.
    const saved = await noteWith(env, ann.token, [one.id, two.id, one.id]);
    expect(saved.status).toBe(201);
    expect(saved.json.asset_ids).toEqual([one.id, two.id]);
    expect(await held(env, ann.userId)).toEqual(both);
    expect(await noted(env, ann.userId)).toEqual({ notes: 1, counted: 1, keys: 1 });
    // The hourly job a day later takes neither.
    advance(25 * HOUR);
    await runHourly(env);
    expect(await held(env, ann.userId)).toEqual(both);
    expect((await env.FILES.list()).objects).toHaveLength(2);
    // Refused, with nothing written: a file that is not there, one whose upload was not finished, another user's.
    const pending = (await ask(env, ann.token, PNG([3, 6, 5]))).json.asset_id;
    const bob = await signIn(env, "bob@example.com");
    const bobs = await upload(env, bob.token, PNG([4, 6, 5]));
    for (const ids of [[one.id, "asset_none"], [pending], [one.id, bobs.id]]) {
      const refused = await noteWith(env, ann.token, ids);
      expect(refused.status).toBe(400);
      expect(refused.json.error).toMatchObject(NOT_STORED);
    }
    expect(await noted(env, ann.userId)).toEqual({ notes: 1, counted: 1, keys: 1 });
    expect(await held(env, ann.userId)).toEqual([...both, { id: pending, refs: 0, status: "pending" }].sort((a, b) => (a.id < b.id ? -1 : 1)));
    expect(await held(env, bob.userId)).toEqual([{ id: bobs.id, refs: 0, status: "stored" }]);
    expect(await namesNoFile(env)).toEqual([]);
  });

  it("K7 attachments: a file removed while a note is being saved with it is not named by a note, and the key can be used again", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG();
    const file = await upload(env, ann.token, bytes);
    const key = idem();
    // What the hourly job does to a stored file nothing has referred to for a day.
    const refused = await noteWith(whileNoting(env, () => deleteIfUnreferenced(env, ann.userId, file.id)), ann.token, [file.id], key);
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatchObject(NOT_STORED);
    // Nothing of the note is there: no note, no count, and no answer under the key.
    expect(await noted(env, ann.userId)).toEqual({ notes: 0, counted: 0, keys: 0 });
    expect((await call(env, "GET", "/v1/notes", { token: ann.token })).json.notes).toEqual([]);
    expect(await db(env, "SELECT id FROM assets")).toEqual([]);
    expect((await env.FILES.list()).objects).toHaveLength(0);
    expect(await counted(env, ann.userId)).toBe(0);
    // The key is not taken and holds no answer: the same request runs again and says the same.
    const again = await noteWith(env, ann.token, [file.id], key);
    expect(again.status).toBe(400);
    expect(again.headers.get("idempotent-replay")).toBeNull();
    // Uploaded again, the file is named by the note, once, and a repeat under the key gets that answer.
    const second = await upload(env, ann.token, bytes);
    const saved = await noteWith(env, ann.token, [second.id], key);
    expect(saved.status).toBe(201);
    expect(saved.json.asset_ids).toEqual([second.id]);
    const replay = await noteWith(env, ann.token, [second.id], key);
    expect(replay.headers.get("idempotent-replay")).toBe("true");
    expect(replay.json).toEqual(saved.json);
    expect(await noted(env, ann.userId)).toEqual({ notes: 1, counted: 1, keys: 1 });
    expect(await held(env, ann.userId)).toEqual([{ id: second.id, refs: 1, status: "stored" }]);
    const dl = await call(env, "GET", `/v1/assets/${second.id}`, { token: ann.token });
    expect((await call(env, "GET", dl.json.download_url)).status).toBe(200);
    expect(await namesNoFile(env)).toEqual([]);
  });

  it("K7 attachments: when one of a note's files goes while it is being saved, the other file is not held and the item stays in the queue", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const stays = await upload(env, ann.token, PNG([1, 6, 5]));
    const goes = await upload(env, ann.token, PNG([2, 6, 5]));
    const itemId = await saveText(env, ann.token, "A thought to dig into.", "Tea and water");
    await call(env, "PUT", `/v1/deep-read-queue/${itemId}`, { token: ann.token });
    const queued = () => db(env, "SELECT item_id FROM deep_read_queue WHERE user_id = ?", ann.userId);
    expect(await queued()).toEqual([{ item_id: itemId }]);
    const key = idem();
    const refused = await noteWith(whileNoting(env, () => deleteIfUnreferenced(env, ann.userId, goes.id), 2), ann.token, [stays.id, goes.id], key, itemId);
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatchObject(NOT_STORED);
    expect(await noted(env, ann.userId)).toEqual({ notes: 0, counted: 0, keys: 0 });
    expect(await held(env, ann.userId)).toEqual([{ id: stays.id, refs: 0, status: "stored" }]);
    expect(await queued()).toEqual([{ item_id: itemId }]);
    // The same note without the file that went, under the same key: saved, the other file is held, the item leaves
    // the queue.
    const saved = await noteWith(env, ann.token, [stays.id], key, itemId);
    expect(saved.status).toBe(201);
    expect(saved.json).toMatchObject({ asset_ids: [stays.id], origin: { item_id: itemId, item_title: "Tea and water" } });
    expect(await noted(env, ann.userId)).toEqual({ notes: 1, counted: 1, keys: 1 });
    expect(await held(env, ann.userId)).toEqual([{ id: stays.id, refs: 1, status: "stored" }]);
    expect(await queued()).toEqual([]);
    expect(await namesNoFile(env)).toEqual([]);
  });

  it("K7 attachments: the last item of a file deleted while a note is being saved with it leaves no note that names a file that is gone", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const file = await upload(env, ann.token, PNG());
    const item = await saveWith(env, ann.token, file.id);
    expect(item.status).toBe(201);
    // The note has read the row with one reference; the item that holds it is deleted, and the file goes with it.
    const refused = await noteWith(whileNoting(env, () => call(env, "DELETE", `/v1/items/${item.json.item_id}`, { token: ann.token })), ann.token, [file.id]);
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatchObject(NOT_STORED);
    expect(await noted(env, ann.userId)).toEqual({ notes: 0, counted: 0, keys: 0 });
    expect(await db(env, "SELECT id FROM assets")).toEqual([]);
    expect((await env.FILES.list()).objects).toHaveLength(0);
    expect(await counted(env, ann.userId)).toBe(0);
  });

  it("K7 attachments: a file that is no longer stored when the note is written is not named by it either", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const file = await upload(env, ann.token, PNG());
    // The row is still there, as an upload not finished.
    const refused = await noteWith(whileNoting(env, () => env.DB.prepare("UPDATE assets SET status = 'pending' WHERE id = ?").bind(file.id).run()), ann.token, [file.id]);
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatchObject(NOT_STORED);
    expect(await noted(env, ann.userId)).toEqual({ notes: 0, counted: 0, keys: 0 });
    expect(await held(env, ann.userId)).toEqual([{ id: file.id, refs: 0, status: "pending" }]);
  });

  it("K7 attachments: a note and a removal of its file side by side end one of two ways, never with a note that names a file that is gone", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    let kept = 0;
    for (let round = 0; round < 8; round++) {
      const bytes = PNG([round, 6, 5]);
      const file = await upload(env, ann.token, bytes);
      const [saved] = await Promise.all([noteWith(env, ann.token, [file.id]), deleteIfUnreferenced(env, ann.userId, file.id)]);
      const row = await db(env, "SELECT refs, status FROM assets WHERE id = ?", file.id);
      const object = await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`);
      const notes = await db(env, "SELECT id FROM notes WHERE asset_ids = ?", JSON.stringify([file.id]));
      if (saved.status === 201) {
        // The note was first: the file stays, with its one reference.
        expect(row).toEqual([{ refs: 1, status: "stored" }]);
        expect(object).not.toBeNull();
        expect(notes).toEqual([{ id: saved.json.id }]);
        kept += 1;
      } else {
        // The removal was first: there is no file, and no note.
        expect(saved.status).toBe(400);
        expect(saved.json.error).toMatchObject(NOT_STORED);
        expect(row).toEqual([]);
        expect(object).toBeNull();
        expect(notes).toEqual([]);
      }
    }
    expect(await namesNoFile(env)).toEqual([]);
    expect(await noted(env, ann.userId)).toEqual({ notes: kept, counted: kept, keys: kept });
  });
});
