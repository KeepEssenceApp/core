// What `npm run test:node` does about Valkey before any test runs (valkey-global-setup.ts), seen from outside: the
// test runner is started as a child on valkey.test.ts with a chosen environment, and its exit status is read.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freePort } from "./valkey-docker";

const ROOT = join(import.meta.dirname, "..");

let bin: string; // a PATH with node in it and nothing else: no Docker
beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), "ke-valkey-nodocker-"));
  symlinkSync(process.execPath, join(bin, "node"));
});
afterAll(() => rmSync(bin, { recursive: true, force: true }));

function run(env: Record<string, string>): Promise<{ status: number | null; out: string }> {
  return new Promise((done) => {
    const child = spawn(
      process.execPath,
      [join(ROOT, "node_modules", "vitest", "vitest.mjs"), "run", "-c", "vitest.node.config.ts", "test-node/valkey.test.ts"],
      { cwd: ROOT, env: { HOME: process.env.HOME ?? "", TZ: "UTC", NO_COLOR: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    child.on("close", (status) => done({ status, out }));
  });
}

describe("the test run and Valkey", () => {
  it("KE_VALKEY_REQUIRED=1 and nothing answers at KE_VALKEY_URL: the run fails, no test runs", async () => {
    const port = await freePort();
    const ran = await run({ PATH: process.env.PATH ?? "", KE_VALKEY_REQUIRED: "1", KE_VALKEY_URL: `redis://127.0.0.1:${port}` });
    expect(ran.status).not.toBe(0);
    expect(ran.status).not.toBeNull();
    expect(ran.out).toContain("no Valkey answers there");
    expect(ran.out).not.toMatch(/\d+ passed/);
  }, 60_000);

  it("KE_VALKEY_REQUIRED=1, no address and no Docker: the run fails, no test runs", async () => {
    const ran = await run({ PATH: bin, KE_VALKEY_REQUIRED: "1" });
    expect(ran.status).not.toBe(0);
    expect(ran.status).not.toBeNull();
    expect(ran.out).toContain("KE_VALKEY_REQUIRED=1, but there is no Valkey to test against");
    expect(ran.out).not.toMatch(/\d+ passed/);
  }, 60_000);

  it("not required, no address and no Docker: the tests that need Valkey are skipped and counted, the rest pass", async () => {
    const ran = await run({ PATH: bin });
    expect(ran.out).toMatch(/Valkey: (\d+) tests that need it skipped \(no KE_VALKEY_URL and no Docker\)/);
    const counted = Number(/Valkey: (\d+) tests/.exec(ran.out)![1]);
    const skippedByRunner = Number(/(\d+) skipped/.exec(ran.out)![1]);
    expect(counted).toBe(skippedByRunner);
    expect(counted).toBeGreaterThanOrEqual(9);
    expect(ran.out).toMatch(/\d+ passed/); // the ones that need no Valkey still ran
    expect(ran.status).toBe(0);
  }, 60_000);
});
