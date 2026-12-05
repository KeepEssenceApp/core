// For the tests of test-node/ that need a real Valkey: where it is (valkey-global-setup.ts found it), this test
// process's own database and prefix, emptied before every test, and `it` variants that skip, and count the skip,
// when there is none.
import { appendFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, inject, it } from "vitest";
import type { Valkey } from "../src/node/valkey";
import { clearScope, openScoped, untilAvailable, valkeyScope, type ValkeyScope } from "./valkey-scope";

export const provided = inject("valkey");
export const poolId = Number(process.env.VITEST_POOL_ID ?? "1") || 1;

type Body = () => unknown;

function skipped(name: string, reason: string) {
  appendFileSync(provided.skipLog, `${reason}\n`);
  it.skip(name, () => undefined);
}

/** A test that needs the run's Valkey. */
export function valkeyIt(name: string, body: Body, timeout?: number) {
  if (provided.url) it(name, body, timeout);
  else skipped(name, "no Valkey");
}

/**
 * A test that needs a Valkey of its own to stop and start, so Docker. Under KE_VALKEY_REQUIRED=1 it fails instead
 * of being skipped.
 */
export function dockerIt(name: string, body: Body, timeout?: number) {
  if (provided.docker) it(name, body, timeout);
  else if (provided.required) it(name, () => { throw new Error("KE_VALKEY_REQUIRED=1, but this test needs Docker to stop and start a Valkey of its own"); });
  else skipped(name, "no Docker to stop and start a Valkey");
}

/** This process's client on the run's Valkey. Call inside a describe; the tests get it from the returned function. */
export function useValkey(): { valkey: () => Valkey; scope: ValkeyScope } {
  let client: Valkey | undefined;
  let scope = valkeyScope(poolId, process.pid);
  const holder = { valkey: () => client!, scope };
  if (!provided.url) return holder;
  beforeAll(async () => {
    const probe = openScoped(provided.url, { db: 0, prefix: "" });
    try {
      await untilAvailable(probe);
      const answer = (await probe.commands.config("GET", "databases").catch(() => [])) as string[];
      const databases = Number(answer[1]) || 16;
      scope = holder.scope = valkeyScope(poolId, process.pid, databases);
    } finally {
      await probe.close();
    }
    client = openScoped(provided.url, scope);
    await untilAvailable(client);
  });
  beforeEach(async () => {
    await clearScope(client!);
  });
  afterAll(async () => {
    if (client) await clearScope(client).catch(() => undefined);
    await client?.close();
  });
  return holder;
}
