// The SQLite adapter against what D1 does. Every expected value here was read off the D1 of the Workers test
// runtime (the same statements, run there), so a difference is a difference from V1.
import { beforeEach, describe, expect, it } from "vitest";
import { NodeD1Database } from "../src/node/d1";
import { applyMigrations, readMigrations } from "../src/node/migrate";

let DB: NodeD1Database;
const meta = (changes: number, last_row_id: number) => expect.objectContaining({ changes, last_row_id, changed_db: changes > 0 });
const message = (p: Promise<unknown>) => p.then(() => "no error", (e: Error) => e.message);

beforeEach(async () => {
  DB = new NodeD1Database(":memory:");
  await DB.exec("CREATE TABLE p (id INTEGER PRIMARY KEY, a TEXT UNIQUE, b BLOB, c REAL)");
});

describe("values", () => {
  it("binds every number as a REAL and a boolean as a number", async () => {
    expect(await DB.prepare("SELECT typeof(?) i, typeof(?) f, typeof(?) s, typeof(?) n, typeof(?) b, typeof(?) big").bind(5, 5.5, "x", null, true, 2 ** 40).first()).toEqual({ i: "real", f: "real", s: "text", n: "null", b: "real", big: "real" });
    expect(await DB.prepare("SELECT ? / 2 a, ?1 + 1 b").bind(7).first()).toEqual({ a: 3.5, b: 8 });
  });

  it("refuses what D1 refuses", async () => {
    expect(await message(DB.prepare("SELECT ?").bind(undefined).first())).toBe("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'");
    expect(await message(DB.prepare("SELECT ?").bind(10n).first())).toBe("D1_TYPE_ERROR: Type 'bigint' not supported for value '10'");
    expect(await message(DB.prepare("SELECT ?").bind({ a: 1 }).first())).toBe("D1_TYPE_ERROR: Type 'object' not supported for value '[object Object]'");
    for (const s of [DB.prepare("SELECT ? a, ? b").bind(1), DB.prepare("SELECT ? a").bind(1, 2), DB.prepare("SELECT ? a")]) {
      expect(await message(s.first())).toBe("D1_ERROR: Wrong number of parameter bindings for SQL query.");
    }
    // A question mark inside a literal or a comment is not a parameter.
    expect(await DB.prepare("SELECT '?' a, \"?\" b, ? c -- ?\n, /* ? */ ?2 d").bind(1, 2).first()).toEqual({ a: "?", b: "?", c: 1, d: 2 });
  });

  it("returns BLOBs as arrays, large integers as numbers, infinities as null, the last of two equal names", async () => {
    await DB.prepare("INSERT INTO p (a, b, c) VALUES (?, ?, ?)").bind("x", new Uint8Array([1, 2, 3]), 1.5).run();
    await DB.prepare("INSERT INTO p (a, b, c) VALUES (?, ?, ?)").bind("y", new Uint8Array([4]).buffer, 2).run();
    expect((await DB.prepare("SELECT * FROM p ORDER BY id").all()).results).toEqual([{ id: 1, a: "x", b: [1, 2, 3], c: 1.5 }, { id: 2, a: "y", b: [4], c: 2 }]);
    expect(await DB.prepare("SELECT 9007199254740993 a, 1e400 b, -1e400 c, 0.1+0.2 d").first()).toEqual({ a: 9007199254740992, b: null, c: null, d: 0.30000000000000004 });
    expect((await DB.prepare("SELECT 1 AS a, 2 AS a, 3 AS b").all()).results).toEqual([{ a: 2, b: 3 }]);
    expect(await DB.prepare("SELECT 1 AS a, 2 AS a, 3 AS b").raw()).toEqual([[1, 2, 3]]);
    expect(await DB.prepare('SELECT "nocolumn" a').first()).toEqual({ a: "nocolumn" });
  });
});

describe("statements", () => {
  beforeEach(async () => {
    await DB.batch([DB.prepare("INSERT INTO p (a, c) VALUES ('x', 1.5)"), DB.prepare("INSERT INTO p (a, c) VALUES ('y', 2)")]);
  });

  it("first, raw, run and all answer in D1's shapes", async () => {
    expect(await DB.prepare("SELECT * FROM p ORDER BY id").first("a")).toBe("x");
    expect(await DB.prepare("SELECT * FROM p WHERE id = 99").first()).toBeNull();
    expect(await DB.prepare("SELECT * FROM p WHERE id = 99").first("a")).toBeNull();
    expect(await message(DB.prepare("SELECT * FROM p").first("zz"))).toBe("D1_COLUMN_NOTFOUND: Column not found (zz)");
    expect(await DB.prepare("SELECT id, a FROM p ORDER BY id").raw()).toEqual([[1, "x"], [2, "y"]]);
    expect(await DB.prepare("SELECT id, a FROM p ORDER BY id").raw({ columnNames: true })).toEqual([["id", "a"], [1, "x"], [2, "y"]]);
    expect(await DB.prepare("SELECT id FROM p ORDER BY id").run()).toEqual({ success: true, meta: meta(0, 2), results: [{ id: 1 }, { id: 2 }] });
    expect(await DB.prepare("INSERT INTO p (a) VALUES ('z')").run()).toEqual({ success: true, meta: meta(1, 3), results: [] });
    expect(await DB.prepare("UPDATE p SET c = 9 WHERE id = 1 RETURNING id, c").all()).toEqual({ success: true, meta: meta(1, 3), results: [{ id: 1, c: 9 }] });
    expect(await DB.prepare("UPDATE p SET c = 9 WHERE id = 99").run()).toEqual({ success: true, meta: meta(0, 3), results: [] });
    // A read after a write does not report the write's count again.
    expect((await DB.prepare("SELECT 1").all()).meta.changes).toBe(0);
  });

  it("a statement is compiled when it runs, and a bound statement stays as it was bound", async () => {
    const broken = DB.prepare("SELEC 1");
    expect(await message(broken.all())).toMatch(/^D1_ERROR: near "SELEC": syntax error.*: SQLITE_ERROR$/);
    expect(await message(DB.prepare("SELECT * FROM nope").all())).toBe("D1_ERROR: no such table: nope: SQLITE_ERROR");
    const s = DB.prepare("SELECT ? a");
    const one = s.bind(1);
    expect([await one.first(), await s.bind(2).first(), await one.first(), one === s]).toEqual([{ a: 1 }, { a: 2 }, { a: 1 }, false]);
  });

  it("a batch is all or nothing, and its errors read as D1's", async () => {
    const out = await DB.batch([DB.prepare("INSERT INTO p (a) VALUES ('b1')"), DB.prepare("SELECT count(*) n FROM p"), DB.prepare("UPDATE p SET c = 1")]);
    expect(out.map((r) => [r.meta.changes, r.results])).toEqual([[1, []], [0, [{ n: 3 }]], [3, []]]);
    expect(await message(DB.batch([DB.prepare("INSERT INTO p (a) VALUES ('b2')"), DB.prepare("INSERT INTO p (a) VALUES ('x')")]))).toBe(
      "D1_ERROR: UNIQUE constraint failed: p.a: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)",
    );
    expect(await DB.prepare("SELECT count(*) n FROM p WHERE a = 'b2'").first()).toEqual({ n: 0 });
    expect(await message(DB.batch([]))).toBe("D1_ERROR: No SQL statements detected.");
    expect(await DB.exec("INSERT INTO p (a) VALUES ('e1');\nINSERT INTO p (a) VALUES ('e2')")).toEqual({ count: 2, duration: expect.any(Number) });
    expect(await message(DB.exec("INSERT INTO p (a) VALUES ('e3');\nINSERT INTO p (a) VALUES ('x')"))).toMatch(/^D1_EXEC_ERROR: .*UNIQUE constraint failed: p\.a/);
    expect(await DB.prepare("SELECT count(*) n FROM p WHERE a = 'e3'").first()).toEqual({ n: 0 });
  });

  it("counts the commits that changed the database: one for a batch, one for a write on its own, none for a read or a write that changes no row", async () => {
    const start = DB.commits();
    await DB.prepare("SELECT * FROM p").all();
    await DB.prepare("UPDATE p SET a = 'x' WHERE id = 99").run();
    await DB.batch([DB.prepare("SELECT 1"), DB.prepare("DELETE FROM p WHERE id = 99")]);
    expect(DB.commits() - start).toBe(0);
    await DB.prepare("INSERT INTO p (id, a) VALUES (101, 'c-one')").run();
    expect(DB.commits() - start).toBe(1);
    await DB.batch([DB.prepare("INSERT INTO p (id, a) VALUES (102, 'c-two')"), DB.prepare("INSERT INTO p (id, a) VALUES (103, 'c-three')"), DB.prepare("UPDATE p SET c = 1 WHERE id > 100")]);
    expect(DB.commits() - start).toBe(2);
    // A write that gives rows back (RETURNING) counts as a write.
    await DB.prepare("UPDATE p SET c = 2 WHERE id = 101 RETURNING id").all();
    expect(DB.commits() - start).toBe(3);
    // A batch that fails is rolled back: nothing was committed.
    await DB.batch([DB.prepare("INSERT INTO p (id, a) VALUES (104, 'c-four')"), DB.prepare("INSERT INTO p (id, a) VALUES (105, 'c-one')")]).catch(() => {});
    expect(DB.commits() - start).toBe(3);
    expect(await DB.prepare("SELECT count(*) AS n FROM p WHERE id > 100").first("n")).toBe(3);
  });

  it("foreign keys are enforced", async () => {
    expect(await DB.prepare("PRAGMA foreign_keys").first()).toEqual({ foreign_keys: 1 });
  });
});

describe("migrations", () => {
  it("apply once, in order, and are recorded the way wrangler records them", async () => {
    const db = new NodeD1Database(":memory:");
    const all = readMigrations("migrations");
    expect(applyMigrations(db, all)).toEqual(all.map((m) => m.name));
    expect(applyMigrations(db, all)).toEqual([]);
    expect((await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>()).results.map((r) => r.name)).toEqual(all.map((m) => m.name));
  });

  // test/claims.test.ts (K9, "status reads only live claims for the requested user") asserts `meta.rows_read`, a
  // number D1 reports and this driver does not, so that one test is skipped on Node (vitest.node.config.ts).
  // The property it guards is checked here on SQLite's own terms, over the same rows: the read is a seek into the
  // partial index of live claims, bounded by the user and the expiry, and never touches the table. Such a seek visits
  // only the index entries of that user that have not expired, however many other rows the table holds.
  it("the claims read of GET /v1/status seeks the user's live claims in the index and never scans", async () => {
    const db = new NodeD1Database(":memory:");
    applyMigrations(db, readMigrations("migrations"));
    const T0 = 1_800_000_000;
    await db.batch([
      db.prepare(`
        WITH RECURSIVE history(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM history WHERE n < 512)
        INSERT INTO claims (id, user_id, assistant_id, kind, refs, expires_at, status, created_at)
        SELECT 'old-' || n, 'reader', 'stale', 'analysis', '[]', ?1 - 1, 'active', ?1 - 2 FROM history
        UNION ALL SELECT 'other-' || n, 'other', 'unrelated', 'analysis', '[]', ?1 + 1, 'active', ?1 FROM history
      `).bind(T0),
      db.prepare(`
        INSERT INTO claims (id, user_id, assistant_id, kind, refs, expires_at, status, created_at) VALUES
          ('boundary', 'reader', 'at-expiry', 'analysis', '[]', ?1, 'active', ?1 - 1),
          ('released', 'reader', 'released', 'analysis', '[]', ?1 + 1, 'released', ?1),
          ('live-1', 'reader', 'busy', 'analysis', '[]', ?1 + 1, 'active', ?1),
          ('live-2', 'reader', 'busy', 'analysis', '[]', ?1 + 2, 'active', ?1)
      `).bind(T0),
      db.prepare("ANALYZE"),
    ]);
    const sql = "SELECT DISTINCT assistant_id FROM claims WHERE user_id = ? AND status = 'active' AND expires_at > ?";
    expect((await db.prepare(sql).bind("reader", T0).all()).results).toEqual([{ assistant_id: "busy" }]);
    expect((await db.prepare(sql).bind("reader", T0 + 2).all()).results).toEqual([]);

    const plan = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind("reader", T0).all<{ detail: string }>();
    const steps = plan.results.map((r) => r.detail);
    const reads = steps.filter((d) => /\bclaims\b/.test(d));
    expect(reads).toEqual(["SEARCH claims USING COVERING INDEX claims_live_user_expiry_assistant (user_id=? AND expires_at>?)"]);
    expect(steps.filter((d) => /^SCAN\b/.test(d))).toEqual([]);
  });
});
