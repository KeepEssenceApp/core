// The same tests as vitest.config.ts, on Node with SQLite instead of the Workers runtime with D1.
// `cloudflare:test` resolves to test/node/cloudflare-test.ts; the test files themselves are untouched.
// test-node/ holds the tests of the Node adapters themselves, which only run here.
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// The Workers runtime is always in UTC; the tests must not depend on the zone of the machine they run on.
process.env.TZ = "UTC";

// Tests of test/ that do not apply on Node, by full name, each with its reason. They are skipped here and still run
// on the Workers runtime (vitest.config.ts).
const D1_ONLY = [
  // Asserts `meta.rows_read`, a count D1 reports. SQLite gives node:sqlite no such number (sqlite3_stmt_status is not
  // exposed), and the adapter does not make one up. The property behind it, that the status read is bounded by the
  // user's live claims and not by the size of the table, is checked on SQLite's own terms in
  // test-node/d1-adapter.test.ts ("the claims read of GET /v1/status ...").
  "K9 claims K9 claims: status reads only live claims for the requested user",
];
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export default defineConfig({
  resolve: { alias: { "cloudflare:test": resolve(import.meta.dirname, "test/node/cloudflare-test.ts") } },
  test: {
    include: ["test/**/*.test.ts", "test-node/**/*.test.ts"],
    testNamePattern: new RegExp(`^(?!(?:${D1_ONLY.map(escape).join("|")})$)`),
    setupFiles: ["test/setup.ts", "test-node/setup.ts"],
    // Finds the Valkey the tests of test-node/ use, or starts a throwaway one (test-node/valkey-global-setup.ts).
    globalSetup: ["test-node/valkey-global-setup.ts"],
    testTimeout: 20000,
    pool: "forks",
  },
});
