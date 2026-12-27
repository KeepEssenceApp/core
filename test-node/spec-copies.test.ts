// How the copies of spec files are held against a spec checkout (core#252): scripts/spec-copies-lib.mjs on made-up
// directories, the command scripts/spec-copies.mjs in its two ways of ending (strict, and --notice) against a made-up
// spec checkout that holds this repository's own copies, and what the two workflows do with it. Nothing is fetched
// here: that the copies are spec main's is what the nightly run says, not these tests.
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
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
  /** The command as a process of its own, outside GitHub Actions unless `ci` says otherwise (CI itself sets the variable). */
  const run = (args: string[], ci = false) => {
    const { GITHUB_ACTIONS: _dropped, ...rest } = process.env;
    return spawnSync(process.execPath, [join(ROOT, "scripts/spec-copies.mjs"), ...args], { encoding: "utf8", cwd: top, env: { ...rest, ...(ci ? { GITHUB_ACTIONS: "true" } : {}) } });
  };
  const [firstInSpec, firstHere] = COPIES[0]!;
  const count = `${COPIES.length} ${COPIES.length === 1 ? "copy" : "copies"} of spec files held against`;
  const USAGE = "usage: node scripts/spec-copies.mjs [--notice] <directory of a spec checkout>";
  const size = readFileSync(join(ROOT, firstHere)).length;
  /** A spec checkout whose first file has one byte more at its end, and the line that says so. */
  function oneByteMore() {
    const spec = specOfHere();
    appendFileSync(join(spec, firstInSpec), "\n");
    return { spec, line: `differs from spec: ${firstHere} (spec's ${firstInSpec}; first different byte at ${size}, counted from 0; size here ${size}, in spec ${size + 1})` };
  }

  describe("strict", () => {
    it("spec copies: against a checkout that holds the same bytes it ends with 0 and names no file", () => {
      const spec = specOfHere();
      const r = run([spec]);
      expect(r.stderr).toBe("");
      expect(r.stdout).toBe(`${count} ${spec}: all the same\n`);
      expect(r.status).toBe(0);
    });

    it("spec copies: one byte more at the end of a spec file ends with 1 and prints the line that names the copy", () => {
      const { spec, line } = oneByteMore();
      const r = run([spec]);
      expect(r.stdout).toBe(`${line}\n${count} ${spec}: 1 not the same\n`);
      expect(r.status).toBe(1);
      // Under GitHub Actions the same line is an error on the file, so the summary of the run names it.
      const onCi = run([spec], true);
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
      ["no directory given", [] as string[], USAGE],
      ["two given", ["a", "b"], USAGE],
      ["a word it does not know", ["--quiet", "a"], USAGE],
      ["a word it does not know and no directory", ["--quiet"], USAGE],
      ["a directory that is not there", ["no-such-checkout"], "nothing was compared: no-such-checkout is not a directory"],
    ])("spec copies: with nothing to compare with it ends with 2 and prints no line about a copy (%s)", (_what, args, said) => {
      const r = run(args);
      expect(r.status).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe(`${said}\n`);
      // Under GitHub Actions it is an error of the run, with a title that is not the one of a copy that differs.
      const onCi = run(args, true);
      expect(onCi.status).toBe(2);
      expect(onCi.stdout).toBe(`::error title=The copies of spec files were not compared::${said}\n`);
    });

    it("spec copies: a file given in a directory's place is nothing to compare with either", () => {
      const spec = specOfHere();
      const r = run([join(spec, firstInSpec)]);
      expect(r.status).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe(`nothing was compared: ${join(spec, firstInSpec)} is not a directory\n`);
    });
  });

  // cto on core#252: on a push and on a pull request a copy that is behind spec main is said and stops nothing.
  describe("--notice", () => {
    it("spec copies: with --notice a checkout that holds the same bytes ends with 0, as it does without", () => {
      const spec = specOfHere();
      const r = run(["--notice", spec]);
      expect(r.stderr).toBe("");
      expect(r.stdout).toBe(`${count} ${spec}: all the same\n`);
      expect(r.status).toBe(0);
    });

    it("spec copies: with --notice a copy that differs is named in the same line, and it ends with 0", () => {
      const { spec, line } = oneByteMore();
      const said = `${count} ${spec}: 1 not the same (a notice: this does not fail the run)\n`;
      const r = run(["--notice", spec]);
      expect(r.stdout).toBe(`${line}\n${said}`);
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      // Under GitHub Actions the line is a warning on the file, not an error.
      const onCi = run(["--notice", spec], true);
      expect(onCi.stdout).toBe(`::warning file=${firstHere},title=A copy of a spec file is not spec's::${line}\n${said}`);
      expect(onCi.status).toBe(0);
      // Where the word stands does not matter.
      expect(run([spec, "--notice"]).stdout).toBe(`${line}\n${said}`);
      expect(run([spec, "--notice"]).status).toBe(0);
    });

    it("spec copies: with --notice a spec file that is not there is said, and it ends with 0", () => {
      const spec = specOfHere();
      rmSync(join(spec, firstInSpec));
      const r = run(["--notice", spec]);
      expect(r.stdout).toBe(`missing in spec: ${firstInSpec} (its copy here is ${firstHere})\n${count} ${spec}: 1 not the same (a notice: this does not fail the run)\n`);
      expect(r.status).toBe(0);
    });

    it.each([
      ["no directory given", ["--notice"], USAGE],
      ["two given", ["--notice", "a", "b"], USAGE],
      ["a word it does not know", ["--notice", "--quiet", "a"], USAGE],
      ["a directory that is not there: spec was not fetched", ["--notice", "no-such-checkout"], "nothing was compared: no-such-checkout is not a directory"],
    ])("spec copies: with --notice and nothing to compare with it says so and still ends with 0 (%s)", (_what, args, said) => {
      const r = run(args);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(`${said}\n`);
      expect(r.stderr).toBe("");
      const onCi = run(args, true);
      expect(onCi.status).toBe(0);
      expect(onCi.stdout).toBe(`::warning title=The copies of spec files were not compared::${said}\n`);
    });
  });
});

// What cto ruled on core#252, held where it is written: only the nightly run is red. On a push and on a pull request
// the comparison is a notice that can fail nothing, and nothing that publishes a version waits for the nightly run.
// The image of deploy/Dockerfile has no .github/ (.dockerignore): there these are skipped.
describe.skipIf(!existsSync(join(ROOT, ".github/workflows")))("spec copies: the workflows", () => {
  const workflow = (name: string) => parse(readFileSync(join(ROOT, ".github/workflows", name), "utf8"));
  const text = (name: string) => readFileSync(join(ROOT, ".github/workflows", name), "utf8");
  type Step = { name?: string; id?: string; uses?: string; run?: string; with?: Record<string, unknown>; "continue-on-error"?: boolean; if?: string };
  const fetchesSpec = (s: Step) => s.with?.repository === "KeepEssenceApp/spec";
  const compares = (s: Step) => (s.run ?? "").includes("scripts/spec-copies.mjs");
  const REQUIRED = ["check", "runner", "transcriber"];

  it("spec copies: in ci the comparison is the last two steps of `check`, with --notice, and neither step can fail the job", () => {
    const ci = workflow("ci.yml");
    expect(Object.keys(ci.on)).toEqual(["push", "pull_request"]);
    expect(Object.keys(ci.jobs)).toEqual(REQUIRED);
    const steps: Step[] = ci.jobs.check.steps;
    const ours = steps.filter((s) => fetchesSpec(s) || compares(s));
    expect(ours).toEqual(steps.slice(-2));
    expect(ours.map((s) => [fetchesSpec(s), compares(s)])).toEqual([[true, false], [false, true]]);
    for (const s of ours) {
      expect(s["continue-on-error"], s.name).toBe(true);
      expect(s.if, s.name).toBeUndefined();
    }
    const calls = ours[1]!.run!.split("\n").filter((l) => l.includes("scripts/spec-copies.mjs"));
    expect(calls).toEqual(["node scripts/spec-copies.mjs --notice .spec-main"]);
    // No other job of ci reads spec or runs the comparison.
    for (const job of ["runner", "transcriber"]) expect((ci.jobs[job].steps as Step[]).filter((s) => fetchesSpec(s) || compares(s))).toEqual([]);
  });

  it("spec copies: the nightly run is strict, runs at night and by hand only, and is no required check", () => {
    const nightly = workflow("spec-copies.yml");
    expect(nightly.name).toBe("spec-copies");
    expect(Object.keys(nightly.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(nightly.on.schedule).toHaveLength(1);
    const [minute, hour, ...others] = String(nightly.on.schedule[0].cron).split(" ");
    expect(others).toEqual(["*", "*", "*"]);
    expect(Number(hour)).toBeGreaterThanOrEqual(0);
    expect(Number(minute)).toBeGreaterThan(0);
    expect(nightly.permissions).toEqual({ contents: "read" });
    const jobs = Object.keys(nightly.jobs);
    expect(jobs).toHaveLength(1);
    expect(REQUIRED).not.toContain(jobs[0]);
    const steps: Step[] = nightly.jobs[jobs[0]!].steps;
    const comparing = steps.filter(compares);
    expect(comparing).toEqual(steps.slice(-1));
    // Strict: no --notice, and the step that compares is not let through when it fails.
    expect(comparing[0]!.run!.split("\n").filter((l) => l.includes("scripts/spec-copies.mjs"))).toEqual(["node scripts/spec-copies.mjs .spec-main"]);
    expect(comparing[0]!["continue-on-error"]).toBeUndefined();
    expect(comparing[0]!.if).toBeUndefined();
  });

  it.each(["ci.yml", "spec-copies.yml"])("spec copies: %s fetches spec main with the checkout the workflows use, keeps no credentials for it and names no secret", (name) => {
    const jobs = Object.values<{ steps: Step[] }>(workflow(name).jobs);
    const fetching = jobs.flatMap((j) => j.steps).filter(fetchesSpec);
    expect(fetching).toHaveLength(1);
    expect(fetching[0]!.uses).toBe("actions/checkout@v4");
    expect(fetching[0]!.with).toEqual({ repository: "KeepEssenceApp/spec", ref: "main", path: ".spec-main", "persist-credentials": false });
    if (name === "spec-copies.yml") expect(text(name)).not.toMatch(/secrets\./);
  });

  it("spec copies: publishing a version listens to ci only, so the nightly run stops none", () => {
    const release = workflow("release.yml");
    expect(release.on).toEqual({ workflow_run: { workflows: ["ci"], types: ["completed"], branches: ["main"] } });
    expect(text("release.yml")).not.toMatch(/spec-copies/);
  });
});
