import { describe, expect, it } from "vitest";
import { advance, MINUTE, SECOND } from "../src/clock";
import { runMinute } from "../src/cron";
import { builtinActor } from "../src/services/accounts";
import { claimWork, submitResults } from "../src/services/work";
import { CONTRACT } from "../src/generated/contract";
import { composeNotifications } from "../src/services/notify";
import { PUSH_MESSAGE_MAX_BYTES } from "../src/services/push";
import { b64url, fromB64url } from "../src/util";
import { analysed, builtinModel, call, connectDevice, db, LLM, makeEnv, saveText, signIn, withHelper, type Outbound, type Session } from "./helpers";

const enc = new TextEncoder();

/** The one notification a batch gives, or null: for the cases whose batch can give one at most. */
async function composeNotification(...args: Parameters<typeof composeNotifications>) {
  const notes = await composeNotifications(...args);
  expect(notes.length).toBeLessThanOrEqual(1);
  return notes[0] ?? null;
}

async function vapidKeys() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return { VAPID_PRIVATE_KEY: jwk.d!, VAPID_PUBLIC_KEY: b64url(raw), publicKey: pair.publicKey };
}

/** A browser's push subscription: its key pair, its auth secret, and how to read what arrives. */
async function subscriber(name: string) {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const pub = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const hkdf = async (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bits: number) =>
    new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), bits));
  const cat = (...p: Uint8Array[]) => {
    const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
    let at = 0;
    for (const x of p) (out.set(x, at), (at += x.length));
    return out;
  };
  return {
    target: { kind: "webpush", endpoint: `https://push.example.net/send/${name}`, keys: { p256dh: b64url(pub), auth: b64url(auth) } },
    async read(body: Uint8Array): Promise<any> {
      const salt = body.slice(0, 16);
      const idLen = body[20];
      const asPub = body.slice(21, 21 + idLen);
      const cipher = body.slice(21 + idLen);
      const asKey = await crypto.subtle.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
      const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey } as any, pair.privateKey, 256));
      const ikm = await hkdf(auth, secret, cat(enc.encode("WebPush: info\0"), pub, asPub), 256);
      const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 128);
      const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 96);
      const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]), cipher));
      return JSON.parse(new TextDecoder().decode(plain.slice(0, plain.lastIndexOf(2))));
    },
  };
}

interface Push {
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

async function setup(pushStatus: (url: string, n: number) => number = () => 201, analysis?: (input: any) => unknown) {
  const keys = await vapidKeys();
  const pushes: Push[] = [];
  const model = builtinModel([], analysis ? { analysis } : {});
  const outbound: Outbound = async (url, init) => {
    if (url.includes("model.test")) return model(url, init);
    pushes.push({ url, headers: init!.headers as Record<string, string>, body: new Uint8Array(init!.body as ArrayBuffer) });
    return new Response(null, { status: pushStatus(url, pushes.length) });
  };
  const env = makeEnv({ ...LLM, VAPID_PRIVATE_KEY: keys.VAPID_PRIVATE_KEY, VAPID_PUBLIC_KEY: keys.VAPID_PUBLIC_KEY, OUTBOUND: outbound });
  const ann = await signIn(env);
  const sub = await subscriber("ann-browser");
  expect((await call(env, "PUT", "/v1/devices/me/push", { token: ann.token, body: sub.target })).status).toBe(204);
  return { env, ann, sub, pushes, keys };
}

async function later(env: any, ms: number) {
  advance(ms);
  await runMinute(env);
}

describe("K18 notifications", () => {
  it("K18 notify: one notification thirty seconds after the built-in assistant finished an analysis, encrypted for the device", async () => {
    const { env, ann, sub, pushes, keys } = await setup();
    expect((await call(env, "GET", "/v1/push/key", { token: ann.token })).json.public_key).toBe(keys.VAPID_PUBLIC_KEY);
    const id = await saveText(env, ann.token, "Green tea likes cooler water.", "Brewing green tea");
    await runMinute(env); // triage, analysis; the batch starts waiting
    expect(pushes).toHaveLength(0);
    await later(env, 29 * SECOND);
    expect(pushes).toHaveLength(0);
    await later(env, 2 * SECOND);
    expect(pushes).toHaveLength(1);
    const p = pushes[0];
    expect(p.url).toBe("https://push.example.net/send/ann-browser");
    expect(p.headers["content-encoding"]).toBe("aes128gcm");
    expect(p.headers.ttl).toBe("86400");
    // The payload can be read with the subscription's keys, and only says the one thing.
    expect(await sub.read(p.body)).toEqual({ title: "Analysis ready", body: "Brewing green tea", count: 1, item_id: id, kind: "analysis" });
    expect(new TextDecoder().decode(p.body)).not.toContain("Brewing");
    // VAPID: an ES256 JWT for the push service's origin, signed with the server key.
    const m = p.headers.authorization.match(/^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/)!;
    expect(m[4]).toBe(keys.VAPID_PUBLIC_KEY);
    expect(JSON.parse(new TextDecoder().decode(fromB64url(m[1])))).toEqual({ typ: "JWT", alg: "ES256" });
    const claims = JSON.parse(new TextDecoder().decode(fromB64url(m[2])));
    expect(claims.aud).toBe("https://push.example.net");
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, keys.publicKey, fromB64url(m[3]), enc.encode(`${m[1]}.${m[2]}`))).toBe(true);
    // Said once, never repeated.
    await later(env, 10 * MINUTE);
    expect(pushes).toHaveLength(1);
    expect(await db(env, "SELECT * FROM notify_batches")).toEqual([]);
  });

  it("K18 notify: results that arrive close together are merged; each new one extends the wait by thirty seconds", async () => {
    const { env, ann, sub, pushes } = await setup();
    await saveText(env, ann.token, "First.");
    await runMinute(env); // t = 0
    advance(20 * SECOND);
    await saveText(env, ann.token, "Second.");
    await runMinute(env); // t = 20 s: second analysis
    await later(env, 15 * SECOND); // t = 35 s: more than 30 seconds after the first, less after the second
    expect(pushes).toHaveLength(0);
    await later(env, 16 * SECOND); // t = 51 s
    expect(pushes).toHaveLength(1);
    expect(await sub.read(pushes[0].body)).toEqual({ body: "2 analyses are ready.", count: 2, item_id: null, kind: "analysis" });
  });

  it("K18 notify: the wait never exceeds ten minutes from the first result", async () => {
    const { env, ann, sub, pushes } = await setup();
    for (let i = 0; i < 24; i++) {
      await saveText(env, ann.token, `Thought ${i}.`);
      await runMinute(env); // a new analysis every 25 seconds keeps extending the wait
      advance(25 * SECOND);
    }
    expect(pushes).toHaveLength(0); // t = 600 s exactly at the end of the loop
    await runMinute(env);
    expect(pushes).toHaveLength(1);
    expect((await sub.read(pushes[0].body)).count).toBe(24);
  });

  it("K18 notify: only the built-in assistants trigger it — the user's own assistant never does, and triage never does", async () => {
    const { env, ann, pushes } = await setup();
    const { connectAssistant, claim, submit, analysis, coreTriage } = await import("./helpers");
    const helper = await connectAssistant(env, ann, { name: "Helper", kind: "scheduled", steps: ["analysis"] });
    await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { analysis: helper.assistantId } } });
    const id = await saveText(env, ann.token, "For my own assistant.");
    await runMinute(env); // the built-in dispatch assistant triages it
    const c = await claim(env, helper.access, "analysis");
    await submit(env, helper.access, c.claim_id, [analysis(id)]);
    expect(await db(env, "SELECT * FROM notify_batches")).toEqual([]);
    await later(env, 11 * MINUTE);
    expect(pushes).toHaveLength(0);
    expect(coreTriage).toBeTruthy();
  });

  it("K18 notify: what the user already opened, marked or queued is left out; if nothing is left, nothing is sent", async () => {
    const { env, ann, sub, pushes } = await setup();
    const opened = await saveText(env, ann.token, "Opened.");
    const marked = await saveText(env, ann.token, "Marked.");
    const queued = await saveText(env, ann.token, "Queued.");
    const deleted = await saveText(env, ann.token, "Deleted.");
    await runMinute(env);
    await runMinute(env); // two per run
    await call(env, "GET", `/v1/items/${opened}`, { token: ann.token });
    await call(env, "PUT", `/v1/items/${marked}/signal`, { token: ann.token, body: { signal: "seen" } });
    await call(env, "PUT", `/v1/deep-read-queue/${queued}`, { token: ann.token });
    await call(env, "DELETE", `/v1/items/${deleted}`, { token: ann.token });
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(0);
    expect(await db(env, "SELECT * FROM notify_batches")).toEqual([]);
    // With one left untouched, the sentence is about that one only.
    const a = await saveText(env, ann.token, "Left alone.", "Left alone");
    const b = await saveText(env, ann.token, "Looked at.");
    await runMinute(env);
    await call(env, "GET", `/v1/items/${b}`, { token: ann.token });
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
    expect(await sub.read(pushes[0].body)).toMatchObject({ count: 1, item_id: a });
  });

  it("K18 notify: it goes to read and manage devices that registered, each once; not to save-only devices or devices that did not register", async () => {
    const { env, ann, pushes } = await setup();
    const reader = await connectDevice(env, ann, "read");
    const silent = await connectDevice(env, ann, "read");
    const saver = await connectDevice(env, ann, "save");
    const readerSub = await subscriber("reader");
    expect((await call(env, "PUT", "/v1/devices/me/push", { token: reader.token, body: readerSub.target })).status).toBe(204);
    expect((await call(env, "PUT", "/v1/devices/me/push", { token: saver.token, body: (await subscriber("saver")).target })).status).toBe(403);
    expect((await call(env, "PUT", "/v1/devices/me/push", { token: reader.token, body: { ...readerSub.target, endpoint: "http://127.0.0.1/push" } })).status).toBe(400);
    const list = (await call(env, "GET", "/v1/devices", { token: ann.token })).json.devices;
    expect(Object.fromEntries(list.map((d: any) => [d.id, d.notifications]))).toEqual({ [ann.deviceId]: true, [reader.deviceId]: true, [silent.deviceId]: false, [saver.deviceId]: false });
    await saveText(env, ann.token, "A thought.");
    await runMinute(env);
    await later(env, 3 * MINUTE);
    expect(pushes.map((p) => p.url).sort()).toEqual(["https://push.example.net/send/ann-browser", "https://push.example.net/send/reader"]);
    // A device lowered to save-only, one that unregistered, and a revoked one get nothing any more.
    await call(env, "PATCH", `/v1/devices/${reader.deviceId}`, { token: ann.token, body: { tier: "save" } });
    await call(env, "DELETE", "/v1/devices/me/push", { token: ann.token });
    await saveText(env, ann.token, "Another thought.");
    await runMinute(env);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(2);
  });

  it("K18 notify: the user's switch — off means nothing is collected and what was waiting is dropped", async () => {
    const { env, ann, pushes } = await setup();
    await saveText(env, ann.token, "Before switching off.");
    await runMinute(env);
    expect(await db(env, "SELECT user_id FROM notify_batches")).toHaveLength(1);
    const reader = await connectDevice(env, ann, "read");
    expect((await call(env, "PATCH", "/v1/settings", { token: reader.token, body: { notify: false } })).status).toBe(403);
    expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { notify: false } })).json.notify).toBe(false);
    expect(await db(env, "SELECT user_id FROM notify_batches")).toEqual([]);
    await saveText(env, ann.token, "While off.");
    await runMinute(env);
    await later(env, 11 * MINUTE);
    expect(pushes).toHaveLength(0);
  });

  it("K18 notify: a target the push service reports gone is deleted; a failed send is retried once", async () => {
    const gone = await setup(() => 410);
    await saveText(gone.env, gone.ann.token, "A thought.");
    await runMinute(gone.env);
    await later(gone.env, 3 * MINUTE);
    expect(gone.pushes).toHaveLength(1);
    expect(await db(gone.env, "SELECT device_id FROM push_targets")).toEqual([]);

    const flaky = await setup((_, n) => (n === 1 ? 503 : 201));
    await saveText(flaky.env, flaky.ann.token, "Another thought.");
    await runMinute(flaky.env);
    await later(flaky.env, 3 * MINUTE);
    expect(flaky.pushes).toHaveLength(2);
    expect(await db(flaky.env, "SELECT device_id FROM push_targets")).toHaveLength(1);
  });

  it("K18 notify: a deep read finished by a built-in assistant is announced too", async () => {
    const { env, ann, sub, pushes } = await setup();
    // Give the built-in assistant the deep-read step for this test (in production it has analysis and digest).
    const worker = (await builtinActor(env, ann.userId, "worker"))!;
    await env.DB.prepare("UPDATE assistants SET steps = '[\"analysis\",\"digest\",\"deep_read\"]' WHERE id = ?").bind(worker.assistantId).run();
    await env.DB.prepare("UPDATE users SET role_deep_read = ? WHERE id = ?").bind(worker.assistantId, ann.userId).run();
    const actor = (await builtinActor(env, ann.userId, "worker"))!;
    const id = await saveText(env, ann.token, "Read me closely.", "A long read");
    await runMinute(env);
    await call(env, "PUT", `/v1/deep-read-queue/${id}`, { token: ann.token });
    const c = await claimWork(env, actor, "deep_read");
    await submitResults(env, actor, c.claim_id!, [{ kind: "deep_read", item_id: id, read: "It says…", found: "Also…", questions: [] }], undefined, "en");
    await later(env, 3 * MINUTE);
    expect(await sub.read(pushes[0].body)).toEqual({ title: "Deep read ready", body: "A long read", count: 1, item_id: id, kind: "deep_read" });
    // Taken out of the queue before the notification is due: not announced.
    const id2 = await saveText(env, ann.token, "Another.", "Another read");
    await runMinute(env);
    await call(env, "GET", `/v1/items/${id2}`, { token: ann.token });
    await call(env, "PUT", `/v1/deep-read-queue/${id2}`, { token: ann.token });
    const c2 = await claimWork(env, actor, "deep_read");
    await submitResults(env, actor, c2.claim_id!, [{ kind: "deep_read", item_id: id2, read: "r", found: "f", questions: [] }], undefined, "en");
    await call(env, "DELETE", `/v1/deep-read-queue/${id2}`, { token: ann.token });
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
  });

  it("K18 notify: the sentences come from the contract, in the user's language", async () => {
    const keys = await vapidKeys();
    const pushes: Push[] = [];
    const model = builtinModel();
    const env = makeEnv({
      ...LLM,
      VAPID_PRIVATE_KEY: keys.VAPID_PRIVATE_KEY,
      VAPID_PUBLIC_KEY: keys.VAPID_PUBLIC_KEY,
      OUTBOUND: async (url, init) => {
        if (url.includes("model.test")) return model(url, init);
        pushes.push({ url, headers: init!.headers as any, body: new Uint8Array(init!.body as ArrayBuffer) });
        return new Response(null, { status: 201 });
      },
    });
    const li: Session = await signIn(env, "li@example.com", "zh");
    const sub = await subscriber("li");
    await call(env, "PUT", "/v1/devices/me/push", { token: li.token, body: sub.target });
    await saveText(env, li.token, "绿茶要用低一点的水温。", "泡绿茶");
    await runMinute(env);
    await later(env, 3 * MINUTE);
    expect(await sub.read(pushes[0].body)).toMatchObject({ title: "解读好了", body: "泡绿茶" });
    expect(withHelper).toBeTruthy();
    expect(analysed).toBeTruthy();
  });
});

const SAID = CONTRACT.sharedRules.notifications;

/** A sentence of the contract, as the core says it. */
function sentence(key: keyof typeof SAID, lang: "zh" | "en", title = ""): string {
  return SAID[key][lang].replace("{title}", () => title);
}

describe("K18 notify title", () => {
  it("K18 notify: the words are the ones user experience settled, zh and en", () => {
    expect(SAID).toMatchObject({
      title_analysis: { zh: "解读好了", en: "Analysis ready" },
      title_deep_read: { zh: "精读好了", en: "Deep read ready" },
      title_unreadable: { zh: "没读出来，存下的还在", en: "Couldn't read it. Still saved." },
      one_untitled_link: { zh: "你存的网页", en: "A page you saved" },
      one_untitled_text: { zh: "你存的文字", en: "Text you saved" },
      one_untitled_image: { zh: "你存的图片", en: "An image you saved" },
      one_untitled_file: { zh: "你存的文件", en: "A file you saved" },
      one_untitled_other: { zh: "你存的内容", en: "An item you saved" },
      many_analysis: { zh: "{n} 条解读好了。", en: "{n} analyses are ready." },
      many_deep_read: { zh: "{n} 条精读好了。", en: "{n} deep reads are ready." },
      many_unreadable: { zh: "{n} 条没读出来，存下的还在。", en: "Couldn't read {n} items. Still saved." },
    });
    // An analysis and a deep read are never counted in one sentence: each has a notification of its own.
    expect(Object.keys(SAID)).not.toContain("many_mixed");
    // The sentences that carried the title in themselves are gone.
    expect(Object.keys(SAID)).not.toContain("one_analysis");
    expect(Object.keys(SAID)).not.toContain("one_deep_read");
    // Nor are the two whole sentences for an item without a title.
    expect(Object.keys(SAID)).not.toContain("one_analysis_untitled");
    expect(Object.keys(SAID)).not.toContain("one_deep_read_untitled");
    // Nor the two sentences that carried an unreadable item's title in themselves.
    expect(Object.keys(SAID)).not.toContain("one_unreadable");
    expect(Object.keys(SAID)).not.toContain("one_unreadable_untitled");
    // No sentence says "没读到内容" or "没取到内容".
    expect(JSON.stringify(SAID)).not.toMatch(/没读到内容|没取到内容/);
  });

  it("K18 notify: one item with a title of its own — the heading line says what is ready, the body is the title as it is", async () => {
    const { env, ann, sub, pushes } = await setup();
    const id = await saveText(env, ann.token, "Green tea likes cooler water.", "Tea at 80 °C: “why” $& how");
    await runMinute(env);
    await later(env, 3 * MINUTE);
    const got = await sub.read(pushes[0].body);
    expect(got).toEqual({ title: "Analysis ready", body: "Tea at 80 °C: “why” $& how", count: 1, item_id: id, kind: "analysis" });
    expect([...Object.keys(got), "all"].sort()).toEqual([...CONTRACT.sharedRules.push_payload.fields].sort()); // `all` is not there: its group holds this one item
  });

  it("K18 notify: blanks at the ends of a title are dropped, a line break or a run of blanks inside is one space; a title of blanks only, or of characters that show nothing, is no title", async () => {
    const { env, ann } = await setup();
    const id = await saveText(env, ann.token, "A thought.");
    await runMinute(env);
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const events = [{ item_id: id, step: "analysis" as const }];
    await env.DB.prepare("UPDATE items SET title = ? WHERE id = ?").bind("  Tea\r\n at\t\t80 °C　 today \n", id).run();
    expect(await composeNotification(env, user, events)).toEqual({ title: "Analysis ready", body: "Tea at 80 °C today", count: 1, item_id: id, kind: "analysis" });
    await env.DB.prepare("UPDATE items SET title = ? WHERE id = ?").bind(" \n\t　", id).run();
    expect(await composeNotification(env, user, events)).toEqual({ title: "Analysis ready", body: "Text you saved", count: 1, item_id: id, kind: "analysis" });
    // Characters that show nothing are no title either: a zero-width space, a byte-order mark, a word joiner,
    // a zero-width joiner, a soft hyphen, a control character, alone or among blanks.
    for (const nothing of ["\u200b", "\u200b\u200b", "\ufeff", "\u2060", "\u200d", "\u00ad", "\u0001", " \u200b\n\ufeff \u2060\t\u200e "]) {
      await env.DB.prepare("UPDATE items SET title = ? WHERE id = ?").bind(nothing, id).run();
      expect(await composeNotification(env, user, events), JSON.stringify(nothing)).toEqual({ title: "Analysis ready", body: "Text you saved", count: 1, item_id: id, kind: "analysis" });
      expect(((await env.DB.prepare("SELECT title FROM items WHERE id = ?").bind(id).first()) as any).title).toBe(nothing);
    }
    // One among words stays where it is: only a title with nothing to show is no title.
    await env.DB.prepare("UPDATE items SET title = ? WHERE id = ?").bind("Tea\u200btime 👩‍👧", id).run();
    expect(await composeNotification(env, user, events)).toEqual({ title: "Analysis ready", body: "Tea\u200btime 👩‍👧", count: 1, item_id: id, kind: "analysis" });
    // The rule only asks whether there is a title; it never changes one. An emoji put together with U+200D, and
    // the marks that say which way a Hebrew or Arabic title runs, at its ends or inside, come out as they are.
    for (const asIs of ["\u{1F468}\u200d\u{1F469}\u200d\u{1F467}", "\u200fשלום עולם\u200e", "\u200bTea\u200b", "\u202bمرحبا\u202c KeepEssence"]) {
      await env.DB.prepare("UPDATE items SET title = ? WHERE id = ?").bind(asIs, id).run();
      expect(await composeNotification(env, user, events), JSON.stringify(asIs)).toEqual({ title: "Analysis ready", body: asIs, count: 1, item_id: id, kind: "analysis" });
    }
  });

  it("K18 notify: a byte-order mark (U+FEFF) is a blank — off at the ends of a title, one space among its words; the stored title is not touched", async () => {
    const { env, ann } = await setup();
    const id = await saveText(env, ann.token, "A thought.");
    await runMinute(env);
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const events = [{ item_id: id, step: "analysis" as const }];
    for (const [stored, said] of [
      ["\ufeffTea\ufeff", "Tea"],
      ["Keep\ufeffEssence", "Keep Essence"],
    ]) {
      await env.DB.prepare("UPDATE items SET title = ? WHERE id = ?").bind(stored, id).run();
      expect(await composeNotification(env, user, events), JSON.stringify(stored)).toEqual({ title: "Analysis ready", body: said, count: 1, item_id: id, kind: "analysis" });
      expect(((await env.DB.prepare("SELECT title FROM items WHERE id = ?").bind(id).first()) as any).title).toBe(stored);
    }
  });

  it("K18 notify: one item without a title — the same heading line, the body names it by its kind; no 'could not be fetched' in its place", async () => {
    const { env, ann, sub, pushes } = await setup();
    const plain = await saveText(env, ann.token, "A thought.");
    await runMinute(env);
    await env.DB.prepare("UPDATE items SET title = '' WHERE id = ?").bind(plain).run();
    await later(env, 3 * MINUTE);
    const first = await sub.read(pushes[0].body);
    expect(first).toEqual({ title: "Analysis ready", body: "Text you saved", count: 1, item_id: plain, kind: "analysis" });
    expect([...Object.keys(first), "all"].sort()).toEqual([...CONTRACT.sharedRules.push_payload.fields].sort()); // `all` is not there: its group holds this one item
    expect(first.body).not.toMatch(/\{title\}|“”|[.。]/);
    // The same for one whose content could not be fetched.
    const lost = await saveText(env, ann.token, "Another thought.");
    await runMinute(env);
    await env.DB.prepare("UPDATE items SET title = '', content_unavailable = 1 WHERE id = ?").bind(lost).run();
    await later(env, 3 * MINUTE);
    const second = await sub.read(pushes[1].body);
    // The first is still there, not opened: this one is announced as itself, with the sentence about both beside it.
    expect(second).toEqual({ title: "Analysis ready", body: sentence("one_untitled_text", "en"), count: 1, item_id: lost, kind: "analysis", all: { body: "2 analyses are ready.", count: 2 } });
    expect(second.body).not.toContain(CONTRACT.sharedRules.content_unavailable.en);
  });

  it("K18 notify: one item without a title, each of the four kinds, analysis and deep read, zh and en — the heading is word for word the one an item with a title gets, the body is the kind's line", async () => {
    const { env, ann } = await setup();
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const analysed = await saveText(env, ann.token, "A thought.", "Has a title");
    const deep = await saveText(env, ann.token, "Read me closely.", "Has a title");
    await runMinute(env);
    await call(env, "PUT", `/v1/deep-read-queue/${deep}`, { token: ann.token });
    await env.DB.prepare("UPDATE deep_read_queue SET status = 'ready' WHERE item_id = ?").bind(deep).run();
    const body = {
      link: { zh: "你存的网页", en: "A page you saved" },
      text: { zh: "你存的文字", en: "Text you saved" },
      image: { zh: "你存的图片", en: "An image you saved" },
      file: { zh: "你存的文件", en: "A file you saved" },
      // No such kind can be saved (`ItemKind` has the four above): the line for "any other value".
      audio: { zh: "你存的内容", en: "An item you saved" },
    };
    const heading = { analysis: { zh: "解读好了", en: "Analysis ready" }, deep_read: { zh: "精读好了", en: "Deep read ready" } };
    for (const [id, step] of [[analysed, "analysis"], [deep, "deep_read"]] as const) {
      const events = [{ item_id: id, step }];
      for (const lang of ["zh", "en"] as const) {
        await env.DB.prepare("UPDATE items SET title = 'Has a title', kind = 'text' WHERE id = ?").bind(id).run();
        const titled = (await composeNotification(env, { ...user, lang }, events))!;
        expect(titled).toEqual({ title: heading[step][lang], body: "Has a title", count: 1, item_id: id, kind: step });
        for (const kind of Object.keys(body) as (keyof typeof body)[]) {
          await env.DB.prepare("UPDATE items SET title = '', kind = ? WHERE id = ?").bind(kind, id).run();
          const got = (await composeNotification(env, { ...user, lang }, events))!;
          expect(got).toEqual({ title: heading[step][lang], body: body[kind][lang], count: 1, item_id: id, kind: step });
          expect(got.title).toBe(titled.title);
          expect([...Object.keys(got), "all"].sort()).toEqual([...CONTRACT.sharedRules.push_payload.fields].sort()); // `all` is not there: its group holds this one item
        }
      }
    }
    // Each line is the contract's, and none ends in a full stop.
    for (const kind of ["link", "text", "image", "file"] as const) expect(SAID[`one_untitled_${kind}`]).toEqual(body[kind]);
    expect(SAID.one_untitled_other).toEqual(body.audio);
    for (const line of Object.values(body)) expect(line.zh + line.en).not.toMatch(/[.。]/);
  });

  it("K18 notify: an image titled by its file's name, a link titled by its site's name — no title of its own, the body is the kind's line; ready or not read, zh and en; a real title, a text's and a file's are shown", async () => {
    const { env, ann } = await setup();
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const id = await saveText(env, ann.token, "A thought.", "Has a title");
    await runMinute(env);
    const events = [{ item_id: id, step: "analysis" as const }];
    const url = "https://www.Example.com/tea/80";
    // [kind, title, url, site, the kind's line it gets — or null: the title is its own and is shown]
    const cases: [string, string, string | null, string | null, "image" | "link" | null][] = [
      ["image", "IMG_1234.PNG", null, null, "image"],
      ["image", "photo.jpeg", null, null, "image"],
      ["image", "截屏 2026-12-07 15.30.11.png", null, null, "image"],
      ["image", "  scan.TiFF \n", null, null, "image"],
      ...["png", "jpg", "jpeg", "heic", "heif", "gif", "webp", "bmp", "tif", "tiff", "avif"].map((ext): [string, string, null, null, "image"] => ["image", `a.${ext}`, null, null, "image"]),
      ["image", "Tea at 80 °C", null, null, null],
      ["image", "Release 2.0", null, null, null],
      // A file's name without an extension is not told from a title; nor is one of another kind of file.
      ["image", "IMG_1234", null, null, null],
      ["image", "notes.pdf", null, null, null],
      ["image", "png", null, null, null],
      ["link", "example.com", url, null, "link"],
      ["link", "www.example.com", url, null, "link"],
      ["link", "  WWW.Example.COM ", url, null, "link"],
      ["link", "the  tea\n JOURNAL", url, "The Tea Journal", "link"],
      ["link", "Tea at 80 °C", url, "The Tea Journal", null],
      ["link", "The Tea Journal: why 80 °C", url, "The Tea Journal", null],
      // Only that one rule of the page titles: a sign-in page's title is shown as it is.
      ["link", "Sign in", url, "The Tea Journal", null],
      // The two rules are each for their own kind.
      ["link", "photo.jpeg", url, null, null],
      ["file", "report.pdf", null, null, null],
      ["file", "photo.jpeg", null, null, null],
      ["text", "photo.jpeg", null, null, null],
      ["text", "example.com", url, "example.com", null],
    ];
    const heading = { ready: { zh: "解读好了", en: "Analysis ready" }, unreadable: { zh: "没读出来，存下的还在", en: "Couldn't read it. Still saved." } };
    for (const outcome of ["ready", "unreadable"] as const) {
      await env.DB.prepare("UPDATE analyses SET unavailable = ? WHERE item_id = ?").bind(outcome === "unreadable" ? 1 : 0, id).run();
      for (const lang of ["zh", "en"] as const) {
        for (const [kind, title, itemUrl, site, line] of cases) {
          await env.DB.prepare("UPDATE items SET kind = ?, title = ?, url = ?, site = ? WHERE id = ?").bind(kind, title, itemUrl, site, id).run();
          const got = (await composeNotification(env, { ...user, lang }, events))!;
          const body = line ? SAID[`one_untitled_${line}`][lang] : title.trim().replace(/\s+/g, " ");
          expect(got, `${outcome} ${lang} ${kind} ${title}`).toEqual({ title: heading[outcome][lang], body, count: 1, item_id: id, kind: outcome === "ready" ? "analysis" : "unreadable" });
          expect(got.body).not.toBe("");
          // What the notification says is all that changes: the title in the database is as it was.
          expect((await db(env, "SELECT title FROM items WHERE id = ?", id))[0].title).toBe(title);
        }
      }
    }
  });

  it("K18 notify: a deep read of an image titled by its file's name, and of a link titled by its host — the deep-read heading over the kind's line", async () => {
    const { env, ann } = await setup();
    const id = await saveText(env, ann.token, "Read me closely.", "A long read");
    await runMinute(env);
    await call(env, "PUT", `/v1/deep-read-queue/${id}`, { token: ann.token });
    await env.DB.prepare("UPDATE deep_read_queue SET status = 'ready' WHERE item_id = ?").bind(id).run();
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const events = [{ item_id: id, step: "deep_read" as const }];
    await env.DB.prepare("UPDATE items SET kind = 'image', title = 'IMG_1234.PNG' WHERE id = ?").bind(id).run();
    expect(await composeNotification(env, { ...user, lang: "en" }, events)).toEqual({ title: "Deep read ready", body: "An image you saved", count: 1, item_id: id, kind: "deep_read" });
    expect(await composeNotification(env, { ...user, lang: "zh" }, events)).toEqual({ title: "精读好了", body: "你存的图片", count: 1, item_id: id, kind: "deep_read" });
    await env.DB.prepare("UPDATE items SET kind = 'link', title = 'Example.com', url = 'https://www.example.com/a' WHERE id = ?").bind(id).run();
    expect(await composeNotification(env, { ...user, lang: "en" }, events)).toEqual({ title: "Deep read ready", body: "A page you saved", count: 1, item_id: id, kind: "deep_read" });
    expect(await composeNotification(env, { ...user, lang: "zh" }, events)).toEqual({ title: "精读好了", body: "你存的网页", count: 1, item_id: id, kind: "deep_read" });
  });

  it("K18 notify: a deep read of one item — with a title, the deep-read heading over the title; without, the same heading over the kind's line; in the user's language", async () => {
    const { env, ann } = await setup();
    const id = await saveText(env, ann.token, "Read me closely.", "A long read");
    await runMinute(env);
    await call(env, "PUT", `/v1/deep-read-queue/${id}`, { token: ann.token });
    await env.DB.prepare("UPDATE deep_read_queue SET status = 'ready' WHERE item_id = ?").bind(id).run();
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const events = [{ item_id: id, step: "deep_read" as const }];
    expect(await composeNotification(env, { ...user, lang: "en" }, events)).toEqual({ title: "Deep read ready", body: "A long read", count: 1, item_id: id, kind: "deep_read" });
    expect(await composeNotification(env, { ...user, lang: "zh" }, events)).toEqual({ title: "精读好了", body: "A long read", count: 1, item_id: id, kind: "deep_read" });
    await env.DB.prepare("UPDATE items SET title = '' WHERE id = ?").bind(id).run();
    expect(await composeNotification(env, { ...user, lang: "en" }, events)).toEqual({ title: "Deep read ready", body: "Text you saved", count: 1, item_id: id, kind: "deep_read" });
    expect(await composeNotification(env, { ...user, lang: "zh" }, events)).toEqual({ title: "精读好了", body: "你存的文字", count: 1, item_id: id, kind: "deep_read" });
  });

  it("K18 notify: several items of one kind, with or without titles — never a `title`; an analysis and a deep read are two notifications", async () => {
    const { env, ann, sub, pushes } = await setup();
    await saveText(env, ann.token, "First.", "First title");
    const second = await saveText(env, ann.token, "Second.");
    await runMinute(env);
    await env.DB.prepare("UPDATE items SET title = '' WHERE id = ?").bind(second).run();
    await later(env, 3 * MINUTE);
    const many = await sub.read(pushes[0].body);
    expect(many).toEqual({ body: "2 analyses are ready.", count: 2, item_id: null, kind: "analysis" });
    expect("title" in many).toBe(false);
    // An analysis and a deep read together; two deep reads.
    const a = await saveText(env, ann.token, "Third.", "Third title");
    const d = await saveText(env, ann.token, "Fourth.", "Fourth title");
    await runMinute(env);
    await call(env, "PUT", `/v1/deep-read-queue/${d}`, { token: ann.token });
    await env.DB.prepare("UPDATE deep_read_queue SET status = 'ready' WHERE item_id = ?").bind(d).run();
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const mixedEvents = [{ item_id: a, step: "analysis" as const }, { item_id: d, step: "deep_read" as const }];
    // Each its own: the analysis as the one item it is (with the sentence about its group of three), then the deep read.
    expect(await composeNotifications(env, user, mixedEvents)).toEqual([
      { title: "Analysis ready", body: "Third title", count: 1, item_id: a, kind: "analysis", all: { body: "3 analyses are ready.", count: 3 } },
      { title: "Deep read ready", body: "Fourth title", count: 1, item_id: d, kind: "deep_read" },
    ]);
    expect((await composeNotifications(env, { ...user, lang: "zh" }, mixedEvents)).map((n) => [n.kind, n.title, n.all?.body])).toEqual([
      ["analysis", "解读好了", "3 条解读好了。"],
      ["deep_read", "精读好了", undefined],
    ]);
    await call(env, "PUT", `/v1/deep-read-queue/${a}`, { token: ann.token });
    await env.DB.prepare("UPDATE deep_read_queue SET status = 'ready' WHERE item_id = ?").bind(a).run();
    const deepEvents = [{ item_id: a, step: "deep_read" as const }, { item_id: d, step: "deep_read" as const }];
    expect(await composeNotification(env, user, deepEvents)).toEqual({ body: "2 deep reads are ready.", count: 2, item_id: null, kind: "deep_read" });
    expect(await composeNotification(env, { ...user, lang: "zh" }, deepEvents)).toEqual({ body: "2 条精读好了。", count: 2, item_id: null, kind: "deep_read" });
    expect(SAID.many_analysis.zh.replace("{n}", "2")).toBe("2 条解读好了。");
  });

  it("K18 notify: a title of 500 Chinese characters is the body, whole, and the encrypted message stays within 4096 bytes", async () => {
    const { env, ann, sub, pushes } = await setup();
    const long = "长".repeat(500);
    const id = await saveText(env, ann.token, "A thought.");
    await runMinute(env);
    await env.DB.prepare("UPDATE items SET title = ? WHERE id = ?").bind(long, id).run();
    await later(env, 3 * MINUTE);
    expect(pushes[0].body.length).toBeLessThanOrEqual(4096);
    expect(await sub.read(pushes[0].body)).toEqual({ title: "Analysis ready", body: long, count: 1, item_id: id, kind: "analysis" });
  });

  it("K18 notify: a title too long for one message is cut in the body, by whole characters, ending in …; the heading line stays whole", async () => {
    const { env, ann, sub, pushes } = await setup();
    const li = await env.DB.prepare("UPDATE users SET lang = 'zh' WHERE id = ?").bind(ann.userId).run();
    expect(li.success).toBe(true);
    // 800 characters of four bytes each, then control characters, which JSON writes as six bytes each.
    const long = "𠀀".repeat(800) + "\u0001".repeat(300);
    const id = await saveText(env, ann.token, "A thought.");
    await runMinute(env);
    await env.DB.prepare("UPDATE items SET title = ? WHERE id = ?").bind(long, id).run();
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
    expect(pushes[0].body.length).toBeLessThanOrEqual(4096);
    const got = await sub.read(pushes[0].body);
    expect(got.body.endsWith("…")).toBe(true);
    const kept = got.body.slice(0, -1);
    expect(long.startsWith(kept)).toBe(true);
    expect(kept.length).toBeLessThan(long.length);
    expect(got).toEqual({ title: "解读好了", body: got.body, count: 1, item_id: id, kind: "analysis" });
    // As much as fits: one more character would not.
    const next = [...long][[...kept].length];
    const bigger = JSON.stringify({ ...got, body: kept + next + "…" });
    expect(enc.encode(JSON.stringify(got)).length).toBeLessThanOrEqual(PUSH_MESSAGE_MAX_BYTES);
    expect(enc.encode(bigger).length).toBeGreaterThan(PUSH_MESSAGE_MAX_BYTES);
  });
});

describe("K18 notify unreadable", () => {
  /** Saves a text whose content then counts as not fetched: the built-in assistant hands it in as `unavailable`. */
  let nth = 0;
  async function notFetched(env: any, token: string, title?: string): Promise<string> {
    const id = await saveText(env, token, `Nothing came back for this one (${++nth}).`, title);
    await env.DB.prepare("UPDATE items SET content_unavailable = 1, title = ? WHERE id = ?").bind(title ?? "", id).run();
    return id;
  }
  const unavailable = async (env: any, id: string) => (await db(env, "SELECT unavailable FROM analyses WHERE item_id = ?", id))[0]?.unavailable;
  /** No sentence of a notification says these, and none puts anything in quotation marks. */
  const neverQuoted = (got: { body: string; title?: string }) => expect(`${got.title ?? ""}\n${got.body}`).not.toMatch(/没读到内容|没取到内容|could not be fetched|[「」“”]/i);

  it("K18 notify: the only item was never fetched and has a title — the heading line says it was not read, the body is its title, and it opens it", async () => {
    const { env, ann, sub, pushes } = await setup();
    const id = await notFetched(env, ann.token, "A page that never came");
    await runMinute(env);
    expect(await unavailable(env, id)).toBe(1);
    expect((await db(env, "SELECT content_unavailable FROM items WHERE id = ?", id))[0].content_unavailable).toBe(1);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
    const got = await sub.read(pushes[0].body);
    expect(got).toEqual({ title: "Couldn't read it. Still saved.", body: "A page that never came", count: 1, item_id: id, kind: "unreadable" });
    expect(got.title).toBe(sentence("title_unreadable", "en"));
    neverQuoted(got);
  });

  it("K18 notify: the only item was not read in three tries and has no title — the same heading line, and the body names it by its kind", async () => {
    const { env, ann, sub, pushes } = await setup(undefined, () => "this is not an analysis");
    await env.DB.prepare("UPDATE users SET lang = 'zh' WHERE id = ?").bind(ann.userId).run();
    const id = await saveText(env, ann.token, "The model cannot make sense of this.");
    await runMinute(env);
    // A link without a title: the lists call it "网页" or "没取到内容"; the notification says "你存的网页".
    await env.DB.prepare("UPDATE items SET title = '', kind = 'link' WHERE id = ?").bind(id).run();
    for (let i = 0; i < 12 && (await unavailable(env, id)) === undefined; i++) await later(env, MINUTE);
    expect(await unavailable(env, id)).toBe(1);
    expect((await db(env, "SELECT content_unavailable FROM items WHERE id = ?", id))[0].content_unavailable).toBe(0);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
    const got = await sub.read(pushes[0].body);
    expect(got).toEqual({ title: "没读出来，存下的还在", body: "你存的网页", count: 1, item_id: id, kind: "unreadable" });
    expect(got.title).toBe(sentence("title_unreadable", "zh"));
    neverQuoted(got);
  });

  it("K18 notify: one unreadable item, with a title and without one for each kind, zh and en — `title` is `title_unreadable`, `body` is the title or the sentence of its kind", async () => {
    const { env, ann } = await setup();
    const id = await notFetched(env, ann.token);
    await runMinute(env);
    expect(await unavailable(env, id)).toBe(1);
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const cases: [title: string, kind: string, key: keyof typeof SAID | null][] = [
      ["  The page\n that   never came ", "link", null],
      ["", "link", "one_untitled_link"],
      ["   ", "text", "one_untitled_text"],
      ["", "image", "one_untitled_image"],
      ["", "file", "one_untitled_file"],
      ["", "audio", "one_untitled_other"],
    ];
    for (const [title, kind, key] of cases) {
      await env.DB.prepare("UPDATE items SET title = ?, kind = ? WHERE id = ?").bind(title, kind, id).run();
      for (const lang of ["zh", "en"] as const) {
        const got = (await composeNotification(env, { ...user, lang }, [{ item_id: id, step: "analysis" }]))!;
        expect(got).toEqual({ title: SAID.title_unreadable[lang], body: key ? SAID[key][lang] : "The page that never came", count: 1, item_id: id, kind: "unreadable" });
        neverQuoted(got);
      }
    }
  });

  it("K18 notify: one unreadable and one readable — the sentence is the one-item sentence about the readable one, and does not mention the other", async () => {
    const { env, ann, sub, pushes } = await setup();
    await notFetched(env, ann.token, "Never came");
    const good = await saveText(env, ann.token, "Green tea likes cooler water.", "Tea at 80 °C");
    await runMinute(env);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
    const got = await sub.read(pushes[0].body);
    expect(got).toEqual({ title: "Analysis ready", body: "Tea at 80 °C", count: 1, item_id: good, kind: "analysis" });
    neverQuoted(got);
  });

  it("K18 notify: two unreadable and two readable — the many-items sentence counts the two readable ones only", async () => {
    const { env, ann, sub, pushes } = await setup();
    await notFetched(env, ann.token, "Never came");
    await notFetched(env, ann.token);
    await saveText(env, ann.token, "First.", "First title");
    await saveText(env, ann.token, "Second.", "Second title");
    // Four items take the built-in assistant more than one minute's round.
    for (let i = 0; i < 5 && (await db(env, "SELECT item_id FROM analyses")).length < 4; i++) await runMinute(env);
    expect(await db(env, "SELECT unavailable FROM analyses ORDER BY unavailable")).toEqual([{ unavailable: 0 }, { unavailable: 0 }, { unavailable: 1 }, { unavailable: 1 }]);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
    expect(await sub.read(pushes[0].body)).toEqual({ body: CONTRACT.sharedRules.notifications.many_analysis.en.replace("{n}", "2"), count: 2, item_id: null, kind: "analysis" });
  });

  it("K18 notify: nothing readable and more than one unreadable — one sentence with their number, no `item_id`, no `title`", async () => {
    const { env, ann, sub, pushes } = await setup();
    await notFetched(env, ann.token, "Never came");
    await notFetched(env, ann.token);
    await notFetched(env, ann.token, "Nor this");
    await runMinute(env);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
    const got = await sub.read(pushes[0].body);
    expect(got).toEqual({ body: "Couldn't read 3 items. Still saved.", count: 3, item_id: null, kind: "unreadable" });
    expect(got.body).toBe(SAID.many_unreadable.en.replace("{n}", "3"));
    expect("title" in got).toBe(false);
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const ids = (await db(env, "SELECT id FROM items")).map((r: any) => ({ item_id: r.id as string, step: "analysis" as const }));
    expect(await composeNotification(env, { ...user, lang: "zh" }, ids)).toEqual({ body: "3 条没读出来，存下的还在。", count: 3, item_id: null, kind: "unreadable" });
  });

  it("K18 notify: an unreadable one the user already opened is left out like any other; with nothing left, nothing is sent", async () => {
    const { env, ann, sub, pushes } = await setup();
    const seen = await notFetched(env, ann.token, "Never came");
    const other = await notFetched(env, ann.token, "Nor this");
    await runMinute(env);
    expect((await call(env, "GET", `/v1/items/${seen}`, { token: ann.token })).status).toBe(200);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
    // The one opened is not announced, and is still in the section "could not be read" on the page: `all` counts both.
    expect(await sub.read(pushes[0].body)).toEqual({
      title: sentence("title_unreadable", "en"), body: "Nor this", count: 1, item_id: other, kind: "unreadable",
      all: { body: "Couldn't read 2 items. Still saved.", count: 2 },
    });
    const third = await notFetched(env, ann.token, "A third");
    await runMinute(env);
    expect((await call(env, "GET", `/v1/items/${third}`, { token: ann.token })).status).toBe(200);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
  });

  it("K18 notify: the deep-read branch is as it was — a deep read beside an unreadable analysis is announced on its own, after the notification that says the other was not read", async () => {
    const { env, ann } = await setup();
    const lost = await notFetched(env, ann.token, "Never came");
    const d = await saveText(env, ann.token, "Read me closely.", "A long read");
    await runMinute(env);
    await call(env, "PUT", `/v1/deep-read-queue/${d}`, { token: ann.token });
    await env.DB.prepare("UPDATE deep_read_queue SET status = 'ready' WHERE item_id = ?").bind(d).run();
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const events = [{ item_id: lost, step: "analysis" as const }, { item_id: d, step: "deep_read" as const }];
    for (const lang of ["en", "zh"] as const) {
      const got = await composeNotifications(env, { ...user, lang }, events);
      expect(got).toEqual([
        { title: SAID.title_unreadable[lang], body: "Never came", count: 1, item_id: lost, kind: "unreadable" },
        { title: SAID.title_deep_read[lang], body: "A long read", count: 1, item_id: d, kind: "deep_read" },
      ]);
      for (const note of got) neverQuoted(note);
    }
    // And the unreadable one alone, in Chinese.
    expect(await composeNotification(env, { ...user, lang: "zh" }, [events[0]])).toEqual({ title: "没读出来，存下的还在", body: "Never came", count: 1, item_id: lost, kind: "unreadable" });
  });
});

describe("K18 notify unreadable, long title", () => {
  it("K18 notify: the title of the one unreadable item, too long for one message, is cut in the body and ends in …; the heading line stays whole", async () => {
    const { env, ann } = await setup();
    const id = await saveText(env, ann.token, "Nothing came back for this long one.");
    const long = "𠀀".repeat(1200);
    await env.DB.prepare("UPDATE items SET content_unavailable = 1, title = ? WHERE id = ?").bind(long, id).run();
    await runMinute(env);
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const got = (await composeNotification(env, { ...user, lang: "zh" }, [{ item_id: id, step: "analysis" }]))!;
    expect(got.title).toBe("没读出来，存下的还在");
    const m = got.body.match(/^(.*)…$/u)!;
    expect(m).not.toBeNull();
    expect(long.startsWith(m[1])).toBe(true);
    expect(m[1].length % 2).toBe(0); // no character cut in half
    expect(enc.encode(JSON.stringify(got)).length).toBeLessThanOrEqual(PUSH_MESSAGE_MAX_BYTES);
    expect(enc.encode(JSON.stringify({ ...got, body: m[1] + "𠀀…" })).length).toBeGreaterThan(PUSH_MESSAGE_MAX_BYTES);
  });
});

describe("K18 notify numbers", () => {
  const userOf = async (env: any, id: string) => (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first()) as any;
  const analysis = (id: string) => ({ item_id: id, step: "analysis" as const });
  /** Saves texts and lets the built-in assistant analyse them all; `lost` ones come out as "could not be read". */
  async function analysedTexts(env: any, token: string, titles: string[], lost = false): Promise<string[]> {
    const ids: string[] = [];
    for (const title of titles) {
      const id = await saveText(env, token, `Something to say about ${title} (${ids.length}, ${Math.random()}).`, title);
      if (lost) await env.DB.prepare("UPDATE items SET content_unavailable = 1 WHERE id = ?").bind(id).run();
      ids.push(id);
    }
    const pending = () => db(env, `SELECT id FROM items WHERE analysed_at IS NULL AND id IN (${ids.map(() => "?").join(",")})`, ...ids);
    for (let i = 0; i < 12 && (await pending()).length > 0; i++) await runMinute(env);
    expect(await pending()).toHaveLength(0);
    return ids;
  }
  /**
   * The two numbers as a device gets them: every page of `GET /v1/items?state=today`, sorted by the
   * contract's two sentences. Nothing here reads the database.
   */
  async function onThePage(env: any, token: string): Promise<{ analysed: number; unread: number }> {
    const items: any[] = [];
    for (let cursor: string | null = null, first = true; first || cursor; first = false) {
      const page: any = (await call(env, "GET", `/v1/items?state=today&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { token })).json;
      items.push(...page.items);
      cursor = page.next_cursor;
    }
    const sorted = items.filter((x) => x.analysis && x.signal === null && !x.in_queue);
    return { analysed: sorted.filter((x) => !x.analysis.unavailable).length, unread: sorted.filter((x) => x.analysis.unavailable).length };
  }

  it("a title too long for one message, with `all` beside it: the whole payload fits, the body ends in …, and one more character would not fit", async () => {
    const { env, ann } = await setup();
    const long = "𠀀".repeat(1200);
    const [, id] = await analysedTexts(env, ann.token, ["Earlier", "Later"]);
    await env.DB.prepare("UPDATE items SET title = ? WHERE id = ?").bind(long, id).run();
    const user = await userOf(env, ann.userId);
    for (const [lang, heading, sentence] of [
      ["zh", "解读好了", "2 条解读好了。"],
      ["en", "Analysis ready", "2 analyses are ready."],
    ] as const) {
      // Two in the group, one of them in this batch: the notification is about that one and carries `all`.
      const got = (await composeNotification(env, { ...user, lang }, [analysis(id)]))!;
      const m = got.body.match(/^(.*)…$/u)!;
      expect(m, lang).not.toBeNull();
      expect(long.startsWith(m[1]), lang).toBe(true);
      expect(m[1].length % 2, lang).toBe(0); // no character cut in half
      expect(got, lang).toEqual({ title: heading, body: got.body, count: 1, item_id: id, kind: "analysis", all: { body: sentence, count: 2 } });
      // The size is that of the message as it is sent, `all` in it; as much of the title as fits.
      expect(enc.encode(JSON.stringify(got)).length, lang).toBeLessThanOrEqual(PUSH_MESSAGE_MAX_BYTES);
      expect(enc.encode(JSON.stringify({ ...got, body: m[1] + "𠀀…" })).length, lang).toBeGreaterThan(PUSH_MESSAGE_MAX_BYTES);
    }
  });

  it("a title of only U+3164, U+2800 or a variation selector on its own is a title of its own: the body is that character, not the item's kind", async () => {
    const { env, ann } = await setup();
    const [id] = await analysedTexts(env, ann.token, ["Shows nothing"]);
    const user = await userOf(env, ann.userId);
    for (const title of ["\u3164", "\u2800", "\ufe0f"]) {
      await env.DB.prepare("UPDATE items SET title = ? WHERE id = ?").bind(title, id).run();
      for (const [lang, heading] of [["zh", "解读好了"], ["en", "Analysis ready"]] as const) {
        const got = await composeNotification(env, { ...user, lang }, [analysis(id)]);
        expect(got, `U+${title.codePointAt(0)!.toString(16)} ${lang}`).toEqual({ title: heading, body: title, count: 1, item_id: id, kind: "analysis" });
        expect(got!.body).not.toBe(CONTRACT.sharedRules.notifications.one_untitled_text[lang]);
      }
    }
  });

  it("(a) two analyses are there, not marked, and one more is ready — the notification is about that one, and `all` says three", async () => {
    const { env, ann, sub, pushes } = await setup();
    await analysedTexts(env, ann.token, ["First", "Second"]);
    await later(env, 3 * MINUTE);
    expect(await sub.read(pushes[0].body)).toEqual({ body: "2 analyses are ready.", count: 2, item_id: null, kind: "analysis" });
    const [third] = await analysedTexts(env, ann.token, ["Third"]);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(2);
    expect(await sub.read(pushes[1].body)).toEqual({ title: "Analysis ready", body: "Third", count: 1, item_id: third, kind: "analysis", all: { body: "3 analyses are ready.", count: 3 } });
    // Nothing is kept about what was sent: the batch table is empty again and no other table knows.
    expect(await db(env, "SELECT user_id FROM notify_batches")).toHaveLength(0);
  });

  it("(a) the only one of its group: no `all`; two or more of the batch: the sentence with the group's number and no `all`", async () => {
    const { env, ann } = await setup();
    const user = await userOf(env, ann.userId);
    const [one] = await analysedTexts(env, ann.token, ["Only"]);
    expect(await composeNotifications(env, user, [analysis(one)])).toEqual([{ title: "Analysis ready", body: "Only", count: 1, item_id: one, kind: "analysis" }]);
    const [two, three] = await analysedTexts(env, ann.token, ["Two", "Three"]);
    // Two of the batch count, three are in the group: the number is the group's.
    expect(await composeNotifications(env, user, [analysis(two), analysis(three)])).toEqual([{ body: "3 analyses are ready.", count: 3, item_id: null, kind: "analysis" }]);
    expect(await composeNotifications(env, { ...user, lang: "zh" }, [analysis(two), analysis(three)])).toEqual([{ body: "3 条解读好了。", count: 3, item_id: null, kind: "analysis" }]);
  });

  it("(b) one the user opened and did not mark is still counted; a new one the user already opened is not announced", async () => {
    const { env, ann, sub, pushes } = await setup();
    const [opened] = await analysedTexts(env, ann.token, ["Opened, not marked"]);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
    expect((await call(env, "GET", `/v1/items/${opened}`, { token: ann.token })).status).toBe(200);
    expect((await db(env, "SELECT viewed_at FROM items WHERE id = ?", opened))[0].viewed_at).not.toBeNull();
    const [fresh] = await analysedTexts(env, ann.token, ["Fresh"]);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(2);
    expect(await sub.read(pushes[1].body)).toEqual({ title: "Analysis ready", body: "Fresh", count: 1, item_id: fresh, kind: "analysis", all: { body: "2 analyses are ready.", count: 2 } });
    // The new one opened before its notification is due: nothing goes out, though the group now holds three.
    const [seen] = await analysedTexts(env, ann.token, ["Seen at once"]);
    expect((await call(env, "GET", `/v1/items/${seen}`, { token: ann.token })).status).toBe(200);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(2);
    expect(await onThePage(env, ann.token)).toEqual({ analysed: 3, unread: 0 });
  });

  it("(b) marked, or put in the deep-read queue: out of the group and out of the number", async () => {
    const { env, ann } = await setup();
    const user = await userOf(env, ann.userId);
    const [marked, queued, plain, fresh] = await analysedTexts(env, ann.token, ["Marked", "Queued", "Plain", "Fresh"]);
    expect((await call(env, "PUT", `/v1/deep-read-queue/${queued}`, { token: ann.token })).status).toBeLessThan(300);
    await env.DB.prepare("UPDATE items SET signal = 'useful' WHERE id = ?").bind(marked).run();
    expect(await composeNotifications(env, user, [analysis(fresh)])).toEqual([{ title: "Analysis ready", body: "Fresh", count: 1, item_id: fresh, kind: "analysis", all: { body: "2 analyses are ready.", count: 2 } }]);
    // Neither is announced when it is the batch's own.
    expect(await composeNotifications(env, user, [analysis(marked), analysis(queued)])).toEqual([]);
    expect(plain).toBeTruthy();
    expect(await onThePage(env, ann.token)).toEqual({ analysed: 2, unread: 0 });
  });

  it("(c) what a daily digest has taken is not in today's list: not counted, and not announced", async () => {
    const { env, ann } = await setup();
    const user = await userOf(env, ann.userId);
    const [taken, also, fresh] = await analysedTexts(env, ann.token, ["Taken", "Taken too", "Fresh"]);
    await env.DB.prepare("UPDATE items SET digest_day = '2026-12-06' WHERE id IN (?, ?)").bind(taken, also).run();
    expect(await composeNotifications(env, user, [analysis(fresh)])).toEqual([{ title: "Analysis ready", body: "Fresh", count: 1, item_id: fresh, kind: "analysis" }]);
    expect(await composeNotifications(env, user, [analysis(taken), analysis(also)])).toEqual([]);
    expect(await composeNotifications(env, user, [analysis(taken), analysis(fresh)])).toEqual([{ title: "Analysis ready", body: "Fresh", count: 1, item_id: fresh, kind: "analysis" }]);
    // An archived one neither.
    await env.DB.prepare("UPDATE items SET digest_day = NULL, archived_at = 1 WHERE id = ?").bind(also).run();
    expect(await composeNotifications(env, user, [analysis(fresh)])).toEqual([{ title: "Analysis ready", body: "Fresh", count: 1, item_id: fresh, kind: "analysis" }]);
    expect(await onThePage(env, ann.token)).toEqual({ analysed: 1, unread: 0 });
  });

  it("(d) those that could not be read are not in N; they are M, and M is the page's section, not the batch's number", async () => {
    const { env, ann, sub, pushes } = await setup();
    const user = await userOf(env, ann.userId);
    // A batch of one ready and one that could not be read: only the ready one goes out, and N is one.
    const [good] = await analysedTexts(env, ann.token, ["Ready"]);
    const [lost] = await analysedTexts(env, ann.token, ["Never came"], true);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
    expect(await sub.read(pushes[0].body)).toEqual({ title: "Analysis ready", body: "Ready", count: 1, item_id: good, kind: "analysis" });
    // Then a batch of one that could not be read: it is announced as itself, and `all` counts the earlier one too.
    const [lostToo] = await analysedTexts(env, ann.token, ["Nor this"], true);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(2);
    expect(await sub.read(pushes[1].body)).toEqual({
      title: "Couldn't read it. Still saved.", body: "Nor this", count: 1, item_id: lostToo, kind: "unreadable",
      all: { body: "Couldn't read 2 items. Still saved.", count: 2 },
    });
    // Two of a batch that could not be read: the sentence with M, no `all`. In Chinese too.
    expect(await composeNotifications(env, user, [analysis(lost), analysis(lostToo)])).toEqual([{ body: "Couldn't read 2 items. Still saved.", count: 2, item_id: null, kind: "unreadable" }]);
    expect(await composeNotifications(env, { ...user, lang: "zh" }, [analysis(lostToo)])).toEqual([
      { title: "没读出来，存下的还在", body: "Nor this", count: 1, item_id: lostToo, kind: "unreadable", all: { body: "2 条没读出来，存下的还在。", count: 2 } },
    ]);
    // Two more ready: N is three, and the two unreadable ones are not in it.
    const [b, c] = await analysedTexts(env, ann.token, ["Second ready", "Third ready"]);
    expect(await composeNotifications(env, user, [analysis(b), analysis(c), analysis(lostToo)])).toEqual([{ body: "3 analyses are ready.", count: 3, item_id: null, kind: "analysis" }]);
    expect(await onThePage(env, ann.token)).toEqual({ analysed: 3, unread: 2 });
  });

  it("(e) an analysis and a deep read in one batch — two notifications are sent, each with its own `kind`", async () => {
    const { env, ann, sub, pushes } = await setup();
    const worker = (await builtinActor(env, ann.userId, "worker"))!;
    await env.DB.prepare("UPDATE assistants SET steps = '[\"analysis\",\"digest\",\"deep_read\"]' WHERE id = ?").bind(worker.assistantId).run();
    await env.DB.prepare("UPDATE users SET role_deep_read = ? WHERE id = ?").bind(worker.assistantId, ann.userId).run();
    const actor = (await builtinActor(env, ann.userId, "worker"))!;
    const [deep] = await analysedTexts(env, ann.token, ["A long read"]);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
    await call(env, "PUT", `/v1/deep-read-queue/${deep}`, { token: ann.token });
    const c = await claimWork(env, actor, "deep_read");
    await submitResults(env, actor, c.claim_id!, [{ kind: "deep_read", item_id: deep, read: "It says…", found: "Also…", questions: [] }], undefined, "en");
    const [fresh] = await analysedTexts(env, ann.token, ["Fresh"]);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(3);
    expect(await Promise.all(pushes.slice(1).map((p) => sub.read(p.body)))).toEqual([
      { title: "Analysis ready", body: "Fresh", count: 1, item_id: fresh, kind: "analysis" },
      { title: "Deep read ready", body: "A long read", count: 1, item_id: deep, kind: "deep_read" },
    ]);
    // Several deep reads: their number in the batch, never an `all`.
    const user = await userOf(env, ann.userId);
    await call(env, "PUT", `/v1/deep-read-queue/${fresh}`, { token: ann.token });
    await env.DB.prepare("UPDATE deep_read_queue SET status = 'ready'").run();
    expect(await composeNotifications(env, user, [{ item_id: deep, step: "deep_read" }, { item_id: fresh, step: "deep_read" }])).toEqual([{ body: "2 deep reads are ready.", count: 2, item_id: null, kind: "deep_read" }]);
  });

  it("(e) a device the push service reports gone at the first of two notifications is not sent the second", async () => {
    const { env, ann, pushes } = await setup(() => 410);
    const [a, d] = await analysedTexts(env, ann.token, ["An analysis", "A long read"]);
    await call(env, "PUT", `/v1/deep-read-queue/${d}`, { token: ann.token });
    await env.DB.prepare("UPDATE deep_read_queue SET status = 'ready' WHERE item_id = ?").bind(d).run();
    await env.DB.prepare("UPDATE notify_batches SET events = json_insert(events, '$[#]', json_object('item_id', ?, 'step', 'deep_read'))").bind(d).run();
    await later(env, 3 * MINUTE);
    expect(a).toBeTruthy();
    expect(pushes).toHaveLength(1);
    expect(await db(env, "SELECT device_id FROM push_targets")).toHaveLength(0);
  });

  it("(f) THE GATE: in one database, N and M are the numbers `GET /v1/items?state=today` gives when it is sorted by the contract's two sentences", async () => {
    const { env, ann } = await setup();
    const user = await userOf(env, ann.userId);
    const plain = await analysedTexts(env, ann.token, ["Plain one", "Plain two", "Plain three"]);
    const [opened, marked, queued, taken, archived] = await analysedTexts(env, ann.token, ["Opened", "Marked", "Queued", "Taken by the digest", "Archived"]);
    const lost = await analysedTexts(env, ann.token, ["Never came", "Nor this", "Unread and marked", "Unread and taken"], true);
    expect((await call(env, "GET", `/v1/items/${opened}`, { token: ann.token })).status).toBe(200);
    expect((await call(env, "GET", `/v1/items/${lost[1]}`, { token: ann.token })).status).toBe(200);
    expect((await call(env, "PUT", `/v1/deep-read-queue/${queued}`, { token: ann.token })).status).toBeLessThan(300);
    await env.DB.prepare("UPDATE items SET signal = 'useful' WHERE id IN (?, ?)").bind(marked, lost[2]).run();
    await env.DB.prepare("UPDATE items SET digest_day = '2026-12-06' WHERE id IN (?, ?)").bind(taken, lost[3]).run();
    await env.DB.prepare("UPDATE items SET archived_at = 1 WHERE id = ?").bind(archived).run();
    // Another account's items are nobody else's number.
    const bo = await signIn(env, "bo@example.com");
    await analysedTexts(env, bo.token, ["Bo's own", "Bo's other"]);
    // One that is saved and not analysed yet is in the list and in neither number.
    const waiting = await saveText(env, ann.token, "Not analysed yet.", "Still waiting");

    const page = await onThePage(env, ann.token);
    expect(page).toEqual({ analysed: 4, unread: 2 }); // three plain and the opened one; two unread
    // N: the sentence of two of the batch, and `all` beside one of the batch.
    const [many] = await composeNotifications(env, user, [analysis(plain[0]), analysis(plain[1])]);
    expect(many.count).toBe(page.analysed);
    expect(many.body).toBe(`${page.analysed} analyses are ready.`);
    const [one] = await composeNotifications(env, user, [analysis(plain[2])]);
    expect(one.all).toEqual({ body: `${page.analysed} analyses are ready.`, count: page.analysed });
    // M: the same, for those that could not be read.
    const [oneLost] = await composeNotifications(env, user, [analysis(lost[0])]);
    expect(oneLost.kind).toBe("unreadable");
    expect(oneLost.all).toEqual({ body: `Couldn't read ${page.unread} items. Still saved.`, count: page.unread });
    // Each change on the page is the same change in the number, with nothing written anywhere else.
    await env.DB.prepare("UPDATE items SET signal = 'useful' WHERE id = ?").bind(plain[0]).run();
    for (let i = 0; i < 12 && (await db(env, "SELECT 1 FROM items WHERE id = ? AND analysed_at IS NULL", waiting)).length > 0; i++) await runMinute(env);
    const then = await onThePage(env, ann.token);
    expect(then).toEqual({ analysed: 4, unread: 2 }); // one marked, one newly analysed
    expect((await composeNotifications(env, user, [analysis(waiting)]))[0].all?.count).toBe(then.analysed);
    await env.DB.prepare("UPDATE items SET signal = 'useful' WHERE id IN (?, ?, ?)").bind(plain[1], plain[2], opened).run();
    expect(await onThePage(env, ann.token)).toEqual({ analysed: 1, unread: 2 });
    expect(await composeNotifications(env, user, [analysis(waiting)])).toEqual([{ title: "Analysis ready", body: "Still waiting", count: 1, item_id: waiting, kind: "analysis" }]);
    // No table keeps what was notified: the schema has none but the batch that is waiting.
    const tables = (await db(env, "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%notif%'")).map((r: any) => r.name);
    expect(tables).toEqual(["notify_batches"]);
  });
});

describe("K18 notify payload", () => {
  it("K18 notify: `body` is never empty, in any layout — a device that shows only the app's name and `body` still says something", async () => {
    const { env, ann } = await setup();
    const save = async (title: string, lost = false) => {
      const id = await saveText(env, ann.token, `Something to say about ${title}.`, title);
      if (lost) await env.DB.prepare("UPDATE items SET content_unavailable = 1 WHERE id = ?").bind(id).run();
      return id;
    };
    const [a, b, d1, d2] = [await save("First"), await save("Second"), await save("Long read one"), await save("Long read two")];
    const [u1, u2] = [await save("Never came", true), await save("Nor this", true)];
    for (let i = 0; i < 12 && (await db(env, "SELECT 1 FROM analyses")).length < 6; i++) await later(env, MINUTE);
    expect(await db(env, "SELECT 1 FROM analyses")).toHaveLength(6);
    for (const d of [d1, d2]) {
      await call(env, "PUT", `/v1/deep-read-queue/${d}`, { token: ann.token });
      await env.DB.prepare("UPDATE deep_read_queue SET status = 'ready' WHERE item_id = ?").bind(d).run();
    }
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const analysis = (id: string) => ({ item_id: id, step: "analysis" as const });
    const deepRead = (id: string) => ({ item_id: id, step: "deep_read" as const });
    const retitle = (id: string, title: string, kind = "text") => env.DB.prepare("UPDATE items SET title = ?, kind = ? WHERE id = ?").bind(title, kind, id).run();
    let layouts = 0;
    /** Composes in both languages and says what the layout must be; `body` has something other than blanks in it. */
    const says = async (what: string, events: { item_id: string; step: "analysis" | "deep_read" }[], count: number, titled: boolean, notifications = 1) => {
      for (const lang of ["zh", "en"] as const) {
        const notes = await composeNotifications(env, { ...user, lang }, events);
        expect(notes, what).toHaveLength(notifications);
        for (const got of notes) {
          expect(got.count, what).toBe(count);
          expect("title" in got, what).toBe(titled);
          expect(typeof got.body, what).toBe("string");
          expect(got.body.trim(), `${what} (${lang})`).not.toBe("");
          if (got.all) expect(got.all.body.trim(), `${what} (${lang}) all`).not.toBe("");
        }
      }
      layouts++;
    };

    // One item that is ready: its title; no title, by its kind; a title of blanks only; a title too long.
    await says("one analysis, titled", [analysis(a)], 1, true);
    await says("one deep read, titled", [deepRead(d1)], 1, true);
    for (const kind of ["link", "text", "image", "file", "something-new"]) {
      await retitle(a, "", kind);
      await says(`one analysis, untitled ${kind}`, [analysis(a)], 1, true);
      await retitle(d1, "", kind);
      await says(`one deep read, untitled ${kind}`, [deepRead(d1)], 1, true);
    }
    await retitle(a, " \n\t ");
    await says("one analysis, a title of blanks only", [analysis(a)], 1, true);
    await retitle(a, "\u200b \ufeff");
    await says("one analysis, a title of characters that show nothing", [analysis(a)], 1, true);
    await retitle(a, "𠀀".repeat(1200));
    await says("one analysis, a title that is cut", [analysis(a)], 1, true);
    // An image titled by its file's name, a link titled by its site's name: no title of its own.
    await retitle(a, "IMG_1234.PNG", "image");
    await says("one analysis, an image titled by its file's name", [analysis(a)], 1, true);
    await retitle(d1, "IMG_1234.PNG", "image");
    await says("one deep read, an image titled by its file's name", [deepRead(d1)], 1, true);
    await env.DB.prepare("UPDATE items SET url = 'https://www.example.com/a', site = 'Example' WHERE id IN (?, ?, ?)").bind(a, d1, u1).run();
    await retitle(a, "example.com", "link");
    await says("one analysis, a link titled by its host", [analysis(a)], 1, true);
    await retitle(d1, "EXAMPLE", "link");
    await says("one deep read, a link titled by its site", [deepRead(d1)], 1, true);
    await retitle(a, "First");
    await retitle(d1, "Long read one");

    // Several that are ready: no heading line, the sentence with their number.
    await says("several analyses", [analysis(a), analysis(b)], 2, false);
    await says("several deep reads", [deepRead(d1), deepRead(d2)], 2, false);
    // An analysis and a deep read: two notifications, each about its one item.
    await says("an analysis and a deep read", [analysis(a), deepRead(d1)], 1, true, 2);

    // Nothing readable left: one unreadable (titled, by kind, cut), then several.
    await says("one unreadable, titled", [analysis(u1)], 1, true);
    for (const kind of ["link", "text", "image", "file", "something-new"]) {
      await retitle(u1, "", kind);
      await says(`one unreadable, untitled ${kind}`, [analysis(u1)], 1, true);
    }
    await retitle(u1, "photo.jpeg", "image");
    await says("one unreadable, an image titled by its file's name", [analysis(u1)], 1, true);
    await retitle(u1, "www.example.com", "link");
    await says("one unreadable, a link titled by its host", [analysis(u1)], 1, true);
    await retitle(u1, "𠀀".repeat(1200));
    await says("one unreadable, a title that is cut", [analysis(u1)], 1, true);
    await says("several unreadable", [analysis(u1), analysis(u2)], 2, false);
    expect(layouts).toBe(32);
  });

  it("K18 notify: the payload has exactly the fields the contract names", async () => {
    const { CONTRACT } = await import("../src/generated/contract");
    expect(CONTRACT.sharedRules.push_payload.fields).toEqual(["all", "body", "count", "item_id", "kind", "title"]);
  });
});
