// Applies the files of `migrations/` in name order, each once, each in its own transaction.
// What was applied is recorded in `d1_migrations`, the table wrangler keeps for D1, with the same columns:
// a database exported from D1 carries on from where it was.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { NodeD1Database } from "./d1";

export interface Migration {
  name: string;
  queries: string[];
}

export function readMigrations(dir: string): Migration[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, queries: [readFileSync(join(dir, name), "utf8")] }));
}

/** wrangler's table, column for column. */
export const MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS d1_migrations (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT UNIQUE,
       applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
     )`;

/** Returns the names applied by this call. */
export function applyMigrations(db: NodeD1Database, migrations: Migration[]): string[] {
  db.script(MIGRATIONS_TABLE);
  const done = new Set(db.execute<{ name: string }>("SELECT name FROM d1_migrations", []).results.map((r) => r.name));
  const applied: string[] = [];
  for (const m of migrations) {
    if (done.has(m.name)) continue;
    db.script(`${m.queries.join(";\n")};\nINSERT INTO d1_migrations (name) VALUES ('${m.name.replace(/'/g, "''")}')`);
    applied.push(m.name);
  }
  return applied;
}
