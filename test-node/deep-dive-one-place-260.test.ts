// core#260: the four fields of `DeepDiveEntry` are put together in one place, for `startDeepDive` and for
// `previewDeepDive`. The cases of test/preview-deep-dive-260.test.ts hold the two answers equal, so a second copy that
// has drifted is caught there. A second copy that still says the same is not something an answer can show, so this
// reads the source: the two fields the core words or works out (`opening_line`, `open_url`) are written as the keys
// of an object once in src/, in the function both handlers answer with.
//
// The same goes for the judgement of an empty `entry` (`entryOrNull`, src/services/work.ts): the cases of
// test/entry-empty-260.test.ts hold what is stored and what every way out gives, and this reads the source for what
// they cannot show, a second judgement that says the same today, and a new place that reads the column past the one.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(import.meta.dirname, "../src");
const HANDLERS = "handlers/reading.ts";

/** Every line of code in src/ (the generated contract and comments aside) that `wanted` matches: the file, the line number and the line. */
function lines(wanted: RegExp): { file: string; line: number; code: string }[] {
  const found: { file: string; line: number; code: string }[] = [];
  for (const entry of readdirSync(SRC, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name);
    const file = relative(SRC, path);
    if (!entry.isFile() || !/\.ts$/.test(entry.name) || file.startsWith("generated")) continue;
    readFileSync(path, "utf8").split("\n").forEach((line, i) => {
      const code = line.trim();
      if (code.startsWith("*") || code.startsWith("//") || code.startsWith("/*")) return;
      if (wanted.test(code)) found.push({ file, line: i + 1, code });
    });
  }
  return found;
}

/** Every line of src/ (the generated contract and comments aside) where `key` is written as the key of an object or of a type. */
function written(key: string): string[] {
  return lines(new RegExp(`\\b${key}\\??\\s*:`)).map((l) => `${l.file}:${l.line}`);
}

/** The lines of a top-level function or handler of the file, from the line that starts with `opening` to its closing line, with where it starts. */
function block(source: string, opening: string): { from: number; to: number; text: string } {
  const lines = source.split("\n");
  const from = lines.findIndex((l) => l.startsWith(opening));
  expect(from, opening).toBeGreaterThanOrEqual(0);
  const length = lines.slice(from).findIndex((l) => l === "}" || l === "};");
  expect(length, opening).toBeGreaterThan(0);
  return { from: from + 1, to: from + 1 + length, text: lines.slice(from, from + length + 1).join("\n") };
}

describe("core#260: one place makes the answer of a deep dive", () => {
  const source = readFileSync(join(SRC, HANDLERS), "utf8");

  it("`opening_line` and `open_url` are each written once in src/, inside deepDiveEntry", () => {
    const made = block(source, "async function deepDiveEntry(");
    for (const key of ["opening_line", "open_url"]) {
      const at = written(key);
      expect(at.map((a) => a.replace(/:\d+$/, "")), key).toEqual([HANDLERS]);
      const line = Number(at[0]!.split(":")[1]);
      expect(line > made.from && line < made.to, `${key} at line ${line}, deepDiveEntry is lines ${made.from} to ${made.to}`).toBe(true);
    }
  });

  it("startDeepDive and previewDeepDive both answer with what deepDiveEntry returns, and only the first records", () => {
    const going = block(source, "export const startDeepDive: Handler = ").text;
    const looking = block(source, "export const previewDeepDive: Handler = ").text;
    expect(going).toContain("return ok(await deepDiveEntry(cx, item, assistant), 201);");
    expect(looking).toContain("return ok(await deepDiveEntry(cx, item, assistant));");
    // Both ask the same code who the deep dive is between, which is where both refuse.
    expect(going).toContain("await deepDiveParties(cx, cx.body.item_id, cx.body.assistant_id)");
    expect(looking).toContain("await deepDiveParties(cx, cx.query.item_id, cx.query.assistant_id)");
    // The preview has no statement of its own and does not go through the record.
    expect(going).toContain("recordDeepDive(");
    for (const word of ["recordDeepDive", "prepare(", "batch(", "UPDATE", "INSERT", "DELETE"]) expect(looking, word).not.toContain(word);
  });

  it("the check itself finds a key that is written in more than one place", () => {
    expect(written("item_id").length).toBeGreaterThan(1);
    expect(written("no_such_key_anywhere_in_the_source")).toEqual([]);
  });
});

describe("core#260: one place judges whether an entry is empty", () => {
  const SERVICE = "services/work.ts";
  const source = readFileSync(join(SRC, HANDLERS), "utf8");
  const within = (l: { line: number }, b: { from: number; to: number }) => l.line > b.from && l.line < b.to;

  it("the judgement is written once: one function, and the five zero-width characters are named in one line of src/", () => {
    expect(lines(/function entryOrNull\(/).map((l) => l.file)).toEqual([SERVICE]);
    const named = lines(/\\u200[B-D]|\\u2060|\\uFEFF|\\p\{Cf\}.*entry|entry.*\\p\{Cf\}/i);
    expect(named.map((l) => l.file)).toEqual([SERVICE]);
    // The five and nothing else: no range beyond them, no class of characters.
    expect(named[0]!.code).toBe("const ENTRY_ZERO_WIDTH = /[\\u200B-\\u200D\\u2060\\uFEFF]/g;");
  });

  it("it is asked in three places and no more: where a report is stored, where the queue gives an entry, where a deep dive is answered", () => {
    const asked = lines(/\bentryOrNull\(/).filter((l) => !l.code.startsWith("export function "));
    expect(asked.map((l) => l.file).sort()).toEqual([HANDLERS, HANDLERS, SERVICE]);
    const [stored] = asked.filter((l) => l.file === SERVICE);
    expect(stored!.code).toContain("actor.assistantId, entryOrNull(r.entry), t, user.id, r.item_id)");
    const [inQueue, inDeepDive] = asked.filter((l) => l.file === HANDLERS);
    expect(inQueue!.code).toBe("entry: entryOrNull(q.entry),");
    expect(within(inQueue!, block(source, "function queueView(")), "in queueView").toBe(true);
    expect(inDeepDive!.code).toBe("const entry = entryOrNull(queue && queue.assistant_id === assistant.id ? queue.entry : null);");
    expect(within(inDeepDive!, block(source, "async function deepDiveEntry(")), "in deepDiveEntry").toBe(true);
    // The three ways out of the queue (the list, one entry, the answer of adding) answer with what queueView returns,
    // and the two of a deep dive with what deepDiveEntry returns (above).
    const answers = lines(/\bqueueView\(/).filter((l) => !l.code.startsWith("function "));
    expect(answers.map((l) => l.file)).toEqual([HANDLERS, HANDLERS, HANDLERS]);
    for (const l of answers) expect(l.code, `${l.file}:${l.line}`).toMatch(/^return ok\(.*\bqueueView\(/);
  });

  it("nothing else reads an entry off a row or writes one: every `.entry` in src/ goes through the judgement, and the statements that can touch the column are the four known ones", () => {
    // The `entry` of a save (`SaveRequest.entry`, which entry point was used) is another field with the same name, in
    // src/handlers/items.ts. Every other `.entry` is the one of the queue and is handed to the judgement where it stands.
    const read = lines(/\.entry\b/).filter((l) => l.file !== "handlers/items.ts");
    expect(read.map((l) => l.file).sort()).toEqual([HANDLERS, HANDLERS, SERVICE]);
    for (const l of read) expect(l.code, `${l.file}:${l.line}`).toContain("entryOrNull(");
    // The statements that name the column, or take every column of the table. A fifth is a new way in or out: it
    // goes through the judgement, and then it is added here.
    const touching = lines(/deep_read_queue/).filter((l) => /\bentry\b|SELECT \*|\bq\.\*/.test(l.code));
    const known: [file: string, statement: string][] = [
      // The list of the queue and one entry of it: `queueView`.
      [HANDLERS, "SELECT q.*, i.title, i.kind, i.content_unavailable FROM deep_read_queue q"],
      // The answer of a deep dive: `deepDiveEntry`.
      [HANDLERS, "SELECT entry, assistant_id FROM deep_read_queue WHERE user_id = ? AND item_id = ?"],
      // What an assistant is given of an item (`getContext`): it takes the whole row.
      [SERVICE, "SELECT * FROM deep_read_queue WHERE user_id = ? AND item_id = ?"],
      // Where a report is stored.
      [SERVICE, "UPDATE deep_read_queue SET status = 'ready', report = ?, assistant_id = ?, entry = ?,"],
    ];
    expect(touching.map((l) => `${l.file}:${l.line}`), "the statements that can touch the column").toHaveLength(known.length);
    for (const [file, statement] of known) expect(touching.filter((l) => l.file === file && l.code.includes(statement)), statement).toHaveLength(1);
    // The context takes the whole row into `queue`. Of it, it uses the report and who wrote it, and not the entry:
    // an assistant is not given one.
    const context = block(readFileSync(join(SRC, SERVICE), "utf8"), "export async function getContext(").text;
    expect(context).toContain('"SELECT * FROM deep_read_queue WHERE user_id = ? AND item_id = ?"');
    expect([...new Set([...context.matchAll(/\bqueue\??\.(\w+)/g)].map((m) => m[1]))].sort()).toEqual(["assistant_id", "report"]);
  });

  it("the check itself finds a line that reads an entry past the judgement", () => {
    expect(lines(/\.entry\b/).filter((l) => l.file === "handlers/items.ts" && !l.code.includes("entryOrNull(")).length).toBeGreaterThan(0);
    expect(lines(/no_such_text_anywhere_in_the_source/)).toEqual([]);
  });
});
