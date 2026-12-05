// Backup and restore of the data directory (src/node/backup.ts), and the SQLite side of it in src/node/d1.ts.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { backupData, describe as lines, restoreData, type Manifest } from "../src/node/backup";
import { databaseInUse, inspectDatabase, NodeD1Database } from "../src/node/d1";

let root: string;
let data: string;
let backups: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ke-backup-test-"));
  data = join(root, "data");
  backups = join(root, "backups");
  mkdirSync(join(data, "files", ".tmp"), { recursive: true, mode: 0o700 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const SECRET = "s3cr3t-credential-hash";
const KEY = "u/Ann/aaaa1111";

/** A database as the service leaves it (WAL), with rows whose content must never be printed. */
function seed(rows = 3): NodeD1Database {
  const db = new NodeD1Database(join(data, "core.sqlite"));
  db.script("CREATE TABLE users (id TEXT PRIMARY KEY, credential_hash TEXT); CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT)");
  db.script(`INSERT INTO users VALUES ('Ann', '${SECRET}')`);
  for (let i = 0; i < rows; i++) db.script(`INSERT INTO items (body) VALUES ('body ${i}')`);
  return db;
}
function put(key: string, content: string): void {
  mkdirSync(join(data, "files", key, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(join(data, "files", key), content, { mode: 0o600 });
}
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
function tree(dir: string, rel = ""): string[] {
  return readdirSync(join(dir, rel), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? [`${join(rel, e.name)}/`, ...tree(dir, join(rel, e.name))] : [join(rel, e.name)]))
    .sort();
}
const options = () => ({ database: join(data, "core.sqlite"), files: join(data, "files"), into: backups });

describe("backup", () => {
  it("is one directory named by the UTC time: the database, the files without .tmp, and a manifest", async () => {
    const db = seed();
    put(KEY, "attachment");
    put("u/Bob/bbbb2222", "another one");
    writeFileSync(join(data, "files", ".tmp", "half"), "an upload still arriving");

    const { dir, manifest } = await backupData({ ...options(), now: new Date("2026-12-04T03:15:00.123Z") });
    db.close();

    expect(dir).toBe(join(backups, "20261204T031500Z"));
    expect(readdirSync(backups)).toEqual(["20261204T031500Z"]);
    expect(tree(dir)).toEqual(["core.sqlite", "files/", "files/u/", "files/u/Ann/", "files/u/Ann/aaaa1111", "files/u/Bob/", "files/u/Bob/bbbb2222", "manifest.json"]);
    expect(readFileSync(join(dir, "files", KEY), "utf8")).toBe("attachment");
    expect(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"))).toEqual(manifest);
    expect(manifest).toMatchObject({
      format: 1,
      started_at: "2026-12-04T03:15:00.123Z",
      database: { file: "core.sqlite", integrity_check: "ok", tables: { users: 1, items: 3 }, bytes: statSync(join(dir, "core.sqlite")).size },
      files: { dir: "files", count: 2, bytes: "attachment".length + "another one".length, vanished: 0, skipped: 0 },
    });
    expect(Date.parse(manifest.finished_at)).toBeGreaterThanOrEqual(Date.now() - 60_000);
  });

  it("is 0700 directories and 0600 files, whatever the umask and the modes of the source", async () => {
    seed().close();
    put(KEY, "attachment");
    chmodSync(join(data, "core.sqlite"), 0o644);
    chmodSync(join(data, "files", KEY), 0o644);
    const before = process.umask(0o022);
    try {
      const { dir } = await backupData(options());
      expect(mode(backups)).toBe("700");
      for (const path of tree(dir)) expect([path, mode(join(dir, path))]).toEqual([path, path.endsWith("/") ? "700" : "600"]);
      expect(mode(dir)).toBe("700");
    } finally {
      process.umask(before);
    }
  });

  it("copies the committed state while a connection is open and has written since its last checkpoint", async () => {
    const db = seed(50);
    const writing = new DatabaseSync(join(data, "core.sqlite"));
    writing.exec("BEGIN; INSERT INTO items (body) VALUES ('not committed')"); // a write in progress
    const { dir, manifest } = await backupData(options());
    writing.exec("ROLLBACK");
    writing.close();
    db.close();
    expect(manifest.database.tables.items).toBe(50);
    // Nothing beside the copy: it is one file, not a file and its log.
    expect(readdirSync(dir).sort()).toEqual(["core.sqlite", "files", "manifest.json"]);
  });

  it("never catches half a transaction of a process that writes all along", async () => {
    seed().close();
    // Another process, as the service is: each transaction adds one row to each of two tables.
    const writer = spawn(process.execPath, ["-e", `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(${JSON.stringify(join(data, "core.sqlite"))});
      db.exec("PRAGMA busy_timeout = 5000; CREATE TABLE a (n); CREATE TABLE b (n)");
      console.log("ready");
      const tick = () => { for (let i = 0; i < 20; i++) db.exec("BEGIN IMMEDIATE; INSERT INTO a VALUES (1); INSERT INTO b VALUES (1); COMMIT"); setImmediate(tick); };
      tick();
    `], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise((ready) => writer.stdout.once("data", ready));
      const counts: number[] = [];
      for (let i = 0; i < 5; i++) {
        const { manifest } = await backupData({ ...options(), now: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) });
        expect(manifest.database.integrity_check).toBe("ok");
        expect(manifest.database.tables.a).toBe(manifest.database.tables.b);
        counts.push(manifest.database.tables.a);
      }
      expect(counts[4]).toBeGreaterThan(counts[0]); // it was being written to
    } finally {
      writer.kill();
      await new Promise((gone) => writer.once("exit", gone));
    }
  });

  it("returns in a process that has nothing else to do but wait for a timer far away", async () => {
    seed().close();
    // On Node 26.7 the driver's backup() leaves its caller waiting until some other JavaScript runs.
    const far = setTimeout(() => {}, 60_000);
    try {
      const started = Date.now();
      await backupData(options());
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      clearTimeout(far);
    }
  });

  it("counts what is not a file and does not follow it", async () => {
    seed().close();
    put(KEY, "attachment");
    writeFileSync(join(root, "outside"), "not part of the data");
    symlinkSync(join(root, "outside"), join(data, "files", "u", "Ann", "link"));
    const { dir, manifest } = await backupData(options());
    expect(manifest.files).toMatchObject({ count: 1, skipped: 1 });
    expect(existsSync(join(dir, "files", "u", "Ann", "link"))).toBe(false);
  });

  it("leaves nothing behind when it fails, and does not go inside the files directory", async () => {
    await expect(backupData(options())).rejects.toThrow(/core\.sqlite/); // no database
    writeFileSync(join(data, "core.sqlite"), "this is not a database, it only looks like a file");
    await expect(backupData(options())).rejects.toThrow();
    expect(readdirSync(backups)).toEqual([]);
    rmSync(join(data, "core.sqlite"));
    seed().close();
    await expect(backupData({ ...options(), into: join(data, "files", "backups") })).rejects.toThrow(/inside the files directory/);
    expect(existsSync(join(data, "files", "backups"))).toBe(false);
  });

  it("does not go inside the files directory by a symbolic link either", async () => {
    seed().close();
    const link = join(root, "link-to-files");
    symlinkSync(join(data, "files"), link);
    // The backups by the link, the files by their own path; and the other way round.
    await expect(backupData({ ...options(), into: join(link, "backups") })).rejects.toThrow(/inside the files directory/);
    await expect(backupData({ ...options(), into: join(link, "a", "b") })).rejects.toThrow(/inside the files directory/);
    await expect(backupData({ ...options(), files: link, into: join(data, "files", "backups") })).rejects.toThrow(/inside the files directory/);
    expect(tree(join(data, "files"))).toEqual([".tmp/"]);
    // A link to somewhere else is no reason to refuse.
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(root, "link-to-elsewhere"));
    const { dir } = await backupData({ ...options(), into: join(root, "link-to-elsewhere", "backups") });
    expect(readdirSync(join(elsewhere, "backups"))).toEqual([dir.slice(dir.lastIndexOf("/") + 1)]);
  });

  it("does not take the place of a backup of the same second", async () => {
    seed().close();
    const now = new Date("2026-12-04T03:15:00Z");
    await backupData({ ...options(), now });
    await expect(backupData({ ...options(), now })).rejects.toThrow(/already there/);
  });
});

describe("backup, while a restore is at work in the data directory or stopped half way in it", () => {
  const STAGE = ".restore-20261204T031500Z-AbC123";
  const refusal = (dir: string) =>
    new RegExp(`^${join(dir, STAGE).replace(/[.]/g, "\\.")} is there: a restore into that directory is still running, or stopped half way, .*No backup was taken\\. .*run the same restore command again \\(with --force\\), then back up$`);

  it("takes none, says which directory, and makes nothing: not even the directory for the backups", async () => {
    seed().close();
    put(KEY, "attachment");
    mkdirSync(join(data, "restore-notes")); // not a restore's: the name has no dot
    await backupData({ ...options(), now: new Date("2026-12-04T03:15:00Z") });

    mkdirSync(join(data, STAGE));
    const before = tree(root);
    await expect(backupData({ ...options(), now: new Date("2026-12-04T03:16:00Z") })).rejects.toThrow(refusal(data));
    expect(tree(root)).toEqual(before);
    expect(readdirSync(backups)).toEqual(["20261204T031500Z"]);

    rmSync(backups, { recursive: true });
    await expect(backupData(options())).rejects.toThrow(refusal(data));
    expect(existsSync(backups)).toBe(false);
  });

  it("looks beside the database and beside the files directory when they are not in one place", async () => {
    seed().close();
    const elsewhere = join(root, "disk");
    mkdirSync(join(elsewhere, "files"), { recursive: true, mode: 0o700 });
    const apart = { database: join(data, "core.sqlite"), files: join(elsewhere, "files"), into: backups };
    await backupData({ ...apart, now: new Date("2026-12-04T03:15:00Z") });

    mkdirSync(join(elsewhere, STAGE));
    await expect(backupData(apart)).rejects.toThrow(refusal(elsewhere));
    rmSync(join(elsewhere, STAGE), { recursive: true });
    mkdirSync(join(data, STAGE));
    await expect(backupData(apart)).rejects.toThrow(refusal(data));
    expect(readdirSync(backups)).toEqual(["20261204T031500Z"]);
  });

  it("a restore that began while the backup copied: no backup, and nothing of it left", async () => {
    seed().close();
    put(KEY, "attachment");
    const began = backupData({ ...options(), copied: () => mkdirSync(join(data, STAGE)) });
    await expect(began).rejects.toThrow(refusal(data));
    expect(readdirSync(backups)).toEqual([]);
  });

  it.each(["log", "database", "files out", "files in", "clean"])(
    "a restore with force that died before the step '%s': no backup until the same restore has run again",
    async (at) => {
      seed().close();
      put(KEY, "attachment");
      const { dir } = await backupData({ ...options(), now: new Date("2026-12-04T03:15:00Z") });
      put("u/Ann/cccc3333", "after the backup");
      const died = restoreData({
        from: dir,
        dataDir: data,
        force: true,
        step: (name) => {
          if (name === at) throw new Error("killed");
        },
      });
      await expect(died).rejects.toThrow(/killed/);

      await expect(backupData(options())).rejects.toThrow(/\.restore-\S+ is there: .*No backup was taken/);
      expect(readdirSync(backups)).toEqual(["20261204T031500Z"]);

      await restoreData({ from: dir, dataDir: data, force: true });
      const after = await backupData({ ...options(), now: new Date("2026-12-04T03:17:00Z") });
      expect(after.manifest.database.tables).toEqual({ users: 1, items: 3 });
      expect(after.manifest.files).toMatchObject({ count: 1, vanished: 0 });
    },
  );

  it("a restore into an empty directory that died before the database was in place: the same line, not 'no such file'", async () => {
    seed().close();
    put(KEY, "attachment");
    const { dir } = await backupData(options());
    const target = join(root, "restored");
    const died = restoreData({
      from: dir,
      dataDir: target,
      step: (name) => {
        if (name === "database") throw new Error("killed");
      },
    });
    await expect(died).rejects.toThrow(/killed/);
    expect(existsSync(join(target, "core.sqlite"))).toBe(false);
    const from = { database: join(target, "core.sqlite"), files: join(target, "files"), into: join(root, "more") };
    await expect(backupData(from)).rejects.toThrow(/\.restore-\S+ is there: .*No backup was taken/);
    expect(existsSync(join(root, "more"))).toBe(false);
  });
});

describe("restore", () => {
  async function taken(): Promise<{ dir: string; manifest: Manifest }> {
    seed().close();
    put(KEY, "attachment");
    return backupData(options());
  }

  it("does not restore into the backup, or from inside the files of the data directory, by a symbolic link either", async () => {
    const { dir } = await taken();
    const before = tree(dir);
    // A data directory that is not there yet, inside the backup: by a link to the backup.
    const link = join(root, "link-to-backup");
    symlinkSync(dir, link);
    await expect(restoreData({ from: dir, dataDir: join(link, "new") })).rejects.toThrow(/inside one another/);
    await expect(restoreData({ from: link, dataDir: join(dir, "new") })).rejects.toThrow(/inside one another/);
    expect(tree(dir)).toEqual(before);
    // A backup that lies in the files of the data directory, named by a link to them.
    const kept = join(data, "files", "kept");
    cpSync(dir, kept, { recursive: true });
    const files = join(root, "link-to-files");
    symlinkSync(join(data, "files"), files);
    await expect(restoreData({ from: join(files, "kept"), dataDir: data, force: true })).rejects.toThrow(/inside one another/);
    expect(tree(kept)).toEqual(before);
  });

  it("makes a data directory the service's own database class opens, with the same rows and files", async () => {
    const { dir, manifest } = await taken();
    const target = join(root, "restored");
    const result = await restoreData({ from: dir, dataDir: target });
    expect(result).toMatchObject({ dataDir: target, replaced: false, manifest });
    expect(tree(target)).toEqual(["core.sqlite", "files/", "files/u/", "files/u/Ann/", "files/u/Ann/aaaa1111"]);
    expect(mode(target)).toBe("700");
    for (const path of tree(target)) expect([path, mode(join(target, path))]).toEqual([path, path.endsWith("/") ? "700" : "600"]);
    expect(readFileSync(join(target, "files", KEY), "utf8")).toBe("attachment");
    expect(inspectDatabase(join(target, "core.sqlite"))).toEqual({ integrity: "ok", tables: manifest.database.tables });

    const db = new NodeD1Database(join(target, "core.sqlite"));
    expect(db.execute("SELECT credential_hash FROM users", []).results).toEqual([{ credential_hash: SECRET }]);
    db.script("INSERT INTO items (body) VALUES ('written after the restore')");
    db.close();
    // The backup itself is as it was.
    expect(readdirSync(dir).sort()).toEqual(["core.sqlite", "files", "manifest.json"]);
  });

  it("refuses a data directory that holds anything, and changes nothing in it", async () => {
    const { dir } = await taken();
    const before = tree(data);
    await expect(restoreData({ from: dir, dataDir: data })).rejects.toThrow(/not empty.*--force/s);
    expect(tree(data)).toEqual(before);
    const other = join(root, "other");
    mkdirSync(other);
    writeFileSync(join(other, "notes.txt"), "anything");
    await expect(restoreData({ from: dir, dataDir: other })).rejects.toThrow(/not empty/);
    expect(tree(other)).toEqual(["notes.txt"]);
    // An empty directory that is already there is fine.
    rmSync(join(other, "notes.txt"));
    await restoreData({ from: dir, dataDir: other });
    expect(tree(other)).toContain("core.sqlite");
  });

  it("with force replaces the database, its log and the files, and leaves the rest", async () => {
    const { dir } = await taken();
    // The data moves on after the backup, and the old database's log is on disk.
    const db = new NodeD1Database(join(data, "core.sqlite"));
    db.script("INSERT INTO items (body) VALUES ('after the backup')");
    put("u/Ann/cccc3333", "after the backup");
    writeFileSync(join(data, "server.log"), "kept");
    writeFileSync(join(data, "core.sqlite-wal"), "a log that is not this database's");
    db.close();
    writeFileSync(join(data, "core.sqlite-wal"), "a log that is not this database's");

    const result = await restoreData({ from: dir, dataDir: data, force: true });
    expect(result.replaced).toBe(true);
    expect(tree(data)).toEqual(["core.sqlite", "files/", "files/u/", "files/u/Ann/", "files/u/Ann/aaaa1111", "server.log"]);
    expect(inspectDatabase(join(data, "core.sqlite")).tables.items).toBe(3);
  });

  it("with force still refuses while a service has the database open", async () => {
    const { dir } = await taken();
    const db = new NodeD1Database(join(data, "core.sqlite"));
    db.execute("SELECT 1", []);
    expect(databaseInUse(join(data, "core.sqlite"))).toBe(true);
    await expect(restoreData({ from: dir, dataDir: data, force: true })).rejects.toThrow(/open in another process/);
    expect(db.execute("SELECT count(*) AS n FROM items", []).results).toEqual([{ n: 3 }]);
    db.close();
    expect(databaseInUse(join(data, "core.sqlite"))).toBe(false);
  });

  it("a backup that is refused leaves the old database and its log byte for byte, and nothing beside them", async () => {
    const { dir } = await taken();
    // The old database as a service that was killed leaves it: rows still in the log, no connection open.
    const db = new NodeD1Database(join(data, "core.sqlite"));
    db.script("INSERT INTO items (body) VALUES ('only in the log')");
    const file = readFileSync(join(data, "core.sqlite"));
    const log = readFileSync(join(data, "core.sqlite-wal"));
    expect(log.length).toBeGreaterThan(0);
    db.close();
    writeFileSync(join(data, "core.sqlite"), file, { mode: 0o600 });
    writeFileSync(join(data, "core.sqlite-wal"), log, { mode: 0o600 });
    rmSync(join(data, "core.sqlite-shm"), { force: true });
    const before = tree(data);
    expect(before).toContain("core.sqlite-wal");

    rmSync(join(dir, "files", KEY)); // the backup no longer matches its manifest
    await expect(restoreData({ from: dir, dataDir: data, force: true })).rejects.toThrow(/nothing was changed/);
    expect(tree(data)).toEqual(before);
    expect(readFileSync(join(data, "core.sqlite")).equals(file)).toBe(true);
    expect(readFileSync(join(data, "core.sqlite-wal")).equals(log)).toBe(true);

    // A good backup: the same directory is replaced, log and all.
    mkdirSync(join(dir, "files", KEY, ".."), { recursive: true });
    writeFileSync(join(dir, "files", KEY), "attachment");
    await restoreData({ from: dir, dataDir: data, force: true });
    expect(tree(data)).toEqual(["core.sqlite", "files/", "files/u/", "files/u/Ann/", "files/u/Ann/aaaa1111"]);
    expect(inspectDatabase(join(data, "core.sqlite")).tables.items).toBe(3);
  });

  it("refused because a service has the database open: what the restore had copied is gone again", async () => {
    const { dir } = await taken();
    const db = new NodeD1Database(join(data, "core.sqlite"));
    db.script("INSERT INTO items (body) VALUES ('while it runs')");
    const before = tree(data);
    await expect(restoreData({ from: dir, dataDir: data, force: true })).rejects.toThrow(/open in another process: stop the service first\. Nothing was changed$/);
    expect(tree(data)).toEqual(before);
    expect(db.execute("SELECT count(*) AS n FROM items", []).results).toEqual([{ n: 4 }]);
    db.close();
  });

  it("refuses what is not a whole backup, and a backup that no longer matches its manifest", async () => {
    const { dir } = await taken();
    const target = join(root, "restored");
    await expect(restoreData({ from: backups, dataDir: target })).rejects.toThrow(/no manifest\.json/);

    rmSync(join(dir, "files", KEY));
    await expect(restoreData({ from: dir, dataDir: target })).rejects.toThrow(/files: 0 \(0 bytes\), the manifest says 1/);
    expect(readdirSync(target)).toEqual([]);

    put(KEY, "attachment");
    writeFileSync(join(dir, "files", KEY), "attachment");
    const tampered = new DatabaseSync(join(dir, "core.sqlite"));
    tampered.exec("PRAGMA journal_mode = DELETE; DELETE FROM items WHERE id = 1");
    tampered.close();
    await expect(restoreData({ from: dir, dataDir: target })).rejects.toThrow(/table items: 2 rows, the manifest says 3/);
    // With force too: the data that is there stays when the backup is bad.
    await expect(restoreData({ from: dir, dataDir: data, force: true })).rejects.toThrow(/nothing was changed/);
    expect(inspectDatabase(join(data, "core.sqlite")).tables.items).toBe(3);
  });

  it("reads every file named by a SHA-256 and refuses a backup where one holds something else of the same size", async () => {
    seed().close();
    const content = "what the user uploaded";
    const key = `u/Ann/${createHash("sha256").update(content).digest("hex")}`;
    put(key, content);
    put(KEY, "attachment"); // a name that is no hash: counted, not checked
    const { dir } = await backupData(options());
    const result = await restoreData({ from: dir, dataDir: join(root, "restored") });
    expect(result.files).toEqual({ checked: 1, unnamed: 1 });

    // Same number of files, same number of bytes: only the content tells.
    writeFileSync(join(dir, "files", key), content.replace("what", "WHAT"));
    const target = join(root, "again");
    const refused = restoreData({ from: dir, dataDir: target });
    await expect(refused).rejects.toThrow(/nothing was changed:\nfiles: 1 of 1 hold something else than their name/);
    await expect(refused).rejects.not.toThrow(new RegExp(key.slice(6)));
    expect(readdirSync(target)).toEqual([]);
    await expect(restoreData({ from: dir, dataDir: data, force: true })).rejects.toThrow(/nothing was changed/);
    expect(tree(data)).toContain(`files/${key}`);
    expect(readFileSync(join(data, "files", key), "utf8")).toBe(content);
  });

  it.each(["log", "database", "files out", "files in", "clean"])(
    "with force, dying before the step '%s' leaves a whole database and nothing lost, and the same command again finishes",
    async (at) => {
      const { dir } = await taken();
      const db = new NodeD1Database(join(data, "core.sqlite"));
      db.script("INSERT INTO items (body) VALUES ('after the backup')");
      db.close();
      put("u/Ann/cccc3333", "after the backup");
      writeFileSync(join(data, "server.log"), "kept");

      const died = restoreData({
        from: dir,
        dataDir: data,
        force: true,
        step: (name) => {
          if (name === at) throw new Error("killed");
        },
      });
      await expect(died).rejects.toThrow(/killed\nthe restore stopped half way: .*run the same command again/s);

      // A whole database is in place, the old one (4 items) or the new one (3), with no log of the other beside it.
      const now = inspectDatabase(join(data, "core.sqlite"));
      expect(now.integrity).toBe("ok");
      const replacedAlready = !["log", "database"].includes(at);
      expect(now.tables.items).toBe(replacedAlready ? 3 : 4);
      expect(existsSync(join(data, "core.sqlite-wal"))).toBe(false);
      // Every file of the old data and of the backup is still somewhere under the data directory.
      const left = tree(data);
      expect(left.filter((path) => path.endsWith("/cccc3333"))).toHaveLength(1);
      expect(left.filter((path) => path.endsWith("/aaaa1111")).length).toBeGreaterThanOrEqual(1);
      expect(left.some((path) => path.startsWith(".restore-"))).toBe(true);

      const result = await restoreData({ from: dir, dataDir: data, force: true });
      expect(result.replaced).toBe(true);
      expect(tree(data)).toEqual(["core.sqlite", "files/", "files/u/", "files/u/Ann/", "files/u/Ann/aaaa1111", "server.log"]);
      expect(inspectDatabase(join(data, "core.sqlite"))).toEqual({ integrity: "ok", tables: result.manifest.database.tables });
    },
  );

  it("into an empty directory, dying half way says to run it again with --force", async () => {
    const { dir } = await taken();
    const target = join(root, "restored");
    const died = restoreData({
      from: dir,
      dataDir: target,
      step: (name) => {
        if (name === "files in") throw new Error("killed");
      },
    });
    await expect(died).rejects.toThrow(/run the same command again with --force/);
    await expect(restoreData({ from: dir, dataDir: target })).rejects.toThrow(/not empty/);
    await restoreData({ from: dir, dataDir: target, force: true });
    expect(tree(target)).toEqual(["core.sqlite", "files/", "files/u/", "files/u/Ann/", "files/u/Ann/aaaa1111"]);
  });
});

describe("the commands", () => {
  // Bundled as `npm run build:node` bundles them, into a directory of their own.
  let dist: string;
  beforeAll(async () => {
    dist = mkdtempSync(join(tmpdir(), "ke-backup-cli-"));
    const src = join(import.meta.dirname, "..", "src", "node");
    await build({
      entryPoints: { backup: join(src, "backup-cli.ts"), restore: join(src, "restore-cli.ts") },
      outdir: dist, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
    });
  });
  afterAll(() => rmSync(dist, { recursive: true, force: true }));
  const run = (command: "backup" | "restore", args: string[], env: Record<string, string> = {}) => {
    try {
      const out = execFileSync(process.execPath, [join(dist, `${command}.mjs`), ...args], {
        env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      });
      return { status: 0, out };
    } catch (e) {
      const failed = e as { status: number; stdout: string; stderr: string };
      return { status: failed.status, out: failed.stdout + failed.stderr };
    }
  };

  it("print counts and places, never a row, a key or a file's content", async () => {
    seed().close();
    put(KEY, "attachment-content");
    const backup = run("backup", ["--to", backups], { DATA_DIR: data });
    expect(backup.status).toBe(0);
    const [name] = readdirSync(backups);
    expect(backup.out).toContain(`backup written to ${join(backups, name)}`);
    expect(backup.out).toMatch(/database: 2 tables, 4 rows, \d+ bytes, integrity check ok\nfiles: 1, 18 bytes\nstarted \S+, finished \S+\n$/);

    const target = join(root, "restored");
    const restore = run("restore", [join(backups, name), "--to", target]);
    expect(restore.status).toBe(0);
    expect(restore.out).toContain("rows per table and the files match the manifest");
    const again = run("restore", [join(backups, name), "--to", target]);
    expect(again.status).toBe(1);
    expect(again.out).toMatch(/^restore failed: .* is not empty/);
    expect(run("restore", [join(backups, name), "--to", target, "--force"]).status).toBe(0);

    // The directory the test made is named at random (mkdtemp), and now and then its name spells "Ann": the output
    // names it, so it is taken out first, as the one string the test knows, and nothing else is.
    const printed = (text: string) => text.replaceAll(root, "");
    for (const text of [backup.out, restore.out, again.out, readFileSync(join(backups, name, "manifest.json"), "utf8")]) {
      for (const secret of [SECRET, "aaaa1111", "Ann", "attachment-content", "body 0"]) expect(printed(text)).not.toContain(secret);
    }
    // The same look at what the backup does hold finds them: the rows in its database, the file under its name.
    const held = printed(readFileSync(join(backups, name, "core.sqlite"), "latin1") + tree(join(backups, name)).join("\n") + readFileSync(join(backups, name, "files", KEY), "utf8"));
    for (const secret of [SECRET, "aaaa1111", "Ann", "attachment-content", "body 0"]) expect(held).toContain(secret);
  });

  it("backup with a .restore-… in the data directory: exit status 1, one line, nothing written", () => {
    seed().close();
    put(KEY, "attachment-content");
    mkdirSync(join(data, ".restore-20261204T031500Z-AbC123"));
    const before = tree(root);
    const backup = run("backup", ["--to", backups], { DATA_DIR: data });
    expect(backup.status).toBe(1);
    expect(backup.out).toMatch(/^backup failed: .*\/\.restore-20261204T031500Z-AbC123 is there: .*No backup was taken\. .*\n$/);
    expect(backup.out.trimEnd().split("\n")).toHaveLength(1);
    expect(tree(root)).toEqual(before);

    rmSync(join(data, ".restore-20261204T031500Z-AbC123"), { recursive: true });
    expect(run("backup", ["--to", backups], { DATA_DIR: data }).status).toBe(0);
  });

  it("say what they need and fail when it is missing", () => {
    expect(run("backup", [], { DATA_DIR: data, BACKUP_DIR: "" })).toMatchObject({ status: 1, out: expect.stringContaining("usage: node dist/backup.mjs --to DIR") });
    expect(run("restore", ["--to", join(root, "x")])).toMatchObject({ status: 1, out: expect.stringContaining("usage: node dist/restore.mjs BACKUP --to DATA_DIR") });
    expect(run("backup", ["--to", backups], { DATA_DIR: join(root, "nowhere") })).toMatchObject({ status: 1, out: expect.stringMatching(/^backup failed: /) });
  });
});

it("the manifest's summary lines mention what was deleted meanwhile and what was left out", () => {
  const manifest: Manifest = {
    format: 1, started_at: "a", finished_at: "b", node: "v26",
    database: { file: "core.sqlite", bytes: 10, integrity_check: "ok", tables: { t: 2, u: 3 } },
    files: { dir: "files", count: 4, bytes: 40, vanished: 1, skipped: 2 },
  };
  expect(lines(manifest)).toEqual([
    "database: 2 tables, 5 rows, 10 bytes, integrity check ok",
    "files: 4, 40 bytes, 1 deleted while the backup ran, 2 entries that are not files left out",
    "started a, finished b",
  ]);
});
