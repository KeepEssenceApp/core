// The migrations at a start of the server (src/node/migrate.ts): which files ran is read from d1_migrations by
// name. Production stands at 0001..0009 and 0013; 0010..0012 are on branches that merge later, with smaller numbers.
// 0100 and 0101 are the platform's own series, numbered apart from the product's: the jobs table, and the columns of
// usage_records for what became of a request. 0102 and 0103 follow them by number: the two indexes of the storage count
// (core#97), and the five columns of a device's last save (core#102). 0104 is r7.7: a copied text, the pictures of an
// item, the fingerprints, and a device's last refused save. 0105 is the conversation about an item (project#8): one table.
import { describe, expect, it } from "vitest";
import { NodeD1Database } from "../src/node/d1";
import { applyMigrations, readMigrations, type Migration } from "../src/node/migrate";

const REAL = readMigrations("migrations");
const names = (db: NodeD1Database): string[] => db.execute<{ name: string }>("SELECT name FROM d1_migrations ORDER BY id", []).results.map((r) => r.name);
const tables = (db: NodeD1Database): string[] => db.execute<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'later_%' ORDER BY name", []).results.map((r) => r.name);
const later = (n: string): Migration => ({ name: `${n}_later.sql`, queries: [`CREATE TABLE later_${n} (id TEXT PRIMARY KEY)`] });

describe("migrations: what has not run is every file d1_migrations does not name", () => {
  it("the repository's own files are 0001..0009, 0013 and 0100..0105, and a new database gets them in that order", () => {
    expect(REAL.map((m) => m.name.slice(0, 4))).toEqual(["0001", "0002", "0003", "0004", "0005", "0006", "0007", "0008", "0009", "0013", "0100", "0101", "0102", "0103", "0104", "0105"]);
    const db = new NodeD1Database(":memory:");
    expect(applyMigrations(db, REAL)).toEqual(REAL.map((m) => m.name));
    expect(applyMigrations(db, REAL)).toEqual([]);
    db.close();
  });

  it("files with a smaller number than one that ran are applied when they arrive, once, in the order of their names", () => {
    const db = new NodeD1Database(":memory:");
    applyMigrations(db, REAL);
    const merged = [...REAL, later("0012"), later("0010"), later("0011")].sort((a, b) => (a.name < b.name ? -1 : 1));
    expect(merged.map((m) => m.name.slice(0, 4)).slice(-10)).toEqual(["0010", "0011", "0012", "0013", "0100", "0101", "0102", "0103", "0104", "0105"]);
    expect(applyMigrations(db, merged)).toEqual(["0010_later.sql", "0011_later.sql", "0012_later.sql"]);
    expect(tables(db)).toEqual(["later_0010", "later_0011", "later_0012"]);
    // 0013 and 0100..0105 have their one row still: they were not run again.
    expect(names(db)).toEqual([...REAL.map((m) => m.name), "0010_later.sql", "0011_later.sql", "0012_later.sql"]);
    expect(applyMigrations(db, merged)).toEqual([]);
    db.close();
  });

  it("a database that stopped at 0009 gets 0010 before 0013; one of them arriving alone later is still applied", () => {
    const db = new NodeD1Database(":memory:");
    applyMigrations(db, REAL.slice(0, 9));
    expect(applyMigrations(db, [...REAL.slice(0, 9), later("0010"), ...REAL.slice(9)])).toEqual(["0010_later.sql", ...REAL.slice(9).map((m) => m.name)]);
    expect(applyMigrations(db, [...REAL.slice(0, 9), later("0010"), later("0011"), ...REAL.slice(9)])).toEqual(["0011_later.sql"]);
    db.close();
  });

  it("a file that fails leaves no row and nothing of itself; the ones before it stay", () => {
    const db = new NodeD1Database(":memory:");
    const broken: Migration = { name: "0011_broken.sql", queries: ["CREATE TABLE later_half (id TEXT);\nINSERT INTO no_such_table VALUES (1)"] };
    expect(() => applyMigrations(db, [later("0010"), broken, later("0012")])).toThrow(/no_such_table/);
    expect(names(db)).toEqual(["0010_later.sql"]);
    expect(tables(db)).toEqual(["later_0010"]);
    db.close();
  });
});
