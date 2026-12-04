// The same tests as vitest.config.ts, on Node with SQLite instead of the Workers runtime with D1.
// `cloudflare:test` resolves to test/node/cloudflare-test.ts; the test files themselves are untouched.
// test-node/ holds the tests of the Node adapters themselves, which only run here.
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// The Workers runtime is always in UTC; the tests must not depend on the zone of the machine they run on.
process.env.TZ = "UTC";

export default defineConfig({
  resolve: { alias: { "cloudflare:test": resolve(import.meta.dirname, "test/node/cloudflare-test.ts") } },
  test: {
    include: ["test/**/*.test.ts", "test-node/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    testTimeout: 20000,
    pool: "forks",
  },
});
