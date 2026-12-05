// The second test process of "two test processes do not see each other's keys or messages" (valkey.test.ts).
// It takes its database and prefix the way a vitest worker does (valkey-scope.ts), from its own worker number and
// process id, writes the same key name and hears the same channel name as the test, and reports what it saw.
import { createInterface } from "node:readline";
import { allKeys, clearScope, openScoped, untilAvailable, valkeyScope } from "../valkey-scope";

const scope = valkeyScope(Number(process.env.VITEST_POOL_ID), process.pid, Number(process.env.KE_PEER_DATABASES));
const valkey = openScoped(process.env.KE_PEER_URL!, scope);
await untilAvailable(valkey);
await clearScope(valkey); // as before every test; must not take the other process's key with it

const messages: string[] = [];
await valkey.subscribe("ke:test:channel", (m) => messages.push(m)).ready;
await valkey.commands.set(valkey.name("ke:test:key"), "peer");
console.log("ready");

for await (const line of createInterface({ input: process.stdin })) {
  if (line !== "go") continue;
  await valkey.publish("ke:test:channel", "from-peer");
  await new Promise((r) => setTimeout(r, 300));
  const key = await valkey.commands.get(valkey.name("ke:test:key"));
  console.log(`result ${JSON.stringify({ scope, key, messages, keysInDatabase: await allKeys(valkey) })}`);
  break;
}
await valkey.close();
process.exit(0);
