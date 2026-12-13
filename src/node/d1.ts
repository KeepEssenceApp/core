// The D1 interface over a local SQLite file, for running the core on Node.
//
// The rest of the code keeps calling `env.DB.prepare(...).bind(...).first()/run()/all()/raw()` and `env.DB.batch()`
// exactly as it does on Workers. What D1 does that plain SQLite drivers do not is reproduced here, measured against
// the D1 of the Workers test runtime:
//   - every JavaScript number is bound as a REAL (so `? / 2` with 7 is 3.5), booleans as 1 or 0;
//   - undefined, bigint and plain objects are refused with D1_TYPE_ERROR;
//   - BLOBs come back as arrays of numbers, integers beyond 2^53 as the nearest number, infinities as null;
//   - a statement is compiled when it runs, so a mistake in the SQL rejects the promise instead of throwing;
//   - a batch is one transaction: all of it or none of it;
//   - foreign keys are on, double-quoted string literals are accepted.
// Not reproduced: `meta.rows_read`, `meta.rows_written` and `meta.size_after` (SQLite does not report them through
// this driver).
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { backup, DatabaseSync, type StatementSync, type SQLInputValue } from "node:sqlite";

type Row = Record<string, unknown>;

interface Meta {
  served_by: string;
  duration: number;
  changes: number;
  last_row_id: number;
  changed_db: boolean;
}

interface Result<T = Row> {
  success: true;
  meta: Meta;
  results: T[];
}

const PRIMARY: Record<number, string> = {
  1: "SQLITE_ERROR", 2: "SQLITE_INTERNAL", 3: "SQLITE_PERM", 4: "SQLITE_ABORT", 5: "SQLITE_BUSY", 6: "SQLITE_LOCKED",
  7: "SQLITE_NOMEM", 8: "SQLITE_READONLY", 9: "SQLITE_INTERRUPT", 10: "SQLITE_IOERR", 11: "SQLITE_CORRUPT",
  12: "SQLITE_NOTFOUND", 13: "SQLITE_FULL", 14: "SQLITE_CANTOPEN", 15: "SQLITE_PROTOCOL", 16: "SQLITE_EMPTY",
  17: "SQLITE_SCHEMA", 18: "SQLITE_TOOBIG", 19: "SQLITE_CONSTRAINT", 20: "SQLITE_MISMATCH", 21: "SQLITE_MISUSE",
  22: "SQLITE_NOLFS", 23: "SQLITE_AUTH", 24: "SQLITE_FORMAT", 25: "SQLITE_RANGE", 26: "SQLITE_NOTADB",
};
const CONSTRAINT: Record<number, string> = {
  275: "SQLITE_CONSTRAINT_CHECK", 531: "SQLITE_CONSTRAINT_COMMITHOOK", 787: "SQLITE_CONSTRAINT_FOREIGNKEY",
  1043: "SQLITE_CONSTRAINT_FUNCTION", 1299: "SQLITE_CONSTRAINT_NOTNULL", 1555: "SQLITE_CONSTRAINT_PRIMARYKEY",
  1811: "SQLITE_CONSTRAINT_TRIGGER", 2067: "SQLITE_CONSTRAINT_UNIQUE", 2323: "SQLITE_CONSTRAINT_VTAB",
  2579: "SQLITE_CONSTRAINT_ROWID", 2835: "SQLITE_CONSTRAINT_PINNED", 3091: "SQLITE_CONSTRAINT_DATATYPE",
};

function d1Error(kind: string, message: string): Error {
  return new Error(`${kind}: ${message}`, { cause: new Error(message) });
}

/** An error of the driver, worded the way D1 words it. */
function translate(e: unknown): Error {
  if (!(e instanceof Error)) return d1Error("D1_ERROR", String(e));
  if (/^D1_[A-Z_]+: /.test(e.message)) return e;
  const code = (e as { errcode?: number }).errcode;
  if (typeof code !== "number") return d1Error("D1_ERROR", e.message);
  const primary = PRIMARY[code & 0xff] ?? "SQLITE_ERROR";
  const extended = CONSTRAINT[code];
  return d1Error("D1_ERROR", `${e.message}: ${primary}${extended ? ` (extended: ${extended})` : ""}`);
}

function bindable(value: unknown): SQLInputValue {
  if (value === null) return null;
  switch (typeof value) {
    case "number":
    case "string":
      return value;
    case "boolean":
      return value ? 1 : 0;
    case "object":
      if (value instanceof ArrayBuffer) return new Uint8Array(value);
      if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      // D1 takes an array of byte values as a BLOB too.
      if (Array.isArray(value) && value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return new Uint8Array(value);
  }
  throw d1Error("D1_TYPE_ERROR", `Type '${typeof value}' not supported for value '${String(value)}'`);
}

function readable(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value instanceof Uint8Array) return Array.from(value);
  return value;
}

/**
 * How many values the statement takes (`?` and `?NNN`), and whether more than one statement is in the text.
 * String literals, quoted names and comments are skipped.
 */
function shape(sql: string): { parameters: number; several: boolean } {
  let parameters = 0;
  let ended = false;
  let several = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]!;
    if (c === "'" || c === '"' || c === "`") {
      for (i++; i < sql.length; i++) {
        if (sql[i] !== c) continue;
        if (sql[i + 1] === c) i++;
        else break;
      }
    } else if (c === "[") {
      i = sql.indexOf("]", i);
      if (i < 0) break;
    } else if (c === "-" && sql[i + 1] === "-") {
      i = sql.indexOf("\n", i);
      if (i < 0) break;
      continue;
    } else if (c === "/" && sql[i + 1] === "*") {
      i = sql.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
      continue;
    } else if (c === ";") {
      ended = true;
      continue;
    } else if (c === "?") {
      const digits = /^\d+/.exec(sql.slice(i + 1, i + 12))?.[0];
      parameters = digits ? Math.max(parameters, Number(digits)) : parameters + 1;
      if (digits) i += digits.length;
    } else if (/\s/.test(c)) {
      continue;
    }
    if (ended) several = true;
  }
  return { parameters, several };
}

const CACHE_MAX = 500;

/** How long a statement waits for another connection's lock before it fails with "database is locked". */
const BUSY_TIMEOUT_MS = 5000;
const SQLITE_BUSY = 5;
const pause = new Int32Array(new SharedArrayBuffer(4));

/**
 * `PRAGMA journal_mode = WAL`, waiting for the lock as long as any other statement does.
 *
 * On a file that is in WAL mode already this is a read, and `busy_timeout` covers it. On one that is not (it was
 * just created, or the import made it) the change needs the file to itself, and SQLite does not wait there: two
 * processes that open such a file at the same instant both hold it for reading, each asks to be alone with it, and
 * the one that asked second is told "database is locked" at once, whatever `busy_timeout` says (waiting would be a
 * deadlock: the first is waiting for the second to let go). The failed statement does let go, so the first goes
 * on, and asking again a moment later finds the file in WAL mode or free (core#74).
 */
function toWal(db: DatabaseSync): void {
  const until = Date.now() + BUSY_TIMEOUT_MS;
  for (let wait = 1; ; wait = Math.min(wait * 2, 50)) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (e) {
      // The primary code: SQLITE_BUSY_RECOVERY and the like are 5 in the low byte.
      if ((Number((e as { errcode?: number }).errcode) & 0xff) !== SQLITE_BUSY || Date.now() >= until) throw e;
      Atomics.wait(pause, 0, 0, wait);
    }
  }
}

export class NodeD1Database {
  #db: DatabaseSync;
  #path: string;
  #cache = new Map<string, { statement: StatementSync; parameters: number; columns: string[] }>();
  #counters!: StatementSync;
  #changes!: StatementSync;
  #commits = 0;
  #inTransaction = false;

  constructor(path: string) {
    this.#path = path;
    this.#db = this.#open();
  }

  #open(): DatabaseSync {
    const db = new DatabaseSync(this.#path, { enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: true });
    if (this.#path !== ":memory:") {
      // First, before anything that takes a lock: without it `journal_mode` below does not wait, and a process that
      // opens the file while another one is opening or closing it (two servers side by side in an upgrade) fails
      // with "database is locked" (test-node/durability.test.ts).
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      toWal(db);
      // FULL: the log is synced to the disk at every commit, so a commit that was answered is still there after a
      // power cut or a crash of the machine. With NORMAL the log is synced only at a checkpoint: safe when the
      // process is killed, but the last commits can be rolled back when the machine goes down, and those are saves
      // that were answered 201. The setting belongs to the connection, not to the file: every connection that
      // writes says it for itself (the driver's own default is FULL as well, which is what the tools that open the
      // file directly, like settleDatabase below, write with).
      db.exec("PRAGMA synchronous = FULL");
    }
    // What a DELETE takes out, and what an UPDATE replaces, is overwritten with zeros in the file as it is removed
    // (core#141). Without this the bytes stay in the pages SQLite has freed until something else happens to be
    // written over them, and a backup copies pages as they are: an item its owner deleted (the "undo" of a save:
    // what was saved may be a password) would travel on in every backup of the database. Like `synchronous`, the
    // setting belongs to the connection and not to the file: every connection that deletes says it for itself. No
    // VACUUM is involved and nothing already in the file is rewritten: what was freed before this was set stays as
    // it is until its page is used again. The log is another matter: the pages a row was first written to stay in
    // `-wal` until the log is emptied, which is what emptyLog below is for (src/node/log.ts asks for it after a
    // user's delete).
    db.exec("PRAGMA secure_delete = ON");
    this.#cache.clear();
    this.#counters = db.prepare("SELECT total_changes() AS total, last_insert_rowid() AS rowid");
    this.#changes = db.prepare("SELECT changes() AS n");
    return db;
  }

  /** Tests only: an empty database again, behind the same object. */
  reset(): void {
    if (this.#path !== ":memory:") throw new Error("only an in-memory database can be reset");
    this.#db.close();
    this.#db = this.#open();
  }

  close(): void {
    this.#db.close();
  }

  /** How this connection writes, as SQLite reports it: the journal mode, and `synchronous` as its number (2 is FULL). */
  durability(): { journalMode: string; synchronous: number } {
    const one = (sql: string) => Object.values(this.#db.prepare(sql).get() ?? {})[0];
    return { journalMode: String(one("PRAGMA journal_mode")), synchronous: Number(one("PRAGMA synchronous")) };
  }

  /** Whether what this connection deletes is overwritten in the file as it goes (`PRAGMA secure_delete`), as SQLite reports it. */
  secureDelete(): boolean {
    return Number(Object.values(this.#db.prepare("PRAGMA secure_delete").get() ?? {})[0]) === 1;
  }

  /**
   * Folds the log beside the file (`-wal`) into the file and cuts the log to nothing (`PRAGMA wal_checkpoint(TRUNCATE)`).
   * True when that was done: the log is then 0 bytes long, and what it held is in the file as it is now. False when
   * another connection was in the way (one that is reading, from this process or another, or one that is writing):
   * the log is then as long as it was, and whoever asked asks again later.
   *
   * Never waits. For this one statement `busy_timeout` is 0: with the 5 s every other statement waits, a connection
   * that is reading would hold this one, and with it everything else this process does (the driver is synchronous),
   * for those 5 s (measured on Node 26.14.0: 5.2 s, and still not done). Not to be called inside a transaction of
   * this connection: SQLite refuses it there ("database table is locked"), and that is thrown.
   */
  emptyLog(): boolean {
    if (this.#path === ":memory:") return true;
    this.#db.exec("PRAGMA busy_timeout = 0");
    try {
      // `busy` is 1 when the checkpoint could not be completed; SQLite answers that in the row, not as an error.
      const row = this.#db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number | bigint } | undefined;
      return row !== undefined && Number(row.busy) === 0;
    } finally {
      this.#db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    }
  }

  /**
   * How many commits of this connection changed the database: a batch or a script that changed something, or one
   * statement on its own that did. Each is one sync to the disk; a read, or a write that changes no row, is none.
   * For tests and measurements: nothing in the service decides by it.
   */
  commits(): number {
    return this.#commits;
  }

  #total(): number {
    return Number((this.#counters.get() as { total: number }).total);
  }

  prepare(sql: string): NodeD1Statement {
    return new NodeD1Statement(this, sql, []);
  }

  async batch<T = Row>(statements: NodeD1Statement[]): Promise<Result<T>[]> {
    if (statements.length === 0) throw d1Error("D1_ERROR", "No SQL statements detected.");
    // Everything below is synchronous: nothing else can run between BEGIN and COMMIT.
    this.#db.exec("BEGIN IMMEDIATE");
    this.#inTransaction = true;
    try {
      const before = this.#total();
      const out = statements.map((s) => this.execute<T>(s.sql, s.values));
      const changed = this.#total() !== before;
      this.#db.exec("COMMIT");
      if (changed) this.#commits++;
      return out;
    } catch (e) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {}
      throw translate(e);
    } finally {
      this.#inTransaction = false;
    }
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    const started = Date.now();
    const count = sql.split("\n").filter((line) => line.trim() !== "").length;
    try {
      this.script(sql);
    } catch (e) {
      const t = translate(e);
      throw d1Error("D1_EXEC_ERROR", t.message.replace(/^D1_ERROR: /, ""));
    }
    return { count, duration: Date.now() - started };
  }

  /**
   * Holds the write lock from before `work` starts until it has ended: what it reads cannot be changed by another
   * connection before it writes, and a connection that asks for the lock meanwhile waits (`busy_timeout`) and then
   * sees what was written. `run` is a script inside the same transaction. All of it or none of it.
   */
  locked<T>(work: (run: (sql: string) => void) => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    let out: T;
    try {
      out = work((sql) => this.#db.exec(sql));
      this.#db.exec("COMMIT");
    } catch (e) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {}
      throw translate(e);
    }
    return out;
  }

  /** A script of several statements, all of it or none of it. */
  script(sql: string): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.exec(sql);
      this.#db.exec("COMMIT");
      // A script is a migration: it changes the schema, which the count of changed rows does not show.
      this.#commits++;
    } catch (e) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {}
      throw translate(e);
    }
  }

  #statement(sql: string) {
    let entry = this.#cache.get(sql);
    if (entry) return entry;
    const { parameters, several } = shape(sql);
    // D1 runs every statement of the text and answers with the last one's rows; this driver would run the first
    // and drop the rest without a word. Nothing in the core does it, so it is refused instead of half done.
    if (several) throw d1Error("D1_ERROR", "Several statements in one prepare() are not supported on Node; use batch().");
    const statement = this.#db.prepare(sql);
    statement.setReadBigInts(true);
    statement.setReturnArrays(true);
    entry = { statement, parameters, columns: statement.columns().map((c) => c.name) };
    if (this.#cache.size >= CACHE_MAX) this.#cache.delete(this.#cache.keys().next().value!);
    this.#cache.set(sql, entry);
    return entry;
  }

  #run(sql: string, values: unknown[], arrays: boolean): { meta: Meta; rows: unknown[]; columns: string[] } {
    const started = Date.now();
    const bound = values.map(bindable);
    const { statement, parameters, columns } = this.#statement(sql);
    if (bound.length !== parameters) throw d1Error("D1_ERROR", "Wrong number of parameter bindings for SQL query.");
    let changes = 0;
    let rowid: number;
    let rows: unknown[] = [];
    {
      if (columns.length === 0) {
        const done = statement.run(...bound);
        changes = Number(done.changes);
        rowid = Number(done.lastInsertRowid);
      } else {
        // Rows come back: a SELECT, or a write with RETURNING. Only a write moves the total.
        const before = Number((this.#counters.get() as { total: number }).total);
        const raw = statement.all(...bound) as unknown as unknown[][];
        const after = this.#counters.get() as { total: number; rowid: number };
        if (Number(after.total) !== before) changes = Number((this.#changes.get() as { n: number }).n);
        rowid = Number(after.rowid);
        rows = arrays
          ? raw.map((r) => r.map(readable))
          : raw.map((r) => {
              const row: Row = {};
              for (let i = 0; i < columns.length; i++) row[columns[i]!] = readable(r[i]);
              return row;
            });
      }
    }
    if (changes > 0 && !this.#inTransaction) this.#commits++;
    return { meta: { served_by: "node:sqlite", duration: Date.now() - started, changes, last_row_id: rowid, changed_db: changes > 0 }, rows, columns };
  }

  /** One statement, rows as objects. Synchronous; throws what the driver throws. */
  execute<T = Row>(sql: string, values: unknown[]): Result<T> {
    const { meta, rows } = this.#run(sql, values, false);
    return { success: true, meta, results: rows as T[] };
  }

  executeRaw(sql: string, values: unknown[]): { rows: unknown[][]; columns: string[] } {
    const { rows, columns } = this.#run(sql, values, true);
    return { rows: rows as unknown[][], columns };
  }
}

export class NodeD1Statement {
  readonly #db: NodeD1Database;
  readonly sql: string;
  readonly values: unknown[];

  constructor(db: NodeD1Database, sql: string, values: unknown[]) {
    this.#db = db;
    this.sql = sql;
    this.values = values;
  }

  bind(...values: unknown[]): NodeD1Statement {
    return new NodeD1Statement(this.#db, this.sql, values);
  }

  async first<T = Row>(column?: string): Promise<T | null> {
    const row = (await this.all<Row>()).results[0];
    if (row === undefined) return null;
    if (column === undefined) return row as T;
    if (!(column in row)) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`, { cause: new Error("Column not found") });
    return row[column] as T;
  }

  async run<T = Row>(): Promise<Result<T>> {
    return this.all<T>();
  }

  async all<T = Row>(): Promise<Result<T>> {
    try {
      return this.#db.execute<T>(this.sql, this.values);
    } catch (e) {
      throw translate(e);
    }
  }

  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]> {
    try {
      const { rows, columns } = this.#db.executeRaw(this.sql, this.values);
      return (options?.columnNames ? [columns, ...rows] : rows) as T[];
    } catch (e) {
      throw translate(e);
    }
  }
}

export function openDatabase(path: string): D1Database {
  return new NodeD1Database(path) as unknown as D1Database;
}

// What a backup and a restore need of SQLite (src/node/backup.ts). They are here because this file is the only one
// that touches the driver.

/**
 * The number of pages the backup copies per step: more than any database has, so the whole copy is one step.
 * SQLite's own word for "all of them" is -1, and Node 26.7 passes it on; Node 26.14 refuses it ("The
 * \"options.rate\" argument must be a positive integer"). Both refuse a number above this one. This one is taken by
 * both, and the copy is one step on both (measured on 26.7.0 and 26.14.0: no progress callback in between).
 */
const ONE_STEP = 2147483647;

/**
 * Copies the database at `source`, which a running service may be writing to, into a new file at `target`.
 *
 * This is SQLite's online backup, taken in one step (`rate: ONE_STEP`). The copy is the database as of one read
 * transaction: every commit before it, none after, never half of one. The source is in WAL mode, so the service keeps
 * writing while the copy is made. Why not the other ways:
 *   - copying core.sqlite and its -wal with `cp` can catch the two at different moments;
 *   - the same backup in batches (the driver's default, 100 pages at a time) starts over each time another connection
 *     commits, and under steady writes never ends (measured: not done after 10 s, against 0.2 s in one step);
 *   - `VACUUM INTO` gives the same snapshot but rebuilds the tables, which may renumber the rowid of a table without
 *     an INTEGER PRIMARY KEY, and the code orders `feedback` and `invites` by rowid.
 */
export async function snapshotDatabase(source: string, target: string): Promise<void> {
  const db = new DatabaseSync(source, { readOnly: true });
  // Node 26.7 settles the promise of backup() without running what waits on it: the `await` below goes on only when
  // the event loop next runs some JavaScript, and in a process with nothing else to do that is never (measured, with
  // and without a writer; test-node/backup.test.ts has the case). This timer is that JavaScript.
  const wake = setInterval(() => {}, 10);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    await backup(db, target, { rate: ONE_STEP });
  } finally {
    clearInterval(wake);
    db.close();
  }
}

export interface DatabaseSummary {
  /** "ok", or what `PRAGMA integrity_check` said instead (its first lines). */
  integrity: string;
  /** Rows of each table, by name. SQLite's own tables (sqlite_*) are left out. */
  tables: Record<string, number>;
}

/**
 * The integrity check and the row counts of a database file nobody is writing to (a backup, or a copy of one).
 * Opened as immutable: nothing is written beside it, not even the -wal and -shm of a WAL database.
 */
export function inspectDatabase(path: string): DatabaseSummary {
  const url = pathToFileURL(path);
  url.searchParams.set("immutable", "1");
  const db = new DatabaseSync(url, { readOnly: true });
  try {
    const lines = db.prepare("PRAGMA integrity_check(20)").all().map((row) => String(Object.values(row)[0]));
    const names = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
      .all()
      .map((row) => String(row.name));
    const tables: Record<string, number> = {};
    for (const name of names) {
      tables[name] = Number(db.prepare(`SELECT count(*) AS n FROM "${name.replace(/"/g, '""')}"`).get()?.n);
    }
    return { integrity: lines.join("\n"), tables };
  } finally {
    db.close();
  }
}

/**
 * The rows of one SELECT over the database at `path`, without writing anything: not to the file (it is not turned
 * into a WAL database, as opening it through NodeD1Database does) and not beside it.
 *
 * A file with no log beside it is opened as immutable. A read-only connection that is not immutable makes a `-wal`
 * and a `-shm` beside a WAL database that has none and leaves them there, and cannot open one at all in a
 * directory it may not write to (measured on Node 26.7.0: "attempt to write a readonly database"). With a log
 * beside it (a service has the database open, or one died) it is opened read-only and not immutable, so that what
 * the log holds is read too; the files it needs are there already.
 */
export function readDatabase<T = Row>(path: string, sql: string): T[] {
  const url = pathToFileURL(path);
  if (!existsSync(`${path}-wal`) && !existsSync(`${path}-journal`)) url.searchParams.set("immutable", "1");
  const db = new DatabaseSync(url, { readOnly: true });
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
}

/**
 * Folds the log of the database at `path`, which nothing has open, into the file, so that the file alone is the
 * database. A file that is no database, or a damaged one, is left as it is.
 */
export function settleDatabase(path: string): void {
  try {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
  } catch {
    // Nothing to fold in.
  }
}

/** Whether another connection, a running service, has the database at `path` open. */
export function databaseInUse(path: string): boolean {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; ROLLBACK");
    return false;
  } catch (e) {
    // SQLITE_BUSY. Anything else (not a database, damaged) is a file no service can be serving from.
    return (((e as { errcode?: number }).errcode ?? 0) & 0xff) === 5;
  } finally {
    db.close();
  }
}
