// From an export of the D1 database to the SQLite file this server runs on.
//
// An export comes in one of two forms, and both are read:
//
//   an SQL file    written by `wrangler d1 export`: D1's own format (with `--table` for each table), or
//                  `--compatibility sqlite3_cli_only`, which is what `sqlite3 .dump` writes, virtual table included.
//   a directory    with one file `<table>.json` for each table, each the output of
//                  `wrangler d1 execute <db> --remote --json --command "SELECT * FROM <table>"`. The way that is
//                  left when D1 refuses to export the database: it has an FTS5 table, and D1 says it does not
//                  export a database that has a virtual table.
//
// Neither is replayed as it is; each source is used for what it is good for:
//
//   the schema   comes from the migration files, the ones the export's own `d1_migrations` rows name as applied.
//                An export cannot be trusted for it: with `--table` it leaves out every index, the virtual table
//                never comes, and a directory of rows has no schema at all.
//   the rows     come from the export: the INSERT statements of an SQL file, each run as written; the rows of a
//                JSON file, each inserted with the columns it names.
//   the check    an SQL file: every CREATE TABLE is compared with the table the migrations make. A directory: the
//                columns of every file are compared with the table's, and every table must have its file. A
//                difference means production is not what the migrations say, and the import stops.
//
// Which migrations are "applied" is read by name, never by the highest number: production has 0001..0009 and
// 0013, and 0010..0012 come later. A file the export does not name was not run.
//
// A directory is not one moment of the database: each file is a query of its own. Take it while nothing writes
// (V1 stopped or in maintenance), or the tables may not fit each other. The JSON does not carry SQLite's rowid of
// a table without an INTEGER PRIMARY KEY, and neither does an SQL export: rows get new ones, in the same order.
//
// The export holds the fetch service's key (`core_state`), sign-in codes and everything the users saved. Nothing
// of a row is printed, in a report or in an error: table names, column names, line and row numbers, counts.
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
// So the whole database as `--compatibility sqlite3_cli_only` writes it (every table, every index, `d1_migrations`,
// and at the end `PRAGMA writable_schema=ON` with an `INSERT INTO sqlite_schema` for `notes_fts`) is read like any
// other SQL file: of all of it, the INSERTs of the ordinary tables are what runs.
//
// Anything else that is not an INSERT (UPDATE, DELETE, DROP, ALTER, ATTACH ...) is not something an export
// contains: the import stops and names the line.
import { accessSync, chmodSync, closeSync, constants, existsSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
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
const VIRTUAL_TABLES: Record<string, { columns: string[]; fill: string }> = {
  // The statement of services/notes.ts, which writes one row when a note is saved: the same four columns, with the
  // note's own id, account, title and body. There is no trigger, a note is never changed, and the only other
  // statement on the table removes an account's rows together with its notes (handlers/admin.ts, deleteAccount).
  // The core's write is best effort (an error is swallowed), so production may lack a row this gives.
  notes_fts: {
    columns: ["note_id", "user_id", "title", "body"],
    fill: "INSERT INTO notes_fts (note_id, user_id, title, body) SELECT id, user_id, title, body FROM notes ORDER BY rowid",
  },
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
  /** What the export was: one SQL file, or a directory with one JSON file for each table. */
  source: "sql" | "json";
  /** Statements of the SQL file (0 for a directory). */
  statements: number;
  /** Table files read from the directory (0 for an SQL file). */
  files: number;
  /** Names of d1_migrations in the export: where production stood. */
  appliedBefore: string[];
  /** Applied by the import, on top of them. */
  appliedNow: string[];
  /** Statements (or, of a directory, files) not run, by reason, with how many. */
  skipped: Record<string, number>;
  schemaDifferences: string[];
  /** Rows per table in the finished file, every table of the schema, by name. */
  rows: Record<string, number>;
  /** Virtual tables written again, with their rows. */
  rebuilt: Record<string, number>;
  /** What else was found and changes nothing: counts and names, never a row. */
  notes: string[];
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
 * An error of SQLite, for the output. The export holds the fetch service's key, sign-in codes and everything the
 * users saved, and the output of this tool ends up in terminals and logs: nothing of a row may be in it. SQLite's
 * messages name tables and columns of the schema, which is the migrations', and some quote the statement: the text
 * it stopped at (`near "...": syntax error`), a value written outside quotes, which it reads as a name
 * (`no such column: ...`, `no such function: ...`), a literal it cannot read (`unrecognized token: "..."`), a
 * column the statement names (`table t has no column named ...`). So a message is shown whole only when it is one
 * of the shapes known to carry nothing of the statement; of the ones known to quote it, the part that is SQLite's
 * own words; of any other, only the kind of error.
 */
const WHOLE = [
  /^(UNIQUE|NOT NULL|FOREIGN KEY|CHECK) constraint failed(: [\w.]+(, [\w.]+)*)?$/,
  /^\d+ values for \d+ columns$/,
  /^table \w+ has \d+ columns but \d+ values were supplied$/,
  /^(datatype mismatch|incomplete input|row value misused|string or blob too big|integer overflow|database or disk is full|out of memory)$/,
];
const QUOTING = /^(no such column|no such table|no such function|no such collation sequence|unrecognized token|ambiguous column name|hex literal too big|unknown function|misuse of aggregate)\b/;
export function safe(e: unknown): string {
  // As d1.ts words it: `D1_ERROR: <SQLite's message>: SQLITE_ERROR (extended: …)`; the last part is a fixed name.
  const all = e instanceof Error ? e.message.replace(/^D1_[A-Z_]+: /, "") : "";
  const code = /: (SQLITE_[A-Z_]+(?: \(extended: SQLITE_[A-Z_]+\))?)$/.exec(all);
  const message = code ? all.slice(0, code.index) : all;
  const kind = code ? `: ${code[1]}` : "";
  if (WHOLE.some((shape) => shape.test(message))) return message + kind;
  const near = /^near ".*": ([a-z ]+)$/s.exec(message);
  if (near) return `near (text not shown): ${near[1]}${kind}`;
  const quoting = QUOTING.exec(message);
  if (quoting) return `${quoting[1]} (text not shown)${kind}`;
  const column = /^table (\w+) has no column named /.exec(message);
  if (column) return `table ${column[1]} has no column named (name not shown)${kind}`;
  return `an error of SQLite (its message is not shown: it could carry text of the export)${kind}`;
}

const KEYWORDS = /^(UPDATE|DELETE|DROP|ALTER|ATTACH|DETACH|REPLACE|SELECT|WITH|VACUUM|REINDEX|SAVEPOINT|RELEASE|EXPLAIN|CREATE|INSERT)\b/i;

/** What the two forms of an export are held against: the schema the applied migrations make. */
interface Reference {
  byName: Map<string, SchemaEntry>;
  /** Tables that hold rows of their own: not the virtual tables, not their shadow tables. */
  dataTables: string[];
  virtual: string[];
  /** The columns of each data table, in the table's order. */
  columns: Map<string, string[]>;
  shadow(name: string): boolean;
  /** Why a table of the export is not taken over, if it is not. */
  reasonToSkip(name: string): string | undefined;
}

type Skip = (reason: string, n?: number) => void;

/** One export, in either form. */
interface Source {
  kind: "sql" | "json";
  statements: number;
  files: number;
  /** Writes the export's rows of d1_migrations and sqlite_sequence into `scratch` (tables d1_migrations, sequence). */
  progress(scratch: NodeD1Database): void;
  /** Holds the export against the schema. Returns the differences; throws for what cannot be imported at all. */
  check(ref: Reference): string[];
  /** Inserts the rows. `inserted` counts them by table. */
  load(db: NodeD1Database, ref: Reference, inserted: Record<string, number>, skip: Skip): void;
  /** After the virtual tables were written again: what the export says about them. */
  compare(db: NodeD1Database): string[];
}

function sqlSource(exportPath: string): Source {
  const statements = splitStatements(readFileSync(exportPath, "utf8"));
  const parsed = statements.map((s) => ({ ...s, ...classify(s.sql) }));
  return {
    kind: "sql",
    statements: statements.length,
    files: 0,
    progress(scratch) {
      for (const s of parsed) {
        if (s.kind !== "insert") continue;
        try {
          if (s.name === "d1_migrations") scratch.execute(s.sql, []);
          if (s.name === "sqlite_sequence") scratch.execute(`INSERT INTO sequence${s.rest}`, []);
        } catch (e) {
          throw new ImportError(`line ${s.line}: ${safe(e)}`);
        }
      }
    },
    check(ref) {
      const differences: string[] = [];
      const created = new Set<string>();
      for (const s of parsed) {
        if (s.kind === "other") {
          // Only a word that is SQL's own is shown: what follows could be a row.
          const word = KEYWORDS.exec(s.sql)?.[1]?.toUpperCase();
          throw new ImportError(`line ${s.line}: not a statement of an export${word ? `: ${word} ...` : ""}`);
        }
        if (s.kind !== "create-table" && s.kind !== "create-other" && s.kind !== "create-virtual") continue;
        const name = s.name!;
        if (ref.reasonToSkip(name) || (s.kind === "create-other" && ref.shadow(name))) continue;
        if (s.kind === "create-table") created.add(name);
        const mine = ref.byName.get(name);
        if (!mine) {
          if (s.kind === "create-table") throw new ImportError(`line ${s.line}: the table ${name} is in the export and in no migration; its rows would have nowhere to go`);
          differences.push(`line ${s.line}: ${name} is in the export and in no migration (not created)`);
        } else if (normal(mine.sql ?? "") !== normal(s.sql)) {
          differences.push(`line ${s.line}: ${name} is not as the migrations make it\n    export:     ${s.sql.replace(/\s+/g, " ")}\n    migrations: ${(mine.sql ?? "").replace(/\s+/g, " ")}`);
        }
      }
      // An export made with --table lists what it was asked for. A table of the schema that is not in it was left
      // out, and its rows with it. (An export without any CREATE TABLE, --no-schema, cannot be checked this way.)
      if (created.size > 0) {
        for (const name of ref.dataTables) if (!created.has(name)) differences.push(`the table ${name} is not in the export: its rows are missing`);
      }
      return differences;
    },
    load(db, ref, inserted, skip) {
      for (const s of parsed) {
        if (s.kind === "pragma") skip("PRAGMA of the exporting connection");
        else if (s.kind === "transaction") skip("BEGIN and COMMIT of the export");
        else if (s.kind === "statistics") skip("planner statistics (sqlite_stat, ANALYZE)");
        else if (s.kind === "sequence-reset") skip("sqlite_sequence (taken over at the end)");
        else if (s.kind !== "insert") skip("CREATE statements (the schema comes from the migrations)");
        else {
          const reason = ref.reasonToSkip(s.name!);
          if (reason) {
            skip(reason);
            continue;
          }
          try {
            inserted[s.name!] = (inserted[s.name!] ?? 0) + db.execute(s.sql, []).meta.changes;
          } catch (e) {
            throw new ImportError(`line ${s.line}: a row of ${s.name} could not be inserted: ${safe(e)}`);
          }
        }
      }
    },
    compare: () => [],
  };
}

type Row = Record<string, unknown>;

/**
 * The rows of one file written by `wrangler d1 execute <db> --json --command "SELECT * FROM <table>"`: an array
 * with one result, `[{ "results": [{column: value, ...}, ...], "success": true, "meta": {...} }]`. When the query
 * failed, wrangler writes `{ "error": {...} }` instead, and the file is refused.
 */
function readRows(path: string, file: string): Row[] {
  const text = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Lines wrangler may print before the JSON (a notice of a new version) are passed over.
    const at = text.search(/^[[{]/m);
    try {
      if (at < 0) throw new Error();
      parsed = JSON.parse(text.slice(at));
    } catch {
      throw new ImportError(`${file}: not JSON; it must be what \`wrangler d1 execute --json\` printed, and all of it`);
    }
  }
  const sets: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  if (sets.length !== 1) throw new ImportError(`${file}: ${sets.length} results; one is expected, of one SELECT`);
  const set = sets[0] as { results?: unknown; success?: unknown; error?: unknown } | null;
  if (!set || typeof set !== "object" || set.success !== true || !Array.isArray(set.results)) {
    throw new ImportError(`${file}: not the result of a query that succeeded${set && typeof set === "object" && "error" in set ? " (it holds an error; the query was refused)" : ""}`);
  }
  for (const row of set.results) {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new ImportError(`${file}: a result that is not a row with named columns`);
  }
  return set.results as Row[];
}

/**
 * The placeholder a value is bound through. D1 printed the row as JSON, where SQLite's INTEGER and REAL are one
 * kind of number: a whole number is stored as an INTEGER again (the adapter would bind it as a REAL, as D1 binds
 * every number), anything else as it is. A BLOB comes as an array of byte values, which the adapter takes.
 */
function placeholder(value: unknown, where: () => string): string {
  if (value === null || typeof value === "string") return "?";
  if (typeof value === "number") {
    if (!Number.isInteger(value)) return "?";
    // Beyond 2^53 the number in the file is no longer the number that was in the database.
    if (!Number.isSafeInteger(value)) throw new ImportError(`${where()}: a whole number too large for JSON to carry exactly`);
    return "CAST(? AS INTEGER)";
  }
  if (Array.isArray(value) && value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return "?";
  throw new ImportError(`${where()}: a value that is not text, a number, null or bytes`);
}

function insertRow(db: NodeD1Database, table: string, columns: string[], row: Row, where: () => string): number {
  const marks = columns.map((c) => placeholder(row[c], () => `${where()}, column ${c}`));
  try {
    return db.execute(`INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")}) VALUES (${marks.join(", ")})`, columns.map((c) => row[c])).meta.changes;
  } catch (e) {
    throw new ImportError(`${where()}: could not be inserted: ${safe(e)}`);
  }
}

function jsonSource(dir: string): Source {
  const tables = new Map<string, Row[]>();
  const other: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.isFile() && entry.name.endsWith(".json")) tables.set(entry.name.slice(0, -5), readRows(join(dir, entry.name), entry.name));
    else other.push(entry.name);
  }
  if (tables.size === 0) throw new ImportError(`${dir}: no .json file in it; one is expected for each table, named <table>.json`, true);
  const where = (table: string, i: number) => () => `${table}.json, row ${i + 1}`;
  /** The columns the file's rows have, in the order of the first row. */
  const columnsOf = (rows: Row[]): string[] => [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return {
    kind: "json",
    statements: 0,
    files: tables.size,
    progress(scratch) {
      (tables.get("d1_migrations") ?? []).forEach((row, i) => insertRow(scratch, "d1_migrations", ["id", "name", "applied_at"].filter((c) => c in row), row, where("d1_migrations", i)));
      (tables.get("sqlite_sequence") ?? []).forEach((row, i) => insertRow(scratch, "sequence", ["name", "seq"], row, where("sqlite_sequence", i)));
    },
    check(ref) {
      const differences: string[] = [];
      for (const [name, rows] of tables) {
        if (ref.reasonToSkip(name)) continue;
        const mine = ref.columns.get(name);
        if (!mine) throw new ImportError(`${name}.json: the table ${name} is in no migration; its rows would have nowhere to go`);
        if (rows.length === 0) continue;
        const theirs = columnsOf(rows);
        const extra = theirs.filter((c) => !mine.includes(c));
        const missing = mine.filter((c) => !theirs.includes(c));
        if (extra.length > 0) differences.push(`${name}.json has columns the migrations do not make: ${extra.join(", ")} (left out)`);
        if (missing.length > 0) differences.push(`${name}.json lacks columns the migrations make: ${missing.join(", ")} (they get their default)`);
        const uneven = rows.findIndex((r) => Object.keys(r).length !== theirs.length);
        if (uneven >= 0) throw new ImportError(`${name}.json, row ${uneven + 1}: not the columns of the other rows`);
      }
      for (const name of ref.dataTables) if (!tables.has(name)) differences.push(`the table ${name} has no file ${name}.json: its rows are missing`);
      return differences;
    },
    load(db, ref, inserted, skip) {
      if (other.length > 0) skip("entries of the directory that are not .json files", other.length);
      for (const [name, rows] of tables) {
        const reason = ref.reasonToSkip(name);
        if (reason) {
          skip(reason, rows.length);
          continue;
        }
        const mine = ref.columns.get(name)!;
        const columns = rows.length > 0 ? columnsOf(rows).filter((c) => mine.includes(c)) : [];
        let n = 0;
        rows.forEach((row, i) => (n += insertRow(db, name, columns, row, where(name, i))));
        inserted[name] = n;
      }
    },
    compare(db) {
      // D1 answers `SELECT * FROM notes_fts` although it cannot export the table. When that file was written too,
      // it says whether production's index held what the notes hold. The index written from the notes stays.
      const notes: string[] = [];
      for (const [name, { columns }] of Object.entries(VIRTUAL_TABLES)) {
        const theirs = tables.get(name);
        if (!theirs) continue;
        const key = (row: Row): string => JSON.stringify(columns.map((c) => row[c] ?? null));
        const count = (rows: Row[]): Map<string, number> => {
          const m = new Map<string, number>();
          for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + 1);
          return m;
        };
        const a = count(theirs);
        const b = count(db.execute<Row>(`SELECT ${columns.map(quote).join(", ")} FROM ${quote(name)}`, []).results);
        let onlyTheirs = 0;
        let onlyMine = 0;
        for (const [k, n] of a) onlyTheirs += Math.max(0, n - (b.get(k) ?? 0));
        for (const [k, n] of b) onlyMine += Math.max(0, n - (a.get(k) ?? 0));
        notes.push(
          onlyTheirs + onlyMine === 0
            ? `${name}.json: its ${theirs.length} rows are the rows written again from the source table`
            : `${name}.json: ${onlyTheirs} of its ${theirs.length} rows are not among the rows written again from the source table, and ${onlyMine} of those are not in it (kept: the rows written again)`,
        );
      }
      return notes;
    },
  };
}

/**
 * Reads the export at `exportPath` and writes the database to `outPath`. The export is an SQL file, or a
 * directory with one JSON file for each table. Nothing exists at `outPath` until the whole import has passed its
 * checks: the work is done in `<outPath>.importing`, which is renamed at the end and removed when anything fails.
 * The server must not be running on `outPath`.
 */
export function importD1(exportPath: string, outPath: string, migrations: Migration[], options: ImportOptions = {}): ImportReport {
  refuseExisting(outPath, options.overwrite === true);
  const source = statSync(exportPath).isDirectory() ? jsonSource(exportPath) : sqlSource(exportPath);
  const skipped: Record<string, number> = {};
  const skip: Skip = (reason, n = 1) => void (skipped[reason] = (skipped[reason] ?? 0) + n);

  // 1. Where production stood: the rows of d1_migrations, read through a database of their own.
  const scratch = new NodeD1Database(":memory:");
  scratch.script(MIGRATIONS_TABLE);
  scratch.script("CREATE TABLE sequence (name, seq)");
  let appliedBefore: string[];
  let sequences: { name: string; seq: number }[];
  try {
    source.progress(scratch);
    appliedBefore = scratch.execute<{ name: string }>("SELECT name FROM d1_migrations ORDER BY id", []).results.map((r) => r.name);
    sequences = scratch.execute<{ name: string; seq: number }>("SELECT name, max(seq) AS seq FROM sequence GROUP BY name", []).results;
  } finally {
    scratch.close();
  }
  if (appliedBefore.length === 0) {
    throw new ImportError(
      source.kind === "sql"
        ? "the export has no rows of d1_migrations: which migrations the data belongs to is not known (was the table left out of --table?)"
        : "the export has no rows of d1_migrations (d1_migrations.json): which migrations the data belongs to is not known",
    );
  }
  const known = new Map(migrations.map((m) => [m.name, m]));
  const unknown = appliedBefore.filter((name) => !known.has(name));
  if (unknown.length > 0) throw new ImportError(`the export has migrations this code does not: ${unknown.join(", ")}`);
  // Which files ran is what counts, not how far the numbers go: production has 0001..0009 and 0013, and 0010..0012
  // are still to come. A file the export does not name was not run, wherever its number lies; it is applied below.
  const applied = migrations.filter((m) => appliedBefore.includes(m.name));

  // 2. The schema those migrations make, to compare the export with.
  const reference = new NodeD1Database(":memory:");
  reference.script(MIGRATIONS_TABLE);
  for (const m of applied) reference.script(m.queries.join(";\n"));
  const schema = schemaOf(reference);
  const virtual = schema.filter((e) => e.type === "table" && /^CREATE\s+VIRTUAL\s+TABLE/i.test(e.sql ?? "")).map((e) => e.name);
  const shadow = (name: string): boolean => virtual.some((v) => name === v || name.startsWith(`${v}_`));
  const dataTables = schema.filter((e) => e.type === "table" && !shadow(e.name)).map((e) => e.name);
  const columns = new Map(dataTables.map((name) => [name, reference.execute<{ name: string }>(`PRAGMA table_info(${quote(name)})`, []).results.map((c) => c.name)]));
  reference.close();
  for (const name of virtual) {
    if (!VIRTUAL_TABLES[name]) throw new ImportError(`the migrations create the virtual table ${name}, and this import does not know how to fill it`);
  }
  const ref: Reference = {
    byName: new Map(schema.map((e) => [e.name, e])),
    dataTables,
    virtual,
    columns,
    shadow,
    reasonToSkip(name) {
      if (name.startsWith("_cf_")) return "tables of D1 itself (_cf_...)";
      if (/^sqlite_stat\d$/.test(name)) return "planner statistics (sqlite_stat, ANALYZE)";
      if (name === "sqlite_schema" || name === "sqlite_master") return "virtual table registered through sqlite_schema";
      if (name === "sqlite_sequence") return "sqlite_sequence (taken over at the end)";
      if (shadow(name)) return "full-text table and its shadow tables (written again from notes)";
      return undefined;
    },
  };
  const differences = source.check(ref);
  if (differences.length > 0 && !options.allowSchemaDifference) {
    throw new ImportError(`the export is not what the migrations make (--allow-schema-difference goes on anyway):\n  ${differences.join("\n  ")}`);
  }

  // 3. The new database, in a file of its own until it is whole.
  const work = `${outPath}.importing`;
  for (const p of [work, `${work}-wal`, `${work}-shm`]) rmSync(p, { force: true });
  // The file holds what the export holds: for its owner only, from its first byte, whatever the umask is. SQLite
  // gives the write-ahead log beside it the mode of the file.
  closeSync(openSync(work, "wx", 0o600));
  chmodSync(work, 0o600);
  const db = new NodeD1Database(work);
  try {
    db.script(MIGRATIONS_TABLE);
    for (const m of applied) db.script(m.queries.join(";\n"));
    const inserted: Record<string, number> = {};
    db.execute("PRAGMA foreign_keys = OFF", []);
    db.execute("BEGIN IMMEDIATE", []);
    source.load(db, ref, inserted, skip);
    for (const { name, seq } of sequences) {
      if (!dataTables.includes(name)) continue;
      const now = db.execute<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = ?", [name]).results[0];
      // The adapter binds every number as a REAL, as D1 does; the counter is an integer.
      if (!now) db.execute("INSERT INTO sqlite_sequence (name, seq) VALUES (?, CAST(? AS INTEGER))", [name, seq]);
      else if (now.seq < seq) db.execute("UPDATE sqlite_sequence SET seq = CAST(? AS INTEGER) WHERE name = ?", [seq, name]);
    }
    const rebuilt: Record<string, number> = {};
    for (const name of virtual) rebuilt[name] = db.execute(VIRTUAL_TABLES[name]!.fill, []).meta.changes;
    const notes = source.compare(db);
    // Today's schema declares no foreign key, so there is nothing for this to find; it is here for the day one is.
    const broken = db.execute<{ table: string; rowid: number; parent: string }>("PRAGMA foreign_key_check", []).results;
    if (broken.length > 0) {
      const shown = broken.slice(0, 20).map((b) => `${b.table} row ${b.rowid} points to a row of ${b.parent} that is not there`);
      throw new ImportError(`${broken.length} rows break a foreign key:\n  ${shown.join("\n  ")}`);
    }
    db.execute("COMMIT", []);
    db.execute("PRAGMA foreign_keys = ON", []);

    // 4. Every row of the export that was inserted is a row that is there, before any later migration touches them.
    const count = (name: string): number => db.execute<{ n: number }>(`SELECT count(*) AS n FROM ${quote(name)}`, []).results[0]!.n;
    for (const name of dataTables) {
      if (count(name) !== (inserted[name] ?? 0)) {
        throw new ImportError(`${name}: ${inserted[name] ?? 0} rows were inserted and ${count(name)} are there`);
      }
    }

    // 5. The migrations that production had not run yet: every file d1_migrations does not name.
    const appliedNow = applyMigrations(db, migrations);

    const integrity = db.execute<{ integrity_check: string }>("PRAGMA integrity_check", []).results.map((r) => r.integrity_check);
    if (integrity.length !== 1 || integrity[0] !== "ok") throw new ImportError(`integrity check: ${integrity.length} findings, the first: ${integrity[0]}`);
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
    return {
      source: source.kind, statements: source.statements, files: source.files, appliedBefore, appliedNow, skipped,
      schemaDifferences: differences, rows, rebuilt, notes, bytes: statSync(outPath).size,
    };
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
  lines.push(`export: ${exportPath} (${report.source === "sql" ? `${report.statements} statements` : `${report.files} files, one for each table`})`);
  lines.push(`migrations applied in the export (${report.appliedBefore.length}): ${report.appliedBefore.join(", ")}`);
  lines.push(`migrations applied now (${report.appliedNow.length}): ${report.appliedNow.join(", ") || "none"}`);
  lines.push("not run:");
  for (const [reason, n] of Object.entries(report.skipped).sort()) lines.push(`  ${String(n).padStart(7)}  ${reason}`);
  if (report.schemaDifferences.length > 0) {
    lines.push("schema differences (allowed by --allow-schema-difference):");
    for (const d of report.schemaDifferences) lines.push(`  ${d}`);
  } else {
    lines.push(report.source === "sql" ? "schema: every table of the export is as the migrations make it, and none is missing" : "schema: every file has the columns of its table, and no table is without its file");
  }
  for (const note of report.notes) lines.push(note);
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

const USAGE = `usage: node dist/import-d1.mjs <export> <out.sqlite> [--migrations <dir>] [--overwrite] [--allow-schema-difference]
       node dist/import-d1.mjs --print-tables [--migrations <dir>]
       node dist/import-d1.mjs --print-names [--migrations <dir>]

  <export>       either a file of SQL written by \`wrangler d1 export\` (D1's format or sqlite3_cli_only),
                 or a directory with one file <table>.json for each table, each the output of
                 \`wrangler d1 execute <db> --remote --json --command "SELECT * FROM <table>"\`
  <out.sqlite>   the database file to write (core.sqlite of the data directory). Refused when it is already there.
                 Written with mode 0600.
  --migrations   the migrations directory (default: ./migrations)
  --overwrite    replace <out.sqlite>. The server must not be running on it.
  --allow-schema-difference
                 go on although the export's tables are not what the migrations make
  --print-tables prints the \`--table\` arguments for \`wrangler d1 export\`: every table but the full-text one,
                 which D1 cannot export
  --print-names  prints the same tables one to a line: the tables to write a <table>.json for

The export holds credentials, sign-in codes and everything the users saved: treat it as a secret and delete it
when the import is done. This tool prints table names, column names and counts, never a row.`;

/** The command line. Returns the exit status: 0 done, 1 the import failed, 2 it was not started. */
export function main(argv: string[], print: (line: string) => void = console.log): number {
  const paths: string[] = [];
  const options: ImportOptions = {};
  let dir = "migrations";
  let printTables = false;
  let printNames = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--overwrite") options.overwrite = true;
    else if (a === "--print-tables") printTables = true;
    else if (a === "--print-names") printNames = true;
    else if (a === "--allow-schema-difference") options.allowSchemaDifference = true;
    else if (a === "--migrations" && argv[i + 1]) dir = argv[++i]!;
    else if (a.startsWith("-")) return print(USAGE), 2;
    else paths.push(a);
  }
  if (printTables && paths.length === 0) {
    print(exportTables(readMigrations(dir)).map((name) => `--table ${name}`).join(" "));
    return 0;
  }
  if (printNames && paths.length === 0 && !printTables) {
    for (const name of exportTables(readMigrations(dir))) print(name);
    return 0;
  }
  if (paths.length !== 2 || printTables || printNames) return print(USAGE), 2;
  const [exportPath, outPath] = paths as [string, string];
  try {
    readable(exportPath);
    const report = importD1(exportPath, outPath, readMigrations(dir), options);
    print(formatReport(report, exportPath, outPath));
    return 0;
  } catch (e) {
    if (e instanceof ImportError) {
      print(`import failed: ${e.message}`);
      return e.notStarted ? 2 : 1;
    }
    // Not one of this tool's own: no stack, and of the message only what cannot be a row. An error of the file
    // system names a path and nothing else; one of SQLite goes through safe().
    const failed = e as NodeJS.ErrnoException & { errcode?: number };
    if (typeof failed?.code === "string" && typeof failed.syscall === "string" && /^E[A-Z]+$/.test(failed.code)) {
      print(`import failed: ${failed.message}`);
      return 1;
    }
    if (typeof failed?.errcode === "number") {
      print(`import failed: ${safe(e)}`);
      return 1;
    }
    throw e;
  }
}

/**
 * The export must be there and open to the user this runs as, before anything is started. In a container the tool
 * runs as the service's user, and a file copied to the server by root with mode 600 is not that user's to read.
 */
function readable(exportPath: string): void {
  const denied = (path: string) =>
    new ImportError(
      `${path}: permission denied for uid ${process.getuid?.() ?? "?"}: the export, and the directories it is in, must be readable by the user this runs as`,
      true,
    );
  let directory: boolean;
  try {
    directory = statSync(exportPath).isDirectory();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new ImportError(`${exportPath}: no such file or directory`, true);
    if (code === "EACCES") throw denied(exportPath);
    throw e;
  }
  try {
    accessSync(exportPath, directory ? constants.R_OK | constants.X_OK : constants.R_OK);
    if (directory) {
      for (const name of readdirSync(exportPath)) if (name.endsWith(".json")) accessSync(join(exportPath, name), constants.R_OK);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EACCES") throw denied((e as NodeJS.ErrnoException).path ?? exportPath);
    throw e;
  }
}
