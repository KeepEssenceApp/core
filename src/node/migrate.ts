// Applies the files of `migrations/` in name order, each once, each in its own transaction, which is also the one
// that found it not applied yet.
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

/**
 * Returns the names applied by this call.
 *
 * What has run is read under the write lock that the file is then applied under, one file at a time. Two processes
 * that start together on a database with files to run (two replicas of a new version) therefore take turns: the
 * one that comes second waits for the lock (`busy_timeout`), reads the list after the first one's commit, and finds
 * the file done. Read before the lock, both saw it missing, both ran it, and the second ended with "table already
 * exists" (core#74).
 */
export function applyMigrations(db: NodeD1Database, migrations: Migration[]): string[] {
  const applied: string[] = [];
  for (;;) {
    const name = db.locked((run) => {
      run(MIGRATIONS_TABLE);
      const done = new Set(db.execute<{ name: string }>("SELECT name FROM d1_migrations", []).results.map((r) => r.name));
      const next = migrations.find((m) => !done.has(m.name));
      if (next) run(`${next.queries.join(";\n")};\nINSERT INTO d1_migrations (name) VALUES ('${next.name.replace(/'/g, "''")}')`);
      return next?.name;
    });
    if (name === undefined) return applied;
    applied.push(name);
  }
}
