// The Valkey client (src/node/valkey.ts) against a real Valkey: the one of this run (valkey-global-setup.ts), and
// for the tests that stop and start the server, a container of their own.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join, relative } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { COMMAND_TIMEOUT_MS, openValkey, valkeyName, type Valkey } from "../src/node/valkey";
import { freePort, startValkeyContainer, type ValkeyContainer } from "./valkey-docker";
import { dockerIt, poolId, provided, useValkey, valkeyIt } from "./valkey-env";
import { allKeys, clearScope, openScoped, untilAvailable, valkeyScope } from "./valkey-scope";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How long `command` took to fail, and with what. Fails the test if it did not fail. */
async function failsAfter(command: () => Promise<unknown>): Promise<{ ms: number; message: string }> {
  const from = performance.now();
  try {
    await command();
  } catch (error) {
    return { ms: performance.now() - from, message: (error as Error).message };
  }
  throw new Error("the command did not fail");
}

async function until(what: () => boolean | Promise<boolean>, withinMs: number, name: string): Promise<void> {
  const end = Date.now() + withinMs;
  while (!(await what())) {
    if (Date.now() >= end) throw new Error(`not within ${withinMs} ms: ${name}`);
    await sleep(25);
  }
}

const opened: Valkey[] = [];
function open(url: string, options?: Parameters<typeof openValkey>[1]): Valkey {
  const valkey = openValkey(url, options);
  opened.push(valkey);
  return valkey;
}
afterEach(async () => {
  for (const valkey of opened.splice(0)) await valkey.close();
});

describe("Valkey names", () => {
  it("one function builds every key and channel name, with an optional prefix", () => {
    expect(valkeyName("", "ke:q:kick")).toBe("ke:q:kick");
    expect(valkeyName("rehearsal:", "ke:q:kick")).toBe("rehearsal:ke:q:kick");
    expect(() => valkeyName("", "")).toThrow();
    expect(() => valkeyName("", "two words")).toThrow();
  });

  it("the client library is imported in src/node/valkey.ts and nowhere else", () => {
    const root = join(import.meta.dirname, "..");
    const importing: string[] = [];
    for (const dir of ["src", "test", "test-node", "scripts"]) {
      for (const entry of readdirSync(join(root, dir), { withFileTypes: true, recursive: true })) {
        const path = join(entry.parentPath, entry.name);
        if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
        if (/(from\s*|import\s*\(\s*|require\s*\(\s*)["']ioredis["'/]/.test(readFileSync(path, "utf8"))) importing.push(relative(root, path));
      }
    }
    expect(importing).toEqual([join("src", "node", "valkey.ts")]);
  });
});

describe("Valkey client, connected", () => {
  const { valkey } = useValkey();

  valkeyIt("reads and writes", async () => {
    const v = valkey();
    const key = v.name("ke:test:value");
    expect(await v.commands.get(key)).toBeNull();
    expect(await v.commands.set(key, "one")).toBe("OK");
    expect(await v.commands.get(key)).toBe("one");
    expect(await v.commands.incr(v.name("ke:test:count"))).toBe(1);
    expect(await v.commands.incr(v.name("ke:test:count"))).toBe(2);
    expect(await v.commands.set(v.name("ke:test:once"), "a", "PX", 10_000, "NX")).toBe("OK");
    expect(await v.commands.set(v.name("ke:test:once"), "b", "PX", 10_000, "NX")).toBeNull();
    expect(await v.commands.pttl(v.name("ke:test:once"))).toBeGreaterThan(0);
    expect(await v.commands.del(key)).toBe(1);
    expect(await v.commands.get(key)).toBeNull();
  });

  valkeyIt("every test starts with nothing of its own left from the one before", async () => {
    // "reads and writes" above left ke:test:count and ke:test:once behind.
    const v = valkey();
    expect(await allKeys(v, `${v.name("ke:test:")}*`)).toEqual([]);
  });

  valkeyIt("the name the server sees carries the prefix", async () => {
    const v = valkey();
    await v.commands.set(v.name("ke:test:value"), "x");
    const keys = await allKeys(v, "*ke:test:value");
    expect(keys).toContain(`ke-test:${process.pid}:ke:test:value`);
    expect(keys).not.toContain("ke:test:value");
  });

  valkeyIt("a subscription hears what another connection publishes, and no longer after it is closed", async () => {
    const v = valkey();
    const other = open(provided.url, { db: 0, prefix: v.name("x").slice(0, -1) }); // another database: channels do not care
    await untilAvailable(other);
    const heard: string[] = [];
    const subscription = v.subscribe("ke:test:channel", (m) => heard.push(m));
    const second: string[] = [];
    const also = v.subscribe("ke:test:channel", (m) => second.push(m));
    await Promise.all([subscription.ready, also.ready]);

    expect(await other.publish("ke:test:channel", "one")).toBe(1);
    await until(() => heard.length === 1 && second.length === 1, 2000, "the message arrives at both listeners");
    // The request-path connection is not the subscribing one: it still takes commands.
    expect(await v.commands.ping()).toBe("PONG");

    await also.close();
    await other.publish("ke:test:channel", "two");
    await until(() => heard.length === 2, 2000, "the second message arrives");
    expect(second).toEqual(["one"]);

    await subscription.close();
    expect(await other.publish("ke:test:channel", "three")).toBe(0);
    await sleep(100);
    expect(heard).toEqual(["one", "two"]);
  });

  valkeyIt("a blocking read waits on its own connection, and the others answer meanwhile", async () => {
    const v = valkey();
    const reader = v.blocking();
    await until(() => reader.status === "ready", 5000, "the blocking connection is ready");
    const list = v.name("ke:test:list");
    const stream = v.name("ke:test:stream");

    const popped = reader.blpop(list, 5);
    await sleep(150);
    // While that read waits: a command on the request path answers at once.
    const from = performance.now();
    expect(await v.commands.ping()).toBe("PONG");
    expect(performance.now() - from).toBeLessThan(500);
    await v.commands.rpush(list, "job-1");
    expect(await popped).toEqual([list, "job-1"]);

    // The same with a stream and a consumer group, the shape the queue will use.
    await v.commands.xgroup("CREATE", stream, "workers", "0", "MKSTREAM");
    const read = reader.xreadgroup("GROUP", "workers", "w1", "COUNT", 1, "BLOCK", 5000, "STREAMS", stream, ">");
    await sleep(150);
    const id = await v.commands.xadd(stream, "*", "job", "7");
    const answer = (await read) as [string, [string, string[]][]][];
    expect(answer[0]![0]).toBe(stream);
    expect(answer[0]![1]).toEqual([[id, ["job", "7"]]]);
    expect(await v.commands.xack(stream, "workers", id!)).toBe(1);
    expect(await v.commands.xdel(stream, id!)).toBe(1);

    // Nothing comes: the read answers null when its own time is over.
    const empty = performance.now();
    expect(await reader.blpop(list, 0.2)).toBeNull();
    expect(performance.now() - empty).toBeGreaterThanOrEqual(150);
    expect(performance.now() - empty).toBeLessThan(2000);
  });
});

describe("Valkey client, Valkey away", () => {
  let silent: Server;
  const sockets: Socket[] = [];
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy();
    silent?.close();
  });

  it("nothing listens at the address: a command fails at once, every time, and opening did not throw", async () => {
    const port = await freePort();
    const v = open(`redis://127.0.0.1:${port}`);
    expect(v.available()).toBe(false);
    const first = await failsAfter(() => v.commands.get(v.name("ke:test:value")));
    expect(first.ms).toBeLessThan(COMMAND_TIMEOUT_MS);
    await sleep(700); // a few reconnect attempts later it is the same
    const later = await failsAfter(() => v.commands.incr(v.name("ke:test:count")));
    expect(later.ms).toBeLessThan(COMMAND_TIMEOUT_MS);
    expect((await failsAfter(() => v.publish("ke:test:channel", "x"))).ms).toBeLessThan(COMMAND_TIMEOUT_MS);
    expect(v.available()).toBe(false);
    // Subscribing with Valkey away returns at once too; it waits in the background.
    const from = performance.now();
    const subscription = v.subscribe("ke:test:channel", () => undefined);
    expect(performance.now() - from).toBeLessThan(100);
    void subscription;
  });

  it("something accepts the connection and never answers: the connection never counts as ready, a command fails at once", async () => {
    silent = createServer((socket) => { sockets.push(socket); });
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    const { port } = silent.address() as { port: number };
    const v = open(`redis://127.0.0.1:${port}`);
    await until(() => sockets.length > 0, 2000, "the client connected");
    const failed = await failsAfter(() => v.commands.get(v.name("ke:test:value")));
    expect(failed.ms).toBeLessThan(COMMAND_TIMEOUT_MS);
    expect(v.available()).toBe(false);
  });

  describe("a Valkey of its own", () => {
    let container: ValkeyContainer | undefined;
    beforeAll(async () => {
      if (provided.docker) container = await startValkeyContainer();
    }, 120_000);
    afterAll(() => container?.remove());

    dockerIt("stopped: a command fails within 1 s; frozen: it fails at the command timeout; back: it works again by itself", async () => {
      const c = container!;
      const v = open(c.url);
      await untilAvailable(v);
      const key = v.name("ke:test:value");
      expect(await v.commands.set(key, "before")).toBe("OK");

      // Frozen (the process is paused: the connection is open, nothing answers).
      c.pause();
      try {
        const frozen = await failsAfter(() => v.commands.get(key));
        expect(frozen.message).toMatch(/timed out/i);
        expect(frozen.ms).toBeGreaterThanOrEqual(COMMAND_TIMEOUT_MS - 50);
        expect(frozen.ms).toBeLessThan(COMMAND_TIMEOUT_MS + 250);
      } finally {
        c.unpause();
      }
      await until(async () => (await v.commands.get(key).catch(() => null)) === "before", 5000, "it answers again after the freeze");

      // Stopped.
      c.stop();
      for (let i = 0; i < 5; i++) {
        const stopped = await failsAfter(() => v.commands.get(key));
        expect(stopped.ms).toBeLessThan(COMMAND_TIMEOUT_MS);
        await sleep(200);
      }
      expect(v.available()).toBe(false);

      // Back, empty (nothing is kept on disk): the same client object works, nobody reconnected it by hand.
      await c.start();
      await until(() => v.available(), 10_000, "the request-path connection is back");
      expect(await v.commands.get(key)).toBeNull();
      expect(await v.commands.set(key, "after")).toBe("OK");
    }, 60_000);

    dockerIt("restarted in the middle: the subscription comes back by itself", async () => {
      const c = container!;
      const states: string[] = [];
      const v = open(c.url, { prefix: "restart:", onState: (connection, state) => states.push(`${connection} ${state}`) });
      const publisher = open(c.url, { prefix: "restart:" });
      await untilAvailable(v);
      await untilAvailable(publisher);
      const heard: string[] = [];
      await v.subscribe("ke:test:channel", (m) => heard.push(m)).ready;
      await publisher.publish("ke:test:channel", "before");
      await until(() => heard.includes("before"), 2000, "the message before the restart arrives");

      await c.restart();

      // No subscribe() is called again. Publishing is repeated until the subscription is there: a message
      // published while the subscriber was away is lost, which is what a channel does.
      let n = 0;
      await until(async () => {
        await publisher.publish("ke:test:channel", `after-${n++}`).catch(() => 0);
        await sleep(50);
        return heard.some((m) => m.startsWith("after-"));
      }, 15_000, "a message after the restart arrives");
      expect(states).toContain("subscribe down");
      expect(states.filter((s) => s === "subscribe ready").length).toBeGreaterThanOrEqual(2);

      // A subscription made while Valkey is down is taken up when it comes back.
      c.stop();
      await until(() => !v.available(), 5000, "the client sees Valkey gone");
      const late: string[] = [];
      const made = v.subscribe("ke:test:late", (m) => late.push(m));
      await c.start();
      await made.ready;
      await until(() => publisher.available(), 10_000, "the publisher is back");
      await publisher.publish("ke:test:late", "hello");
      await until(() => late.length === 1, 2000, "the late subscription hears");
    }, 90_000);
  });
});

describe("two test processes on one Valkey", () => {
  const { valkey, scope: _unused } = useValkey();
  void _unused;
  let dist: string;
  beforeAll(async () => {
    // Bundled the way stop.test.ts bundles the server; under node_modules so that the packages are found.
    dist = mkdtempSync(join(import.meta.dirname, "..", "node_modules", ".ke-test-valkey-"));
    await build({
      entryPoints: { peer: join(import.meta.dirname, "fixtures", "valkey-peer.ts") },
      outdir: dist, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
    });
  });
  afterAll(() => rmSync(dist, { recursive: true, force: true }));

  /** Runs the other process as worker `peerPool` beside this one; both use the same key and channel names. */
  async function beside(peerPool: number, databases: number) {
    const v = valkey();
    const heard: string[] = [];
    const subscription = v.subscribe("ke:test:channel", (m) => heard.push(m));
    await subscription.ready;
    await v.commands.set(v.name("ke:test:key"), "mine");

    const child = spawn(process.execPath, [join(dist, "peer.mjs")], {
      env: { PATH: process.env.PATH ?? "", KE_PEER_URL: provided.url, VITEST_POOL_ID: String(peerPool), KE_PEER_DATABASES: String(databases) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
    const exited = new Promise<number | null>((done) => child.on("close", done));
    try {
      await until(() => /^ready$/m.test(out) || child.exitCode !== null, 15_000, "the other process is ready");
      if (!/^ready$/m.test(out)) throw new Error(`the other process failed:\n${err}`);
      await v.publish("ke:test:channel", "from-me");
      child.stdin.write("go\n");
      expect(await exited).toBe(0);
    } finally {
      child.kill("SIGKILL");
      await subscription.close();
    }
    await sleep(100);
    const peer = JSON.parse(/^result (.*)$/m.exec(out)![1]!) as {
      scope: { db: number; prefix: string }; key: string; messages: string[]; keysInDatabase: string[];
    };
    return { mine: { key: await v.commands.get(v.name("ke:test:key")), heard }, peer };
  }

  valkeyIt("different workers: different databases, neither sees the other's key or message", async () => {
    const databases = Number(((await valkey().commands.config("GET", "databases")) as string[])[1]);
    const peerPool = poolId + 1;
    const mineScope = valkeyScope(poolId, process.pid, databases);
    const { mine, peer } = await beside(peerPool, databases);
    expect(peer.scope.db).not.toBe(mineScope.db);
    expect(peer.scope.prefix).not.toBe(mineScope.prefix);
    expect(mine).toEqual({ key: "mine", heard: ["from-me"] });
    expect(peer.key).toBe("peer");
    expect(peer.messages).toEqual(["from-peer"]);
    // Nothing of this process is in the other one's database at all.
    expect(peer.keysInDatabase.filter((k) => k.startsWith(mineScope.prefix))).toEqual([]);
    // The child left its key behind; it is removed here by hand.
    const left = openScoped(provided.url, peer.scope);
    opened.push(left);
    await untilAvailable(left);
    await clearScope(left);
  }, 30_000);

  valkeyIt("more workers than databases, so two share one: the prefix still keeps them apart, and emptying takes only one's own", async () => {
    const databases = Number(((await valkey().commands.config("GET", "databases")) as string[])[1]);
    const peerPool = poolId + (databases - 1); // the worker number that lands on this process's database
    const mineScope = valkeyScope(poolId, process.pid, databases);
    const { mine, peer } = await beside(peerPool, databases);
    expect(peer.scope.db).toBe(mineScope.db);
    expect(peer.scope.prefix).not.toBe(mineScope.prefix);
    // The other process emptied its own scope at its start, after this one's key was written: the key is still here.
    expect(mine).toEqual({ key: "mine", heard: ["from-me"] });
    expect(peer.key).toBe("peer");
    expect(peer.messages).toEqual(["from-peer"]);
    expect(peer.keysInDatabase).toContain(`${mineScope.prefix}ke:test:key`);
    // And emptying this one's leaves the other's (its key is left behind by the child; removed here by hand).
    const v = valkey();
    await clearScope(v);
    const left = openScoped(provided.url, peer.scope);
    opened.push(left);
    await untilAvailable(left);
    expect(await left.commands.get(left.name("ke:test:key"))).toBe("peer");
    await clearScope(left);
  }, 30_000);
});
