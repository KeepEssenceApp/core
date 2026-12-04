// The data directory is 0700 and the database 0600 after a start, whatever they were and whatever the umask is,
// and the server does not start on a data directory a restore is at work in or stopped half way in
// (src/node/data-dir.ts).
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { backupData, restoreData } from "../src/node/backup";
import { NodeD1Database } from "../src/node/d1";
import { closeToOthers, unfinishedRestore } from "../src/node/data-dir";

const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);

let top: string;
let umask: number;
beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "ke-data-dir-"));
  // What a service manager or a shell commonly leaves: new files readable by everyone.
  umask = process.umask(0o022);
});
afterEach(() => {
  process.umask(umask);
  rmSync(top, { recursive: true, force: true });
});

describe("the data directory at start", () => {
  it("a new one is 0700, and the database in it, with its -wal and -shm, 0600", () => {
    const dir = join(top, "a", "data");
    const database = join(dir, "core.sqlite");
    closeToOthers(dir, database);
    expect(mode(dir)).toBe("700");
    expect(mode(database)).toBe("600");

    const db = new NodeD1Database(database);
    db.script("CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (1)");
    expect(mode(database)).toBe("600");
    expect(mode(`${database}-wal`)).toBe("600");
    expect(mode(`${database}-shm`)).toBe("600");
    db.close();
  });

  it("one that was open to others is closed, with what is in it kept", () => {
    const dir = join(top, "data");
    mkdirSync(dir, { mode: 0o755 });
    const database = join(dir, "core.sqlite");
    const before = new NodeD1Database(database);
    before.script("CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (7)");
    for (const file of [database, `${database}-wal`, `${database}-shm`]) expect(mode(file)).toBe("644");
    expect(mode(dir)).toBe("755");

    // The -wal and -shm are still there: the server was killed, or another process (a backup) has the database open.
    closeToOthers(dir, database);
    expect(mode(dir)).toBe("700");
    for (const file of [database, `${database}-wal`, `${database}-shm`]) expect(mode(file)).toBe("600");
    expect(before.execute<{ n: number }>("SELECT n FROM t", []).results).toEqual([{ n: 7 }]);
    before.close();

    const after = new NodeD1Database(database);
    expect(after.execute<{ n: number }>("SELECT n FROM t", []).results).toEqual([{ n: 7 }]);
    after.close();
  });

  it("a database elsewhere (DB_PATH) is closed too, and its directory left as it is", () => {
    const dir = join(top, "data");
    const elsewhere = join(top, "disk");
    mkdirSync(elsewhere, { mode: 0o755 });
    chmodSync(elsewhere, 0o755);
    const database = join(elsewhere, "core.sqlite");
    writeFileSync(database, "", { mode: 0o644 });
    closeToOthers(dir, database);
    expect(mode(dir)).toBe("700");
    expect(mode(database)).toBe("600");
    expect(mode(elsewhere)).toBe("755");
  });

  it("a database in memory makes no file", () => {
    const dir = join(top, "data");
    closeToOthers(dir, ":memory:");
    expect(mode(dir)).toBe("700");
    expect(() => statSync(join(process.cwd(), ":memory:"))).toThrow();
  });

  it("the server does it before it opens the database", () => {
    const server = readFileSync("src/node/server.ts", "utf8");
    expect(server).toMatch(/closeToOthers\(dataDir, database\);\nconst db = new NodeD1Database\(database\);/);
  });
});

describe("a restore at work in the data directory, or one that stopped half way", () => {
  it("no data directory yet, an empty one, and one in use: the server may start", () => {
    const dir = join(top, "data");
    expect(unfinishedRestore(dir, join(dir, "core.sqlite"))).toBeUndefined();
    mkdirSync(dir);
    expect(unfinishedRestore(dir, join(dir, "core.sqlite"))).toBeUndefined();
    closeToOthers(dir, join(dir, "core.sqlite"));
    mkdirSync(join(dir, "files", ".tmp"), { recursive: true });
    // Names that are not a restore's: a backup in progress elsewhere, the files the old data was moved to.
    mkdirSync(join(dir, ".partial-20261204T031500Z"));
    mkdirSync(join(dir, "restore-notes"));
    expect(unfinishedRestore(dir, join(dir, "core.sqlite"))).toBeUndefined();
    expect(unfinishedRestore(dir, ":memory:")).toBeUndefined();
  });

  it("a .restore-… in it is named, with what to do", () => {
    const dir = join(top, "data");
    mkdirSync(join(dir, ".restore-20261204T031500Z-AbC123"), { recursive: true });
    const said = unfinishedRestore(dir, join(dir, "core.sqlite"));
    expect(said).toContain(join(dir, ".restore-20261204T031500Z-AbC123"));
    expect(said).toMatch(/^not starting: .*run the same restore command again \(with --force\)/);
    expect(unfinishedRestore(dir, ":memory:")).toBe(said);
  });

  it("the directory of a database elsewhere (DB_PATH) is looked at too, also through a relative path", () => {
    const dir = join(top, "data");
    const elsewhere = join(top, "disk");
    mkdirSync(join(elsewhere, ".restore-x"), { recursive: true });
    expect(unfinishedRestore(dir, join(elsewhere, "core.sqlite"))).toContain(join(elsewhere, ".restore-x"));
    const cwd = process.cwd();
    process.chdir(top);
    try {
      // A relative path is taken from the working directory, which the system names by its real path: not the
      // one `top` was given by when the temporary directory is a symbolic link (macOS: /var -> /private/var).
      expect(unfinishedRestore("data", "disk/core.sqlite")).toContain(join(realpathSync(elsewhere), ".restore-x"));
      expect(unfinishedRestore("disk", "disk/core.sqlite")).toContain(".restore-x");
    } finally {
      process.chdir(cwd);
    }
  });

  it("the server asks before it makes, changes or opens anything", () => {
    const server = readFileSync("src/node/server.ts", "utf8");
    expect(server).toMatch(/const restoring = unfinishedRestore\(dataDir, database\);\nif \(restoring\) \{\n {2}console\.error\(restoring\);\n {2}process\.exit\(1\);\n\}\n/);
    expect(server.indexOf("unfinishedRestore(dataDir, database)")).toBeLessThan(server.indexOf("closeToOthers(dataDir, database)"));
  });

  describe("the server itself", () => {
    // Bundled as `npm run build:node` bundles it. Under node_modules, so that the packages it loads are found.
    let dist: string;
    beforeAll(async () => {
      dist = mkdtempSync(join(import.meta.dirname, "..", "node_modules", ".ke-test-server-"));
      await build({
        entryPoints: { server: join(import.meta.dirname, "..", "src", "node", "server.ts") },
        outdir: dist, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
      });
    });
    afterAll(() => rmSync(dist, { recursive: true, force: true }));
    const env = (dir: string) => ({
      PATH: process.env.PATH ?? "", DATA_DIR: dir, PORT: "0", CRON: "0", MIGRATIONS_DIR: join(import.meta.dirname, "..", "migrations"),
    });
    /** Starts the server on `dir`. Resolves with its exit status and output; a server that listens is stopped. */
    const start = (dir: string) =>
      new Promise<{ status: number | null; out: string; listened: boolean }>((done) => {
        const child = spawn(process.execPath, [join(dist, "server.mjs")], { env: env(dir), stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let listened = false;
        const take = (chunk: Buffer) => {
          out += chunk.toString();
          if (!listened && out.includes("keepessence core listening")) {
            listened = true;
            child.kill("SIGTERM");
          }
        };
        child.stdout.on("data", take);
        child.stderr.on("data", take);
        child.on("close", (status) => done({ status, out, listened }));
      });
    const tree = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).sort();

    it("starts on a new data directory (the same start the next cases refuse)", async () => {
      const dir = join(top, "data");
      const started = await start(dir);
      expect(started).toMatchObject({ listened: true, status: 0 });
      expect(existsSync(join(dir, "core.sqlite"))).toBe(true);
    });

    it("does not start on a directory holding a .restore-…: exit status 1, one line, and nothing made in it", async () => {
      const dir = join(top, "data");
      mkdirSync(join(dir, ".restore-20261204T031500Z-AbC123"), { recursive: true });
      const before = tree(dir);
      const started = await start(dir);
      expect(started).toMatchObject({ listened: false, status: 1 });
      expect(started.out).toMatch(/^not starting: .*\.restore-20261204T031500Z-AbC123 is there\. .*\n$/);
      expect(started.out.trimEnd().split("\n")).toHaveLength(1);
      expect(tree(dir)).toEqual(before);
      expect(statSync(dir).mode & 0o777).toBe(0o755); // not even the mode of the directory
    });

    it.each(["log", "database", "files out", "files in", "clean"])(
      "a restore with --force that died before the step '%s': refused; after the same restore again it starts on the backup's data",
      async (at) => {
        const dir = join(top, "data");
        expect((await start(dir)).listened).toBe(true); // a database with the schema, and files/
        const count = (sql: string) => {
          const db = new NodeD1Database(join(dir, "core.sqlite"));
          try {
            return db.execute<{ n: number }>(sql, []).results[0]!.n;
          } finally {
            db.close();
          }
        };
        const add = (email: string) => {
          const db = new NodeD1Database(join(dir, "core.sqlite"));
          db.execute("INSERT INTO invites (email, created_at) VALUES (?, 1)", [email]);
          db.close();
        };
        add("in-the-backup@example.com");
        const { dir: backup } = await backupData({ database: join(dir, "core.sqlite"), files: join(dir, "files"), into: join(top, "backups") });
        add("after-the-backup@example.com");

        const died = restoreData({ from: backup, dataDir: dir, force: true, step: (name) => { if (name === at) throw new Error("killed"); } });
        await expect(died).rejects.toThrow(/The service does not start while it is there/);
        const before = tree(dir);
        const refused = await start(dir);
        expect(refused).toMatchObject({ listened: false, status: 1 });
        expect(refused.out).toMatch(/^not starting: /);
        expect(tree(dir)).toEqual(before);

        await restoreData({ from: backup, dataDir: dir, force: true });
        expect(readdirSync(dir).filter((name) => name.startsWith("."))).toEqual([]);
        expect(await start(dir)).toMatchObject({ listened: true, status: 0 });
        expect(count("SELECT count(*) AS n FROM invites")).toBe(1);
      },
    );

    it("a restore into an empty directory that died: refused, and no empty database is made beside what it left", async () => {
      const dir = join(top, "data");
      expect((await start(dir)).listened).toBe(true);
      const { dir: backup } = await backupData({ database: join(dir, "core.sqlite"), files: join(dir, "files"), into: join(top, "backups") });
      const target = join(top, "restored");
      const died = restoreData({ from: backup, dataDir: target, step: (name) => { if (name === "log") throw new Error("killed"); } });
      await expect(died).rejects.toThrow(/run the same command again with --force/);
      expect(existsSync(join(target, "core.sqlite"))).toBe(false);
      expect(await start(target)).toMatchObject({ listened: false, status: 1 });
      expect(existsSync(join(target, "core.sqlite"))).toBe(false);
      await restoreData({ from: backup, dataDir: target, force: true });
      expect(await start(target)).toMatchObject({ listened: true, status: 0 });
    });
  });
});
