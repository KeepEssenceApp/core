// The claim that lets two server processes share one database during an upgrade without the scheduled work running
// twice (src/node/cron-claim.ts): two connections to one file, and two real processes whose timers fire together.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CLAIM_KEYS, claim, hourOf, minuteOf, tickWork } from "../src/node/cron-claim";
import { NodeD1Database } from "../src/node/d1";
import { applyMigrations, readMigrations } from "../src/node/migrate";

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 4, 11, 0, 0, 50); // the start of an hour, 50 ms in: when the timer fires

let dir: string;
let file: string;
// What is tested here is who gets the claim, not that a commit reaches the disk: these connections (and the two
// processes below) turn `synchronous` off for themselves, so that the thousands of commits take the same time on a
// disk as in memory. The server's own setting is tested in durability.test.ts.
const UNSYNCED = "PRAGMA synchronous = OFF";
const open = () => {
  const db = new NodeD1Database(file);
  db.execute(UNSYNCED, []);
  return db;
};
const d1 = (db: NodeD1Database) => db as unknown as D1Database;
const state = (db: NodeD1Database) =>
  db.execute<{ key: string; value: string }>("SELECT key, value FROM core_state ORDER BY key", []).results;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ke-cron-claim-"));
  file = join(dir, "core.sqlite");
  const db = open();
  applyMigrations(db, readMigrations("migrations"));
  db.close();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("claim", () => {
  it("names a minute and an hour so that later ones sort after earlier ones", () => {
    expect(minuteOf(T0)).toBe("2026-12-04T11:00Z");
    expect(hourOf(T0)).toBe("2026-12-04T11Z");
    expect(minuteOf(T0 + 59_949)).toBe("2026-12-04T11:00Z");
    expect(minuteOf(T0 + MINUTE)).toBe("2026-12-04T11:01Z");
    expect(minuteOf(Date.UTC(2026, 11, 31, 23, 59)) < minuteOf(Date.UTC(2027, 0, 1, 0, 0))).toBe(true);
    expect(hourOf(Date.UTC(2026, 11, 4, 9)) < hourOf(Date.UTC(2026, 11, 4, 10))).toBe(true);
  });

  it("is given once for a minute, to whoever asks first; a minute that has passed is not given at all", async () => {
    const a = open();
    const b = open();
    try {
      expect(await claim(d1(a), CLAIM_KEYS.minute, minuteOf(T0), T0)).toBe(true);
      expect(await claim(d1(b), CLAIM_KEYS.minute, minuteOf(T0), T0)).toBe(false);
      expect(await claim(d1(a), CLAIM_KEYS.minute, minuteOf(T0), T0)).toBe(false);
      expect(await claim(d1(b), CLAIM_KEYS.minute, minuteOf(T0 + MINUTE), T0 + MINUTE)).toBe(true);
      // A timer that fired late, after the other process claimed the next minute.
      expect(await claim(d1(a), CLAIM_KEYS.minute, minuteOf(T0), T0 + MINUTE + 5)).toBe(false);
      expect(state(a)).toEqual([{ key: CLAIM_KEYS.minute, value: "2026-12-04T11:01Z" }]);
    } finally {
      a.close();
      b.close();
    }
  });

  it("keeps two rows however long it runs: a week of minutes and hours adds none", async () => {
    const db = open();
    try {
      for (let i = 0; i < 7 * 24 * 60; i++) await Promise.all(tickWork(d1(db), T0 + i * MINUTE, { minute: async () => {}, hourly: async () => {} }));
      expect(state(db)).toEqual([
        { key: CLAIM_KEYS.hourly, value: "2026-12-11T10Z" },
        { key: CLAIM_KEYS.minute, value: "2026-12-11T10:59Z" },
      ]);
    } finally {
      db.close();
    }
  });
});

describe("two servers on one database", () => {
  it("run each minute's work once and each hour's work once between them", async () => {
    const a = open();
    const b = open();
    const ran: string[] = [];
    const work = (who: string, at: number) => ({
      minute: async () => void ran.push(`minute ${minuteOf(at)} ${who}`),
      hourly: async () => void ran.push(`hourly ${hourOf(at)} ${who}`),
    });
    try {
      // Three hours of ticks; both timers fire in the same minute, in either order.
      for (let i = 0; i < 180; i++) {
        const at = T0 + i * MINUTE;
        const pair = i % 2 === 0 ? [["a", a], ["b", b]] as const : [["b", b], ["a", a]] as const;
        await Promise.all(pair.flatMap(([who, db]) => tickWork(d1(db), at, work(who, at))));
      }
      const slots = ran.map((line) => line.slice(0, line.lastIndexOf(" ")));
      expect(new Set(slots).size).toBe(slots.length); // nothing ran twice
      expect(slots.filter((s) => s.startsWith("minute")).length).toBe(180);
      expect(slots.filter((s) => s.startsWith("hourly")).sort()).toEqual(["hourly 2026-12-04T11Z", "hourly 2026-12-04T12Z", "hourly 2026-12-04T13Z"]);
      expect(state(a).length).toBe(2);
    } finally {
      a.close();
      b.close();
    }
  });

  it("the hour's work is only started in the first minute of an hour", async () => {
    const db = open();
    const ran: string[] = [];
    try {
      for (const minutes of [59, 60, 61]) {
        const at = T0 + minutes * MINUTE;
        await Promise.all(tickWork(d1(db), at, { minute: async () => void ran.push(`minute ${minutes}`), hourly: async () => void ran.push(`hourly ${minutes}`) }));
      }
      expect(ran.sort()).toEqual(["hourly 60", "minute 59", "minute 60", "minute 61"]);
    } finally {
      db.close();
    }
  });

  it("a claim that cannot be made (the database is not there to write) starts no work and says so", async () => {
    const db = open();
    db.script("DROP TABLE core_state");
    let ran = 0;
    try {
      const settled = await Promise.allSettled(tickWork(d1(db), T0, { minute: async () => void ran++, hourly: async () => void ran++ }));
      expect(settled.map((s) => s.status)).toEqual(["rejected", "rejected"]);
      expect(ran).toBe(0);
    } finally {
      db.close();
    }
  });

  describe("as two processes", () => {
    // A process that does what the server's timer does, for 240 minutes compressed into 240 steps of 5 ms: at each
    // step it claims the minute (and the hour) and, when the claim is its own, writes down that it ran.
    let dist: string;
    beforeAll(async () => {
      dist = mkdtempSync(join(import.meta.dirname, "..", "node_modules", ".ke-test-cron-"));
      await build({
        stdin: {
          resolveDir: join(import.meta.dirname, "..", "src", "node"),
          loader: "ts",
          contents: `
            import { hourOf, minuteOf, tickWork } from "./cron-claim";
            import { NodeD1Database } from "./d1";
            const [file, startAt, steps, t0] = [process.argv[2]!, Number(process.argv[3]), Number(process.argv[4]), Number(process.argv[5])];
            const db = new NodeD1Database(file);
            db.execute(${JSON.stringify(UNSYNCED)}, []);
            const note = (kind: string, slot: string) => async () => { db.execute("INSERT INTO ran (kind, slot, pid) VALUES (?, ?, ?)", [kind, slot, process.pid]); };
            let asked = 0;
            for (let i = 0; i < steps; i++) {
              const wait = startAt + i * 5 - Date.now();
              if (wait > 0) await new Promise((r) => setTimeout(r, wait));
              const at = t0 + i * 60_000;
              const started = tickWork(db as unknown as D1Database, at, { minute: note("minute", minuteOf(at)), hourly: note("hourly", hourOf(at)) });
              asked += started.length;
              await Promise.all(started);
            }
            db.close();
            console.log(JSON.stringify({ asked }));
          `,
        },
        outfile: join(dist, "ticker.mjs"), bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
      });
    });
    afterAll(() => rmSync(dist, { recursive: true, force: true }));

    it("each minute and each hour is run by exactly one of them", async () => {
      const db = open();
      db.script("CREATE TABLE ran (kind TEXT, slot TEXT, pid INTEGER)");
      const steps = 240;
      const startAt = Date.now() + 1500;
      const run = () =>
        new Promise<{ status: number | null; asked: number }>((done) => {
          const child = spawn(process.execPath, [join(dist, "ticker.mjs"), file, String(startAt), String(steps), String(T0)], { stdio: ["ignore", "pipe", "inherit"] });
          let out = "";
          child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
          child.on("close", (status) => done({ status, asked: status === 0 ? (JSON.parse(out) as { asked: number }).asked : 0 }));
        });
      try {
        const [one, two] = await Promise.all([run(), run()]);
        // Both asked for every minute and every hour.
        expect([one, two]).toEqual([{ status: 0, asked: steps + 4 }, { status: 0, asked: steps + 4 }]);
        const ran = db.execute<{ kind: string; slot: string; n: number }>("SELECT kind, slot, count(*) AS n FROM ran GROUP BY kind, slot", []).results;
        expect(ran.filter((r) => r.n !== 1)).toEqual([]);
        expect(ran.filter((r) => r.kind === "minute").length).toBe(steps);
        expect(ran.filter((r) => r.kind === "hourly").length).toBe(4);
        expect(state(db).length).toBe(2);
      } finally {
        db.close();
      }
    });
  });
});

describe("the server", () => {
  it("runs the minute's and the hour's work only through the claim", () => {
    const server = readFileSync("src/node/server.ts", "utf8");
    expect(server).toContain("tickWork(env.DB, Date.now(), { minute: () => runMinute(env), hourly: () => runHourly(env) })");
    expect(server.match(/runMinute\(env\)/g)!.length).toBe(1);
    expect(server.match(/runHourly\(env\)/g)!.length).toBe(1);
  });
});
