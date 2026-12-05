// Two server processes that start at the same instant on one database file (core#74): two replicas of one version
// started together. What a start does to the database is opening it (src/node/d1.ts) and applying the migrations
// (src/node/migrate.ts); the processes here do exactly those two things, and nothing else, at a moment both were
// given beforehand, so that they meet every time instead of 4 times in 120.
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NodeD1Database } from "../src/node/d1";
import { applyMigrations, readMigrations } from "../src/node/migrate";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations");
const REAL = readMigrations(MIGRATIONS);
/** How many times each case is started. Without the change the first case fails in every round or nearly. */
const ROUNDS = 12;

let dist: string;
beforeAll(async () => {
  dist = mkdtempSync(join(import.meta.dirname, "..", "node_modules", ".ke-test-together-"));
  await build({
    stdin: {
      resolveDir: join(import.meta.dirname, "..", "src", "node"),
      loader: "ts",
      contents: `
        import { NodeD1Database } from "./d1";
        import { applyMigrations, readMigrations } from "./migrate";
        const [file, dir, at] = [process.argv[2]!, process.argv[3]!, Number(process.argv[4])];
        const migrations = readMigrations(dir);
        while (Date.now() < at) {}
        const db = new NodeD1Database(file);
        const applied = applyMigrations(db, migrations);
        console.log(JSON.stringify({ applied, mode: db.durability().journalMode }));
        db.close();
      `,
    },
    outfile: join(dist, "start.mjs"), bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
  });
});
afterAll(() => rmSync(dist, { recursive: true, force: true }));

let top: string;
beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "ke-together-"));
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

interface Ended {
  code: number | null;
  applied: string[];
  mode: string;
  err: string;
}

function start(file: string, dir: string, at: number): Promise<Ended> {
  const child = spawn(process.execPath, [join(dist, "start.mjs"), file, dir, String(at)], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString()));
  child.stderr!.on("data", (chunk: Buffer) => (err += chunk.toString()));
  return new Promise((done) =>
    child.on("close", (code) => {
      const said = code === 0 ? (JSON.parse(out) as { applied: string[]; mode: string }) : { applied: [], mode: "" };
      // Of what it printed, the line that says what went wrong; the rest is the stack.
      done({ code, ...said, err: code === 0 ? "" : (/^.*(?:Error: |errstr: ).*$/m.exec(err)?.[0] ?? err).trim() });
    }),
  );
}

/** Both at one moment, far enough ahead for both to be loaded and waiting for it. */
const together = (file: string, dir: string) => {
  const at = Date.now() + 400;
  return Promise.all([start(file, dir, at), start(file, dir, at)]);
};

function recorded(file: string): string[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare("SELECT name FROM d1_migrations ORDER BY id").all() as { name: string }[]).map((r) => r.name);
  } finally {
    db.close();
  }
}

/** One line for each round that did not go well: an empty list is what is expected. */
function wrong(round: number, ended: Ended[], names: string[], expected: string[], pending: string[]): string[] {
  const out: string[] = [];
  for (const e of ended) if (e.code !== 0) out.push(`round ${round}: exit ${e.code}: ${e.err}`);
  if (ended.some((e) => e.code === 0 && e.mode !== "wal")) out.push(`round ${round}: not in WAL mode`);
  if (JSON.stringify(names) !== JSON.stringify(expected)) out.push(`round ${round}: recorded ${names.join(",")}`);
  // Each pending file was applied by one of the two, and by one only.
  const by = ended.flatMap((e) => e.applied).sort();
  if (JSON.stringify(by) !== JSON.stringify([...pending].sort())) out.push(`round ${round}: applied ${by.join(",")}`);
  return out;
}

describe("two processes that start together on one database", () => {
  it("that does not exist yet: both end well, and each migration is recorded once", { timeout: 120_000 }, async () => {
    const all = REAL.map((m) => m.name);
    const failures: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const file = join(top, `empty-${round}.sqlite`);
      failures.push(...wrong(round, await together(file, MIGRATIONS), recorded(file), all, all));
    }
    expect(failures).toEqual([]);
  });

  it("that has one migration to run: both end well, and it is recorded once", { timeout: 120_000 }, async () => {
    const dir = join(top, "migrations");
    cpSync(MIGRATIONS, dir, { recursive: true });
    writeFileSync(join(dir, "0190_together.sql"), "CREATE TABLE together_a (id TEXT PRIMARY KEY);\nALTER TABLE together_a ADD COLUMN more TEXT;\n");
    const all = [...REAL.map((m) => m.name), "0190_together.sql"];
    // One database with today's files, copied for every round: what a server of the version before left behind.
    const before = join(top, "before.sqlite");
    const db = new NodeD1Database(before);
    applyMigrations(db, REAL);
    db.close();
    const failures: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const file = join(top, `pending-${round}.sqlite`);
      cpSync(before, file);
      failures.push(...wrong(round, await together(file, dir), recorded(file), all, ["0190_together.sql"]));
    }
    expect(failures).toEqual([]);
  });

  it("that is not in WAL mode yet, as the import leaves it: both end well, and it is in WAL mode", { timeout: 120_000 }, async () => {
    const all = REAL.map((m) => m.name);
    const before = join(top, "before.sqlite");
    const db = new NodeD1Database(before);
    applyMigrations(db, REAL);
    db.execute("PRAGMA journal_mode = DELETE", []);
    expect(db.durability().journalMode).toBe("delete");
    db.close();
    const failures: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const file = join(top, `rollback-${round}.sqlite`);
      cpSync(before, file);
      failures.push(...wrong(round, await together(file, MIGRATIONS), recorded(file), all, []));
    }
    expect(failures).toEqual([]);
  });
});
