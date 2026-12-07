// Internal QA round of 2026-11-25: #18 (language of analyses), #19 (titles cut without an
// ellipsis), #20 (uploaded text files never analysed; retries without end).
import { describe, expect, it } from "vitest";
import { runMinute } from "../src/cron";
import { fileBlock } from "../src/builtin";
import { decodeText } from "../src/services/assets";
import { firstSentence } from "../src/util";
import { unreadableSummary } from "../src/services/items";
import { analysed, builtinModel, call, claim, connectAssistant, coreTriage, db, idem, invite, LLM, loginCode, makeEnv, saveText, signIn, signInMine, submit, TZ, withHelper, type Outbound } from "./helpers";

const enc = new TextEncoder();
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PDF = enc.encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");

async function sha(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Uploads a file the way a client does and saves it as an item. */
async function saveFile(env: any, token: string, bytes: Uint8Array, type: string, kind: "image" | "file", title: string): Promise<string> {
  const up = await call(env, "POST", "/v1/assets", { token, body: { sha256: await sha(bytes), bytes: bytes.byteLength, content_type: type } });
  await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": type } });
  const done = await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token });
  if (done.status !== 204) throw new Error("upload failed " + done.text);
  const saved = await call(env, "POST", "/v1/items", { token, body: { kind, asset_id: up.json.asset_id, title }, idem: idem() });
  if (saved.status !== 201) throw new Error("save failed " + saved.text);
  return saved.json.item_id;
}

/** The item as its page reads it, in English unless `lang` says otherwise (the reply follows the request's language). */
const item = async (env: any, token: string, id: string, lang = "en") => (await call(env, "GET", `/v1/items/${id}`, { token, headers: { "accept-language": lang } })).json;
const analyses = (calls: any[]) => calls.filter((c) => c.request.system.startsWith("You analyse"));

describe("QA #20: uploaded files are read, and a failing analysis stops after three attempts", () => {
  it("QA #20: a text file gets its content as the body when it is saved, and is analysed", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls) });
    const ann = await signIn(env);
    // A byte-order mark in front, Windows line ends, Chinese text.
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode("Upload test line one.\r\n第二行是中文。\r\n")]);
    const id = await saveFile(env, ann.token, bytes, "text/plain", "file", "test-upload.txt");
    const saved = await item(env, ann.token, id);
    expect(saved.body).toBe("Upload test line one.\n第二行是中文。");
    expect(saved.asset_id).toBeTruthy();
    expect(saved.title).toBe("test-upload.txt");

    await runMinute(env);
    const [request] = analyses(calls).map((c) => c.request);
    // The text itself goes to the model; no file block that the model would have to fetch.
    expect(typeof request.messages[0].content).toBe("string");
    expect(JSON.parse(request.messages[0].content).content).toBe("Upload test line one.\n第二行是中文。");
    const got = await item(env, ann.token, id);
    expect(got.stage).toBe("analysed");
    expect(got.analysis).toMatchObject({ unavailable: false, summary: "About: test-upload.txt" });
    expect((await call(env, "GET", "/v1/status", { token: ann.token })).json.waiting).toBe(0);
  });

  it("QA #20: a Markdown file without a title is named after its first sentence, and every assistant gets the text in the item context", async () => {
    const off = makeEnv();
    const ann = await signIn(off);
    const bytes = enc.encode("# Notes on tea\n\nGreen tea likes cooler water. Steep it for two minutes.\n");
    const up = await call(off, "POST", "/v1/assets", { token: ann.token, body: { sha256: await sha(bytes), bytes: bytes.byteLength, content_type: "text/markdown" } });
    await call(off, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "text/markdown" } });
    await call(off, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token: ann.token });
    const saved = await call(off, "POST", "/v1/items", { token: ann.token, body: { kind: "file", asset_id: up.json.asset_id }, idem: idem() });
    const got = await item(off, ann.token, saved.json.item_id);
    expect(got.title).toBe("# Notes on tea Green tea likes cooler water.");
    expect(got.body).toContain("Steep it for two minutes.");
    const [row] = await db(off, "SELECT opening FROM items WHERE id = ?", saved.json.item_id);
    expect(row.opening).toContain("Green tea likes cooler water");
  });

  it("QA #20: a text file saved before the fix gets its body the first time an assistant asks for it", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls) });
    const ann = await signIn(env);
    const id = await saveFile(env, ann.token, enc.encode("An older upload, never read."), "text/plain", "file", "older.txt");
    await env.DB.prepare("UPDATE items SET body = NULL, opening = '' WHERE id = ?").bind(id).run();
    await runMinute(env);
    expect(JSON.parse(analyses(calls)[0].request.messages[0].content).content).toBe("An older upload, never read.");
    expect((await item(env, ann.token, id)).body).toBe("An older upload, never read.");
    expect((await item(env, ann.token, id)).stage).toBe("analysed");
  });

  it("QA #20: invalid bytes and a byte-order mark do not stop a text file from being read", () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode("good "), 0xff, 0xfe, ...enc.encode(" still good"), 0]);
    expect(decodeText(bytes, 1000)).toBe("good �� still good");
    expect(decodeText(enc.encode("abcdef"), 3)).toBe("abc");
    expect(decodeText(new Uint8Array([]), 10)).toBe("");
  });

  it("QA #20: an image and a PDF go to the model as blocks that point at the core's signed https download address", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls) });
    const ann = await signIn(env);
    const image = await saveFile(env, ann.token, PNG, "image/png", "image", "Screenshot");
    // A PDF saved as kind "file"; and an image saved as kind "file" still goes as an image.
    const pdf = await saveFile(env, ann.token, PDF, "application/pdf", "file", "Paper.pdf");
    const jpeg = await saveFile(env, ann.token, new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9]), "image/jpeg", "file", "Photo");
    await runMinute(env);

    const byTitle = new Map(analyses(calls).map((c) => [JSON.parse(c.request.messages[0].content[1].text).title, c.request.messages[0].content]));
    expect([...byTitle.keys()].sort()).toEqual(["Paper.pdf", "Photo", "Screenshot"]);
    const shot = byTitle.get("Screenshot");
    expect(shot).toHaveLength(2);
    expect(shot[0]).toEqual({ type: "image", source: { type: "url", url: expect.stringMatching(/^https:\/\/app\.test\/v1\/downloads\/fil_[\w-]+\?u=usr_[\w-]+&exp=\d+&sig=[0-9a-f]{64}$/) } });
    expect(shot[1].type).toBe("text");
    const paper = byTitle.get("Paper.pdf");
    expect(paper[0]).toEqual({ type: "document", source: { type: "url", url: expect.stringMatching(/^https:\/\/app\.test\/v1\/downloads\/fil_/) } });
    expect(paper[1].type).toBe("text");
    expect(byTitle.get("Photo")[0].type).toBe("image");
    // The address needs no credential, so the model can fetch it, and it serves the file with its type.
    const fetched = await call(env, "GET", paper[0].source.url, { token: null });
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get("content-type")).toBe("application/pdf");
    for (const id of [image, pdf, jpeg]) expect((await item(env, ann.token, id)).stage).toBe("analysed");

    // Only an https address is handed to the model, and only for a type it can look at.
    expect(fileBlock("image/webp", "https://core.example/v1/downloads/x")).toEqual({ type: "image", source: { type: "url", url: "https://core.example/v1/downloads/x" } });
    expect(fileBlock("application/pdf", "http://localhost:8801/v1/downloads/x")).toBeNull();
    expect(fileBlock("text/plain", "https://core.example/v1/downloads/x")).toBeNull();
    expect(fileBlock("image/png", null)).toBeNull();
  });

  it("QA #20: a model that always fails is asked three times, then the item ends as 'content could not be read' and the queue moves on", async () => {
    const calls: any[] = [];
    const model = builtinModel(calls);
    let analysisCalls = 0;
    const outbound: Outbound = async (url, init) => {
      const request = JSON.parse(String(init?.body));
      if (request.system.startsWith("You analyse")) {
        analysisCalls++;
        return Response.json({ type: "error", error: { type: "invalid_request_error", message: "boom" } }, { status: 422 });
      }
      return model(url, init);
    };
    const env = makeEnv({ ...LLM, OUTBOUND: outbound });
    const ann = await signIn(env);
    const id = await saveText(env, ann.token, "A text the model chokes on.");

    await runMinute(env);
    expect(analysisCalls).toBe(1);
    expect((await item(env, ann.token, id)).analysis).toBeNull();
    expect(await db(env, "SELECT analysis_attempts FROM items WHERE id = ?", id)).toEqual([{ analysis_attempts: 1 }]);
    await runMinute(env);
    expect(analysisCalls).toBe(2);
    expect((await item(env, ann.token, id)).analysis).toBeNull();
    await runMinute(env);
    expect(analysisCalls).toBe(3);
    // The third failure is handed in through the normal submit path, signed by the built-in assistant.
    const got = await item(env, ann.token, id);
    expect(got.stage).toBe("analysed");
    // It hands in no sentence of its own: the item says the contract's one sentence.
    expect(got.analysis).toMatchObject({ unavailable: true, summary: "Couldn't read it. Still saved." });
    expect(await db(env, "SELECT unavailable, summary FROM analyses WHERE item_id = ?", id)).toEqual([{ unavailable: 1, summary: "" }]);
    expect(got.analysis.assistant.name).toBe("Built-in assistant");
    expect((await call(env, "GET", "/v1/status", { token: ann.token })).json.waiting).toBe(0);
    expect(await db(env, "SELECT id FROM items WHERE claim_id IS NOT NULL")).toHaveLength(0);
    // It is never asked about again.
    for (let i = 0; i < 4; i++) await runMinute(env);
    expect(analysisCalls).toBe(3);

    // An item saved later is still worked on: the queue moved on.
    const next = await saveText(env, ann.token, "Another text.");
    await runMinute(env);
    expect(analysisCalls).toBe(4);
    expect(await db(env, "SELECT analysis_attempts FROM items WHERE id = ?", next)).toEqual([{ analysis_attempts: 1 }]);
  });

  it("QA #20: an answer that never fits the four fields also stops after three attempts, in the language the reader asks for", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls, { analysis: () => "I would rather write an essay." }) });
    const li = await signIn(env, "li@example.com", "zh");
    const id = await saveText(env, li.token, "一段模型总是答不好的文字。");
    for (let i = 0; i < 6; i++) await runMinute(env);
    expect(analyses(calls)).toHaveLength(3);
    expect((await item(env, li.token, id, "zh")).analysis).toMatchObject({ unavailable: true, summary: "没读出来，存下的还在。" });
    expect((await item(env, li.token, id)).analysis.summary).toBe("Couldn't read it. Still saved.");
  });

  it("an item the built-in assistant gave up on before, whose row still holds one of its two old sentences, says the one sentence of today", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls, { analysis: () => "I would rather write an essay." }) });
    for (const [email, lang, old, now] of [
      ["li@example.com", "zh", "内容读不出来", "没读出来，存下的还在。"],
      ["ann@example.com", "en", "Content could not be read", "Couldn't read it. Still saved."],
      // The row holds the sentence of the language the account had then; the reader gets the language asked for now.
      ["bo@example.com", "zh", "Content could not be read", "没读出来，存下的还在。"],
    ] as const) {
      const who = await signIn(env, email, lang);
      const id = await saveText(env, who.token, "A text the model never answers well.", "A title of its own");
      for (let i = 0; i < 4; i++) await runMinute(env);
      await env.DB.prepare("UPDATE analyses SET summary = ? WHERE item_id = ?").bind(old, id).run();
      expect(unreadableSummary(old, lang)).toBe(now);
      const got = await item(env, who.token, id, lang);
      expect(got.analysis, email).toMatchObject({ unavailable: true, summary: now });
      const listed = (await call(env, "GET", "/v1/items?state=today", { token: who.token, headers: { "accept-language": lang } })).json.items.find((x: any) => x.id === id);
      expect(listed.analysis.summary, email).toBe(now);
      // Nothing rewrote the row.
      expect(await db(env, "SELECT summary FROM analyses WHERE item_id = ?", id)).toEqual([{ summary: old }]);
    }
  });

  it("what another assistant wrote about an item it could not read is shown as it wrote it", async () => {
    const env = makeEnv({ OUTBOUND: async () => new Response("gone", { status: 404 }) });
    const { ann, helper } = await withHelper(env);
    const saved = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "link", url: "https://example.org/gone" }, idem: idem() });
    await coreTriage(env);
    const c = await claim(env, helper.access, "analysis");
    const id = saved.json.item_id;
    const own = "The page asks for a sign-in; nothing behind it could be read.";
    const ok = await submit(env, helper.access, c.claim_id, [{ kind: "analysis", item_id: id, unavailable: true, summary: own }]);
    expect(ok.json.outcomes[0].accepted).toBe(true);
    expect((await item(env, ann.token, id)).analysis).toMatchObject({ unavailable: true, summary: own });
    // Words that only contain an old sentence are the assistant's own too.
    expect(unreadableSummary("内容读不出来，页面要登录", "zh")).toBe("内容读不出来，页面要登录");
    expect(unreadableSummary("", "zh")).toBe("没读出来，存下的还在。");
    expect(unreadableSummary(null, "en")).toBe("Couldn't read it. Still saved.");
  });

  /**
   * Ann's four analysed texts of one site. Three of them could not be read: one row holds an old
   * sentence of the built-in assistant, one holds nothing, one holds an assistant's own words.
   */
  async function threeUnread(env: any) {
    const { ann, helper } = await withHelper(env);
    const [oldOne, empty, own, read] = await analysed(env, ann, helper, ["First text.", "Second text.", "Third text.", "Fourth text."]);
    await db(env, "UPDATE items SET site = 'example.org'");
    await db(env, "UPDATE analyses SET unavailable = 1 WHERE item_id = ?", oldOne);
    await db(env, "UPDATE analyses SET unavailable = 1, summary = '' WHERE item_id = ?", empty);
    await db(env, "UPDATE analyses SET unavailable = 1, summary = ? WHERE item_id = ?", OWN_WORDS, own);
    const chat = await connectAssistant(env, ann, { name: "Talker", kind: "chat", scope: "deep_dive" });
    /** The account reads in `lang`, and the first row holds `old`. */
    const set = async (lang: string, old: string) => {
      await db(env, "UPDATE users SET lang = ? WHERE id = ?", lang, ann.userId);
      await db(env, "UPDATE analyses SET summary = ? WHERE item_id = ?", old, oldOne);
    };
    return { chat, oldOne, empty, own, read, set };
  }
  const OWN_WORDS = "The page asks for a sign-in; nothing behind it could be read.";
  const OLD_AND_NOW = [
    ["zh", "内容读不出来", "没读出来，存下的还在。"],
    ["en", "Content could not be read", "Couldn't read it. Still saved."],
    // The row holds the sentence of the language the account had then.
    ["zh", "Content could not be read", "没读出来，存下的还在。"],
  ] as const;

  it("an assistant given the items beside its work reads the one sentence for one that could not be read: an old sentence and an empty one alike, an assistant's own words as written", async () => {
    const env = makeEnv();
    const { chat, oldOne, empty, own, read, set } = await threeUnread(env);
    for (const [lang, old, now] of OLD_AND_NOW) {
      await set(lang, old);
      const ctx = await call(env, "GET", `/v1/assistant/items/${read}/context?for=deep_dive`, { token: chat.access });
      expect(ctx.status).toBe(200);
      const excerpt = new Map(ctx.json.related.filter((r: any) => r.kind === "item").map((r: any) => [r.ref, r.excerpt]));
      expect([...excerpt.keys()].sort(), old).toEqual([oldOne, empty, own].sort());
      expect(excerpt.get(oldOne), old).toBe(now);
      expect(excerpt.get(empty), old).toBe(now);
      expect(excerpt.get(own), old).toBe(OWN_WORDS);
      // One that was read is given as it was written.
      const back = await call(env, "GET", `/v1/assistant/items/${own}/context?for=deep_dive`, { token: chat.access });
      expect(back.json.related.find((r: any) => r.ref === read).excerpt).toBe("A short note on brewing tea.");
      // Nothing rewrote the rows.
      expect((await db(env, "SELECT summary FROM analyses WHERE item_id IN (?, ?) ORDER BY summary", oldOne, empty)).map((r) => r.summary)).toEqual(["", old]);
    }
  });

  it("an assistant looking for what to dig into reads the one sentence for a queued item that could not be read: an old sentence and an empty one alike, an assistant's own words as written", async () => {
    const env = makeEnv();
    const { chat, oldOne, empty, own, read, set } = await threeUnread(env);
    for (const id of [oldOne, empty, own]) {
      await env.DB.prepare("INSERT INTO deep_read_queue (user_id, item_id, added_at, last_activity_at) SELECT user_id, id, created_at, created_at FROM items WHERE id = ?").bind(id).run();
    }
    for (const [lang, old, now] of OLD_AND_NOW) {
      await set(lang, old);
      const found = await call(env, "GET", "/v1/assistant/deep-dive-candidates", { token: chat.access });
      expect(found.status).toBe(200);
      const got = new Map(found.json.candidates.map((c: any) => [c.item_id, [c.from, c.summary]]));
      expect(got.get(oldOne), old).toEqual(["queue", now]);
      expect(got.get(empty), old).toEqual(["queue", now]);
      expect(got.get(own), old).toEqual(["queue", OWN_WORDS]);
      expect(got.get(read), old).toEqual(["today", "A short note on brewing tea."]);
      // The sentence is what the search looks in, too.
      const byWords = await call(env, "GET", `/v1/assistant/deep-dive-candidates?q=${encodeURIComponent(now)}`, { token: chat.access });
      expect(byWords.json.candidates.map((c: any) => c.item_id).sort(), old).toEqual([oldOne, empty].sort());
    }
  });

  it("QA #20: a file with nothing to read is reported as unavailable at once, without asking the model", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls) });
    const ann = await signIn(env);
    const id = await saveFile(env, ann.token, enc.encode("   \n\n  "), "text/plain", "file", "blank.txt");
    await runMinute(env);
    await runMinute(env);
    expect(analyses(calls)).toHaveLength(0);
    expect((await item(env, ann.token, id)).analysis).toMatchObject({ unavailable: true });
  });
});

describe("QA #18: analyses and digests are written in the account's language", () => {
  // A model that does as it is told: it writes in the language the request names. (The default
  // stand-in echoes the item's title, which is the very thing the language check looks for.)
  const obedient = (input: any) =>
    input.write_in === "English"
      ? { summary: "A short note.", key_fact: "Text, short", points: ["First point."], verdict: "good_to_know" }
      : { summary: "一条简短的笔记。", key_fact: "文本，很短", points: ["第一点。"], verdict: "good_to_know" };

  it("QA #18: (a) PATCH /v1/settings writes the language, and (b) the built-in assistant reads it at analysis time (with \"always use my language\" on)", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls, { analysis: obedient }) });
    const ann = await signInMine(env); // an English account that always wants its own language
    await saveText(env, ann.token, "中文测试笔记 — 明天上午十点和产品团队开会。");
    await runMinute(env);
    // The account's language decides, not the language of the content.
    expect(analyses(calls)[0].request.system).toContain("Write in English");

    const patched = await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { lang: "zh" } });
    expect(patched.status).toBe(200);
    expect(patched.json.lang).toBe("zh");
    expect((await call(env, "GET", "/v1/settings", { token: ann.token })).json.lang).toBe("zh");
    expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).json.user.lang).toBe("zh");

    // The next analysis is written in Chinese, although this English text is saved with an
    // English Accept-Language: neither the content nor the request decides.
    await saveText(env, ann.token, "An English note saved after the switch.");
    await runMinute(env);
    expect(analyses(calls)).toHaveLength(2);
    expect(analyses(calls)[1].request.system).toContain("Write in 简体中文");
    expect(analyses(calls)[1].request.system).not.toContain("English");
    // The earlier analysis is not rewritten.
    expect((await db(env, "SELECT COUNT(*) AS n FROM analyses"))[0].n).toBe(2);
  });

  it("QA #18: (b) the daily digest follows the language the account has when it is written (with \"always use my language\" on)", async () => {
    const { advance, MINUTE } = await import("../src/clock");
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls) });
    const ann = await signInMine(env);
    await saveText(env, ann.token, "A thought before the switch.");
    await runMinute(env);
    await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { lang: "zh" } });
    advance(9 * 60 * MINUTE + 5 * MINUTE); // 21:05
    await runMinute(env);
    const digest = calls.find((c) => c.request.system.startsWith("You write"));
    expect(digest.request.system).toContain("Write in 简体中文");
  });

  it("QA #18: (c) a new account gets the language of the sign-in page that asked for the code, whatever the browser's Accept-Language says", async () => {
    const env = makeEnv();
    await invite(env, "li@example.com");
    // The web app sends its interface language with the code request.
    const asked = await call(env, "POST", "/v1/auth/email-codes", { body: { email: "li@example.com", lang: "zh" }, headers: { "accept-language": "en-US,en;q=0.9" } });
    expect(asked.status).toBe(202);
    expect(await db(env, "SELECT lang FROM login_codes WHERE email = 'li@example.com'")).toEqual([{ lang: "zh" }]);
    // The operator hands the code out (no mail provider): the fresh code keeps the page's language.
    const code = await loginCode(env, "li@example.com");
    expect(await db(env, "SELECT lang FROM login_codes WHERE email = 'li@example.com'")).toEqual([{ lang: "zh" }]);
    const r = await call(env, "POST", "/v1/auth/sessions", {
      body: { email: "li@example.com", code, device_name: "Laptop", client: "web", timezone: TZ },
      headers: { "accept-language": "en-US,en;q=0.9" },
    });
    expect(r.status).toBe(201);
    expect(r.json.user.lang).toBe("zh");
    expect((await call(env, "GET", "/v1/settings", { token: r.json.credential })).json.lang).toBe("zh");
    expect((await call(env, "GET", "/v1/assistants", { token: r.json.credential })).json.assistants[0].name).toBe("内置助手");
  });

  it("QA #18: (c) without a language in the code request the sign-in request's own language is used, and an existing account keeps its language", async () => {
    const env = makeEnv();
    await invite(env, "ann@example.com");
    const code = await loginCode(env, "ann@example.com");
    const first = await call(env, "POST", "/v1/auth/sessions", { body: { email: "ann@example.com", code, device_name: "Laptop", client: "web", timezone: TZ }, headers: { "accept-language": "zh-CN" } });
    expect(first.json.user.lang).toBe("zh");
    // Signing in again from an English page does not change the account.
    await call(env, "POST", "/v1/auth/email-codes", { body: { email: "ann@example.com", lang: "en" } });
    const again = await loginCode(env, "ann@example.com");
    const second = await call(env, "POST", "/v1/auth/sessions", { body: { email: "ann@example.com", code: again, device_name: "Phone", client: "web", timezone: TZ }, headers: { "accept-language": "en" } });
    expect(second.status).toBe(201);
    expect(second.json.user.lang).toBe("zh");
  });
});

describe("QA #19: a title made from the first sentence ends with an ellipsis when it is cut", () => {
  const QA = "Mixed language test 混合语言测试 — Please review the Q3 report 第三季度报告 before Friday 周五之前。";

  it("QA #19: the first sentence is cut at a word or clause boundary and marked with …", () => {
    expect([...QA].length).toBeGreaterThan(80);
    const title = firstSentence(QA);
    expect([...title].length).toBeLessThanOrEqual(80);
    expect(title.endsWith("…")).toBe(true);
    // Everything before the mark is the start of the text, and it stops after a whole word.
    const kept = title.slice(0, -1);
    expect(QA.startsWith(kept)).toBe(true);
    expect(/\s$/.test(kept)).toBe(false);
    expect(QA[kept.length]).toBe(" ");
    expect(title).toBe("Mixed language test 混合语言测试 — Please review the Q3 report 第三季度报告 before Friday…");
    // A sentence that fits is left as it is, with no mark.
    expect(firstSentence("Short enough。 And more.")).toBe("Short enough。");
    expect(firstSentence("绿茶要用低一点的水温。泡两分钟。")).toBe("绿茶要用低一点的水温。");
    // Chinese without spaces is cut at a clause mark when one is near.
    const zh = "卡片盒是用编号、标签和交叉引用连接小卡片的个人知识管理与写作方法，历史可追溯到十六至十七世纪的学者，后来影响了超文本软件和许多现代笔记工具的设计思路与使用方式，至今仍被研究者使用。";
    const cut = firstSentence(zh);
    expect([...cut].length).toBeLessThanOrEqual(80);
    expect(cut.endsWith("…")).toBe(true);
    expect(/[，、]…$/.test(cut)).toBe(false);
  });

  it("QA #19: a saved text without a title gets the marked title in the list and on the item, and keeps its full text", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const id = await saveText(env, ann.token, QA);
    const got = (await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json;
    expect(got.title).toBe("Mixed language test 混合语言测试 — Please review the Q3 report 第三季度报告 before Friday…");
    expect(got.body).toBe(QA);
    const list = (await call(env, "GET", "/v1/items?state=today", { token: ann.token })).json.items;
    expect(list[0].title).toBe(got.title);
    // A title the client gives is kept whole.
    const titled = await saveText(env, ann.token, "Body.", QA);
    expect((await call(env, "GET", `/v1/items/${titled}`, { token: ann.token })).json.title).toBe(QA);
  });
});
