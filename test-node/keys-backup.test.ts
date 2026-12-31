// A backup of the service's data holds no key and no master key (core#186): the database keeps the hash of a key
// and, while the switch `key_copy` is on, its encrypted copy; the master key is in the server's configuration (the
// environment), which no backup copies. A restored backup together with the configuration gives the copies back;
// the backup alone gives none.
//
// The key and the master key here are made while the test runs. Neither is written in this file.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { backupData } from "../src/node/backup";
import { NodeD1Database } from "../src/node/d1";
import { applyMigrations, readMigrations } from "../src/node/migrate";
import { mintKey, openKey, REVOKED_KEY_SET, sealKey, type KeyRow } from "../src/services/keys";
import { b64url } from "../src/util";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ke-keys-backup-test-"));
  mkdirSync(join(root, "data", "files"), { recursive: true, mode: 0o700 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function everyFile(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? everyFile(path) : [path];
  });
}

describe("K32 keys: what a backup holds", () => {
  it("K32 backup: the hash and the encrypted copy of a key are in it; the key and the master key, in any form, are not", async () => {
    const masterBytes = crypto.getRandomValues(new Uint8Array(32));
    const master = b64url(masterBytes);
    const env = { KEY_COPY: "1", KEY_MASTER_KEYS: `1:${master}` } as unknown as Env;
    const database = join(root, "data", "core.sqlite");
    const db = new NodeD1Database(database);
    applyMigrations(db, readMigrations("migrations"));
    db.execute("INSERT INTO users (id, email, created_at) VALUES ('usr_1', 'ann@example.com', 1)", []);
    // A key as `createKey` stores it while a copy is kept: made, sealed and written with the same functions.
    const minted = await mintKey("analyzer");
    const sealed = (await sealKey(env, "key_1", "usr_1", minted.text))!;
    db.execute("INSERT INTO keys (id, user_id, name, kind, key_hash, head, tail, cipher, cipher_version, assistant_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
      "key_1",
      "usr_1",
      "Reader",
      "analyzer",
      minted.hash,
      minted.head,
      minted.tail,
      sealed.cipher,
      sealed.version,
      "ast_1",
      2,
    ]);
    db.execute("INSERT INTO key_activity (id, user_id, key_id, at, action, client, expires_at) VALUES ('kal_1', 'usr_1', 'key_1', 3, 'copy', 'Test browser', 4)", []);
    db.close();

    const { dir } = await backupData({ database, files: join(root, "data", "files"), into: join(root, "backups") });
    const files = everyFile(dir);
    expect(files.map((f) => f.slice(dir.length + 1)).sort()).toEqual(["core.sqlite", "manifest.json"]);
    const bytes = Buffer.concat(files.map((f) => readFileSync(f)));
    // The test looks at the right bytes: what is stored of the key is there.
    expect(bytes.includes(Buffer.from(minted.hash))).toBe(true);
    expect(bytes.includes(Buffer.from(sealed.cipher))).toBe(true);
    // The key: as it is, without its prefix, a part of it, and as bytes of any of the usual encodings.
    const secret = minted.text.slice(3);
    for (const [what, needle] of [
      ["the key", Buffer.from(minted.text)],
      ["the key without its prefix", Buffer.from(secret)],
      ["a part of the key", Buffer.from(secret.slice(5, 29))],
      ["the key in UTF-16", Buffer.from(minted.text, "utf16le")],
      ["the key in base64", Buffer.from(Buffer.from(minted.text).toString("base64").slice(0, 40))],
      ["the key in hex", Buffer.from(Buffer.from(minted.text).toString("hex"))],
      ["the master key as configured", Buffer.from(master)],
      ["a part of the master key", Buffer.from(master.slice(6, 30))],
      ["the master key's bytes", Buffer.from(masterBytes)],
      ["the master key in base64", Buffer.from(Buffer.from(masterBytes).toString("base64").slice(0, 40))],
      ["the master key in hex", Buffer.from(Buffer.from(masterBytes).toString("hex"))],
      ["the name of the setting", Buffer.from("KEY_MASTER_KEYS")],
    ] as [string, Buffer][]) {
      expect(`${what}: ${bytes.includes(needle)}`).toBe(`${what}: false`);
    }
    // No column of the table could hold it: the names of its columns are these, and none is the key.
    const copy = new NodeD1Database(join(dir, "core.sqlite"));
    expect(copy.execute<{ name: string }>("SELECT name FROM pragma_table_info('keys') ORDER BY cid", []).results.map((c) => c.name)).toEqual([
      "id", "user_id", "name", "kind", "key_hash", "head", "tail", "cipher", "cipher_version", "device_id", "assistant_id", "created_at", "last_used_at", "last_used_by", "last_action",
      "last_save_at", "last_save_result", "last_save_kind", "last_save_item_id", "last_save_reason", "last_failed_at", "last_failed_kind", "last_failed_reason", "revoked_at",
      // core#250: the hash of a revoked key, kept aside. A hash as `key_hash` is, and never the key (the next case).
      "revoked_hash",
    ]);
    const row = copy.execute<KeyRow>("SELECT * FROM keys", []).results[0]!;
    copy.close();
    // The backup alone opens nothing; with the configuration of the server it gives the key back; with another
    // master key it does not.
    expect(await openKey({} as Env, row)).toBeNull();
    expect(await openKey({ KEY_MASTER_KEYS: `1:${b64url(crypto.getRandomValues(new Uint8Array(32)))}` } as unknown as Env, row)).toBeNull();
    expect(await openKey(env, row)).toBe(minted.text);
  });

  // core#250. The database keeps the hash of a revoked key aside for 30 days at most. A backup made in those days
  // holds it for as long as the backup itself is kept, as it holds everything else of the database on that day.
  it("K38 backup: of a key that was revoked, the hash kept aside is in a backup made in its 30 days; the key, in any form, is not, and no hash that lets it in", async () => {
    const database = join(root, "data", "core.sqlite");
    const db = new NodeD1Database(database);
    applyMigrations(db, readMigrations("migrations"));
    db.execute("INSERT INTO users (id, email, created_at) VALUES ('usr_1', 'ann@example.com', 1)", []);
    const minted = await mintKey("writer");
    db.execute("INSERT INTO keys (id, user_id, name, kind, key_hash, head, tail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ["key_1", "usr_1", "Clipper", "writer", minted.hash, minted.head, minted.tail, 2]);
    // Revoked as the core revokes a key the user made.
    db.execute(`UPDATE keys SET revoked_at = 3, ${REVOKED_KEY_SET} WHERE id = 'key_1' AND revoked_at IS NULL`, []);
    db.close();

    const { dir } = await backupData({ database, files: join(root, "data", "files"), into: join(root, "backups") });
    const bytes = Buffer.concat(everyFile(dir).map((f) => readFileSync(f)));
    expect(bytes.includes(Buffer.from(minted.hash))).toBe(true);
    const secret = minted.text.slice(3);
    for (const [what, needle] of [
      ["the key", Buffer.from(minted.text)],
      ["the key without its prefix", Buffer.from(secret)],
      ["a part of the key", Buffer.from(secret.slice(5, 29))],
      ["the key in UTF-16", Buffer.from(minted.text, "utf16le")],
      ["the key in base64", Buffer.from(Buffer.from(minted.text).toString("base64").slice(0, 40))],
      ["the key in hex", Buffer.from(Buffer.from(minted.text).toString("hex"))],
    ] as [string, Buffer][]) {
      expect(`${what}: ${bytes.includes(needle)}`).toBe(`${what}: false`);
    }
    const copy = new NodeD1Database(join(dir, "core.sqlite"));
    // Compared in the database: what comes out is true or false, never a hash.
    expect(copy.execute("SELECT key_hash IS NULL AS lets_nothing_in, revoked_hash = ? AS aside, cipher IS NULL AS no_copy FROM keys", [minted.hash]).results).toEqual([{ lets_nothing_in: 1, aside: 1, no_copy: 1 }]);
    copy.close();
  });
});
