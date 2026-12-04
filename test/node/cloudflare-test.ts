// Stands in for the `cloudflare:test` module when the same test files run on Node (see vitest.node.config.ts).
// The tests are not changed: they import `env`, `reset`, `applyD1Migrations`, `createExecutionContext` and
// `waitOnExecutionContext` from here, and get the Node database and file store behind the same interfaces.
import "../../src/node/globals";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { NodeD1Database } from "../../src/node/d1";
import { LocalFiles } from "../../src/node/files";
import { applyMigrations, readMigrations, type Migration } from "../../src/node/migrate";

/** The [vars] of wrangler.test.toml: what the Workers test runtime hands the tests as plain bindings. */
function wranglerVars(path: string): Record<string, string> {
  const vars: Record<string, string> = {};
  let section = "";
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const head = /^\s*\[+([^\]]+)\]+/.exec(line);
    if (head) section = head[1]!.trim();
    const pair = /^\s*([A-Z0-9_]+)\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(line);
    if (pair && section === "vars") vars[pair[1]!] = JSON.parse(`"${pair[2]}"`);
  }
  return vars;
}

const db = new NodeD1Database(":memory:");
const dir = mkdtempSync(join(tmpdir(), "ke-test-files-"));
let store = new LocalFiles(dir);
// What the tests ask of `env.FILES` beyond the FileStore interface, kept out of the driver: R2 also takes a string
// as the body (`put(key, "x")`), and the store is emptied between tests.
const files = {
  get: (key: string) => store.get(key),
  put: (key: string, body: ReadableStream<Uint8Array> | string, options?: { httpMetadata: { contentType: string } }) =>
    store.put(key, typeof body === "string" ? (new Blob([body]).stream() as ReadableStream<Uint8Array>) : body, options),
  delete: (keys: string | string[]) => store.delete(keys),
  list: (options?: { prefix?: string; limit?: number }) => store.list(options),
};
function clearFiles(): void {
  rmSync(dir, { recursive: true, force: true });
  store = new LocalFiles(dir);
}
// The directory goes when the tests of the file are done. Not on the process's "exit": vitest ends each of its
// forked workers with SIGTERM, and a process ended by a signal never emits it. This module is first loaded by
// test/setup.ts, so the hook is one of the test file's own.
afterAll(() => rmSync(dir, { recursive: true, force: true }));

export const env: Record<string, unknown> = {
  ...wranglerVars("wrangler.test.toml"),
  // The bindings vitest.config.ts gives the Workers run.
  ADMIN_SECRET: "test-admin-secret",
  SIGNING_KEY: "test-signing-key",
  APP_ORIGIN: "https://app.test",
  LLM_API_KEY: "",
  LLM_BASE_URL: "https://model.test",
  RESEND_API_KEY: "",
  TEST_MIGRATIONS: readMigrations("migrations"),
  DB: db,
  FILES: files,
};

/** Empties the database and the file store. */
export async function reset(): Promise<void> {
  db.reset();
  clearFiles();
}

export async function applyD1Migrations(target: unknown, migrations: Migration[]): Promise<void> {
  applyMigrations(target as NodeD1Database, migrations);
}

const pending = new WeakMap<object, Promise<unknown>[]>();

export function createExecutionContext(): ExecutionContext {
  const ctx = {
    waitUntil(promise: Promise<unknown>): void {
      pending.get(ctx)!.push(promise);
    },
    passThroughOnException(): void {},
    props: {},
  };
  pending.set(ctx, []);
  return ctx as unknown as ExecutionContext;
}

export async function waitOnExecutionContext(ctx: ExecutionContext): Promise<void> {
  const list = pending.get(ctx) ?? [];
  // A background job may start another: wait until none is left.
  for (let seen = 0; seen < list.length; ) {
    const batch = list.slice(seen);
    seen = list.length;
    await Promise.allSettled(batch);
  }
}
