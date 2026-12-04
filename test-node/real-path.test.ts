// Where a path really is, also when it is not there yet (src/node/real-path.ts).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { realPathOf } from "../src/node/real-path";

// The real path of the temporary directory, so that the only links below are the ones made here.
const base = realpathSync(mkdtempSync(join(tmpdir(), "ke-test-real-path-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("the real path of a path", () => {
  mkdirSync(join(base, "dir", "sub"), { recursive: true });
  writeFileSync(join(base, "dir", "file"), "");
  symlinkSync(join(base, "dir"), join(base, "link"));
  symlinkSync("dir/later", join(base, "nowhere")); // relative, and nothing is there
  symlinkSync(join(base, "b"), join(base, "a"));
  symlinkSync(join(base, "a"), join(base, "b"));

  it("is the path itself where no link is in it, there or not", () => {
    for (const path of [base, join(base, "dir", "sub"), join(base, "dir", "nope"), join(base, "nope", "a", "b"), join(base, "dir", "file", "x"), "/"]) {
      expect(realPathOf(path)).toBe(path);
    }
    expect(realPathOf("some/relative/../path")).toBe(resolve("some/path"));
    expect(realPathOf(join(base, "dir", "sub", "..", "nope"))).toBe(join(base, "dir", "nope"));
  });

  it("follows a link, with what is behind it there or not, and a link that leads to nothing", () => {
    expect(realPathOf(join(base, "link"))).toBe(join(base, "dir"));
    expect(realPathOf(join(base, "link", "sub"))).toBe(join(base, "dir", "sub"));
    expect(realPathOf(join(base, "link", "nope", "deeper"))).toBe(join(base, "dir", "nope", "deeper"));
    expect(realPathOf(join(base, "nowhere"))).toBe(join(base, "dir", "later"));
    expect(realPathOf(join(base, "nowhere", "x"))).toBe(join(base, "dir", "later", "x"));
  });

  it("takes a relative link that leads to nothing from the directory the link is really in, not the one it was reached by", () => {
    // l -> data/a/b, and in there m -> ../later with nothing behind it: the system says data/a/later, not later.
    mkdirSync(join(base, "data", "a", "b"), { recursive: true });
    symlinkSync("data/a/b", join(base, "l"));
    symlinkSync("../later", join(base, "data", "a", "b", "m"));
    expect(realPathOf(join(base, "l", "m"))).toBe(join(base, "data", "a", "later"));
    expect(realPathOf(join(base, "l", "m", "x"))).toBe(join(base, "data", "a", "later", "x"));
    expect(realPathOf(join(base, "data", "a", "b", "m"))).toBe(join(base, "data", "a", "later"));
  });

  it("gives links in a circle back without failing", () => {
    expect([join(base, "a", "x"), join(base, "b", "x")]).toContain(realPathOf(join(base, "a", "x")));
  });
});
