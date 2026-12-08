import { describe, expect, it, vi } from "vitest";
import { advance, MINUTE, now, SECOND } from "../src/clock";
import { runMinute } from "../src/cron";
import { builtinActor } from "../src/services/accounts";
import { claimWork, submitResults } from "../src/services/work";
import { CONTRACT } from "../src/generated/contract";
import { PUSH_MESSAGE_MAX_BYTES } from "../src/services/push";
import { b64url, fromB64url } from "../src/util";
import { analysed, builtinModel, call, connectDevice, db, LLM, makeEnv, saveText, signIn, withHelper, type Outbound, type Session } from "./helpers";

const enc = new TextEncoder();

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

  it("K18 notify: a deep read finished by a built-in assistant is announced too, and merged with analyses in one sentence", async () => {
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
      many_mixed: { zh: "{n} 条解读和精读好了。", en: "{n} analyses and deep reads are ready." },
      many_unreadable: { zh: "{n} 条没读出来，存下的还在", en: "Couldn't read {n} items. Still saved." },
    });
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
    expect(Object.keys(got).sort()).toEqual([...CONTRACT.sharedRules.push_payload.fields].sort());
  });

  it("K18 notify: blanks at the ends of a title are dropped, a line break or a run of blanks inside is one space; a title of blanks only is no title", async () => {
    const { env, ann } = await setup();
    const { composeNotification } = await import("../src/services/notify");
    const id = await saveText(env, ann.token, "A thought.");
    await runMinute(env);
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const events = [{ item_id: id, step: "analysis" as const }];
    await env.DB.prepare("UPDATE items SET title = ? WHERE id = ?").bind("  Tea\r\n at\t\t80 °C　 today \n", id).run();
    expect(await composeNotification(env, user, events)).toEqual({ title: "Analysis ready", body: "Tea at 80 °C today", count: 1, item_id: id, kind: "analysis" });
    await env.DB.prepare("UPDATE items SET title = ? WHERE id = ?").bind(" \n\t　", id).run();
    expect(await composeNotification(env, user, events)).toEqual({ title: "Analysis ready", body: "Text you saved", count: 1, item_id: id, kind: "analysis" });
  });

  it("K18 notify: one item without a title — the same heading line, the body names it by its kind; no 'could not be fetched' in its place", async () => {
    const { env, ann, sub, pushes } = await setup();
    const plain = await saveText(env, ann.token, "A thought.");
    await runMinute(env);
    await env.DB.prepare("UPDATE items SET title = '' WHERE id = ?").bind(plain).run();
    await later(env, 3 * MINUTE);
    const first = await sub.read(pushes[0].body);
    expect(first).toEqual({ title: "Analysis ready", body: "Text you saved", count: 1, item_id: plain, kind: "analysis" });
    expect(Object.keys(first).sort()).toEqual([...CONTRACT.sharedRules.push_payload.fields].sort());
    expect(first.body).not.toMatch(/\{title\}|“”|[.。]/);
    // The same for one whose content could not be fetched.
    const lost = await saveText(env, ann.token, "Another thought.");
    await runMinute(env);
    await env.DB.prepare("UPDATE items SET title = '', content_unavailable = 1 WHERE id = ?").bind(lost).run();
    await later(env, 3 * MINUTE);
    const second = await sub.read(pushes[1].body);
    expect(second).toEqual({ title: "Analysis ready", body: sentence("one_untitled_text", "en"), count: 1, item_id: lost, kind: "analysis" });
    expect(second.body).not.toContain(CONTRACT.sharedRules.content_unavailable.en);
  });

  it("K18 notify: one item without a title, each of the four kinds, analysis and deep read, zh and en — the heading is word for word the one an item with a title gets, the body is the kind's line", async () => {
    const { env, ann } = await setup();
    const { composeNotification } = await import("../src/services/notify");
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
          expect(Object.keys(got).sort()).toEqual([...CONTRACT.sharedRules.push_payload.fields].sort());
        }
      }
    }
    // Each line is the contract's, and none ends in a full stop.
    for (const kind of ["link", "text", "image", "file"] as const) expect(SAID[`one_untitled_${kind}`]).toEqual(body[kind]);
    expect(SAID.one_untitled_other).toEqual(body.audio);
    for (const line of Object.values(body)) expect(line.zh + line.en).not.toMatch(/[.。]/);
  });

  it("K18 notify: a deep read of one item — with a title, the deep-read heading over the title; without, the same heading over the kind's line; in the user's language", async () => {
    const { env, ann } = await setup();
    const { composeNotification } = await import("../src/services/notify");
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

  it("K18 notify: several items, of one kind or mixed, with or without titles — never a `title`", async () => {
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
    const { composeNotification } = await import("../src/services/notify");
    const a = await saveText(env, ann.token, "Third.", "Third title");
    const d = await saveText(env, ann.token, "Fourth.", "Fourth title");
    await runMinute(env);
    await call(env, "PUT", `/v1/deep-read-queue/${d}`, { token: ann.token });
    await env.DB.prepare("UPDATE deep_read_queue SET status = 'ready' WHERE item_id = ?").bind(d).run();
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const mixedEvents = [{ item_id: a, step: "analysis" as const }, { item_id: d, step: "deep_read" as const }];
    expect(await composeNotification(env, user, mixedEvents)).toEqual({ body: "2 analyses and deep reads are ready.", count: 2, item_id: null, kind: "mixed" });
    expect(await composeNotification(env, { ...user, lang: "zh" }, mixedEvents)).toEqual({ body: "2 条解读和精读好了。", count: 2, item_id: null, kind: "mixed" });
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
    expect(got).toEqual({ title: "Couldn't read it. Still saved.", body: "A page that never came", count: 1, item_id: id, kind: "analysis" });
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
    expect(got).toEqual({ title: "没读出来，存下的还在", body: "你存的网页", count: 1, item_id: id, kind: "analysis" });
    expect(got.title).toBe(sentence("title_unreadable", "zh"));
    neverQuoted(got);
  });

  it("K18 notify: one unreadable item, with a title and without one for each kind, zh and en — `title` is `title_unreadable`, `body` is the title or the sentence of its kind", async () => {
    const { env, ann } = await setup();
    const { composeNotification } = await import("../src/services/notify");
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
        expect(got).toEqual({ title: SAID.title_unreadable[lang], body: key ? SAID[key][lang] : "The page that never came", count: 1, item_id: id, kind: "analysis" });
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
    expect(got).toEqual({ body: "Couldn't read 3 items. Still saved.", count: 3, item_id: null, kind: "analysis" });
    expect(got.body).toBe(SAID.many_unreadable.en.replace("{n}", "3"));
    expect("title" in got).toBe(false);
    const { composeNotification } = await import("../src/services/notify");
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const ids = (await db(env, "SELECT id FROM items")).map((r: any) => ({ item_id: r.id as string, step: "analysis" as const }));
    expect(await composeNotification(env, { ...user, lang: "zh" }, ids)).toEqual({ body: "3 条没读出来，存下的还在", count: 3, item_id: null, kind: "analysis" });
  });

  it("K18 notify: an unreadable one the user already opened is left out like any other; with nothing left, nothing is sent", async () => {
    const { env, ann, sub, pushes } = await setup();
    const seen = await notFetched(env, ann.token, "Never came");
    const other = await notFetched(env, ann.token, "Nor this");
    await runMinute(env);
    expect((await call(env, "GET", `/v1/items/${seen}`, { token: ann.token })).status).toBe(200);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
    expect(await sub.read(pushes[0].body)).toEqual({ title: sentence("title_unreadable", "en"), body: "Nor this", count: 1, item_id: other, kind: "analysis" });
    const third = await notFetched(env, ann.token, "A third");
    await runMinute(env);
    expect((await call(env, "GET", `/v1/items/${third}`, { token: ann.token })).status).toBe(200);
    await later(env, 3 * MINUTE);
    expect(pushes).toHaveLength(1);
  });

  it("K18 notify: the deep-read branch is as it was — a deep read beside an unreadable analysis is announced alone, in the user's language", async () => {
    const { env, ann } = await setup();
    const { composeNotification } = await import("../src/services/notify");
    const lost = await notFetched(env, ann.token, "Never came");
    const d = await saveText(env, ann.token, "Read me closely.", "A long read");
    await runMinute(env);
    await call(env, "PUT", `/v1/deep-read-queue/${d}`, { token: ann.token });
    await env.DB.prepare("UPDATE deep_read_queue SET status = 'ready' WHERE item_id = ?").bind(d).run();
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ann.userId).first()) as any;
    const events = [{ item_id: lost, step: "analysis" as const }, { item_id: d, step: "deep_read" as const }];
    for (const lang of ["en", "zh"] as const) {
      const got = await composeNotification(env, { ...user, lang }, events);
      expect(got).toEqual({ title: SAID.title_deep_read[lang], body: "A long read", count: 1, item_id: d, kind: "deep_read" });
      neverQuoted(got!);
    }
    // And the unreadable one alone, in Chinese.
    expect(await composeNotification(env, { ...user, lang: "zh" }, [events[0]])).toEqual({ title: "没读出来，存下的还在", body: "Never came", count: 1, item_id: lost, kind: "analysis" });
  });
});

describe("K18 notify unreadable, long title", () => {
  it("K18 notify: the title of the one unreadable item, too long for one message, is cut in the body and ends in …; the heading line stays whole", async () => {
    const { env, ann } = await setup();
    const { composeNotification } = await import("../src/services/notify");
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

describe("K18 notify payload", () => {
  it("K18 notify: `body` is never empty, in any layout — a device that shows only the app's name and `body` still says something", async () => {
    const { env, ann } = await setup();
    const { composeNotification } = await import("../src/services/notify");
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
    const says = async (what: string, events: { item_id: string; step: "analysis" | "deep_read" }[], count: number, titled: boolean) => {
      for (const lang of ["zh", "en"] as const) {
        const got = await composeNotification(env, { ...user, lang }, events);
        expect(got, what).not.toBeNull();
        expect(got!.count, what).toBe(count);
        expect("title" in got!, what).toBe(titled);
        expect(typeof got!.body, what).toBe("string");
        expect(got!.body.trim(), `${what} (${lang})`).not.toBe("");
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
    await retitle(a, "𠀀".repeat(1200));
    await says("one analysis, a title that is cut", [analysis(a)], 1, true);
    await retitle(a, "First");
    await retitle(d1, "Long read one");

    // Several that are ready: no heading line, the sentence with their number.
    await says("several analyses", [analysis(a), analysis(b)], 2, false);
    await says("several deep reads", [deepRead(d1), deepRead(d2)], 2, false);
    await says("analyses and deep reads", [analysis(a), deepRead(d1)], 2, false);

    // Nothing readable left: one unreadable (titled, by kind, cut), then several.
    await says("one unreadable, titled", [analysis(u1)], 1, true);
    for (const kind of ["link", "text", "image", "file", "something-new"]) {
      await retitle(u1, "", kind);
      await says(`one unreadable, untitled ${kind}`, [analysis(u1)], 1, true);
    }
    await retitle(u1, "𠀀".repeat(1200));
    await says("one unreadable, a title that is cut", [analysis(u1)], 1, true);
    await says("several unreadable", [analysis(u1), analysis(u2)], 2, false);
    expect(layouts).toBe(25);
  });

  it("K18 notify: the payload has exactly the fields the contract names", async () => {
    const { CONTRACT } = await import("../src/generated/contract");
    expect(CONTRACT.sharedRules.push_payload.fields).toEqual(["body", "count", "item_id", "kind", "title"]);
  });
});

/** One more finished analysis, and the wait for its notification over. */
async function another(env: any, token: string, text: string) {
  await saveText(env, token, text);
  await runMinute(env);
  await later(env, 3 * MINUTE);
}

const refusedAt = (env: any) => db(env, "SELECT device_id, refused_at FROM push_targets");
const jwt = (p: Push) => p.headers.authorization.match(/^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=/)![1];
const claimsOf = (p: Push) => JSON.parse(new TextDecoder().decode(fromB64url(jwt(p).split(".")[1])));

describe("K18 notify: a notification the push service refused", () => {
  it("refused twice: the row stays with the hour on it and the device's view says so; the next one sent takes it away", async () => {
    let status = 403;
    const { env, ann, pushes } = await setup(() => status);
    expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).json.device).toMatchObject({ notifications: true, notifications_refused: false });
    await another(env, ann.token, "A thought.");
    expect(pushes).toHaveLength(2); // the send and its one retry
    const rows = await refusedAt(env);
    expect(rows).toHaveLength(1);
    expect(rows[0].device_id).toBe(ann.deviceId);
    expect(rows[0].refused_at).toBeGreaterThan(now() - 5 * MINUTE);
    expect(rows[0].refused_at).toBeLessThanOrEqual(now());
    expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).json.device).toMatchObject({ notifications: true, notifications_refused: true });
    const listed = (await call(env, "GET", "/v1/devices", { token: ann.token })).json.devices;
    expect(listed.find((d: any) => d.id === ann.deviceId)).toMatchObject({ notifications: true, notifications_refused: true });

    status = 201;
    await another(env, ann.token, "Another thought.");
    expect(pushes).toHaveLength(3);
    expect(await refusedAt(env)).toEqual([{ device_id: ann.deviceId, refused_at: null }]);
    expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).json.device).toMatchObject({ notifications: true, notifications_refused: false });
  });

  it("refused twice, then the device registers again: the mark is gone", async () => {
    const { env, ann, sub } = await setup(() => 400);
    await another(env, ann.token, "A thought.");
    expect((await refusedAt(env))[0].refused_at).not.toBeNull();
    expect((await call(env, "PUT", "/v1/devices/me/push", { token: ann.token, body: sub.target })).status).toBe(204);
    expect(await refusedAt(env)).toEqual([{ device_id: ann.deviceId, refused_at: null }]);
    expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).json.device).toMatchObject({ notifications: true, notifications_refused: false });
  });

  it("refused once and sent at the retry: no mark", async () => {
    const { env, ann, pushes } = await setup((_, n) => (n === 1 ? 429 : 201));
    await another(env, ann.token, "A thought.");
    expect(pushes).toHaveLength(2);
    expect(await refusedAt(env)).toEqual([{ device_id: ann.deviceId, refused_at: null }]);
  });

  it("never answered, twice: no mark (no answer is not a refusal)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { env, ann, pushes } = await setup(() => {
        throw new Error("connection reset");
      });
      await another(env, ann.token, "A thought.");
      expect(pushes).toHaveLength(2);
      expect(await refusedAt(env)).toEqual([{ device_id: ann.deviceId, refused_at: null }]);
    } finally {
      warn.mockRestore();
    }
  });

  for (const status of [503, 429, 413]) {
    it(`${status} twice: no mark (the push service's trouble, the rate or the size, not this registration)`, async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const { env, ann, pushes } = await setup(() => status);
        await another(env, ann.token, "A thought.");
        expect(pushes).toHaveLength(2); // retried once, as before
        expect(await refusedAt(env)).toEqual([{ device_id: ann.deviceId, refused_at: null }]);
        expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).json.device).toMatchObject({ notifications: true, notifications_refused: false });
        expect(warn.mock.calls.map((c) => c.map(String).join(" ")).filter((l) => l.startsWith(`push refused: ${status} by push.example.net: `))).toHaveLength(2);
      } finally {
        warn.mockRestore();
      }
    });
  }

  it("a row that has the mark, then 503 twice: the mark is still there, with its hour", async () => {
    let status = 403;
    const { env, ann, pushes } = await setup(() => status);
    await another(env, ann.token, "A thought.");
    const marked = await refusedAt(env);
    expect(marked[0].refused_at).not.toBeNull();
    status = 503;
    await another(env, ann.token, "Another thought.");
    expect(pushes).toHaveLength(4);
    expect(await refusedAt(env)).toEqual(marked);
    expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).json.device).toMatchObject({ notifications: true, notifications_refused: true });
  });

  it("it is the answer to the retry that counts: 503, then 403 at the retry: the mark", async () => {
    const { env, ann, pushes } = await setup((_, n) => (n === 1 ? 503 : 403));
    await another(env, ann.token, "A thought.");
    expect(pushes).toHaveLength(2);
    expect((await refusedAt(env))[0].refused_at).not.toBeNull();
    expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).json.device).toMatchObject({ notifications: true, notifications_refused: true });
  });

  it("it is the answer to the retry that counts: 403, then 503 at the retry: no mark", async () => {
    const { env, ann, pushes } = await setup((_, n) => (n === 1 ? 403 : 503));
    await another(env, ann.token, "A thought.");
    expect(pushes).toHaveLength(2);
    expect(await refusedAt(env)).toEqual([{ device_id: ann.deviceId, refused_at: null }]);
  });

  it("404 / 410 delete the row as before, also a row that has the mark", async () => {
    let status = 403;
    const { env, ann } = await setup(() => status);
    await another(env, ann.token, "A thought.");
    expect((await refusedAt(env))[0].refused_at).not.toBeNull();
    status = 404;
    await another(env, ann.token, "Another thought.");
    expect(await refusedAt(env)).toEqual([]);
    expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).json.device).toMatchObject({ notifications: false, notifications_refused: false });
  });

  it("the log line names the push service's host, and nothing else of the endpoint", async () => {
    const said: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void said.push(args.map(String).join(" ")));
    try {
      const { env, ann } = await setup();
      await another(env, ann.token, "A thought.");
    } finally {
      log.mockRestore();
    }
    expect(said).toContain("notify: analysis x1 to one device (push.example.net): sent");
    expect(said.join("\n")).not.toContain("ann-browser");
  });
});

describe("K18 notify: the VAPID JWT is kept per push service", () => {
  it("one origin: the same JWT for 50 minutes, the retry included; after that a new one", async () => {
    const { env, ann, pushes } = await setup((_, n) => (n === 1 ? 500 : 201));
    await another(env, ann.token, "First.");
    expect(pushes).toHaveLength(2);
    expect(jwt(pushes[1])).toBe(jwt(pushes[0])); // the retry does not sign again
    const signedAt = now();
    await another(env, ann.token, "Second.");
    expect(pushes).toHaveLength(3);
    expect(now() - signedAt).toBeLessThan(50 * MINUTE);
    expect(jwt(pushes[2])).toBe(jwt(pushes[0]));
    // `exp` is 12 hours after the signing, as before.
    expect(claimsOf(pushes[0]).exp * 1000).toBeGreaterThan(now() + 11 * 60 * MINUTE);
    expect(claimsOf(pushes[0]).exp * 1000).toBeLessThanOrEqual(now() + 12 * 60 * MINUTE);

    advance(50 * MINUTE);
    await another(env, ann.token, "Third.");
    expect(pushes).toHaveLength(4);
    expect(jwt(pushes[3])).not.toBe(jwt(pushes[0]));
    expect(claimsOf(pushes[3]).exp).toBeGreaterThan(claimsOf(pushes[0]).exp);
  });

  it("two origins: one JWT each, each for its own push service", async () => {
    const { env, ann, pushes, keys } = await setup();
    const phone = await connectDevice(env, ann, "read");
    const other = await subscriber("ann-phone");
    other.target.endpoint = "https://web.push.example.org/send/ann-phone";
    expect((await call(env, "PUT", "/v1/devices/me/push", { token: phone.token, body: other.target })).status).toBe(204);
    await another(env, ann.token, "First.");
    await another(env, ann.token, "Second.");
    expect(pushes).toHaveLength(4);
    const net = pushes.filter((p) => p.url.startsWith("https://push.example.net/"));
    const org = pushes.filter((p) => p.url.startsWith("https://web.push.example.org/"));
    expect(net).toHaveLength(2);
    expect(org).toHaveLength(2);
    expect(jwt(net[1])).toBe(jwt(net[0]));
    expect(jwt(org[1])).toBe(jwt(org[0]));
    expect(jwt(org[0])).not.toBe(jwt(net[0]));
    expect(claimsOf(net[0]).aud).toBe("https://push.example.net");
    expect(claimsOf(org[0]).aud).toBe("https://web.push.example.org");
    for (const p of [net[0], org[0]]) {
      const [head, claims, signature] = jwt(p).split(".");
      expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, keys.publicKey, fromB64url(signature), enc.encode(`${head}.${claims}`))).toBe(true);
    }
  });
});
