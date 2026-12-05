// M3, PR 6: migration 0101 adds four columns to usage_records while an older process still has the database open
// (an upgrade with two processes side by side). That process keeps the statements it prepared before the columns
// were there (the adapter caches each statement by its text, src/node/d1.ts). The statements here are the ones the
// code before this change runs, text for text.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { NodeD1Database } from "../src/node/d1";
import { applyMigrations, readMigrations } from "../src/node/migrate";

const MIGRATION = "0101_usage_outcome.sql";
const dir = mkdtempSync(join(tmpdir(), "ke-test-usage-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// src/services/work.ts and the handlers at 407a4d3 (before the change).
const OLD = {
  handIn: `INSERT INTO usage_records (id, user_id, assistant_id, claim_id, kind, model, input_tokens, output_tokens, calls, items, self_reported, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  unused: `INSERT INTO usage_records (id, user_id, assistant_id, claim_id, kind, model, input_tokens, output_tokens, calls, items, self_reported, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`,
  digestCalls: `SELECT COALESCE(SUM(u.calls), 0) AS n FROM usage_records u JOIN claims c ON c.id = u.claim_id
     WHERE u.user_id = ?1 AND u.kind = 'digest' AND u.self_reported = 0 AND c.user_id = ?1 AND c.kind = 'digest' AND c.refs = ?2`,
  overview: `SELECT COALESCE(SUM(calls), 0) AS calls, COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(CASE WHEN created_at >= ?1 THEN calls END), 0) AS today_calls,
              COALESCE(SUM(CASE WHEN created_at >= ?1 THEN input_tokens END), 0) AS today_input_tokens,
              COALESCE(SUM(CASE WHEN created_at >= ?1 THEN output_tokens END), 0) AS today_output_tokens
       FROM usage_records WHERE self_reported = 0 AND created_at >= ?2`,
  byAssistant: `SELECT u.assistant_id, a.name, SUM(u.calls) AS calls, SUM(u.input_tokens) AS input_tokens, SUM(u.output_tokens) AS output_tokens,
            SUM(u.items) AS items, MAX(u.self_reported) AS self_reported
     FROM usage_records u LEFT JOIN assistants a ON a.id = u.assistant_id AND a.user_id = u.user_id
     WHERE u.user_id = ? AND u.created_at >= ? GROUP BY u.assistant_id ORDER BY a.connected_at`,
};

describe("migration 0101 under a connection that prepared its statements before it", () => {
  it("the older connection goes on reading and writing with the same statements: no error, the same columns and values, and its new rows take the defaults", async () => {
    const path = join(dir, "core.sqlite");
    const all = readMigrations("migrations");
    expect(all.map((m) => m.name)).toContain(MIGRATION);
    const older = new NodeD1Database(path);
    applyMigrations(older, all.filter((m) => m.name !== MIGRATION));
    expect((await older.prepare("SELECT name FROM pragma_table_info('usage_records')").all<{ name: string }>()).results.map((r) => r.name)).not.toContain("outcome");

    const T = 1_800_000_000_000;
    const write = (id: string, calls: number) =>
      older.batch([
        older.prepare(OLD.handIn).bind(`use_${id}_a`, "usr_1", "ast_1", "clm_1", "digest", "m", 120, 40, calls, 1, 0, T),
        older.prepare(OLD.unused).bind(`use_${id}_b`, "usr_1", "ast_1", "clm_1", "digest", "m", 30, 1, 1, T),
      ]);
    const read = async () => ({
      digestCalls: await older.prepare(OLD.digestCalls).bind("usr_1", JSON.stringify(["2026-11-24"])).all(),
      overview: await older.prepare(OLD.overview).bind(T, T).all(),
      byAssistant: await older.prepare(OLD.byAssistant).bind("usr_1", T).all(),
    });
    const shape = (r: Awaited<ReturnType<typeof read>>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.results]));

    await older.prepare("INSERT INTO claims (id, user_id, assistant_id, kind, refs, expires_at, status, created_at) VALUES ('clm_1', 'usr_1', 'ast_1', 'digest', ?, ?, 'released', ?)").bind(JSON.stringify(["2026-11-24"]), T, T).run();
    // Each statement is run once before the migration, so the adapter holds it prepared.
    await write("before", 1);
    const before = shape(await read());
    expect(before).toEqual({
      digestCalls: [{ n: 2 }],
      overview: [{ calls: 2, input_tokens: 150, output_tokens: 41, today_calls: 2, today_input_tokens: 150, today_output_tokens: 41 }],
      byAssistant: [{ assistant_id: "ast_1", name: null, calls: 2, input_tokens: 150, output_tokens: 41, items: 1, self_reported: 0 }],
    });

    // Another process starts on the same file and applies the migration.
    const newer = new NodeD1Database(path);
    expect(applyMigrations(newer, all)).toEqual([MIGRATION]);

    // The older connection, with the statements it already holds: reading gives what it gave, column for column.
    expect(shape(await read())).toEqual(before);
    // Writing works, and reading after it shows the new rows too.
    await write("after", 1);
    expect(shape(await read())).toEqual({
      digestCalls: [{ n: 4 }],
      overview: [{ calls: 4, input_tokens: 300, output_tokens: 82, today_calls: 4, today_input_tokens: 300, today_output_tokens: 82 }],
      byAssistant: [{ assistant_id: "ast_1", name: null, calls: 4, input_tokens: 300, output_tokens: 82, items: 2, self_reported: 0 }],
    });
    // Rows written by the older connection, before and after: the new columns hold their defaults.
    expect((await newer.prepare("SELECT id, duration_ms, waited_ms, outcome, attempt FROM usage_records ORDER BY id").all()).results).toEqual(
      ["use_after_a", "use_after_b", "use_before_a", "use_before_b"].map((id) => ({ id, duration_ms: null, waited_ms: null, outcome: "ok", attempt: 1 })),
    );
    // And the newer process's own row of a request without an answer does not move what the older one sums.
    await newer
      .prepare(
        `INSERT INTO usage_records (id, user_id, assistant_id, claim_id, kind, model, input_tokens, output_tokens, calls, items, self_reported, created_at, duration_ms, outcome, attempt)
         VALUES ('use_lost', 'usr_1', 'ast_1', 'clm_1', 'digest', 'm', 0, 0, 0, 0, 0, ?, 25000, 'retry', 2)`,
      )
      .bind(T)
      .run();
    const after = shape(await read());
    expect(after.digestCalls).toEqual([{ n: 4 }]);
    expect(after.overview).toEqual([{ calls: 4, input_tokens: 300, output_tokens: 82, today_calls: 4, today_input_tokens: 300, today_output_tokens: 82 }]);
    expect(after.byAssistant).toEqual([{ assistant_id: "ast_1", name: null, calls: 4, input_tokens: 300, output_tokens: 82, items: 2, self_reported: 0 }]);
  });
});
