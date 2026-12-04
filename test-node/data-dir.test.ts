// The data directory is 0700 and the database 0600 after a start, whatever they were and whatever the umask is
// (src/node/data-dir.ts).
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NodeD1Database } from "../src/node/d1";
import { closeToOthers } from "../src/node/data-dir";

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
