// What keeps two test processes apart on one Valkey. No vitest in here: the second process of the "two test
// processes" test (fixtures/valkey-peer.ts) uses the same code outside vitest.
import { openValkey, type Valkey } from "../src/node/valkey";

export interface ValkeyScope {
  db: number;
  prefix: string;
}

/**
 * A logical database by vitest's worker number, and a prefix by process id. Processes running at the same time
 * have different worker numbers, so different databases, as long as there are fewer workers than databases; the
 * prefix keeps them apart beyond that, and on channels, which are not divided by database. Database 0 is left alone.
 */
export function valkeyScope(poolId: number, pid: number, databases = 16): ValkeyScope {
  const db = databases > 1 ? 1 + ((Math.max(1, poolId) - 1) % (databases - 1)) : 0;
  return { db, prefix: `ke-test:${pid}:` };
}

export function openScoped(url: string, scope: ValkeyScope): Valkey {
  return openValkey(url, { db: scope.db, prefix: scope.prefix });
}

export async function untilAvailable(valkey: Valkey, withinMs = 10_000): Promise<void> {
  const until = Date.now() + withinMs;
  while (!valkey.available()) {
    if (Date.now() >= until) throw new Error("the test Valkey did not become available");
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Every key in this client's database, whoever wrote it. */
export async function allKeys(valkey: Valkey, match = "*"): Promise<string[]> {
  const keys: string[] = [];
  let cursor = "0";
  do {
    const [next, page] = await valkey.commands.scan(cursor, "MATCH", match, "COUNT", 500);
    keys.push(...page);
    cursor = next;
  } while (cursor !== "0");
  return keys;
}

/**
 * Empties what this process owns: the keys under its prefix. Not FLUSHDB: with more workers than databases two
 * processes share one, and a Valkey named by KE_VALKEY_URL may hold other things.
 */
export async function clearScope(valkey: Valkey): Promise<void> {
  const keys = await allKeys(valkey, `${valkey.name("x").slice(0, -1).replace(/[\\*?[\]]/g, "\\$&")}*`);
  for (let i = 0; i < keys.length; i += 500) await valkey.commands.del(...keys.slice(i, i + 500));
}
