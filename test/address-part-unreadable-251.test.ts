// core#251: an address that cannot be read. The `user:password@` part is looked for only in an address that can be
// read (`new URL`), whatever the kind of the item: one that cannot be read is not changed. In such a text no part
// can be told from the rest, and taking a piece out of it can leave a text that is read, as another address.
// - A link's address that cannot be read is refused, as before.
// - A text, a picture or a file may say where it is from, and need not. An address that cannot be read and has an
//   `@` in it is not stored: the item is saved as one that came with no address. One that cannot be read and has no
//   `@` is stored as it came, as before.
// What is stored, asked for and given back of an address that can be read: test/address-part-251.test.ts.
// The function: test/address-part-function-251.test.ts. Every name, word and address here is made up.
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { call, db, idem, makeEnv, makeKey, PNG, sha, signIn, tool, type Outbound } from "./helpers";

const TITLE = "A made-up page";
const page = () => new Response(`<html><head><title>${TITLE}</title></head><body><article><h1>${TITLE}</h1><p>Made-up words about green tea, enough of them to be read as the text of a page that somebody wrote and somebody else saved.</p></article></body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } });

/** Notes the address of every request that leaves the core; answers each with the made-up page. */
function asking(asked: string[]): Outbound {
  return async (url) => {
    asked.push(url);
    return page();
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
const WORDS = ["someone", "made-up-word", "another", "other-word"];
const holding = async (env: Env) => Object.fromEntries(await Promise.all(WORDS.map(async (w) => [w, await tablesHolding(env, w)])));
const NOWHERE = Object.fromEntries(WORDS.map((w) => [w, []]));

/** Does `new URL` read a name or a word in this address? Not in one it cannot read, and not in none. */
const namesSomeone = (address: unknown): boolean => {
  if (typeof address !== "string") return false;
  try {
    const url = new URL(address);
    return url.username !== "" || url.password !== "";
  } catch {
    return false;
  }
};
const canBeRead = (address: string): boolean => {
  try {
    new URL(address);
    return true;
  } catch {
    return false;
  }
};

const save = (env: Env, token: string, body: Record<string, unknown>) => call(env, "POST", "/v1/items", { token, body, idem: idem() });
const stored = async (env: Env, id: string | undefined) => (await db(env, "SELECT url, url_key, site, title FROM items WHERE id = ?", id ?? ""))[0] ?? {};
const readBack = async (env: Env, token: string, id: string | undefined) => (await call(env, "GET", `/v1/items/${id}`, { token })).json ?? {};

/** A picture or a file of the account, stored: its id. */
async function upload(env: Env, token: string, type: string, data: Uint8Array): Promise<string> {
  const up = await call(env, "POST", "/v1/assets", { token, body: { sha256: await sha(data), bytes: data.byteLength, content_type: type } });
  await call(env, "PUT", up.json.upload_url, { raw: data, headers: { "content-type": type } });
  const done = await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token });
  if (done.status !== 204) throw new Error("upload failed " + done.text);
  return up.json.asset_id as string;
}
const picture = (env: Env, token: string, n: number) => upload(env, token, "image/png", PNG([2, 5, 1, n]));
const file = (env: Env, token: string, n: number) => upload(env, token, "application/pdf", new TextEncoder().encode(`%PDF-1.7 made-up ${n}`));

/**
 * Addresses that `new URL` does not take and that have an `@` in them. [what, the address as it came].
 * The first six: with the piece before the first `@` taken out, four of them would be read, three of those as an
 * address of example.com with a name and a word.
 */
const CANNOT_BE_READ_WITH_AT: [what: string, came: string][] = [
  ["the part and no host after it", "https://someone:made-up-word@/cannot-be-read"],
  ["nothing before the @, then a slash, a part and a host", "https://@/someone:made-up-word@example.com/x"],
  ["a part, then a slash, a part and a host", "https://another:other-word@/someone:made-up-word@example.com/x"],
  ["a backslash between the two", "https://@\\someone:made-up-word@example.com/x"],
  ["three in a row", "https://@/@/someone:made-up-word@example.com/x"],
  ["the part, a host and a port that is none", "https://someone:made-up-word@example.com:99999/x"],
  // The `@` is counted wherever it stands in a text that cannot be read: here it is in the query string and after #.
  ["a port that is none, and an @ only in the query string", "https://example.com:99999/x?to=someone@example.com"],
  ["no host, and an @ only after #", "http://:8080/x#made-up-word@example.com"],
];

/** Addresses that `new URL` does not take and that have no `@` in them: stored as they came, as before. */
const CANNOT_BE_READ_NO_AT = ["https://example.com:99999/no-such-port?a=b#c", "http://:8080/no-host", "HTTPS://[not-an-address]/x", "https://exa%mple.com/a-percent-in-the-host"];

/** What a link whose address cannot be read is answered, as before. */
const SENTENCE = "This link doesn’t look right. Check it, then save it again.";

/** One row of a table below: what is sent, the address its row holds (null: none), and the site its row names. */
type Sent = [what: string, body: Record<string, unknown>, kept: string | null, site: string | null];

/** The key of a row, without the letters after its colon: a text's is made of its words, a picture and a file have none. Never of where it is from. */
const keyOf = (key: unknown) => (typeof key === "string" ? key.replace(/:.*$/, ":…") : key);

/** Saves each, and reads what its row holds and what the client reads back. */
async function rows(env: Env, token: string, sent: Sent[]) {
  const read: Record<string, unknown> = {};
  const want: Record<string, unknown> = {};
  for (const [what, body, kept, site] of sent) {
    const r = await save(env, token, body);
    const row = await stored(env, r.json?.item_id);
    const item = await readBack(env, token, r.json?.item_id);
    read[what] = { status: r.status, answer: r.json?.status, stored: row.url, key: keyOf(row.url_key), site: row.site, read_back: item.url, read_back_site: item.site, read_with_a_name_or_a_word: namesSomeone(row.url) || namesSomeone(item.url) };
    want[what] = { status: 201, answer: "saved", stored: kept, key: body.kind === "text" ? "text:…" : null, site, read_back: kept, read_back_site: site, read_with_a_name_or_a_word: false };
  }
  return { read, want };
}

describe("core#251: an address that cannot be read is not changed, and with an `@` in it is not stored", () => {
  it("core#251: every address of the two tables is one that cannot be read", () => {
    expect([...CANNOT_BE_READ_WITH_AT.map(([, came]) => came), ...CANNOT_BE_READ_NO_AT].filter(canBeRead)).toEqual([]);
    expect(CANNOT_BE_READ_WITH_AT.map(([, came]) => came).filter((came) => !came.includes("@"))).toEqual([]);
    expect(CANNOT_BE_READ_NO_AT.filter((came) => came.includes("@"))).toEqual([]);
  });

  it("core#251: a text, a picture or a file from an address that cannot be read and has an `@` in it is saved as one that came with no address: nothing of the address is stored or given back, and its row names no site", async () => {
    const asked: string[] = [];
    const env = makeEnv({ OUTBOUND: asking(asked) });
    const ann = await signIn(env);
    const sent: Sent[] = CANNOT_BE_READ_WITH_AT.map(([what, came], n) => [`a text, ${what}`, { kind: "text", text: `Made-up words about tea, number ${n}.`, url: came }, null, null]);
    sent.push(["a picture, a part, then a slash, a part and a host", { kind: "image", asset_id: await picture(env, ann.token, 1), url: "http://someone@/another:other-word@example.com:8080/v?a=b#c" }, null, null]);
    sent.push(["a file, the part and no host after it", { kind: "file", asset_id: await file(env, ann.token, 1), url: "https://:made-up-word@/file.pdf" }, null, null]);
    // A text that came with no address at all: every row above is as this one is.
    sent.push(["a text from nowhere", { kind: "text", text: "Made-up words about tea, from nowhere." }, null, null]);
    const { read, want } = await rows(env, ann.token, sent);
    // No page is asked for (only a link's is), and no table holds a name or a word of any of them.
    expect({ rows: read, asked, tables: await holding(env) }).toEqual({ rows: want, asked: [], tables: NOWHERE });
  });

  it("core#251: the same through the save_item tool of the assistant endpoint, for a key", async () => {
    const env = makeEnv({ OUTBOUND: asking([]) });
    const ann = await signIn(env);
    const key = await makeKey(env, ann, "writer");
    const read: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [what, came] of CANNOT_BE_READ_WITH_AT.slice(0, 3)) {
      const r = await tool(env, key.key, "save_item", { kind: "text", text: `Made-up words about coffee: ${what}.`, url: came, idempotency_key: idem() });
      const id = r.data?.item_id as string | undefined;
      const row = await stored(env, id);
      read[what] = { is_error: r.isError, answer: r.data?.status, stored: row.url, site: row.site, read_back: (await readBack(env, ann.token, id)).url };
      want[what] = { is_error: false, answer: "saved", stored: null, site: null, read_back: null };
    }
    expect({ rows: read, tables: await holding(env) }).toEqual({ rows: want, tables: NOWHERE });
  });

  it("core#251: the title that comes with such an address is kept as it came: its ending is not taken for the name of a site", async () => {
    const env = makeEnv({ OUTBOUND: asking([]) });
    const ann = await signIn(env);
    const title = "A made-up note - rednote";
    const text = "Made-up words about oolong tea.";
    // With the piece before the `@` taken out, the text of the address would be read as one on a site whose name is cut from the end of a title.
    const none = await save(env, ann.token, { kind: "text", text, title, url: "https://someone:made-up-word@/www.rednote.com/explore/made-up" });
    // The same title with an address that does name that site, with the part and without: the ending is the site's name, and is cut, as before.
    const part = await save(env, ann.token, { kind: "text", text: text + " Again.", title, url: "https://someone:made-up-word@www.rednote.com/explore/made-up" });
    const bare = await save(env, ann.token, { kind: "text", text: text + " Once more.", title, url: "https://www.rednote.com/explore/made-up-too" });
    const read: Record<string, unknown> = {};
    for (const [what, r] of [["no host after the part", none], ["the part and the site", part], ["the site", bare]] as const) {
      const row = await stored(env, r.json?.item_id);
      read[what] = { status: r.status, stored: row.url, site: row.site, title: row.title, read_back_title: (await readBack(env, ann.token, r.json?.item_id)).title };
    }
    expect(read).toEqual({
      "no host after the part": { status: 201, stored: null, site: null, title, read_back_title: title },
      "the part and the site": { status: 201, stored: "https://www.rednote.com/explore/made-up", site: "rednote.com", title: "A made-up note", read_back_title: "A made-up note" },
      "the site": { status: 201, stored: "https://www.rednote.com/explore/made-up-too", site: "rednote.com", title: "A made-up note", read_back_title: "A made-up note" },
    });
  });

  it("core#251: a text, a picture or a file from an address that cannot be read and has no `@` in it is stored with the address as it came, as before", async () => {
    const asked: string[] = [];
    const env = makeEnv({ OUTBOUND: asking(asked) });
    const ann = await signIn(env);
    const sent: Sent[] = CANNOT_BE_READ_NO_AT.map((came, n) => [`a text from ${came}`, { kind: "text", text: `Made-up words about cocoa, number ${n}.`, url: came }, came, null]);
    sent.push(["a picture", { kind: "image", asset_id: await picture(env, ann.token, 2), url: CANNOT_BE_READ_NO_AT[0] }, CANNOT_BE_READ_NO_AT[0], null]);
    sent.push(["a file", { kind: "file", asset_id: await file(env, ann.token, 2), url: CANNOT_BE_READ_NO_AT[1] }, CANNOT_BE_READ_NO_AT[1], null]);
    const { read, want } = await rows(env, ann.token, sent);
    expect({ rows: read, asked }).toEqual({ rows: want, asked: [] });
  });

  it("core#251: a link whose address cannot be read is refused as before, with an `@` in it or without: nothing is stored and no page is asked for", async () => {
    const asked: string[] = [];
    const env = makeEnv({ OUTBOUND: asking(asked) });
    const ann = await signIn(env);
    const key = await makeKey(env, ann, "writer");
    const read: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const came of [...CANNOT_BE_READ_WITH_AT.map(([, a]) => a), ...CANNOT_BE_READ_NO_AT]) {
      const r = await save(env, ann.token, { kind: "link", url: came });
      const t = await tool(env, key.key, "save_item", { kind: "link", url: came, idempotency_key: idem() });
      read[came] = { status: r.status, sentence: r.json?.error?.message, tool: [t.isError, t.status, t.data?.error?.message] };
      want[came] = { status: 400, sentence: SENTENCE, tool: [true, 400, SENTENCE] };
    }
    const items = await db(env, "SELECT id FROM items");
    expect({ rows: read, items: items.length, asked, tables: await holding(env) }).toEqual({ rows: want, items: 0, asked: [], tables: NOWHERE });
  });

  it("core#251: an address that can be read is taken as before: without its part and with its site, and an `@` later in it is no reason to leave it out", async () => {
    const asked: string[] = [];
    const env = makeEnv({ OUTBOUND: asking(asked) });
    const ann = await signIn(env);
    const words = (n: number) => ({ kind: "text", text: `Made-up words about juice, number ${n}.` });
    const { read, want } = await rows(env, ann.token, [
      ["a text, a usual address", { ...words(1), url: "https://www.example.com/usual?a=b" }, "https://www.example.com/usual?a=b", "example.com"],
      ["a text, the part and a host", { ...words(2), url: "https://someone:made-up-word@www.example.com:8080/with-part" }, "https://www.example.com:8080/with-part", "example.com"],
      ["a text, the part and a host in capitals", { ...words(3), url: "HTTPS://Someone@EXAMPLE.com/Capitals" }, "HTTPS://EXAMPLE.com/Capitals", "example.com"],
      ["a text, an @ in the path, in the query string and after #, and no part", { ...words(4), url: "https://example.com/a@b?to=c@example.com#d@e" }, "https://example.com/a@b?to=c@example.com#d@e", "example.com"],
      ["a text, the part, and an @ later", { ...words(5), url: "https://someone:made-up-word@example.com/a@b?to=c@example.com#d@e" }, "https://example.com/a@b?to=c@example.com#d@e", "example.com"],
      // Three slashes as the address came: it is read with its host, as it was.
      ["a text, one more slash and no part", { ...words(6), url: "https:///example.com/one-more-slash" }, "https:///example.com/one-more-slash", "example.com"],
      ["a text, one more slash and the part", { ...words(7), url: "https:///someone:made-up-word@example.com/one-more-slash-part" }, "https:///example.com/one-more-slash-part", "example.com"],
      ["a text, a host written as an IPv6 address, with the part", { ...words(8), url: "https://someone:made-up-word@[2001:db8::1]:8443/x" }, "https://[2001:db8::1]:8443/x", "[2001:db8::1]"],
      ["a picture, the part and a host", { kind: "image", asset_id: await picture(env, ann.token, 3), url: "https://someone:made-up-word@example.com/picture" }, "https://example.com/picture", "example.com"],
      ["a file, a usual address", { kind: "file", asset_id: await file(env, ann.token, 3), url: "http://example.com/file" }, "http://example.com/file", "example.com"],
    ]);
    expect({ rows: read, asked }).toEqual({ rows: want, asked: [] });
    // A link: its site, and the one address its page is asked for at.
    const link = await save(env, ann.token, { kind: "link", url: "https://someone:made-up-word@www.example.com/a-link?a=b#c" });
    const row = await stored(env, link.json?.item_id);
    expect({ status: link.status, stored: row.url, site: row.site, asked }).toEqual({ status: 201, stored: "https://www.example.com/a-link?a=b#c", site: "example.com", asked: ["https://www.example.com/a-link?a=b#c"] });
  });
});
