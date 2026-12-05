// From a copy of the R2 bucket to the file directory of this server (src/node/import-files.ts).
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { NodeD1Database } from "../src/node/d1";
import { LocalFiles } from "../src/node/files";
import { ASSET_KEY, clean, importFiles, main } from "../src/node/import-files";
import { applyMigrations, readMigrations } from "../src/node/migrate";

const base = mkdtempSync(join(tmpdir(), "ke-test-import-files-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const sha = (content: string) => createHash("sha256").update(content).digest("hex");
const key = (user: string, content: string) => `u/${user}/${sha(content)}`;

let seq = 0;
interface Row { user: string; content: string; status?: string; bytes?: number; key?: string; refs?: number }
/** A copy of a bucket (path -> content), a database with these asset rows, and a file directory that is not there yet. */
function setup(objects: Record<string, string>, rows: Row[]) {
  const root = join(base, `case-${++seq}`);
  const source = join(root, "r2");
  mkdirSync(source, { recursive: true });
  for (const [path, content] of Object.entries(objects)) {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), content);
  }
  const dbPath = join(root, "core.sqlite");
  const db = new NodeD1Database(dbPath);
  applyMigrations(db, readMigrations("migrations"));
  rows.forEach((r, i) =>
    db.execute("INSERT INTO assets (id, user_id, sha256, r2_key, bytes, content_type, refs, status, created_at) VALUES (?, ?, ?, ?, ?, 'image/png', ?, ?, 1)", [
      `ast_${i}`, r.user, sha(r.content), r.key ?? key(r.user, r.content), r.bytes ?? Buffer.byteLength(r.content), r.refs ?? 1, r.status ?? "stored",
    ]),
  );
  db.close();
  return { source, target: join(root, "files"), dbPath };
}
function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort();
}

describe("import files: a clean copy", () => {
  const A = "ann's image", B = "ann's pdf", C = "bob's image";
  const { source, target, dbPath } = setup(
    { [key("usr_ann", A)]: A, [key("usr_ann", B)]: B, [key("usr_bob-_1", C)]: C },
    [{ user: "usr_ann", content: A }, { user: "usr_ann", content: B }, { user: "usr_bob-_1", content: C }],
  );

  it("puts every object at its key, readable by the server's driver, with the driver's permissions", async () => {
    const report = await importFiles(source, target, dbPath);
    expect(clean(report)).toBe(true);
    expect(report.found).toBe(3);
    expect(report.copied.sort()).toEqual([key("usr_ann", A), key("usr_ann", B), key("usr_bob-_1", C)].sort());
    expect(report.bytes).toBe(A.length + B.length + C.length);
    expect(report.rows).toEqual({ stored: { rows: 3, withFile: 3 } });
    expect(tree(target)).toEqual(tree(source));
    const got = await new LocalFiles(target).get(key("usr_ann", A));
    expect(Buffer.from(await got!.arrayBuffer()).toString()).toBe(A);
    expect(statSync(join(target, key("usr_ann", A))).mode & 0o777).toBe(0o600);
    expect(statSync(join(target, "u", "usr_ann")).mode & 0o777).toBe(0o700);
    expect(statSync(target).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(target, ".tmp"))).toEqual([]);
  });

  it("run again, writes nothing: every file is already in place", async () => {
    const before = tree(target).map((f) => statSync(join(target, f)).mtimeMs);
    const report = await importFiles(source, target, dbPath);
    expect(report.copied).toEqual([]);
    expect(report.replaced).toEqual([]);
    expect(report.present).toHaveLength(3);
    expect(clean(report)).toBe(true);
    expect(tree(target).map((f) => statSync(join(target, f)).mtimeMs)).toEqual(before);
  });

  it("a file in place with other content (a copy that broke off) is written again; one that is missing is copied", async () => {
    writeFileSync(join(target, key("usr_ann", A)), "half");
    rmSync(join(target, key("usr_bob-_1", C)));
    const report = await importFiles(source, target, dbPath);
    expect(report.replaced).toEqual([key("usr_ann", A)]);
    expect(report.copied).toEqual([key("usr_bob-_1", C)]);
    expect(report.present).toEqual([key("usr_ann", B)]);
    expect(readFileSync(join(target, key("usr_ann", A)), "utf8")).toBe(A);
    expect(readFileSync(join(target, key("usr_bob-_1", C)), "utf8")).toBe(C);
  });

  it("the copy of the bucket is never written to", async () => {
    expect(tree(source)).toHaveLength(3);
    expect(readFileSync(join(source, key("usr_ann", A)), "utf8")).toBe(A);
  });
});

describe("import files: what is listed and left out, without stopping", () => {
  const GOOD = "good", WRONG = "what the key says";
  const objects: Record<string, string> = {
    [key("usr_ann", GOOD)]: GOOD,
    [key("usr_ann", WRONG)]: "something else",
    [`u/usr_ann/${sha("x").toUpperCase()}`]: "x",
    [`u/usr_ann/${sha("y").slice(0, 63)}`]: "y",
    [`u/usr_ann/${sha("z")}/extra`]: "z",
    [`u/usr.ann/${sha("d")}`]: "d",
    [`v/usr_ann/${sha("v")}`]: "v",
    [`usr_ann/${sha("n")}`]: "n",
    [`u/${sha("two")}`]: "two",
    ".DS_Store": "junk",
    [`u/usr_ann/${sha("t")}.tmp`]: "t",
  };
  const { source, target, dbPath } = setup(objects, [{ user: "usr_ann", content: GOOD }, { user: "usr_ann", content: WRONG }]);
  symlinkSync(join(source, key("usr_ann", GOOD)), join(source, "u", "usr_ann", sha("link")));

  it("a path that is not u/{account id}/{sha256}, and content that is not what the key says", async () => {
    const report = await importFiles(source, target, dbPath);
    expect(report.copied).toEqual([key("usr_ann", GOOD)]);
    expect(report.badKey.map((b) => b.key).sort()).toEqual(
      Object.keys(objects).filter((k) => k !== key("usr_ann", GOOD) && k !== key("usr_ann", WRONG)).concat(`u/usr_ann/${sha("link")}`).sort(),
    );
    expect(report.badKey.find((b) => b.key.endsWith(sha("link")))!.why).toBe("a symbolic link, not a file");
    expect(report.badContent).toEqual([{ key: key("usr_ann", WRONG), sha256: sha("something else") }]);
    // The asset whose file was refused is a stored asset without a file.
    expect(report.missingFiles.map((m) => m.key)).toEqual([key("usr_ann", WRONG)]);
    expect(clean(report)).toBe(false);
    // Only the one good file is in the directory, and nothing outside u/.
    expect(tree(target)).toEqual([key("usr_ann", GOOD)]);
  });

  it("the form of a key", () => {
    expect(ASSET_KEY.test(`u/usr_A-b_9/${"a".repeat(64)}`)).toBe(true);
    for (const bad of [`u/usr/${"a".repeat(63)}`, `u/usr/${"A".repeat(64)}`, `u//${"a".repeat(64)}`, `u/a/b/${"a".repeat(64)}`, `/u/usr/${"a".repeat(64)}`, `u/usr/${"a".repeat(64)}/`, `u/../${"a".repeat(64)}`, `u/us r/${"a".repeat(64)}`]) {
      expect(`${bad} ${ASSET_KEY.test(bad)}`).toBe(`${bad} false`);
    }
  });
});

describe("import files: held against the assets table", () => {
  const HAS = "row and file", ORPHAN = "file without a row", GONE = "row without a file", PENDING = "never uploaded", HALF = "uploaded, never completed", SIZE = "size differs";
  const { source, target, dbPath } = setup(
    { [key("usr_ann", HAS)]: HAS, [key("usr_gone", ORPHAN)]: ORPHAN, [key("usr_ann", HALF)]: HALF, [key("usr_ann", SIZE)]: SIZE },
    [
      { user: "usr_ann", content: HAS },
      { user: "usr_ann", content: GONE, refs: 2 },
      { user: "usr_ann", content: PENDING, status: "pending" },
      { user: "usr_ann", content: HALF, status: "pending" },
      { user: "usr_ann", content: "over", status: "over_quota" },
      { user: "usr_ann", content: SIZE, bytes: 999 },
      { user: "usr_bob", content: "moved", key: `u/usr_other/${sha("moved")}` },
    ],
  );

  it("lists stored rows without a file, files without a row, sizes that differ and rows with a key not their own", async () => {
    const report = await importFiles(source, target, dbPath);
    expect(report.missingFiles).toEqual([
      { id: "ast_1", key: key("usr_ann", GONE), bytes: GONE.length, refs: 2 },
      { id: "ast_6", key: `u/usr_other/${sha("moved")}`, bytes: 5, refs: 1 },
    ].sort((a, b) => (a.key < b.key ? -1 : 1)));
    expect(report.unknownFiles).toEqual([{ key: key("usr_gone", ORPHAN), bytes: ORPHAN.length }]);
    expect(report.sizeDiffers).toEqual([{ key: key("usr_ann", SIZE), bytes: SIZE.length, expected: 999 }]);
    expect(report.badRows).toEqual([{ id: "ast_6", key: `u/usr_other/${sha("moved")}`, expected: key("usr_bob", "moved") }]);
    // Unfinished uploads are counted, not listed: they have no file by design.
    expect(report.rows).toEqual({ stored: { rows: 4, withFile: 2 }, pending: { rows: 2, withFile: 1 }, over_quota: { rows: 1, withFile: 0 } });
    expect(clean(report)).toBe(false);
    // A file without a row is copied all the same.
    expect(tree(target)).toEqual(tree(source));
  });
});

describe("import files: a dry run", () => {
  it("lists the same and writes nothing, not even the directory", async () => {
    const X = "x content";
    const { source, target, dbPath } = setup({ [key("usr_ann", X)]: X, "stray.txt": "s" }, [{ user: "usr_ann", content: X }]);
    const report = await importFiles(source, target, dbPath, { dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(report.copied).toEqual([key("usr_ann", X)]);
    expect(report.badKey).toEqual([{ key: "stray.txt", why: "not u/{account id}/{sha256}" }]);
    expect(existsSync(target)).toBe(false);
  });
});

describe("import files: the database is only read", () => {
  const X = "x content";
  const md5 = (path: string) => createHash("md5").update(readFileSync(path)).digest("hex");
  const journalMode = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return String(Object.values(db.prepare("PRAGMA journal_mode").get()!)[0]);
    } finally {
      db.close();
    }
  };
  /** A database that is not in WAL mode, as `sqlite3 core.sqlite < export.sql` leaves one. */
  function notWal() {
    const made = setup({ [key("usr_ann", X)]: X }, [{ user: "usr_ann", content: X }]);
    const db = new DatabaseSync(made.dbPath);
    db.exec("PRAGMA journal_mode = DELETE");
    db.close();
    return made;
  }

  it("a dry run leaves a database that is not WAL as it is, byte for byte, and nothing beside it", async () => {
    const { source, target, dbPath } = notWal();
    const before = { bytes: md5(dbPath), mtime: statSync(dbPath).mtimeMs, beside: readdirSync(dirname(dbPath)).sort() };
    expect(journalMode(dbPath)).toBe("delete");
    const report = await importFiles(source, target, dbPath, { dryRun: true });
    expect(report.rows).toEqual({ stored: { rows: 1, withFile: 1 } });
    expect(md5(dbPath)).toBe(before.bytes);
    expect(statSync(dbPath).mtimeMs).toBe(before.mtime);
    expect(readdirSync(dirname(dbPath)).sort()).toEqual(before.beside);
    expect(journalMode(dbPath)).toBe("delete");
  });

  it("the real run does not change the database either: only the file directory is new", async () => {
    const { source, target, dbPath } = notWal();
    const before = { bytes: md5(dbPath), beside: readdirSync(dirname(dbPath)).sort() };
    expect(clean(await importFiles(source, target, dbPath))).toBe(true);
    expect(md5(dbPath)).toBe(before.bytes);
    expect(readdirSync(dirname(dbPath)).sort()).toEqual([...before.beside, "files"].sort());
    expect(journalMode(dbPath)).toBe("delete");
  });

  it("a WAL database with no log beside it gets none", async () => {
    const { source, target, dbPath } = setup({ [key("usr_ann", X)]: X }, [{ user: "usr_ann", content: X }]);
    expect(journalMode(dbPath)).toBe("wal");
    for (const f of [`${dbPath}-wal`, `${dbPath}-shm`]) rmSync(f, { force: true }); // what journalMode() above left
    const before = md5(dbPath);
    await importFiles(source, target, dbPath, { dryRun: true });
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
    expect(md5(dbPath)).toBe(before);
  });

  it("a database file that is read-only, in a directory that is, is read all the same", async () => {
    const { source, dbPath } = setup({ [key("usr_ann", X)]: X }, [{ user: "usr_ann", content: X }]);
    const locked = join(dirname(dbPath), "locked");
    mkdirSync(locked);
    const db = join(locked, "core.sqlite");
    writeFileSync(db, readFileSync(dbPath));
    chmodSync(db, 0o400);
    chmodSync(locked, 0o500);
    try {
      const lines: string[] = [];
      expect(await main([source, join(dirname(dbPath), "files"), "--db", db, "--dry-run"], (l) => void lines.push(l))).toBe(0);
      expect(lines.join("\n")).toMatch(/stored: 1 rows, 1 with their file/);
      expect(readdirSync(locked)).toEqual(["core.sqlite"]);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it("a database a running service has open is read with what its log holds, and not written to", async () => {
    const Y = "arrived while the service ran";
    const { source, target, dbPath } = setup({ [key("usr_ann", X)]: X }, [{ user: "usr_ann", content: X }]);
    const service = new NodeD1Database(dbPath);
    try {
      service.execute("INSERT INTO assets (id, user_id, sha256, r2_key, bytes, content_type, refs, status, created_at) VALUES ('ast_new', 'usr_ann', ?, ?, ?, 'image/png', 1, 'stored', 2)", [sha(Y), key("usr_ann", Y), Y.length]);
      expect(existsSync(`${dbPath}-wal`)).toBe(true);
      const before = md5(dbPath);
      const report = await importFiles(source, target, dbPath, { dryRun: true });
      expect(report.rows).toEqual({ stored: { rows: 2, withFile: 1 } });
      expect(report.missingFiles.map((m) => m.id)).toEqual(["ast_new"]);
      expect(md5(dbPath)).toBe(before);
      // The service can still write.
      service.execute("DELETE FROM assets WHERE id = 'ast_new'", []);
    } finally {
      service.close();
    }
  });

  it("a file that is no database, or a directory: one line and exit status 1, no stack, with and without --dry-run", async () => {
    const { source, target, dbPath } = setup({}, []);
    const text = join(dirname(dbPath), "export.sql");
    writeFileSync(text, "PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n".repeat(40));
    for (const [db, why] of [[text, /file is not a database/], [source, /not a file/]] as const) {
      for (const extra of [[], ["--dry-run"]]) {
        const lines: string[] = [];
        expect(await main([source, target, "--db", db, ...extra], (l) => void lines.push(l))).toBe(1);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/^import failed: /);
        expect(lines[0]).toMatch(why);
      }
    }
    expect(readFileSync(text, "utf8")).toMatch(/^PRAGMA foreign_keys=OFF;/);
    expect(existsSync(target)).toBe(false);
  });
});

describe("import files: what stops it", () => {
  it("no such copy, no such database, a database without the table, the two directories inside one another", async () => {
    const { source, target, dbPath } = setup({}, []);
    await expect(importFiles(join(source, "nope"), target, dbPath)).rejects.toThrow(/not a directory/);
    await expect(importFiles(source, target, join(source, "nope.sqlite"))).rejects.toThrow(/no such database/);
    const empty = join(dirname(source), "empty.sqlite");
    new NodeD1Database(empty).close();
    await expect(importFiles(source, target, empty)).rejects.toThrow(/no such table: assets/);
    await expect(importFiles(source, source, dbPath)).rejects.toThrow(/must not be the same directory/);
    await expect(importFiles(source, join(source, "u"), dbPath)).rejects.toThrow(/inside one another/);
    await expect(importFiles(join(source), dirname(source), dbPath)).rejects.toThrow(/inside one another/);
  });

  // Whatever the temporary directory of the machine is: here the path goes through a link on purpose (on macOS
  // the default temporary directory is one already, /var -> /private/var).
  it("the two directories inside one another, when a path to them goes through a symbolic link", async () => {
    const { source, target, dbPath } = setup({}, []);
    const link = join(dirname(source), "link-to-r2");
    symlinkSync(source, link);
    // The file directory is not there yet, and lies inside the copy: by the link, and the copy by the link.
    await expect(importFiles(source, join(link, "u"), dbPath)).rejects.toThrow(/inside one another/);
    await expect(importFiles(source, join(link, "a", "b"), dbPath)).rejects.toThrow(/inside one another/);
    await expect(importFiles(source, link, dbPath)).rejects.toThrow(/must not be the same directory/);
    // The copy named through a link above it, and the copy inside a file directory that is a link.
    const outer = join(dirname(source), "link-to-case");
    symlinkSync(dirname(source), outer);
    await expect(importFiles(join(outer, "r2"), join(source, "u"), dbPath)).rejects.toThrow(/inside one another/);
    await expect(importFiles(source, outer, dbPath)).rejects.toThrow(/inside one another/);
    // A link that leads nowhere is followed to where it points: a file directory made there would be in the copy.
    const dangling = join(dirname(source), "link-to-nowhere");
    symlinkSync(join(source, "later"), dangling);
    await expect(importFiles(source, dangling, dbPath)).rejects.toThrow(/inside one another/);
    expect(readdirSync(source)).toEqual([]);

    // Not inside one another: a link beside the copy that leads to a separate directory is used as before.
    const elsewhere = join(dirname(source), "elsewhere");
    mkdirSync(elsewhere);
    const side = join(dirname(source), "link-to-elsewhere");
    symlinkSync(elsewhere, side);
    const report = await importFiles(source, join(side, "files"), dbPath);
    expect(report.found).toBe(0);
  });
});

describe("import files: the command line", () => {
  it("0 when nothing is left to look at, 3 when lists are, 2 when not started, 1 when it failed", async () => {
    const X = "x content";
    const ok = setup({ [key("usr_ann", X)]: X }, [{ user: "usr_ann", content: X }]);
    const lines: string[] = [];
    const print = (l: string) => void lines.push(l);
    expect(await main([ok.source, ok.target, "--db", ok.dbPath], print)).toBe(0);
    expect(lines.join("\n")).toMatch(/passed both checks: 1 files, 9 bytes\n {2}copied: 1\n/);
    expect(lines.join("\n")).toMatch(/result: every file is in place and every stored asset has its file$/);

    const odd = setup({ [key("usr_ann", X)]: X, "stray.txt": "s" }, []);
    lines.length = 0;
    expect(await main([odd.source, odd.target, "--db", odd.dbPath, "--dry-run"], print)).toBe(3);
    const text = lines.join("\n");
    expect(text).toMatch(/\(dry run: nothing written\)/);
    expect(text).toMatch(/not imported, the path is not a key: 1\n {2}stray\.txt {2}\(not u\/\{account id\}\/\{sha256\}\)/);
    expect(text).toMatch(/a file, no row in the database \(copied all the same\): 1\n {2}u\/usr_ann\/[0-9a-f]{64} {2}\(9 bytes\)/);
    expect(text).toMatch(/result: done, with the lists above to look at$/);

    expect(await main([ok.source, ok.target], print)).toBe(2);
    expect(await main([ok.source], print)).toBe(2);
    expect(await main([ok.source, ok.target, "--db", ok.dbPath, "--nope"], print)).toBe(2);
    lines.length = 0;
    expect(await main([join(ok.source, "nope"), ok.target, "--db", ok.dbPath], print)).toBe(1);
    expect(lines[0]).toMatch(/^import failed: .*not a directory/);
  });
});
