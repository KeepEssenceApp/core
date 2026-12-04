// From an export of the D1 database (`wrangler d1 export`) to the SQLite file this server runs on.
//
// The export is a text of SQL statements. It is not replayed as it is; the two sources are used for what each is
// good for:
//
//   the schema   comes from the migration files, the ones the export's own `d1_migrations` rows name as applied.
//                An export cannot be trusted for it: with `--table` (the only way to export a database that has
//                an FTS5 table, see below) it leaves out every index, and the virtual table never comes.
//   the rows     come from the export: its INSERT statements, each run as written.
//   the check    every CREATE TABLE of the export is compared with the table the migrations make. A difference
//                means production is not what the migrations say, and the import stops.
//
// Afterwards the migrations not yet applied are applied (migrate.ts, as at every start of the server), and the
// result is checked: integrity, foreign keys, rows per table against the INSERTs that ran.
//
// What of an export is not run, and why:
//
//   PRAGMA ...                       settings of the exporting connection (`PRAGMA defer_foreign_keys=TRUE` opens
//                                    every D1 export; the sqlite3 format adds `foreign_keys=OFF` and
//                                    `writable_schema`). The import sets its own: foreign keys off while loading
//                                    (rows come in the order of the tables, a child before its parent), checked
//                                    with `PRAGMA foreign_key_check` at the end.
//   BEGIN / COMMIT                   the sqlite3 format wraps itself in a transaction; the import has its own.
//   CREATE TABLE / INDEX / ...       compared, not run (above).
//   tables named `_cf_...`           D1's own bookkeeping (`_cf_KV`, `_cf_METADATA`). The prefix is reserved by
//                                    D1: its exporter skips these tables itself (miniflare's dumpSql.ts, the same
//                                    code as the service's: `table.startsWith("_cf_")`), and D1 refuses any
//                                    statement that names one. They hold nothing of the application.
//   `sqlite_sequence`                SQLite's own counter for AUTOINCREMENT columns (`d1_migrations.id`,
//                                    `admin_audit.seq`). `DELETE FROM sqlite_sequence` is not run; its rows are
//                                    taken over at the end, never lowering a counter the imported rows raised.
//   `sqlite_stat1` ..., ANALYZE      the query planner's statistics: derived from the data, not data.
//   the FTS5 table and its           `notes_fts` and `notes_fts_data`, `_idx`, `_content`, `_docsize`, `_config`.
//   shadow tables                    D1 refuses to export a database that has a virtual table ("cannot export
//                                    databases with Virtual Tables (fts5)") unless the tables are named one by
//                                    one with `--table`, and then the virtual table is not among them. The
//                                    migration creates it; its rows are written again from `notes`, the same
//                                    four columns the core writes when a note is saved (services/notes.ts).
//   INSERT INTO sqlite_schema        how the sqlite3 format registers a virtual table. Same reason.
//
// Anything else that is not an INSERT (UPDATE, DELETE, DROP, ALTER, ATTACH ...) is not something an export
// contains: the import stops and names the line.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { NodeD1Database } from "./d1";
import { MIGRATIONS_TABLE, applyMigrations, readMigrations, type Migration } from "./migrate";

export class ImportError extends Error {
  /** True when nothing was read or written yet: a wrong command line, an output that is already there. */
  constructor(message: string, readonly notStarted = false) {
    super(message);
  }
}

export interface Statement {
  sql: string;
  /** The line of the export the statement starts on, from 1. */
  line: number;
}

/**
 * The statements of an SQL text. String literals, quoted names and comments are skipped over, so a `;` inside
 * one does not end a statement. The body of a CREATE TRIGGER, which holds statements of its own, ends at `END;`.
 */
export function splitStatements(text: string): Statement[] {
  const out: Statement[] = [];
  let start = 0;
  let line = 1;
  let startLine = 1;
  let blank = true;
  const push = (end: number): void => {
    if (!blank) out.push({ sql: text.slice(start, end).trim(), line: startLine });
    start = end + 1;
    blank = true;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\n") {
      line++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") continue;
    if (c === "-" && text[i + 1] === "-") {
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end - 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 1;
      for (let j = i; j < stop; j++) if (text[j] === "\n") line++;
      i = stop;
      continue;
    }
    if (blank) {
      // A semicolon with nothing before it ends nothing.
      if (c === ";") continue;
      // The statement begins here, after any comment that stood before it.
      blank = false;
      start = i;
      startLine = line;
    }
    if (c === "'" || c === '"' || c === "`") {
      for (i++; i < text.length; i++) {
        if (text[i] === "\n") line++;
        if (text[i] !== c) continue;
        if (text[i + 1] === c) i++;
        else break;
      }
      if (i >= text.length) throw new ImportError(`line ${startLine}: a quoted text that never ends`);
    } else if (c === "[") {
      const end = text.indexOf("]", i);
      if (end < 0) throw new ImportError(`line ${startLine}: a [name] that never ends`);
      i = end;
    } else if (c === ";") {
      const sofar = text.slice(start, i);
      if (/^\s*CREATE\s+(TEMP\w*\s+)?TRIGGER\b/i.test(sofar) && !/\bEND\s*$/i.test(sofar)) continue;
      push(i);
    }
  }
  push(text.length);
  return out;
}

const NAME = String.raw`("(?:[^"]|"")+"|\`(?:[^\`]|\`\`)+\`|\[[^\]]+\]|'(?:[^']|'')+'|[A-Za-z_][A-Za-z0-9_$]*)`;
const PATTERNS: [RegExp, Kind][] = [
  [/^PRAGMA\b/i, "pragma"],
  [/^(BEGIN|COMMIT|END|ROLLBACK)\b/i, "transaction"],
  [/^ANALYZE\b/i, "statistics"],
  [/^DELETE\s+FROM\s+"?sqlite_sequence"?\s*$/i, "sequence-reset"],
  [new RegExp(String.raw`^CREATE\s+VIRTUAL\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}`, "i"), "create-virtual"],
  [new RegExp(String.raw`^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}`, "i"), "create-table"],
  [new RegExp(String.raw`^CREATE\s+(?:UNIQUE\s+)?(?:INDEX|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}`, "i"), "create-other"],
  [new RegExp(String.raw`^INSERT\s+INTO\s+${NAME}`, "i"), "insert"],
];
type Kind = "pragma" | "transaction" | "statistics" | "sequence-reset" | "create-virtual" | "create-table" | "create-other" | "insert" | "other";

function unquote(name: string): string {
  const q = name[0]!;
  if (q === '"' || q === "`" || q === "'") return name.slice(1, -1).split(q + q).join(q);
  if (q === "[") return name.slice(1, -1);
  return name;
}

/** What a statement of an export is, and the table or index it names. `rest` is the statement after that name. */
export function classify(sql: string): { kind: Kind; name?: string; rest?: string } {
  for (const [pattern, kind] of PATTERNS) {
    const m = pattern.exec(sql);
    if (!m) continue;
    const quoted = m.length > 1 && kind !== "transaction" ? m[m.length - 1] : undefined;
    return quoted === undefined ? { kind } : { kind, name: unquote(quoted), rest: sql.slice(m[0].length) };
  }
  return { kind: "other" };
}

/** A CREATE statement with what does not matter taken out: spacing, IF NOT EXISTS, quotes around names. */
function normal(sql: string): string {
  return sql.replace(/\bIF\s+NOT\s+EXISTS\b/i, "").replace(/\s+/g, "").replace(/"/g, "").replace(/;$/, "");
}

interface SchemaEntry {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

function schemaOf(db: NodeD1Database): SchemaEntry[] {
  return db.execute<SchemaEntry>("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name", []).results;
}

const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/**
 * Virtual tables the migrations create, and how each is filled again from the tables that were imported. A
 * virtual table that is not listed here stops the import: its rows cannot come from the export, and nothing
 * says where else they would come from.
 */
const VIRTUAL_TABLES: Record<string, string> = {
  // The four columns services/notes.ts writes when a note is saved.
  notes_fts: "INSERT INTO notes_fts (note_id, user_id, title, body) SELECT id, user_id, title, body FROM notes ORDER BY rowid",
};

/**
 * The tables to name with `--table` when exporting: every table the migrations make that holds rows of its own,
 * and `d1_migrations`. The full-text table and its shadow tables are not among them (D1 cannot export them).
 */
export function exportTables(migrations: Migration[]): string[] {
  const db = new NodeD1Database(":memory:");
  try {
    applyMigrations(db, migrations);
    const schema = schemaOf(db).filter((e) => e.type === "table");
    const virtual = schema.filter((e) => /^CREATE\s+VIRTUAL\s+TABLE/i.test(e.sql ?? "")).map((e) => e.name);
    return schema.map((e) => e.name).filter((name) => !virtual.some((v) => name === v || name.startsWith(`${v}_`)));
  } finally {
    db.close();
  }
}

export interface ImportOptions {
  /** Replace an output file that is already there. */
  overwrite?: boolean;
  /** Go on although the export's schema is not the one the migrations make. The differences are still listed. */
  allowSchemaDifference?: boolean;
}

export interface ImportReport {
  statements: number;
  /** Names of d1_migrations in the export: where production stood. */
  appliedBefore: string[];
  /** Applied by the import, on top of them. */
  appliedNow: string[];
  /** Statements not run, by reason, with how many. */
  skipped: Record<string, number>;
  schemaDifferences: string[];
  /** Rows per table in the finished file, every table of the schema, by name. */
  rows: Record<string, number>;
  /** Virtual tables written again, with their rows. */
  rebuilt: Record<string, number>;
  bytes: number;
}

function refuseExisting(out: string, overwrite: boolean): void {
  const there = [out, `${out}-wal`, `${out}-shm`].filter((p) => existsSync(p));
  if (there.length === 0) return;
  if (!overwrite) throw new ImportError(`${there.join(", ")} already there; nothing was changed (--overwrite replaces it)`, true);
}

function syncFile(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads the export at `exportPath` and writes the database to `outPath`. Nothing exists at `outPath` until the
 * whole import has passed its checks: the work is done in `<outPath>.importing`, which is renamed at the end and
 * removed when anything fails. The server must not be running on `outPath`.
 */
export function importD1(exportPath: string, outPath: string, migrations: Migration[], options: ImportOptions = {}): ImportReport {
  refuseExisting(outPath, options.overwrite === true);
  const statements = splitStatements(readFileSync(exportPath, "utf8"));
  const parsed = statements.map((s) => ({ ...s, ...classify(s.sql) }));
  const skipped: Record<string, number> = {};
  const skip = (reason: string): void => void (skipped[reason] = (skipped[reason] ?? 0) + 1);

  // 1. Where production stood: the rows of d1_migrations, read through a database of their own.
  const scratch = new NodeD1Database(":memory:");
  scratch.script(MIGRATIONS_TABLE);
  scratch.script("CREATE TABLE sequence (name, seq)");
  for (const s of parsed) {
    if (s.kind !== "insert") continue;
    try {
      if (s.name === "d1_migrations") scratch.execute(s.sql, []);
      if (s.name === "sqlite_sequence") scratch.execute(`INSERT INTO sequence${s.rest}`, []);
    } catch (e) {
      throw new ImportError(`line ${s.line}: ${(e as Error).message}`);
    }
  }
  const appliedBefore = scratch.execute<{ name: string }>("SELECT name FROM d1_migrations ORDER BY id", []).results.map((r) => r.name);
  const sequences = scratch.execute<{ name: string; seq: number }>("SELECT name, max(seq) AS seq FROM sequence GROUP BY name", []).results;
  scratch.close();
  if (appliedBefore.length === 0) {
    throw new ImportError("the export has no rows of d1_migrations: which migrations the data belongs to is not known (was the table left out of --table?)");
  }
  const known = new Map(migrations.map((m) => [m.name, m]));
  const unknown = appliedBefore.filter((name) => !known.has(name));
  if (unknown.length > 0) throw new ImportError(`the export has migrations this code does not: ${unknown.join(", ")}`);
  const applied = migrations.filter((m) => appliedBefore.includes(m.name));
  const later = migrations.filter((m) => !appliedBefore.includes(m.name));
  const gap = later.filter((m) => m.name < applied[applied.length - 1]!.name);
  if (gap.length > 0) throw new ImportError(`the export skipped migrations that come before its last one: ${gap.map((m) => m.name).join(", ")}`);

  // 2. The schema those migrations make, to compare the export with.
  const reference = new NodeD1Database(":memory:");
  reference.script(MIGRATIONS_TABLE);
  for (const m of applied) reference.script(m.queries.join(";\n"));
  const schema = schemaOf(reference);
  reference.close();
  const byName = new Map(schema.map((e) => [e.name, e]));
  const virtual = schema.filter((e) => e.type === "table" && /^CREATE\s+VIRTUAL\s+TABLE/i.test(e.sql ?? "")).map((e) => e.name);
  for (const name of virtual) {
    if (!VIRTUAL_TABLES[name]) throw new ImportError(`the migrations create the virtual table ${name}, and this import does not know how to fill it`);
  }
  const shadow = (name: string): boolean => virtual.some((v) => name === v || name.startsWith(`${v}_`));
  const dataTables = schema.filter((e) => e.type === "table" && !shadow(e.name)).map((e) => e.name);

  const differences: string[] = [];
  const created = new Set<string>();
  const reasonToSkip = (name: string): string | undefined => {
    if (name.startsWith("_cf_")) return "tables of D1 itself (_cf_...)";
    if (/^sqlite_stat\d$/.test(name)) return "planner statistics (sqlite_stat, ANALYZE)";
    if (name === "sqlite_schema" || name === "sqlite_master") return "virtual table registered through sqlite_schema";
    if (name === "sqlite_sequence") return "sqlite_sequence (taken over at the end)";
    if (shadow(name)) return "full-text table and its shadow tables (written again from notes)";
    return undefined;
  };
  for (const s of parsed) {
    if (s.kind === "other") throw new ImportError(`line ${s.line}: not a statement of an export: ${s.sql.slice(0, 80)}`);
    if (s.kind !== "create-table" && s.kind !== "create-other" && s.kind !== "create-virtual") continue;
    const name = s.name!;
    if (reasonToSkip(name) || (s.kind === "create-other" && shadow(name))) continue;
    if (s.kind === "create-table") created.add(name);
    const mine = byName.get(name);
    if (!mine) {
      if (s.kind === "create-table") throw new ImportError(`line ${s.line}: the table ${name} is in the export and in no migration; its rows would have nowhere to go`);
      differences.push(`line ${s.line}: ${name} is in the export and in no migration (not created)`);
    } else if (normal(mine.sql ?? "") !== normal(s.sql)) {
      differences.push(`line ${s.line}: ${name} is not as the migrations make it\n    export:     ${s.sql.replace(/\s+/g, " ")}\n    migrations: ${(mine.sql ?? "").replace(/\s+/g, " ")}`);
    }
  }
  // An export made with --table lists what it was asked for. A table of the schema that is not in it was left out,
  // and its rows with it. (An export without any CREATE TABLE, --no-schema, cannot be checked this way.)
  if (created.size > 0) {
    for (const name of dataTables) if (!created.has(name)) differences.push(`the table ${name} is not in the export: its rows are missing`);
  }
  if (differences.length > 0 && !options.allowSchemaDifference) {
    throw new ImportError(`the export is not what the migrations make (--allow-schema-difference goes on anyway):\n  ${differences.join("\n  ")}`);
  }

  // 3. The new database, in a file of its own until it is whole.
  const work = `${outPath}.importing`;
  for (const p of [work, `${work}-wal`, `${work}-shm`]) rmSync(p, { force: true });
  const db = new NodeD1Database(work);
  try {
    db.script(MIGRATIONS_TABLE);
    for (const m of applied) db.script(m.queries.join(";\n"));
    const inserted: Record<string, number> = {};
    db.execute("PRAGMA foreign_keys = OFF", []);
    db.execute("BEGIN IMMEDIATE", []);
    for (const s of parsed) {
      if (s.kind === "pragma") skip("PRAGMA of the exporting connection");
      else if (s.kind === "transaction") skip("BEGIN and COMMIT of the export");
      else if (s.kind === "statistics") skip("planner statistics (sqlite_stat, ANALYZE)");
      else if (s.kind === "sequence-reset") skip("sqlite_sequence (taken over at the end)");
      else if (s.kind !== "insert") skip("CREATE statements (the schema comes from the migrations)");
      else {
        const reason = reasonToSkip(s.name!);
        if (reason) {
          skip(reason);
          continue;
        }
        try {
          inserted[s.name!] = (inserted[s.name!] ?? 0) + db.execute(s.sql, []).meta.changes;
        } catch (e) {
          throw new ImportError(`line ${s.line}: ${(e as Error).message}\n  ${s.sql.slice(0, 200)}`);
        }
      }
    }
    for (const { name, seq } of sequences) {
      if (!dataTables.includes(name)) continue;
      const now = db.execute<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = ?", [name]).results[0];
      // The adapter binds every number as a REAL, as D1 does; the counter is an integer.
      if (!now) db.execute("INSERT INTO sqlite_sequence (name, seq) VALUES (?, CAST(? AS INTEGER))", [name, seq]);
      else if (now.seq < seq) db.execute("UPDATE sqlite_sequence SET seq = CAST(? AS INTEGER) WHERE name = ?", [seq, name]);
    }
    const rebuilt: Record<string, number> = {};
    for (const name of virtual) rebuilt[name] = db.execute(VIRTUAL_TABLES[name]!, []).meta.changes;
    // Today's schema declares no foreign key, so there is nothing for this to find; it is here for the day one is.
    const broken = db.execute<{ table: string; rowid: number; parent: string }>("PRAGMA foreign_key_check", []).results;
    if (broken.length > 0) {
      const shown = broken.slice(0, 20).map((b) => `${b.table} row ${b.rowid} points to a row of ${b.parent} that is not there`);
      throw new ImportError(`${broken.length} rows break a foreign key:\n  ${shown.join("\n  ")}`);
    }
    db.execute("COMMIT", []);
    db.execute("PRAGMA foreign_keys = ON", []);

    // 4. Every INSERT of the export that was run is a row that is there, before any later migration touches them.
    const count = (name: string): number => db.execute<{ n: number }>(`SELECT count(*) AS n FROM ${quote(name)}`, []).results[0]!.n;
    for (const name of dataTables) {
      if (count(name) !== (inserted[name] ?? 0)) {
        throw new ImportError(`${name}: ${inserted[name] ?? 0} rows were inserted and ${count(name)} are there`);
      }
    }

    // 5. The migrations that production had not run yet.
    const appliedNow = applyMigrations(db, migrations);

    const integrity = db.execute<{ integrity_check: string }>("PRAGMA integrity_check", []).results.map((r) => r.integrity_check);
    if (integrity.length !== 1 || integrity[0] !== "ok") throw new ImportError(`integrity check: ${integrity.join("; ")}`);
    const brokenAfter = db.execute("PRAGMA foreign_key_check", []).results.length;
    if (brokenAfter > 0) throw new ImportError(`${brokenAfter} rows break a foreign key after the later migrations`);
    const rows: Record<string, number> = {};
    for (const e of schemaOf(db)) if (e.type === "table" && (!shadow(e.name) || virtual.includes(e.name))) rows[e.name] = count(e.name);
    // One file, nothing left in a write-ahead log beside it.
    db.execute("PRAGMA wal_checkpoint(TRUNCATE)", []);
    db.close();
    syncFile(work);
    for (const p of [outPath, `${outPath}-wal`, `${outPath}-shm`]) rmSync(p, { force: true });
    renameSync(work, outPath);
    syncFile(dirname(outPath));
    return { statements: statements.length, appliedBefore, appliedNow, skipped, schemaDifferences: differences, rows, rebuilt, bytes: statSync(outPath).size };
  } catch (e) {
    try {
      db.close();
    } catch {}
    for (const p of [work, `${work}-wal`, `${work}-shm`]) rmSync(p, { force: true });
    throw e;
  }
}

export function formatReport(report: ImportReport, exportPath: string, outPath: string): string {
  const lines: string[] = [];
  lines.push(`export: ${exportPath} (${report.statements} statements)`);
  lines.push(`migrations applied in the export (${report.appliedBefore.length}): ${report.appliedBefore[0]} .. ${report.appliedBefore[report.appliedBefore.length - 1]}`);
  lines.push(`migrations applied now (${report.appliedNow.length}): ${report.appliedNow.join(", ") || "none"}`);
  lines.push("not run:");
  for (const [reason, n] of Object.entries(report.skipped).sort()) lines.push(`  ${String(n).padStart(7)}  ${reason}`);
  if (report.schemaDifferences.length > 0) {
    lines.push("schema differences (allowed by --allow-schema-difference):");
    for (const d of report.schemaDifferences) lines.push(`  ${d}`);
  } else {
    lines.push("schema: every table of the export is as the migrations make it, and none is missing");
  }
  lines.push("integrity check: ok");
  lines.push("foreign key check: ok");
  lines.push("rows:");
  let total = 0;
  for (const [name, n] of Object.entries(report.rows).sort()) {
    lines.push(`  ${String(n).padStart(7)}  ${name}${name in report.rebuilt ? "  (written again from its source table)" : ""}`);
    if (!(name in report.rebuilt)) total += n;
  }
  lines.push(`  ${String(total).padStart(7)}  in all, the rebuilt tables not counted`);
  lines.push(`written: ${outPath} (${report.bytes} bytes)`);
  return lines.join("\n");
}

const USAGE = `usage: node dist/import-d1.mjs <export.sql> <out.sqlite> [--migrations <dir>] [--overwrite] [--allow-schema-difference]
       node dist/import-d1.mjs --print-tables [--migrations <dir>]

  <export.sql>   a file written by \`wrangler d1 export\`
  <out.sqlite>   the database file to write (core.sqlite of the data directory). Refused when it is already there.
  --migrations   the migrations directory (default: ./migrations)
  --overwrite    replace <out.sqlite>. The server must not be running on it.
  --allow-schema-difference
                 go on although the export's tables are not what the migrations make
  --print-tables prints the \`--table\` arguments for \`wrangler d1 export\`: every table but the full-text one,
                 which D1 cannot export`;

/** The command line. Returns the exit status: 0 done, 1 the import failed, 2 it was not started. */
export function main(argv: string[], print: (line: string) => void = console.log): number {
  const paths: string[] = [];
  const options: ImportOptions = {};
  let dir = "migrations";
  let printTables = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--overwrite") options.overwrite = true;
    else if (a === "--print-tables") printTables = true;
    else if (a === "--allow-schema-difference") options.allowSchemaDifference = true;
    else if (a === "--migrations" && argv[i + 1]) dir = argv[++i]!;
    else if (a.startsWith("-")) return print(USAGE), 2;
    else paths.push(a);
  }
  if (printTables && paths.length === 0) {
    print(exportTables(readMigrations(dir)).map((name) => `--table ${name}`).join(" "));
    return 0;
  }
  if (paths.length !== 2 || printTables) return print(USAGE), 2;
  const [exportPath, outPath] = paths as [string, string];
  try {
    if (!existsSync(exportPath)) throw new ImportError(`${exportPath}: no such file`, true);
    const report = importD1(exportPath, outPath, readMigrations(dir), options);
    print(formatReport(report, exportPath, outPath));
    return 0;
  } catch (e) {
    if (!(e instanceof ImportError)) throw e;
    print(`import failed: ${e.message}`);
    return e.notStarted ? 2 : 1;
  }
}
