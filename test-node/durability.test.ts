// How the database is written to disk: `synchronous = FULL` (2) on every connection the server writes with, also
// while two server processes have the same file open (an upgrade's overlap), so that a commit that was answered
// survives a power cut (src/node/d1.ts). And the measurement of what that costs (src/node/tools/bench-commit.ts).
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NodeD1Database } from "../src/node/d1";
import { main, measureCommits, summarize } from "../src/node/tools/bench-commit";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations");

let top: string;
beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "ke-durability-"));
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

describe("a connection to a database file", () => {
  it("is in WAL mode with synchronous = FULL", () => {
    const db = new NodeD1Database(join(top, "core.sqlite"));
    try {
      expect(db.durability()).toEqual({ journalMode: "wal", synchronous: 2 });
      expect(db.execute("PRAGMA synchronous", []).results).toEqual([{ synchronous: 2 }]);
    } finally {
      db.close();
    }
  });

  it("is so on each of two connections to one file, whichever opened it first and after either has written", () => {
    const file = join(top, "core.sqlite");
    const a = new NodeD1Database(file);
    const b = new NodeD1Database(file);
    try {
      a.script("CREATE TABLE t (x INTEGER)");
      b.execute("INSERT INTO t (x) VALUES (1)", []);
      a.execute("INSERT INTO t (x) VALUES (2)", []);
      expect(a.durability()).toEqual({ journalMode: "wal", synchronous: 2 });
      expect(b.durability()).toEqual({ journalMode: "wal", synchronous: 2 });
    } finally {
      a.close();
      b.close();
    }
  });

  it("is the connection's own setting: one that asks for NORMAL does not change another's", () => {
    const file = join(top, "core.sqlite");
    const a = new NodeD1Database(file);
    const b = new NodeD1Database(file);
    try {
      b.execute("PRAGMA synchronous = NORMAL", []);
      expect(b.durability().synchronous).toBe(1);
      expect(a.durability().synchronous).toBe(2);
      const c = new NodeD1Database(file);
      expect(c.durability().synchronous).toBe(2);
      c.close();
    } finally {
      a.close();
      b.close();
    }
  });
});

describe("opening the file while another process has it", () => {
  // The other process: one connection that commits without a pause ("writes"), or one that commits, closes and opens
  // again without a pause ("reopens": the last connection to close folds the log in under an exclusive lock, which
  // is what a server that stops does while the next one starts). It turns `synchronous` off for itself: what is
  // tested is the lock, and the more often it is taken the better.
  let dist: string;
  let other: ChildProcess | undefined;
  beforeAll(async () => {
    dist = mkdtempSync(join(import.meta.dirname, "..", "node_modules", ".ke-test-open-"));
    await build({
      stdin: {
        resolveDir: join(import.meta.dirname, "..", "src", "node"),
        loader: "ts",
        contents: `
          import { NodeD1Database } from "./d1";
          const [file, mode] = [process.argv[2]!, process.argv[3]!];
          const open = () => { const db = new NodeD1Database(file); db.execute("PRAGMA synchronous = OFF", []); return db; };
          let db = open();
          db.script("CREATE TABLE IF NOT EXISTS written (pid INTEGER)");
          console.log("ready");
          for (;;) {
            db.execute("INSERT INTO written (pid) VALUES (?)", [process.pid]);
            if (mode === "reopens") { db.close(); db = open(); }
          }
        `,
      },
      outfile: join(dist, "other.mjs"), bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
    });
  });
  afterAll(() => rmSync(dist, { recursive: true, force: true }));
  afterEach(async () => {
    if (!other) return;
    const gone = new Promise((done) => other!.on("close", done));
    other.kill("SIGKILL");
    await gone;
    other = undefined;
  });

  for (const mode of ["writes", "reopens"]) {
    it(`succeeds every time while the other ${mode} without a pause`, async () => {
      const file = join(top, "core.sqlite");
      other = spawn(process.execPath, [join(dist, "other.mjs"), file, mode], { stdio: ["ignore", "pipe", "inherit"] });
      await new Promise<void>((ready, failed) => {
        other!.stdout!.once("data", () => ready());
        other!.on("close", () => failed(new Error("the other process ended before it wrote")));
      });
      const count = (db: NodeD1Database) => db.execute<{ n: number }>("SELECT count(*) AS n FROM written", []).results[0]!.n;
      const failures: string[] = [];
      let opened = 0;
      let first = -1;
      let last = -1;
      const until = Date.now() + 1500;
      while (Date.now() < until) {
        try {
          const db = new NodeD1Database(file);
          try {
            last = count(db);
            if (first < 0) first = last;
            opened++;
          } finally {
            db.close();
          }
        } catch (e) {
          failures.push((e as Error).message);
        }
      }
      expect([...new Set(failures)]).toEqual([]);
      expect(opened).toBeGreaterThan(100);
      expect(last).toBeGreaterThan(first); // the other one was writing all the while
    });
  }
});

describe("the server", () => {
  let dist: string;
  const children: ChildProcess[] = [];
  beforeAll(async () => {
    // Bundled as `npm run build:node` bundles it. Under node_modules, so that the packages it loads are found.
    dist = mkdtempSync(join(import.meta.dirname, "..", "node_modules", ".ke-test-durability-"));
    await build({
      entryPoints: { server: join(import.meta.dirname, "..", "src", "node", "server.ts") },
      outdir: dist, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
    });
  });
  afterAll(() => rmSync(dist, { recursive: true, force: true }));
  afterEach(() => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
  });

  /** A server on the data directory; resolves when it listens, with what it printed until then. */
  function start(dataDir: string): Promise<{ out: string; base: string }> {
    const child = spawn(process.execPath, [join(dist, "server.mjs")], {
      env: {
        PATH: process.env.PATH ?? "", DATA_DIR: dataDir, PORT: "0", CRON: "0", MIGRATIONS_DIR: MIGRATIONS, ALLOW_HTTP: "1",
        APP_ORIGIN: "http://127.0.0.1", ADMIN_SECRET: "durability-test-admin-secret",
        SIGNING_KEY: "durability-test-signing-key-0123456789abcdef0123456789abcdef",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    return new Promise((found, failed) => {
      let out = "";
      const take = (chunk: Buffer) => {
        out += chunk.toString();
        const m = /listening on http:\/\/[^:]+:(\d+)/.exec(out);
        if (m) found({ out, base: `http://127.0.0.1:${m[1]}` });
      };
      child.stdout!.on("data", take);
      child.stderr!.on("data", take);
      child.on("close", () => failed(new Error(`the server exited before it listened:\n${out}`)));
    });
  }
  /** What the server read back from its own connection when it started. */
  const reported = (out: string) => /^database (.+): journal_mode (\w+), synchronous (\d+), secure_delete (\d+)$/m.exec(out)?.slice(1);
  const invite = async (base: string, email: string) =>
    (await fetch(`${base}/admin/invites`, {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer durability-test-admin-secret" }, body: JSON.stringify({ email }),
    })).status;

  it("once started, has synchronous = 2 on the connection it serves from", async () => {
    const data = join(top, "data");
    const one = await start(data);
    expect(reported(one.out)).toEqual([join(data, "core.sqlite"), "wal", "2", "1"]);
    expect(await invite(one.base, "ann@example.com")).toBe(201);
  });

  it("as two processes on one database, has synchronous = 2 in both, and both write", async () => {
    const data = join(top, "data");
    const one = await start(data);
    const two = await start(data);
    expect(reported(one.out)).toEqual([join(data, "core.sqlite"), "wal", "2", "1"]);
    expect(reported(two.out)).toEqual([join(data, "core.sqlite"), "wal", "2", "1"]);
    expect(await invite(one.base, "ann@example.com")).toBe(201);
    expect(await invite(two.base, "bob@example.com")).toBe(201);
    expect(await invite(one.base, "cat@example.com")).toBe(201);
    const db = new NodeD1Database(join(data, "core.sqlite"));
    try {
      expect(db.execute<{ n: number }>("SELECT count(*) AS n FROM invites", []).results[0]!.n).toBe(3);
    } finally {
      db.close();
    }
  });
});

describe("bench-commit", () => {
  it("summarizes by nearest rank", () => {
    const times = Array.from({ length: 100 }, (_, i) => 100 - i); // 100 … 1
    expect(summarize(times)).toEqual({ n: 100, p50: 50, p95: 95, p99: 99, max: 100, mean: 50.5 });
    expect(summarize([7])).toMatchObject({ p50: 7, p95: 7, p99: 7, max: 7 });
  });

  it("makes the commits it times on a database with today's migrations, at the level asked for", () => {
    const full = measureCommits(join(top, "full.sqlite"), MIGRATIONS, "FULL", 20);
    expect(full).toMatchObject({ synchronous: 2, journalMode: "wal" });
    expect(full.times).toHaveLength(20);
    const normal = measureCommits(join(top, "normal.sqlite"), MIGRATIONS, "NORMAL", 20);
    expect(normal.synchronous).toBe(1);
    const db = new NodeD1Database(join(top, "full.sqlite"));
    try {
      expect(db.execute("SELECT (SELECT count(*) FROM items) AS items, (SELECT count(*) FROM item_tags) AS tags, (SELECT saved FROM daily_counts) AS saved, (SELECT count(*) FROM idempotency WHERE status = 201) AS answers", []).results)
        .toEqual([{ items: 20, tags: 20, saved: 20, answers: 20 }]);
    } finally {
      db.close();
    }
  });

  it("as a command prints a line for each level and leaves nothing in the directory", () => {
    const lines: string[] = [];
    const before = process.env.MIGRATIONS_DIR;
    process.env.MIGRATIONS_DIR = MIGRATIONS;
    try {
      expect(main(["--dir", join(top, "bench"), "--n", "10"], (line) => lines.push(line))).toBe(0);
    } finally {
      if (before === undefined) delete process.env.MIGRATIONS_DIR;
      else process.env.MIGRATIONS_DIR = before;
    }
    expect(lines.map((l) => /^synchronous = \w+ \(\d\)/.exec(l)?.[0]).filter(Boolean)).toEqual(["synchronous = FULL (2)", "synchronous = NORMAL (1)"]);
    expect(lines.some((l) => l.startsWith("fsync of 4 KB alone"))).toBe(true);
    expect(existsSync(join(top, "bench"))).toBe(true);
    expect(readdirSync(join(top, "bench"))).toEqual([]);
    expect(lines.some((l) => l.startsWith("found "))).toBe(false);
  });

  it("says so when a run that was killed left its directory behind, and leaves it there", () => {
    const left = join(top, "bench", "bench-commit-KiLLed");
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, "full.sqlite"), "what the killed run had written");
    writeFileSync(join(top, "bench", "bench-commit.txt"), "not one of its directories");
    const lines: string[] = [];
    const before = process.env.MIGRATIONS_DIR;
    process.env.MIGRATIONS_DIR = MIGRATIONS;
    try {
      expect(main(["--dir", join(top, "bench"), "--n", "5", "--sync", "full"], (line) => lines.push(line))).toBe(0);
    } finally {
      if (before === undefined) delete process.env.MIGRATIONS_DIR;
      else process.env.MIGRATIONS_DIR = before;
    }
    expect(lines.filter((l) => l.startsWith("found "))).toEqual([
      `found ${left}: left by an earlier run that was killed, or by one still running. Not removed; remove it by hand`,
    ]);
    expect(readdirSync(join(top, "bench")).sort()).toEqual(["bench-commit-KiLLed", "bench-commit.txt"]);
    expect(readFileSync(join(left, "full.sqlite"), "utf8")).toBe("what the killed run had written");
  });
});
