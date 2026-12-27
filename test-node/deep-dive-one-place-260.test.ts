// core#260: the four fields of `DeepDiveEntry` are put together in one place, for `startDeepDive` and for
// `previewDeepDive`. The cases of test/preview-deep-dive-260.test.ts hold the two answers equal, so a second copy that
// has drifted is caught there. A second copy that still says the same is not something an answer can show, so this
// reads the source: the two fields the core words or works out (`opening_line`, `open_url`) are written as the keys
// of an object once in src/, in the function both handlers answer with.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(import.meta.dirname, "../src");
const HANDLERS = "handlers/reading.ts";

/** Every line of src/ (the generated contract and comments aside) where `key` is written as the key of an object or of a type. */
function written(key: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(SRC, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name);
    const file = relative(SRC, path);
    if (!entry.isFile() || !/\.ts$/.test(entry.name) || file.startsWith("generated")) continue;
    readFileSync(path, "utf8").split("\n").forEach((line, i) => {
      const code = line.trim();
      if (code.startsWith("*") || code.startsWith("//") || code.startsWith("/*")) return;
      if (new RegExp(`\\b${key}\\??\\s*:`).test(code)) found.push(`${file}:${i + 1}`);
    });
  }
  return found;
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
