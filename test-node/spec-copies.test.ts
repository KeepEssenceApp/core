// How the copies of spec files are held against a spec checkout (core#252): scripts/spec-copies-lib.mjs on made-up
// directories, and the command scripts/spec-copies.mjs against a made-up spec checkout that holds this repository's
// own copies. Nothing is fetched here: that the copies are spec main's is what the step of CI says, not these tests.
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { COPIES, type Copy, differences } from "../scripts/spec-copies-lib.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const top = mkdtempSync(join(tmpdir(), "ke-test-spec-copies-"));
afterAll(() => rmSync(top, { recursive: true, force: true }));

let made = 0;
/** A new directory with these files in it. */
function dirWith(files: Record<string, string | Buffer>): string {
  const dir = join(top, `d${++made}`);
  mkdirSync(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

// Two copies, one of them under another name here than in spec.
const PAIRS: Copy[] = [
  ["contract/api.yaml", "contract/api.yaml"],
  ["product/words.md", "design/words.md"],
];
const SPEC = { "contract/api.yaml": "openapi: 3.1.0\npaths: {}\n", "product/words.md": "# 词\n\n- 条目\n" };
const HERE = { "contract/api.yaml": SPEC["contract/api.yaml"], "design/words.md": SPEC["product/words.md"] };
const lines = (spec: Record<string, string | Buffer>, here: Record<string, string | Buffer>) => differences(dirWith(spec), dirWith(here), PAIRS).map((d) => d.line);

describe("spec copies: the comparison", () => {
  it("spec copies: copies that are the spec files byte for byte give no line", () => {
    expect(lines(SPEC, HERE)).toEqual([]);
  });

  it("spec copies: one byte changed in one copy names that copy and no other", () => {
    const found = differences(dirWith(SPEC), dirWith({ ...HERE, "design/words.md": "# 词\n\n- 条日\n" }), PAIRS);
    expect(found).toEqual([
      { file: "design/words.md", line: "differs from spec: design/words.md (spec's product/words.md; first different byte at 12, counted from 0; size here 16, in spec 16)" },
    ]);
  });

  it("spec copies: two copies that differ at once are both named, in the order of the list", () => {
    const found = lines(SPEC, { "contract/api.yaml": "openapi: 3.1.1\npaths: {}\n", "design/words.md": "# 词\n" });
    expect(found).toEqual([
      "differs from spec: contract/api.yaml (spec's contract/api.yaml; first different byte at 13, counted from 0; size here 25, in spec 25)",
      "differs from spec: design/words.md (spec's product/words.md; first different byte at 6, counted from 0; size here 6, in spec 16)",
    ]);
  });

  it.each([
    ["a line ending more at the very end here", "openapi: 3.1.0\npaths: {}\n\n", "first different byte at 25, counted from 0; size here 26, in spec 25"],
    ["the last line ending not there here", "openapi: 3.1.0\npaths: {}", "first different byte at 24, counted from 0; size here 24, in spec 25"],
    ["the last line ending written the other way here", "openapi: 3.1.0\npaths: {}\r\n", "first different byte at 24, counted from 0; size here 26, in spec 25"],
  ])("spec copies: a difference of one byte at the very end is a difference (%s)", (_what, here, where) => {
    expect(lines(SPEC, { ...HERE, "contract/api.yaml": here })).toEqual([`differs from spec: contract/api.yaml (spec's contract/api.yaml; ${where})`]);
  });

  it("spec copies: bytes are compared, not text: two ways of writing the same letter are a difference", () => {
    const composed = Buffer.from("caf\u00e9\n", "utf8");
    const decomposed = Buffer.from("cafe\u0301\n", "utf8");
    expect(lines({ ...SPEC, "product/words.md": composed }, { ...HERE, "design/words.md": decomposed })).toEqual([
      "differs from spec: design/words.md (spec's product/words.md; first different byte at 3, counted from 0; size here 7, in spec 6)",
    ]);
  });

  it("spec copies: a file that is not in spec has its line, and the copy beside it is still compared", () => {
    expect(lines({ "contract/api.yaml": SPEC["contract/api.yaml"] }, { ...HERE, "contract/api.yaml": "x" })).toEqual([
      "differs from spec: contract/api.yaml (spec's contract/api.yaml; first different byte at 0, counted from 0; size here 1, in spec 25)",
      "missing in spec: product/words.md (its copy here is design/words.md)",
    ]);
  });

  it("spec copies: a copy that is not here has its line", () => {
    expect(lines(SPEC, { "contract/api.yaml": SPEC["contract/api.yaml"] })).toEqual(["missing here: design/words.md (the copy of spec's product/words.md)"]);
  });

  it("spec copies: a file missing on both sides has both lines, and a directory in a file's place counts as missing", () => {
    expect(lines({ "contract/api.yaml": SPEC["contract/api.yaml"] }, { "contract/api.yaml": SPEC["contract/api.yaml"] })).toEqual([
      "missing in spec: product/words.md (its copy here is design/words.md)",
      "missing here: design/words.md (the copy of spec's product/words.md)",
    ]);
    expect(lines({ "contract/api.yaml": SPEC["contract/api.yaml"], "product/words.md/inside": "x" }, HERE)).toEqual(["missing in spec: product/words.md (its copy here is design/words.md)"]);
  });

  it("spec copies: an empty file is a file: it differs from one with bytes and is the same as an empty one", () => {
    expect(lines({ ...SPEC, "product/words.md": "" }, { ...HERE, "design/words.md": "" })).toEqual([]);
    expect(lines(SPEC, { ...HERE, "design/words.md": "" })).toEqual([
      "differs from spec: design/words.md (spec's product/words.md; first different byte at 0, counted from 0; size here 0, in spec 16)",
    ]);
  });
});

describe("spec copies: the list", () => {
  it("spec copies: every file of the list is in this repository, is written from the root, and stands there once", () => {
    expect(COPIES.length).toBeGreaterThan(0);
    for (const [inSpec, here] of COPIES) {
      for (const path of [inSpec, here]) {
        expect(isAbsolute(path), path).toBe(false);
        expect(normalize(path), path).toBe(path);
        expect(path.split("/").includes(".."), path).toBe(false);
      }
      expect(existsSync(join(ROOT, here)), here).toBe(true);
    }
    expect(new Set(COPIES.map(([, here]) => here)).size).toBe(COPIES.length);
    expect(new Set(COPIES.map(([inSpec]) => inSpec)).size).toBe(COPIES.length);
  });
});

describe("spec copies: the command", () => {
  /** A made-up spec checkout that holds, under spec's names, the copies as they are in this repository. */
  function specOfHere(): string {
    const dir = dirWith({});
    for (const [inSpec, here] of COPIES) {
      mkdirSync(dirname(join(dir, inSpec)), { recursive: true });
      copyFileSync(join(ROOT, here), join(dir, inSpec));
    }
    return dir;
  }
  const run = (args: string[], env: Record<string, string> = {}) => {
    const { GITHUB_ACTIONS: _dropped, ...rest } = process.env;
    return spawnSync(process.execPath, [join(ROOT, "scripts/spec-copies.mjs"), ...args], { encoding: "utf8", cwd: top, env: { ...rest, ...env } });
  };
  const [firstInSpec, firstHere] = COPIES[0]!;
  const count = `${COPIES.length} ${COPIES.length === 1 ? "copy" : "copies"} of spec files held against`;

  it("spec copies: against a checkout that holds the same bytes it ends with 0 and names no file", () => {
    const spec = specOfHere();
    const r = run([spec]);
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe(`${count} ${spec}: all the same\n`);
    expect(r.status).toBe(0);
  });

  it("spec copies: one byte more at the end of a spec file ends with 1 and prints the line that names the copy", () => {
    const spec = specOfHere();
    appendFileSync(join(spec, firstInSpec), "\n");
    const size = readFileSync(join(ROOT, firstHere)).length;
    const line = `differs from spec: ${firstHere} (spec's ${firstInSpec}; first different byte at ${size}, counted from 0; size here ${size}, in spec ${size + 1})`;
    const r = run([spec]);
    expect(r.stdout).toBe(`${line}\n${count} ${spec}: 1 not the same\n`);
    expect(r.status).toBe(1);
    // Under GitHub Actions the same line is an error on the file, so the summary of the run names it.
    const onCi = run([spec], { GITHUB_ACTIONS: "true" });
    expect(onCi.stdout).toBe(`::error file=${firstHere},title=A copy of a spec file is not spec's::${line}\n${count} ${spec}: 1 not the same\n`);
    expect(onCi.status).toBe(1);
  });

  it("spec copies: a spec file that is not there ends with 1 and says it is missing in spec", () => {
    const spec = specOfHere();
    rmSync(join(spec, firstInSpec));
    const r = run([spec]);
    expect(r.stdout).toBe(`missing in spec: ${firstInSpec} (its copy here is ${firstHere})\n${count} ${spec}: 1 not the same\n`);
    expect(r.status).toBe(1);
  });

  it.each([
    ["no directory given", [] as string[], "usage: node scripts/spec-copies.mjs <directory of a spec checkout>\n"],
    ["two given", ["a", "b"], "usage: node scripts/spec-copies.mjs <directory of a spec checkout>\n"],
    ["a directory that is not there", ["no-such-checkout"], "nothing was compared: no-such-checkout is not a directory\n"],
  ])("spec copies: with nothing to compare with it ends with 2 and prints no line about a copy (%s)", (_what, args, said) => {
    const r = run(args);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe(said);
  });

  it("spec copies: a file given in a directory's place is nothing to compare with either", () => {
    const spec = specOfHere();
    const r = run([join(spec, firstInSpec)]);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe(`nothing was compared: ${join(spec, firstInSpec)} is not a directory\n`);
  });
});
