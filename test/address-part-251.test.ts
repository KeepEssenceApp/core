// core#251: when the core takes in an item, the `user:password@` part of its address is removed at that moment.
// What is stored, what is asked for when the item's page is read and what a client reads back are all without it,
// and the rest of the address is the text that came. Here: every way an item with an address comes in.
// Every name, word, address and page here is made up (example.com); the pages and the reader services are stand-ins.
import { describe, expect, it } from "vitest";
import { advance } from "../src/clock";
import { runMinute } from "../src/cron";
import type { Env } from "../src/env";
import { urlKey } from "../src/services/items";
import { ADMIN, call, connectDevice, db, idem, makeEnv, makeKey, PNG, sha, signIn, tool, type Outbound } from "./helpers";

const TEA = "Steep green tea for two minutes in water of about eighty degrees, and taste it before the second cup, because the leaves give more each time they are steeped.";
const TITLE = "A made-up page";
const page = () => new Response(`<html><head><title>${TITLE}</title></head><body><article><h1>${TITLE}</h1><p>${TEA}</p></article></body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } });

/** A request that left the core, as it was made. */
interface Asked {
  url: string;
  body: string | null;
}

/** Notes every request that leaves the core; answers each with the made-up page unless `answer` says otherwise. */
function asking(asked: Asked[], answer: (url: string) => Response = page): Outbound {
  return async (url, init) => {
    asked.push({ url, body: typeof init?.body === "string" ? init.body : null });
    return answer(url);
  };
}

/** Every table that holds `word` in any row, whatever the case of its letters: asked of each table, not of a list the core keeps. */
async function tablesHolding(env: Env, word: string): Promise<string[]> {
  const names = (await db(env, "SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => r.name as string).filter((n) => !/^(sqlite_|_cf_|d1_)/i.test(n));
  const out: string[] = [];
  for (const name of names) {
    const rows = await db(env, `SELECT * FROM "${name}"`);
    if (JSON.stringify(rows).toLowerCase().includes(word.toLowerCase())) out.push(name);
  }
  return out.sort();
}

/** The name and the word of every part below have one of these in them, and nothing else in a test here does. */
const holding = async (env: Env) => ({ name: await tablesHolding(env, "someone"), word: await tablesHolding(env, "made-up-word") });
const NOWHERE = { name: [], word: [] };
const hasPart = (text: string) => /someone|made-up-word/i.test(text);

/** The bytes a text is made of. */
const bytes = (text: string) => [...new TextEncoder().encode(text)].map((b) => b.toString(16).padStart(2, "0")).join("");

const save = (env: Env, token: string, body: Record<string, unknown>) => call(env, "POST", "/v1/items", { token, body, idem: idem() });
const stored = async (env: Env, id: string | undefined) => (await db(env, "SELECT url, url_key, site FROM items WHERE id = ?", id ?? ""))[0] ?? {};
const readBack = async (env: Env, token: string, id: string | undefined) => (await call(env, "GET", `/v1/items/${id}`, { token })).json ?? {};

/** An address as it may come, and the same address as it is stored, asked for and given back. */
const CAME = "https://someone:made-up-word@example.com/reset?step=2&from=a-page#part-3";
const KEPT = "https://example.com/reset?step=2&from=a-page#part-3";

/** [what, the address as it came, what is kept of it]. Each has a path of its own, so each is an item of its own. */
const WITH_PART: [what: string, came: string, kept: string][] = [
  ["a name and a word", CAME, KEPT],
  ["a name alone", "https://someone@example.com/name-alone", "https://example.com/name-alone"],
  ["a word alone", "https://:made-up-word@example.com/word-alone", "https://example.com/word-alone"],
  ["nothing before the @", "https://@example.com/nothing-before", "https://example.com/nothing-before"],
  ["only a colon before the @", "https://:@example.com/only-a-colon", "https://example.com/only-a-colon"],
  ["characters of the part written with %", "https://someone%40example.com:made-up-word%3A%2F1@example.com/written-with-percent?q=%40#%40", "https://example.com/written-with-percent?q=%40#%40"],
  ["an @ inside the part", "https://someone@made-up-word@example.com/two-ats", "https://example.com/two-ats"],
  ["an @ later: in the path, in the query string and after #", "https://someone:made-up-word@example.com/a@b?to=another@example.com#c@d", "https://example.com/a@b?to=another@example.com#c@d"],
  ["the scheme, the part and the host in capitals", "HTTPS://Someone:Made-Up-Word@EXAMPLE.com/Capitals?A=b", "HTTPS://EXAMPLE.com/Capitals?A=b"],
  ["a port", "http://someone:made-up-word@example.com:8080/port", "http://example.com:8080/port"],
  ["one more slash before the part", "https:///someone:made-up-word@example.com/one-more-slash", "https:///example.com/one-more-slash"],
  ["a backslash before the part", "https://\\someone:made-up-word@example.com/backslash-before", "https://\\example.com/backslash-before"],
  ["a backslash where the path begins", "https://someone:made-up-word@example.com\\backslash-path?a=b", "https://example.com\\backslash-path?a=b"],
  ["a slash at the end, a query string out of order and an empty #", "https://someone:made-up-word@example.com/order/?b=2&a=1&b=1#", "https://example.com/order/?b=2&a=1&b=1#"],
  ["no path", "https://someone:made-up-word@example.com", "https://example.com"],
];

describe("core#251: an item is taken in without the `user:password@` part of its address", () => {
  it("core#251: a link whose address has the part: the row, the request for its page and what the client reads back are without it, and the rest of the address is the text that came", async () => {
    const asked: Asked[] = [];
    const env = makeEnv({ OUTBOUND: asking(asked) });
    const ann = await signIn(env);
    const read: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [what, came, kept] of WITH_PART) {
      asked.length = 0;
      const r = await save(env, ann.token, { kind: "link", url: came });
      const row = await stored(env, r.json?.item_id);
      const item = await readBack(env, ann.token, r.json?.item_id);
      read[what] = { status: r.status, stored: row.url, key: row.url_key, site: row.site, read_back: item.url, asked: asked.map((a) => a.url), title: item.title, content_unavailable: item.content_unavailable };
      // The page is asked for once, at the address that is kept, and its content is the item's.
      want[what] = { status: 201, stored: kept, key: urlKey(kept), site: "example.com", read_back: kept, asked: [kept], title: TITLE, content_unavailable: false };
    }
    const listed = (await call(env, "GET", `/v1/items?state=today&limit=${WITH_PART.length}`, { token: ann.token })).json.items.map((i: any) => i.url).sort();
    expect({ rows: read, listed, tables: await holding(env) }).toEqual({ rows: want, listed: WITH_PART.map(([, , kept]) => kept).sort(), tables: NOWHERE });
  });

  it("core#251: with the reader services turned on, each way of reading is asked with the address without the part", async () => {
    const asked: Asked[] = [];
    const jina = (a: Asked) => a.url.startsWith("https://r.jina.ai/");
    const firecrawl = (a: Asked) => a.url === "https://api.firecrawl.dev/v1/scrape";
    // The page itself refuses the read and the first service brings back too little, so all three ways are asked.
    const outbound = asking(asked, (url) => {
      if (url.startsWith("https://r.jina.ai/")) return Response.json({ data: { title: "", content: "short" } });
      if (url === "https://api.firecrawl.dev/v1/scrape") return Response.json({ success: true, data: { markdown: TEA, metadata: { title: TITLE } } });
      return new Response("no", { status: 403 });
    });
    const env = makeEnv({ OUTBOUND: outbound });
    expect((await call(env, "PUT", "/admin/fetch", { token: ADMIN, body: { jina: { enabled: true }, firecrawl: { enabled: true } } })).status).toBe(200);
    const ann = await signIn(env);
    asked.length = 0;
    const r = await save(env, ann.token, { kind: "link", url: CAME });
    expect(r.status).toBe(201);
    const item = await readBack(env, ann.token, r.json.item_id);
    const read = {
      direct: [...new Set(asked.filter((a) => !jina(a) && !firecrawl(a)).map((a) => a.url))],
      jina: asked.filter(jina).map((a) => a.url),
      firecrawl: asked.filter(firecrawl).map((a) => JSON.parse(a.body ?? "{}").url),
      requests_with_the_part: asked.filter((a) => hasPart(a.url + (a.body ?? ""))).length,
      title: item.title,
      content_unavailable: item.content_unavailable,
    };
    expect(read).toEqual({ direct: [KEPT], jina: [`https://r.jina.ai/${KEPT}`], firecrawl: [KEPT], requests_with_the_part: 0, title: TITLE, content_unavailable: false });
  });

  it("core#251: an item whose page was not read when it was saved is read by the minute job at the address without the part", async () => {
    const asked: Asked[] = [];
    const env = makeEnv({ OUTBOUND: asking(asked) });
    const ann = await signIn(env);
    const r = await save(env, ann.token, { kind: "link", url: CAME });
    expect(r.status).toBe(201);
    // As if the request that saved it had ended before its page was read.
    await env.DB.prepare("UPDATE items SET fetch_state = 'pending', title = '', body = NULL, content_unavailable = 0 WHERE id = ?").bind(r.json.item_id).run();
    asked.length = 0;
    advance(61_000);
    await runMinute(env);
    const item = await readBack(env, ann.token, r.json.item_id);
    expect({ asked: asked.map((a) => a.url), title: item.title, content_unavailable: item.content_unavailable }).toEqual({ asked: [KEPT], title: TITLE, content_unavailable: false });
  });

  it("core#251: the same for every way a save comes in: a device of each kind of client with its own entry, a key as a plain request, and a key through the save_item tool of the assistant endpoint", async () => {
    const asked: Asked[] = [];
    const env = makeEnv({ OUTBOUND: asking(asked) });
    const ann = await signIn(env);
    const came = (path: string) => `https://someone:made-up-word@example.com/${path}?a=b#c`;
    const kept = (path: string) => `https://example.com/${path}?a=b#c`;
    const read: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    const note = async (what: string, path: string, status: number, id: string | undefined, source: string) => {
      const row = await stored(env, id);
      const item = await readBack(env, ann.token, id);
      read[what] = { status, stored: row.url, read_back: item.url, asked: asked.map((a) => a.url), source: (item.tags ?? []).find((t: string) => t.startsWith("source:")) };
      want[what] = { status: 201, stored: kept(path), read_back: kept(path), asked: [kept(path)], source: `source:${source}` };
      asked.length = 0;
    };
    asked.length = 0;
    // The web app, and the devices that save only: the browser extension, the shortcut and the share from the phone.
    const web = await save(env, ann.token, { kind: "link", url: came("web"), entry: "paste" });
    await note("a device whose client is web", "web", web.status, web.json?.item_id, "web/paste");
    for (const [client, entry] of [["extension", "toolbar"], ["shortcut", "share-sheet"], ["share", "share"], ["phone", "share"]] as const) {
      const device = await connectDevice(env, ann, "save", client);
      const r = await save(env, device.token, { kind: "link", url: came(client), entry });
      await note(`a device whose client is ${client}`, client, r.status, r.json?.item_id, `${client}/${entry}`);
    }
    // A key: as a plain request, and through the one tool a writer key has.
    const writer = await makeKey(env, ann, "writer");
    const plain = await save(env, writer.key, { kind: "link", url: came("key-plain") });
    await note("a key, as a plain request", "key-plain", plain.status, plain.json?.item_id, "key");
    const viaTool = await tool(env, writer.key, "save_item", { kind: "link", url: came("key-tool"), idempotency_key: idem() });
    await note("a key, through the save_item tool", "key-tool", viaTool.isError ? (viaTool.status ?? 0) : 201, viaTool.data?.item_id, "key");
    expect({ rows: read, tables: await holding(env) }).toEqual({ rows: want, tables: NOWHERE });
  });

  it("core#251: an address that comes with a text, a picture or a file, as where it is from, is stored without the part too", async () => {
    const asked: Asked[] = [];
    const env = makeEnv({ OUTBOUND: asking(asked) });
    const ann = await signIn(env);
    const upload = async (type: string, data: Uint8Array) => {
      const up = await call(env, "POST", "/v1/assets", { token: ann.token, body: { sha256: await sha(data), bytes: data.byteLength, content_type: type } });
      await call(env, "PUT", up.json.upload_url, { raw: data, headers: { "content-type": type } });
      const done = await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token: ann.token });
      if (done.status !== 204) throw new Error("upload failed " + done.text);
      return up.json.asset_id as string;
    };
    const from = (path: string) => `http://someone:made-up-word@example.com:8080/${path}?a=b#c`;
    const kept = (path: string) => `http://example.com:8080/${path}?a=b#c`;
    const sent: [what: string, body: Record<string, unknown>, kept: string | null][] = [
      ["a text", { kind: "text", text: "Made-up words about green tea.", url: from("text") }, kept("text")],
      ["a picture", { kind: "image", asset_id: await upload("image/png", PNG([2, 5, 1])), url: from("picture") }, kept("picture")],
      ["a file", { kind: "file", asset_id: await upload("application/pdf", new TextEncoder().encode("%PDF-1.7 made-up")), url: from("file") }, kept("file")],
      // Where it is from need not be said. One that cannot be read is not changed, and with an `@` in it is not
      // stored: the text is saved as one that came with no address (test/address-part-unreadable-251.test.ts).
      ["a text, from an address that cannot be read", { kind: "text", text: "Other made-up words about black tea.", url: "https://someone:made-up-word@/cannot-be-read" }, null],
    ];
    const read: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    asked.length = 0;
    for (const [what, body, address] of sent) {
      const r = await save(env, ann.token, body);
      read[what] = { status: r.status, stored: (await stored(env, r.json?.item_id)).url, read_back: (await readBack(env, ann.token, r.json?.item_id)).url };
      want[what] = { status: 201, stored: address, read_back: address };
    }
    // No page is asked for: only a link's is.
    expect({ rows: read, asked: asked.map((a) => a.url), tables: await holding(env) }).toEqual({ rows: want, asked: [], tables: NOWHERE });
  });

  it("core#251: the same page saved again with another part, or with none, is the one item: the answer says duplicate and nothing is added", async () => {
    const env = makeEnv({ OUTBOUND: asking([]) });
    const ann = await signIn(env);
    const first = await save(env, ann.token, { kind: "link", url: "https://someone:made-up-word@example.com/saved-twice?a=b" });
    expect([first.status, first.json.status]).toEqual([201, "saved"]);
    const again: [string, string][] = [
      ["another name and word", "https://another:other-word@example.com/saved-twice?a=b"],
      ["a name alone", "https://another@example.com/saved-twice?a=b"],
      ["no part", "https://example.com/saved-twice?a=b"],
      ["the same part once more", "https://someone:made-up-word@example.com/saved-twice?a=b"],
    ];
    for (const [what, url] of again) {
      const r = await save(env, ann.token, { kind: "link", url });
      expect([what, r.status, r.json.status, r.json.item_id]).toEqual([what, 200, "duplicate", first.json.item_id]);
    }
    expect(await db(env, "SELECT COUNT(*) AS n FROM items WHERE user_id = ?", ann.userId)).toEqual([{ n: 1 }]);

    // The other way round, for another account: saved without the part first, then with one.
    const ben = await signIn(env, "ben@example.com");
    const bare = await save(env, ben.token, { kind: "link", url: "https://example.com/saved-twice?a=b" });
    expect([bare.status, bare.json.status]).toEqual([201, "saved"]);
    const withPart = await save(env, ben.token, { kind: "link", url: "https://someone:made-up-word@example.com/saved-twice?a=b" });
    expect([withPart.status, withPart.json.status, withPart.json.item_id]).toEqual([200, "duplicate", bare.json.item_id]);
    expect(await db(env, "SELECT url FROM items WHERE user_id = ?", ben.userId)).toEqual([{ url: "https://example.com/saved-twice?a=b" }]);
  });

  /** Addresses with no such part. Each has a key of its own, so each is an item of its own. */
  const AS_IT_CAME = [
    "https://example.com/as-it-came?step=2&from=a-page#part-3",
    "https://EXAMPLE.com:443/Host-In-Capitals?",
    "HTTPS://example.com/scheme-in-capitals",
    "https://example.com/slash-at-the-end/",
    "https://example.com/a@b?to=another@example.com#c@d",
    // An address in the query string is part of the query string, whatever it holds.
    "https://example.com/next?next=https://a-name:a-word@example.com/x",
    "https://example.com/written-with-percent%09%0A%0D?q=%20%E4%BD%A0+x&e=%40#%E5%A5%BD%40",
    "https://example.com/a/../dots/./c//d?x=1&x=1#",
    "https://example.com/你好?q=你好#你好",
    "https://example.com:8443/port",
    "https:///example.com/one-more-slash-and-no-part",
    "https://example.com\\backslash-and-no-part",
    "https://example.com",
  ];

  it("core#251: an address without the part is stored as the text that came, byte for byte, and its page is asked for as that text", async () => {
    const asked: Asked[] = [];
    const env = makeEnv({ OUTBOUND: asking(asked) });
    const ann = await signIn(env);
    const read: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const came of AS_IT_CAME) {
      asked.length = 0;
      const r = await save(env, ann.token, { kind: "link", url: came });
      const row = await stored(env, r.json?.item_id);
      read[came] = { status: r.status, stored: bytes(row.url ?? ""), read_back: (await readBack(env, ann.token, r.json?.item_id)).url, asked: asked.map((a) => a.url) };
      want[came] = { status: 201, stored: bytes(came), read_back: came, asked: [came] };
    }
    expect(read).toEqual(want);
  });

  it("core#251: the title and the text of an item are not looked at: only its address is", async () => {
    const env = makeEnv({ OUTBOUND: asking([]) });
    const ann = await signIn(env);
    const words = "Made-up words, with https://a-name:a-word@example.com/in-the-text in them.";
    const r = await save(env, ann.token, { kind: "link", url: "https://example.com/with-words", title: "A made-up title, a-name:a-word@example.com", text: words });
    expect(r.status).toBe(201);
    expect(await readBack(env, ann.token, r.json.item_id)).toMatchObject({ url: "https://example.com/with-words", title: "A made-up title, a-name:a-word@example.com", body: words });
  });

  const NOT_A_WEB_ADDRESS = "The address must start with http:// or https://.";
  const CANNOT_BE_READ = "This link doesn’t look right. Check it, then save it again.";
  const NOT_AN_ADDRESS = "Field url: must be a URI.";
  /** [what, the address as it came, the sentence of the 400]. None of them is taken, with the part or without. */
  const REFUSED: [what: string, came: string, sentence: string][] = [
    ["not a web address", "ftp://someone:made-up-word@example.com/x", NOT_A_WEB_ADDRESS],
    ["no slash after the scheme", "https:someone:made-up-word@example.com/x", NOT_A_WEB_ADDRESS],
    ["one slash after the scheme", "https:/someone:made-up-word@example.com/x", NOT_A_WEB_ADDRESS],
    ["no host after the part", "https://someone:made-up-word@/x", CANNOT_BE_READ],
    ["nothing after the part", "https://someone:made-up-word@", CANNOT_BE_READ],
    ["a port that is none", "https://someone:made-up-word@example.com:99999/x", CANNOT_BE_READ],
    ["a tab before the part", "https://\t/someone:made-up-word@example.com/x", NOT_AN_ADDRESS],
    ["a line feed before the part", "https://\n\\someone:made-up-word@example.com/x", NOT_AN_ADDRESS],
    ["a carriage return in the scheme", "ht\rtps://someone:made-up-word@example.com/x", NOT_AN_ADDRESS],
    ["a tab and a line feed inside the part", "https://some\tone:made-up\n-word@example.com/x", NOT_AN_ADDRESS],
    ["a blank before the scheme", " https://someone:made-up-word@example.com/x", NOT_AN_ADDRESS],
    ["a blank inside the part", "https://some one:made-up-word@example.com/x", NOT_AN_ADDRESS],
  ];

  it("core#251: an address that is not a web address, that cannot be read, or that has a blank, a tab or a line break in it is refused as before, with the part or without: nothing is stored and no page is asked for", async () => {
    const asked: Asked[] = [];
    const env = makeEnv({ OUTBOUND: asking(asked) });
    const ann = await signIn(env);
    const writer = await makeKey(env, ann, "writer");
    asked.length = 0;
    const read: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [what, came, sentence] of REFUSED) {
      const r = await save(env, ann.token, { kind: "link", url: came });
      const viaTool = await tool(env, writer.key, "save_item", { kind: "link", url: came, idempotency_key: idem() });
      read[what] = { status: r.status, sentence: r.json?.error?.message, says_the_part: hasPart(r.text), tool: [viaTool.isError, viaTool.status, viaTool.data?.error?.message] };
      want[what] = { status: 400, sentence, says_the_part: false, tool: [true, 400, sentence] };
    }
    expect(read).toEqual(want);
    expect(await db(env, "SELECT COUNT(*) AS n FROM items")).toEqual([{ n: 0 }]);
    expect({ asked: asked.map((a) => a.url), tables: await holding(env) }).toEqual({ asked: [], tables: NOWHERE });
  });
});
