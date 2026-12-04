// Backup and restore of the data of a core on Node: the SQLite database and the directory of files.
//
// A backup is one directory, named by the UTC time it was started (20261204T031500Z), holding
//   core.sqlite     the database as of one moment (see snapshotDatabase in d1.ts for how, and why that way)
//   files/          the files, under their keys as paths; `.tmp/` (uploads still arriving) is left out
//   manifest.json   what is in it: rows per table, number and size of the files, the integrity check, the times
// It is written under a `.partial-…` name and renamed when complete: a directory with a timestamp for a name is a
// whole backup, and whatever picks backups up to send them elsewhere never sees half of one.
//
// The database is copied first, the files after. An attachment's row is marked complete only once its file is in
// place, and a file is never changed once written (its name is its SHA-256), so every attachment the copied database
// has as complete is in the copy, except one deleted while the backup ran (counted in the manifest as `vanished`).
// A file that arrived after the database was copied is in the backup while its row still says pending: the same
// state as an upload nobody confirmed.
//
// Directories are 0700 and files 0600, as in the data directory. Nothing here prints or returns a row, a file's
// content or a key: only counts, sizes, table names, paths of directories, and times.
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { databaseInUse, inspectDatabase, settleDatabase, snapshotDatabase } from "./d1";
import { RESTORE_STAGE, restoreStages } from "./data-dir";
import { realPathOf } from "./real-path";

const DATABASE = "core.sqlite";
const FILES = "files";
const MANIFEST = "manifest.json";
/** Under the files directory: uploads on their way in (see files.ts). Not part of a backup. */
const TMP = ".tmp";

export interface Manifest {
  format: 1;
  started_at: string;
  finished_at: string;
  database: {
    file: typeof DATABASE;
    bytes: number;
    integrity_check: string;
    /** Rows of each table. */
    tables: Record<string, number>;
  };
  files: {
    dir: typeof FILES;
    count: number;
    bytes: number;
    /** Files that were there when the backup listed them and deleted before it copied them. */
    vanished: number;
    /** Entries that are neither a file nor a directory (a link, a socket). The service writes none; not copied. */
    skipped: number;
  };
  node: string;
}

async function fsync(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function missing(e: unknown): boolean {
  return (e as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Whether `path` is `dir` or somewhere under it, by where the two really are: a path through a symbolic link, or
 * one that is not there yet, is still recognised.
 */
function inside(path: string, dir: string): boolean {
  const rel = relative(realPathOf(dir), realPathOf(path));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Copies the tree of regular files under `from` to `to`, which must not exist yet, leaving `.tmp` at the top out.
 * Directories that end up holding nothing are not made (the service removes empty ones too).
 */
async function copyTree(from: string, to: string): Promise<{ count: number; bytes: number; vanished: number; skipped: number }> {
  const totals = { count: 0, bytes: 0, vanished: 0, skipped: 0 };
  const made = new Set<string>();
  async function makeDir(dir: string): Promise<void> {
    if (made.has(dir)) return;
    if (dir !== to) await makeDir(dirname(dir));
    await mkdir(dir, { mode: 0o700 });
    await chmod(dir, 0o700);
    made.add(dir);
  }
  async function walk(rel: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(join(from, rel), { withFileTypes: true });
    } catch (e) {
      if (missing(e) && rel !== "") return; // a directory the service emptied and removed meanwhile
      throw e;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const path = join(rel, entry.name);
      if (rel === "" && entry.name === TMP) continue;
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.isFile()) {
        const target = join(to, path);
        await makeDir(dirname(target));
        try {
          // A reflink where the file system has them (btrfs, xfs): no second copy of the bytes on the same disk.
          await copyFile(join(from, path), target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        } catch (e) {
          if (!missing(e)) throw e;
          totals.vanished++;
          continue;
        }
        await chmod(target, 0o600);
        await fsync(target);
        totals.count++;
        totals.bytes += (await stat(target)).size;
      } else {
        totals.skipped++;
      }
    }
  }
  await makeDir(to);
  await walk("");
  for (const dir of made) await fsync(dir);
  return totals;
}

/** A file the service wrote is named by the SHA-256 of its content: `u/{user id}/{sha256}`. */
const NAMED_BY_HASH = /^[0-9a-f]{64}$/;

async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Reads every file under `dir` whose name is a SHA-256 and says how many hold something else than their name says.
 * A file with another name cannot be checked this way and is counted apart.
 */
async function checkContents(dir: string): Promise<{ checked: number; wrong: number; unnamed: number }> {
  const totals = { checked: 0, wrong: 0, unnamed: 0 };
  async function walk(at: string): Promise<void> {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (!NAMED_BY_HASH.test(entry.name)) totals.unnamed++;
      else {
        totals.checked++;
        if ((await sha256(path)) !== entry.name) totals.wrong++;
      }
    }
  }
  await walk(dir);
  return totals;
}

function timestamp(at: Date): string {
  return at.toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "");
}

/** The process must be the owner: the files directory is 0700, and what is written must belong to the service. */
async function ownedByThisUser(path: string, what: string): Promise<void> {
  const uid = process.getuid?.();
  const owner = (await stat(path)).uid;
  if (uid !== undefined && owner !== uid) {
    throw new Error(`${what} ${path} belongs to user ${owner} and this is user ${uid}: run as the user the service runs as`);
  }
}

export interface BackupOptions {
  /** The database file of the service (core.sqlite). */
  database: string;
  /** The files directory of the service. */
  files: string;
  /** The directory that holds the backups; made if missing. The backup is a new directory in it. */
  into: string;
  /** For tests: the time the backup is named by. */
  now?: Date;
  /** For tests: called once the database and the files are copied, before the second look for a restore. */
  copied?: () => void;
}

/**
 * A restore at work beside the database or the files directory, or one that stopped half way: the database may be
 * the old one and the files the new ones, or the other way round, or one of them not in place, so a backup taken
 * now is not one to trust. The server does not start on such a directory either (unfinishedRestore in data-dir.ts).
 */
function notWhileRestoring(database: string, files: string): void {
  const left = restoreStages([dirname(database), dirname(files)]);
  if (left.length === 0) return;
  throw new Error(
    `${left.join(", ")} is there: a restore into that directory is still running, or stopped half way, and the database and the files ` +
      `may not belong together. No backup was taken. If no restore is running, run the same restore command again (with --force), then back up`,
  );
}

/**
 * Takes one backup while the service runs or not. Returns where it is and its manifest. Refuses, before it makes
 * anything, while a `.restore-…` is in the directory of the database or of the files; and looks again once the copy
 * is made, for a restore that began meanwhile and is still there (one that began and ended within the copy of the
 * files is not seen).
 */
export async function backupData(options: BackupOptions): Promise<{ dir: string; manifest: Manifest }> {
  const database = resolve(options.database);
  const files = resolve(options.files);
  const into = resolve(options.into);
  const started = options.now ?? new Date();

  notWhileRestoring(database, files);
  await ownedByThisUser(database, "the database");
  await ownedByThisUser(files, "the files directory");
  if (inside(into, files)) throw new Error(`the backups cannot go inside the files directory (${files})`);

  await mkdir(into, { recursive: true, mode: 0o700 });
  const name = timestamp(started);
  const dir = join(into, name);
  const partial = join(into, `.partial-${name}`);
  if (await stat(dir).then(() => true, () => false)) throw new Error(`${dir} is already there`);
  await mkdir(partial, { mode: 0o700 }); // fails if another backup started in the same second
  await chmod(partial, 0o700);
  try {
    const copy = join(partial, DATABASE);
    await snapshotDatabase(database, copy);
    await chmod(copy, 0o600);
    await fsync(copy);
    const summary = inspectDatabase(copy);
    if (summary.integrity !== "ok") throw new Error(`the copy of the database fails the integrity check:\n${summary.integrity}`);

    const tree = await copyTree(files, join(partial, FILES));
    options.copied?.();
    notWhileRestoring(database, files); // one that began while this copied: what was copied may be half of each

    const manifest: Manifest = {
      format: 1,
      started_at: started.toISOString(),
      finished_at: new Date().toISOString(),
      database: { file: DATABASE, bytes: (await stat(copy)).size, integrity_check: summary.integrity, tables: summary.tables },
      files: { dir: FILES, ...tree },
      node: process.version,
    };
    await writeFile(join(partial, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await fsync(join(partial, MANIFEST));
    await fsync(partial);
    await rename(partial, dir);
    await fsync(into);
    return { dir, manifest };
  } catch (e) {
    await rm(partial, { recursive: true, force: true });
    throw e;
  }
}

async function readManifest(backup: string): Promise<Manifest> {
  let text: string;
  try {
    text = await readFile(join(backup, MANIFEST), "utf8");
  } catch (e) {
    if (missing(e)) throw new Error(`${backup} has no ${MANIFEST}: not a backup, or not a complete one`);
    throw e;
  }
  const manifest = JSON.parse(text) as Manifest;
  if (manifest.format !== 1 || !manifest.database?.tables || !manifest.files) {
    throw new Error(`${join(backup, MANIFEST)} is not a manifest this version reads`);
  }
  return manifest;
}

export interface RestoreOptions {
  /** A backup directory, as backupData leaves it. */
  from: string;
  /** The data directory to make: it gets core.sqlite and files/, where the service looks by default. */
  dataDir: string;
  /** Replace the database and files already in `dataDir`. Without it, a data directory that holds anything is refused. */
  force?: boolean;
  /** For tests: called before each step of the replacement, with its name; throwing stands for the process dying there. */
  step?: (name: string) => void;
}

/**
 * What a restore leaves in the data directory while it works, and for good when it dies half way. While the first
 * of the two is there the server does not start (unfinishedRestore in data-dir.ts) and no backup is taken.
 */
const STAGE = RESTORE_STAGE;
const REPLACED = ".replaced-";

/**
 * Makes a data directory the service can start on from a backup. The copy is checked against the manifest (rows per
 * table, number and size of the files, integrity) and each file against its name, the SHA-256 of its content, before
 * anything in `dataDir` is touched: until then the only thing made there is the `.restore-…` it works in, which
 * is removed when the backup is refused. Whether a service has the old database open is asked after that check.
 *
 * Replacing (`force`): the new database and files are whole and checked in `.restore-…` inside the data directory
 * first. Then, in this order: the old database's log is folded into it and removed; the new database takes the old
 * one's place in one rename; the old files move to `.replaced-…` and the new ones in, two renames; only then is
 * anything old deleted. So at every moment `core.sqlite` is a whole database, the old or the new, never one with the
 * other's log, and no file of either is gone before the new ones are in place. A restore that dies in between leaves
 * `.restore-…` (and `.replaced-…`) there: the same command again finishes the job and removes them. `.restore-…` is
 * made before anything else and removed last, so it is there for as long as the data directory is not one to
 * serve from, and the server refuses to start on it.
 */
export async function restoreData(
  options: RestoreOptions,
): Promise<{ dataDir: string; manifest: Manifest; replaced: boolean; files: { checked: number; unnamed: number } }> {
  const from = resolve(options.from);
  const dataDir = resolve(options.dataDir);
  const manifest = await readManifest(from);
  if (inside(dataDir, from) || inside(from, join(dataDir, FILES))) {
    throw new Error("the backup and the data directory cannot be inside one another");
  }

  const existing = await readdir(dataDir).catch((e) => {
    if (missing(e)) return null;
    throw e;
  });
  const replaced = existing !== null && existing.length > 0;
  if (replaced) {
    if (!options.force) {
      throw new Error(`${dataDir} is not empty (${existing.length} entries): nothing was changed. To replace its database and files, say --force`);
    }
    await ownedByThisUser(dataDir, "the data directory");
  }
  if (existing === null) {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await chmod(dataDir, 0o700);
  }

  // A name no earlier restore has used, also one that died in this very second (0700, as mkdtemp makes it).
  const stage = await mkdtemp(join(dataDir, `${STAGE}${timestamp(new Date())}-`));
  const aside = join(dataDir, basename(stage).replace(STAGE, REPLACED));
  const step = options.step ?? (() => {});
  let replacing = false;
  try {
    const database = join(stage, DATABASE);
    await copyFile(join(from, DATABASE), database, constants.COPYFILE_EXCL);
    await chmod(database, 0o600);
    await fsync(database);
    const tree = await copyTree(join(from, FILES), join(stage, FILES));

    const summary = inspectDatabase(database);
    const problems: string[] = [];
    if (summary.integrity !== "ok") problems.push(`the database fails the integrity check:\n${summary.integrity}`);
    const names = new Set([...Object.keys(manifest.database.tables), ...Object.keys(summary.tables)]);
    for (const table of [...names].sort()) {
      const want = manifest.database.tables[table];
      const have = summary.tables[table];
      if (want !== have) problems.push(`table ${table}: ${have ?? "missing"} rows, the manifest says ${want ?? "no such table"}`);
    }
    if (tree.count !== manifest.files.count || tree.bytes !== manifest.files.bytes) {
      problems.push(`files: ${tree.count} (${tree.bytes} bytes), the manifest says ${manifest.files.count} (${manifest.files.bytes} bytes)`);
    }
    const contents = await checkContents(join(stage, FILES));
    if (contents.wrong > 0) {
      problems.push(`files: ${contents.wrong} of ${contents.checked} hold something else than their name, the SHA-256 of the content, says`);
    }
    if (problems.length > 0) throw new Error(`the backup does not match its manifest; nothing was changed:\n${problems.join("\n")}`);

    await fsync(stage);
    // Asked only now, when the backup is known to be good and the next step is the replacement: asking opens the
    // old database, and where nothing else has it open that folds its log into the file. A backup that is refused
    // has left the old database, its log included, byte for byte as it was.
    if (existing?.includes(DATABASE) && databaseInUse(join(dataDir, DATABASE))) {
      throw new Error(`the database in ${dataDir} is open in another process: stop the service first. Nothing was changed`);
    }
    replacing = true;
    step("log");
    // The old database's -wal and -shm must not stay beside the new one: SQLite would read them as the new one's.
    if (existing?.includes(DATABASE)) settleDatabase(join(dataDir, DATABASE));
    for (const old of [`${DATABASE}-wal`, `${DATABASE}-shm`]) await rm(join(dataDir, old), { force: true });
    step("database");
    await rename(database, join(dataDir, DATABASE));
    step("files out");
    if (existing?.includes(FILES)) {
      await mkdir(aside, { mode: 0o700 });
      await rename(join(dataDir, FILES), join(aside, FILES));
    }
    step("files in");
    await rename(join(stage, FILES), join(dataDir, FILES));
    await fsync(dataDir);
    step("clean");
    // The old files, and what an earlier restore that died left: its copy and the files it had moved aside.
    for (const name of existing ?? []) {
      if (name.startsWith(STAGE) || name.startsWith(REPLACED)) await rm(join(dataDir, name), { recursive: true, force: true });
    }
    await rm(aside, { recursive: true, force: true });
    await rm(stage, { recursive: true });
    await fsync(dataDir);
    return { dataDir, manifest, replaced, files: { checked: contents.checked, unnamed: contents.unnamed } };
  } catch (e) {
    if (!replacing) {
      await rm(stage, { recursive: true, force: true });
      throw e;
    }
    throw new Error(
      `${e instanceof Error ? e.message : String(e)}\nthe restore stopped half way: ${join(dataDir, DATABASE)} is a whole database, the old or the new one, ` +
        `and what was not put in place yet is in ${stage}. The service does not start while it is there: run the same command again${replaced ? "" : " with --force"}`,
      { cause: e },
    );
  }
}

/** The lines a command prints about a backup: counts and sizes only. */
export function describe(manifest: Manifest): string[] {
  const tables = Object.values(manifest.database.tables);
  return [
    `database: ${tables.length} tables, ${tables.reduce((a, b) => a + b, 0)} rows, ${manifest.database.bytes} bytes, integrity check ${manifest.database.integrity_check}`,
    `files: ${manifest.files.count}, ${manifest.files.bytes} bytes` +
      (manifest.files.vanished ? `, ${manifest.files.vanished} deleted while the backup ran` : "") +
      (manifest.files.skipped ? `, ${manifest.files.skipped} entries that are not files left out` : ""),
    `started ${manifest.started_at}, finished ${manifest.finished_at}`,
  ];
}
