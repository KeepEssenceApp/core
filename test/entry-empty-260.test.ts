// core#260: an `entry` with nothing in it is no entry, wherever the core keeps one or gives one out. There is one
// judgement of "nothing in it" (`entryOrNull`, src/services/work.ts): nothing left once the five zero-width characters
// U+200B, U+200C, U+200D, U+2060 and U+FEFF are taken out and the blanks at the two ends are taken off. It is asked
// where a deep-read report is stored, where the queue gives its entries (the list, one entry, the answer of adding) and
// where a deep dive is answered (`startDeepDive`, `previewDeepDive`). It judges only whether there is anything: an
// entry that is not empty is kept and given exactly as it came. Synthetic accounts and text only.
import { describe, expect, it } from "vitest";
import { entryOrNull } from "../src/services/work";
import { call, claim, connectAssistant, db, makeEnv, makeKey, saveText, signIn, submit, tool, type Connected, type Session } from "./helpers";

const ADDRESS = "https://assistant.example/chat/42";
const WORDS = "Say hello to Helper in its own app.";

/** The five zero-width characters that count as nothing (cto on the PR of core#260), each by itself. No others. */
const FIVE: [name: string, ch: string][] = [
  ["U+200B", "\u200B"],
  ["U+200C", "\u200C"],
  ["U+200D", "\u200D"],
  ["U+2060", "\u2060"],
  ["U+FEFF", "\uFEFF"],
];

interface World {
  env: any;
  ann: Session;
  helper: Connected;
}

/** Ann and Helper, her deep-read assistant and the one she deep dives with when she names none. */
async function world(): Promise<World> {
  const env = makeEnv();
  const ann = await signIn(env);
  const helper = await connectAssistant(env, ann, { name: "Helper", kind: "scheduled", steps: ["deep_read", "deep_dive"] });
  expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { deep_read: helper.assistantId, deep_dive: helper.assistantId } } })).status).toBe(200);
  return { env, ann, helper };
}

/**
 * One new item for each `entry` given, put in the queue, with Helper's deep-read report handed in with that entry
 * (`undefined`: a report that comes without one). The ids, in the order given.
 */
async function handIn(w: World, handed: (string | undefined)[]): Promise<string[]> {
  const ids: string[] = [];
  for (const [i] of handed.entries()) ids.push(await saveText(w.env, w.ann.token, `Made-up words, number ${i + 1}.`, `Item ${i + 1}`));
  // One claim takes ten items at most (`claim_max_items`): the reports are handed in eight at a time.
  for (let from = 0; from < ids.length; from += 8) {
    const some = ids.slice(from, from + 8);
    for (const id of some) expect((await call(w.env, "PUT", `/v1/deep-read-queue/${id}`, { token: w.ann.token })).status).toBe(200);
    const c = await claim(w.env, w.helper.access, "deep_read", some.length);
    expect(c.work.map((x: any) => x.ref).sort()).toEqual([...some].sort());
    const results = some.map((id, k) => ({
      kind: "deep_read",
      item_id: id,
      read: "It says water matters.",
      found: "Two other made-up sources agree.",
      questions: ["Which water?"],
      ...(handed[from + k] === undefined ? {} : { entry: handed[from + k] }),
    }));
    expect((await submit(w.env, w.helper.access, c.claim_id, results)).json.outcomes).toEqual(some.map((id) => ({ ref: id, accepted: true })));
  }
  return ids;
}

/** What the column holds, read from the table. */
const stored = async (w: World, id: string) => (await db(w.env, "SELECT entry FROM deep_read_queue WHERE item_id = ?", id))[0].entry;

/**
 * What every way out gives a device for one item: the entry in the list of the queue, the entry read by itself, the
 * answer of adding the item again, a preview of a deep dive and going. Going is asked last: it is the one that records.
 */
async function given(w: World, id: string) {
  const token = w.ann.token;
  const list = await call(w.env, "GET", "/v1/deep-read-queue", { token });
  const one = await call(w.env, "GET", `/v1/deep-read-queue/${id}`, { token });
  const put = await call(w.env, "PUT", `/v1/deep-read-queue/${id}`, { token });
  const looked = await call(w.env, "GET", `/v1/deep-dive-requests/preview?item_id=${id}`, { token });
  const going = await call(w.env, "POST", "/v1/deep-dive-requests", { token, body: { item_id: id } });
  expect([list.status, one.status, put.status, looked.status, going.status]).toEqual([200, 200, 200, 200, 201]);
  const row = list.json.entries.find((e: any) => e.item_id === id);
  // The field is there and says null: it is not left out.
  for (const body of [row, one.json, put.json, looked.json, going.json]) expect(Object.keys(body)).toContain("entry");
  return {
    list: row.entry,
    single: one.json.entry,
    adding: put.json.entry,
    preview: { entry: looked.json.entry, open_url: looked.json.open_url },
    going: { entry: going.json.entry, open_url: going.json.open_url },
  };
}

/** The same entry on every way out, and the `open_url` that goes with it on the two that have one. */
const everywhere = (entry: string | null, open_url: string | null) => ({ list: entry, single: entry, adding: entry, preview: { entry, open_url }, going: { entry, open_url } });

describe("core#260: an entry with nothing in it is no entry, where it is stored and wherever it is given out", () => {
  it("core#260 empty entry, handed in: an empty string, blanks, each of the five zero-width characters and any mix of them are stored as none, and every way out says null", async () => {
    const w = await world();
    const cases: [what: string, handed: string | undefined][] = [
      ["an empty string", ""],
      ["one blank", " "],
      ["blanks, a tab and line breaks", " \t\r\n "],
      ...FIVE.map(([name, ch]): [string, string] => [`${name} by itself`, ch]),
      ["the five zero-width characters one after another", FIVE.map(([, ch]) => ch).join("")],
      ["blanks and zero-width characters, mixed", " \u200B\t\u200C \u200D\n\u2060 \uFEFF "],
      ["a blank between two zero-width characters", "\u200B \u200B"],
      ["a zero-width character between two blanks", " \u2060 "],
      ["a report that came without an entry", undefined],
    ];
    const ids = await handIn(w, cases.map(([, handed]) => handed));
    for (const [i, [what]] of cases.entries()) {
      expect(await stored(w, ids[i]!), `${what}: stored`).toBeNull();
      expect(await given(w, ids[i]!), what).toEqual(everywhere(null, null));
      expect(await stored(w, ids[i]!), `${what}: stored, after it was read and gone to`).toBeNull();
    }
    // Nothing of the rest of a report depends on it: the report is there and says who read.
    const entry = (await call(w.env, "GET", `/v1/deep-read-queue/${ids[0]}`, { token: w.ann.token })).json;
    expect(entry).toMatchObject({ deep_read: "ready", report: { read: "It says water matters.", assistant: { id: w.helper.assistantId, name: "Helper" } }, entry: null });
  });

  it("core#260 empty entry, already in the table: a row that holds an empty string from before the rule reads as null on every way out, for a device and for a key, and the row is left as it is", async () => {
    const w = await world();
    const kept: [what: string, held: string][] = [
      ["an empty string", ""],
      ["blanks", "  \t "],
      ...FIVE.map(([name, ch]): [string, string] => [`${name} by itself`, ch]),
      ["blanks and zero-width characters, mixed", " \u200B \uFEFF\t\u2060"],
    ];
    // Each report is handed in with an address, then the column is written straight into the table, past the place
    // that stores a report: that is how a row from before the rule looks.
    const ids = await handIn(w, kept.map(() => ADDRESS));
    for (const [i, [, held]] of kept.entries()) await db(w.env, "UPDATE deep_read_queue SET entry = ? WHERE item_id = ?", held, ids[i]!);
    const analyzer = await makeKey(w.env, w.ann, "analyzer");
    for (const [i, [what, held]] of kept.entries()) {
      const id = ids[i]!;
      expect(await stored(w, id), `${what}: in the table`).toBe(held);
      expect(await given(w, id), what).toEqual(everywhere(null, null));
      // A key that may read the queue is given the same, as a plain request and as each of its tools that answers with an entry.
      const plain = await call(w.env, "GET", `/v1/deep-read-queue/${id}`, { token: analyzer.key });
      expect(plain.status, what).toBe(200);
      const listed = await tool(w.env, analyzer.key, "list_queue");
      const single = await tool(w.env, analyzer.key, "get_queue_entry", { item_id: id });
      const added = await tool(w.env, analyzer.key, "add_to_queue", { item_id: id });
      expect([listed.isError, single.isError, added.isError], what).toEqual([false, false, false]);
      expect(
        { plain: plain.json.entry, list: listed.data.entries.find((e: any) => e.item_id === id).entry, single: single.data.entry, adding: added.data.entry },
        `${what}: for a key`,
      ).toEqual({ plain: null, list: null, single: null, adding: null });
      // Reading does not rewrite it: the row holds what it held.
      expect(await stored(w, id), `${what}: in the table, after every read and after going`).toBe(held);
    }
  });

  it("core#260 entry that is not empty: it is stored and given exactly as it came, with its blanks and with any zero-width character in it, and `open_url` is worked out as it always was", async () => {
    const w = await world();
    const INSIDE = "https://assistant.example/\u200Dchat/42";
    const cases: [what: string, handed: string, open_url: string | null][] = [
      ["an address", ADDRESS, ADDRESS],
      ["an address with blanks around it", `  ${ADDRESS}\n`, ADDRESS],
      ["words", WORDS, null],
      ...FIVE.map(([name, ch]): [string, string, null] => [`words with ${name} between them`, `Say${ch}hello`, null]),
      ...FIVE.map(([name, ch]): [string, string, null] => [`words with ${name} before and after`, `${ch}Say hello${ch}`, null]),
      ["one letter among blanks and zero-width characters", " \u200B a \u2060 ", null],
      // The rule for `open_url` is the one from before and no zero-width character is taken out for it: it takes the
      // blanks off the two ends (`trim()`, which takes U+FEFF with them and none of the other four) and asks whether
      // what is left is one http(s) address without a blank in it.
      ["an address with U+200B in front", `\u200B${ADDRESS}`, null],
      ["an address with U+FEFF in front", `\uFEFF${ADDRESS}`, ADDRESS],
      ["an address with U+200D inside", INSIDE, INSIDE],
      ["an address with U+200B behind", `${ADDRESS}\u200B`, `${ADDRESS}\u200B`],
    ];
    const ids = await handIn(w, cases.map(([, handed]) => handed));
    for (const [i, [what, handed, open_url]] of cases.entries()) {
      expect(await stored(w, ids[i]!), `${what}: stored`).toBe(handed);
      expect(await given(w, ids[i]!), what).toEqual(everywhere(handed, open_url));
      expect(await stored(w, ids[i]!), `${what}: stored, after it was read and gone to`).toBe(handed);
    }
  });

  it("core#260 the rule itself: null for nothing and for each of the five by itself, doubled or among blanks; anything else comes back as the very same text", () => {
    expect(entryOrNull(null)).toBeNull();
    expect(entryOrNull(undefined)).toBeNull();
    expect(entryOrNull("")).toBeNull();
    const blanks = [" ", "\t", "\n", "\r\n", "  \t\n  "];
    for (const b of blanks) expect(entryOrNull(b), JSON.stringify(b)).toBeNull();
    for (const [name, ch] of FIVE) {
      expect(ch, name).toHaveLength(1);
      for (const empty of [ch, ch + ch, ` ${ch}`, `${ch} `, ` ${ch} `, `${ch} ${ch}`, `\t${ch}\n${ch}\r\n`]) expect(entryOrNull(empty), `${name}: ${JSON.stringify(empty)}`).toBeNull();
      // With each of the other four, in both orders.
      for (const [, other] of FIVE) expect(entryOrNull(`${ch} ${other}`), name).toBeNull();
      // One letter is enough for it to be something, and then nothing is taken off it.
      for (const some of [`a${ch}`, `${ch}a`, `${ch}a${ch}`, ` ${ch} a ${ch} `, `a${ch}b`, `${ch}${ADDRESS}`, `${ADDRESS}${ch}`]) expect(entryOrNull(some), `${name}: ${JSON.stringify(some)}`).toBe(some);
    }
    for (const some of [ADDRESS, ` ${ADDRESS} `, WORDS, "a", "0", "null", " . ", "\u200B\u200C\u200D\u2060\uFEFF-"]) expect(entryOrNull(some), JSON.stringify(some)).toBe(some);
  });

  it("core#260 a reading, not a ruling: of the other characters that cannot be seen, the ones `trim()` takes off count as empty today and the rest do not; nothing was added to the five", async () => {
    const at = (code: number) => String.fromCodePoint(code);
    const name = (code: number) => `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
    // What `trim()` takes off in this runtime, beside the plain blank, the tab and the line breaks: these were empty
    // for a deep dive before the five were added, and are empty everywhere now.
    const TRIMMED = [0x000b, 0x000c, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000];
    // Cannot be seen either, and are not blanks to `trim()` and not among the five: an entry of one of them is an entry.
    const NOT_EMPTY = [
      0x0000, 0x001c, 0x001d, 0x001e, 0x001f, 0x007f, 0x0085, 0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180e, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d,
      0x202e, 0x2061, 0x2062, 0x2063, 0x2064, 0x2066, 0x2067, 0x2068, 0x2069, 0x206a, 0x206f, 0x2800, 0x3164, 0xfe00, 0xfe0f, 0xffa0, 0xfff9, 0xfffc, 0xe0001, 0xe0020, 0xe007f, 0x1d173,
    ];
    for (const code of TRIMMED) expect(entryOrNull(at(code)), name(code)).toBeNull();
    for (const code of NOT_EMPTY) expect(entryOrNull(at(code)), name(code)).toBe(at(code));
    // Of the five, `trim()` takes off U+FEFF by itself; the other four are what the rule adds to it.
    expect(FIVE.filter(([, ch]) => ch.trim() === "").map(([n]) => n)).toEqual(["U+FEFF"]);
    // The three that were asked about, through the core from the hand-in to every way out.
    const w = await world();
    const asked: [what: string, handed: string, kept: string | null][] = [
      ["U+00A0, the blank that does not break", "\u00A0", null],
      ["U+3000, the wide blank", "\u3000", null],
      ["U+180E, the Mongolian vowel separator", "\u180E", "\u180E"],
    ];
    const ids = await handIn(w, asked.map(([, handed]) => handed));
    for (const [i, [what, , kept]] of asked.entries()) {
      expect(await stored(w, ids[i]!), `${what}: stored`).toBe(kept);
      expect(await given(w, ids[i]!), what).toEqual(everywhere(kept, null));
    }
  });
});
