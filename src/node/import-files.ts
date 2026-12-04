// From a copy of the R2 bucket to the file directory this server runs on.
//
// The copy is a directory in which every object lies at its key (`rclone copy r2:bucket dir` makes one). Every
// file of it is looked at on its own, and a file that fails a check is listed and left out; the rest go on:
//
//   the key      must be `u/{account id}/{sha256}`: three parts, an account id of letters, digits, `_` and `-`,
//                and 64 lowercase hex digits. This is the one form the core writes (services/assets.ts), and the
//                local driver refuses keys outside its alphabet anyway.
//   the content  its SHA-256 must be the one in the key.
//
// A file that passes is placed through the server's own driver (files.ts): the same path, the same permissions,
// written to a temporary file and renamed, as an upload is. Then it is read back and hashed once more.
//
// Then the files are held against the `assets` table of the database (the one import-d1 wrote):
//
//   stored in the database, no file    the item would show a file that cannot be downloaded. Listed.
//   a file, no row in the database     nothing points to it. Listed, and copied all the same: an extra file costs
//                                      disk, a missing one costs data. (Deleting the account removes it, with
//                                      everything else under `u/{account id}/`.)
//   size not the one in the database   listed.
//   a row whose key is not the key     `r2_key` is not `u/{user_id}/{sha256}` of its own row. Listed.
//   of its own account and hash
//   rows `pending` or `over_quota`     counted only: an upload that was never finished has no file, by design.
//   without a file
//
// Running it again is safe and does only what is left: a file that is already in place with the right content
// is not written again; one that is there with other content (a copy that broke off) is replaced.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { Readable } from "node:stream";
import { readDatabase } from "./d1";
import { LocalFiles } from "./files";
import { realPathOf } from "./real-path";

/** `u/{account id}/{sha256}` and nothing else. */
export const ASSET_KEY = /^u\/([A-Za-z0-9_-]+)\/([0-9a-f]{64})$/;

export interface FilesReport {
  /** Regular files found in the copy. */
  found: number;
  copied: string[];
  /** In place already, with the right content. */
  present: string[];
  /** In place with other content, and written again. */
  replaced: string[];
  /** Not imported: the path is not a key of the one form, or is not a regular file. */
  badKey: { key: string; why: string }[];
  /** Not imported: the content is not what the key says. */
  badContent: { key: string; sha256: string }[];
  /** Rows `stored` with no file imported for them. */
  missingFiles: { id: string; key: string; bytes: number; refs: number }[];
  /** Files no row of `assets` names. Imported. */
  unknownFiles: { key: string; bytes: number }[];
  sizeDiffers: { key: string; bytes: number; expected: number }[];
  /** Rows whose r2_key is not `u/{user_id}/{sha256}` of the row. */
  badRows: { id: string; key: string; expected: string }[];
  /** Rows by status, and how many of each have their file. */
  rows: Record<string, { rows: number; withFile: number }>;
  bytes: number;
  dryRun: boolean;
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Uint8Array);
  return hash.digest("hex");
}

/** Every entry under `dir` that is not a directory, as [key, path], in key order. */
function walk(dir: string): [string, string][] {
  const out: [string, string][] = [];
  const visit = (folder: string, prefix: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) visit(path, `${prefix}${entry.name}/`);
      else out.push([`${prefix}${entry.name}`, path]);
    }
  };
  visit(dir, "");
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

interface AssetRow {
  id: string;
  user_id: string;
  sha256: string;
  r2_key: string;
  bytes: number;
  status: string;
  refs: number;
}

export class FilesImportError extends Error {}

/**
 * Copies the objects under `source` into the file directory `target`, and holds them against the `assets` table
 * of the database at `dbPath`, which is only read. With `dryRun` nothing is written: the checks and the lists are
 * the same.
 */
export async function importFiles(source: string, target: string, dbPath: string, options: { dryRun?: boolean } = {}): Promise<FilesReport> {
  const dryRun = options.dryRun === true;
  if (!existsSync(source) || !lstatSync(source).isDirectory()) throw new FilesImportError(`${source}: not a directory`);
  if (!existsSync(dbPath)) throw new FilesImportError(`${dbPath}: no such database`);
  const from = realpathSync(source);
  // Also when the file directory is not there yet: a path to it through a symbolic link is still inside the copy.
  const to = realPathOf(target);
  if (from === to || from.startsWith(to + sep) || to.startsWith(from + sep)) {
    throw new FilesImportError("the copy of the bucket and the file directory must not be the same directory or lie inside one another");
  }

  // Read only: holding the files against the table needs no write, and a dry run must leave the database as it is.
  let rows: AssetRow[];
  try {
    if (!statSync(dbPath).isFile()) throw new Error("not a file");
    rows = readDatabase<AssetRow>(dbPath, "SELECT id, user_id, sha256, r2_key, bytes, status, refs FROM assets ORDER BY r2_key");
  } catch (e) {
    throw new FilesImportError(`${dbPath}: ${(e as Error).message}`);
  }

  const report: FilesReport = {
    found: 0, copied: [], present: [], replaced: [], badKey: [], badContent: [], missingFiles: [], unknownFiles: [],
    sizeDiffers: [], badRows: [], rows: {}, bytes: 0, dryRun,
  };
  const store = dryRun ? undefined : new LocalFiles(to);
  const good = new Map<string, number>();

  for (const [key, path] of walk(from)) {
    const info = lstatSync(path);
    if (!info.isFile()) {
      report.badKey.push({ key, why: info.isSymbolicLink() ? "a symbolic link, not a file" : "not a regular file" });
      continue;
    }
    report.found++;
    const m = ASSET_KEY.exec(key);
    if (!m) {
      report.badKey.push({ key, why: "not u/{account id}/{sha256}" });
      continue;
    }
    const sha256 = await sha256Of(path);
    if (sha256 !== m[2]) {
      report.badContent.push({ key, sha256 });
      continue;
    }
    good.set(key, info.size);
    report.bytes += info.size;
    const placed = join(to, key);
    const there = existsSync(placed) && lstatSync(placed).isFile();
    if (there && (await sha256Of(placed)) === sha256) {
      report.present.push(key);
      continue;
    }
    (there ? report.replaced : report.copied).push(key);
    if (!store) continue;
    try {
      await store.put(key, Readable.toWeb(createReadStream(path)) as unknown as ReadableStream<Uint8Array>, { httpMetadata: { contentType: "application/octet-stream" } });
    } catch (e) {
      throw new FilesImportError(`${key}: could not be written: ${(e as Error).message}`);
    }
    const written = await sha256Of(placed);
    if (written !== sha256) throw new FilesImportError(`${key}: written, and read back with another hash (${written}); the disk or the copy is not to be trusted`);
  }

  const named = new Set<string>();
  for (const row of rows) {
    named.add(row.r2_key);
    const expected = `u/${row.user_id}/${row.sha256}`;
    if (row.r2_key !== expected) report.badRows.push({ id: row.id, key: row.r2_key, expected });
    const size = good.get(row.r2_key);
    const count = (report.rows[row.status] ??= { rows: 0, withFile: 0 });
    count.rows++;
    if (size !== undefined) {
      count.withFile++;
      if (size !== row.bytes) report.sizeDiffers.push({ key: row.r2_key, bytes: size, expected: row.bytes });
    } else if (row.status === "stored") {
      report.missingFiles.push({ id: row.id, key: row.r2_key, bytes: row.bytes, refs: row.refs });
    }
  }
  for (const [key, bytes] of good) if (!named.has(key)) report.unknownFiles.push({ key, bytes });
  return report;
}

/** True when the report has nothing a person needs to look at. */
export function clean(report: FilesReport): boolean {
  return [report.badKey, report.badContent, report.missingFiles, report.unknownFiles, report.sizeDiffers, report.badRows].every((list) => list.length === 0);
}

export function formatFilesReport(report: FilesReport, source: string, target: string): string {
  const lines: string[] = [];
  const list = <T>(title: string, items: T[], show: (item: T) => string): void => {
    lines.push(`${title}: ${items.length}`);
    for (const item of items) lines.push(`  ${show(item)}`);
  };
  lines.push(`copy of the bucket: ${source} (${report.found} files)`);
  lines.push(`file directory: ${target}${report.dryRun ? "  (dry run: nothing written)" : ""}`);
  lines.push(`passed both checks: ${report.copied.length + report.present.length + report.replaced.length} files, ${report.bytes} bytes`);
  lines.push(`  ${report.dryRun ? "to copy" : "copied"}: ${report.copied.length}`);
  lines.push(`  already in place, same content: ${report.present.length}`);
  lines.push(`  in place with other content, ${report.dryRun ? "to replace" : "replaced"}: ${report.replaced.length}`);
  list("not imported, the path is not a key", report.badKey, (b) => `${b.key}  (${b.why})`);
  list("not imported, the content is not what the key says", report.badContent, (b) => `${b.key}  (content is ${b.sha256})`);
  lines.push("assets in the database:");
  for (const [status, n] of Object.entries(report.rows).sort()) lines.push(`  ${status}: ${n.rows} rows, ${n.withFile} with their file`);
  if (Object.keys(report.rows).length === 0) lines.push("  none");
  list("stored in the database, no file", report.missingFiles, (m) => `${m.key}  (asset ${m.id}, ${m.bytes} bytes, used by ${m.refs})`);
  list("a file, no row in the database (copied all the same)", report.unknownFiles, (u) => `${u.key}  (${u.bytes} bytes)`);
  list("size not the one in the database", report.sizeDiffers, (s) => `${s.key}  (${s.bytes} bytes, the database says ${s.expected})`);
  list("rows whose key is not u/{user_id}/{sha256} of the row", report.badRows, (b) => `asset ${b.id}: ${b.key}, expected ${b.expected}`);
  lines.push(clean(report) ? "result: every file is in place and every stored asset has its file" : "result: done, with the lists above to look at");
  return lines.join("\n");
}

const USAGE = `usage: node dist/import-files.mjs <copy of the bucket> <file directory> --db <core.sqlite> [--dry-run]

  <copy of the bucket>  a directory in which every R2 object lies at its key
  <file directory>      FILES_DIR of the server (DATA_DIR/files). Made when it is not there.
  --db                  the database import-d1 wrote; its assets table is what the files are held against.
                        Only read: the file is not changed and nothing is written beside it
  --dry-run             check and list only, write nothing

exit status: 0 everything in place and nothing to look at; 3 done, with lists to look at; 1 failed; 2 not started`;

export async function main(argv: string[], print: (line: string) => void = console.log): Promise<number> {
  const paths: string[] = [];
  let db: string | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--dry-run") dryRun = true;
    else if (a === "--db" && argv[i + 1]) db = argv[++i]!;
    else if (a.startsWith("-")) return print(USAGE), 2;
    else paths.push(a);
  }
  if (paths.length !== 2 || !db) return print(USAGE), 2;
  try {
    const report = await importFiles(paths[0]!, paths[1]!, db, { dryRun });
    print(formatFilesReport(report, paths[0]!, paths[1]!));
    return clean(report) ? 0 : 3;
  } catch (e) {
    if (!(e instanceof FilesImportError)) throw e;
    print(`import failed: ${e.message}`);
    return 1;
  }
}
