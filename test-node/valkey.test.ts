// The Valkey client (src/node/valkey.ts) against a real Valkey: the one of this run (valkey-global-setup.ts), and
// for the tests that stop and start the server, a container of their own.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join, relative } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  COMMAND_TIMEOUT_MS, openValkey, resetValkeyGate, setValkeyGateMs, VALKEY_GATE_MS, valkeyGateShut, valkeyName, ValkeyUnavailable,
  type Valkey,
} from "../src/node/valkey";
import { freePort, startValkeyContainer, type ValkeyContainer } from "./valkey-docker";
import { dockerIt, poolId, provided, useValkey, valkeyIt } from "./valkey-env";
import { startFakeValkey, type FakeValkey } from "./valkey-fake";
import { allKeys, clearScope, openScoped, untilAvailable, valkeyScope } from "./valkey-scope";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How long `command` took to fail, and with what. Fails the test if it did not fail. */
async function failsAfter(command: () => Promise<unknown>): Promise<{ ms: number; message: string; error: unknown }> {
  const from = performance.now();
  try {
    await command();
  } catch (error) {
    return { ms: performance.now() - from, message: (error as Error).message, error };
  }
  throw new Error("the command did not fail");
}

/** A command refused without being tried takes no time to speak of: well under this, on a busy machine too. */
const AT_ONCE_MS = 100;

/** Runs `command` `times` times, each of which must fail at once as unavailable; returns the slowest, in ms. */
async function refusedAtOnce(command: () => Promise<unknown>, times: number): Promise<number> {
  let slowest = 0;
  for (let i = 0; i < times; i++) {
    const failed = await failsAfter(command);
    expect(failed.error).toBeInstanceOf(ValkeyUnavailable);
    expect(failed.ms).toBeLessThan(AT_ONCE_MS);
    slowest = Math.max(slowest, failed.ms);
  }
  return slowest;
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
    expect(v.name("x")).toMatch(new RegExp(`^ke-test:${process.pid}-[0-9a-f]{12}:x$`));
    expect(keys).toContain(`${v.name("x").slice(0, -1)}ke:test:value`);
    expect(keys).not.toContain("ke:test:value");
  });

  valkeyIt("an error of the server about one command is that command's error: the gate stays open", async () => {
    const v = valkey();
    const key = v.name("ke:test:value");
    await v.commands.set(key, "not a number");
    const failed = await failsAfter(() => v.commands.incr(key));
    expect(failed.error).not.toBeInstanceOf(ValkeyUnavailable);
    expect(failed.message).toMatch(/not an integer/);
    expect(valkeyGateShut()).toBe(false);
    expect(v.available()).toBe(true);
    expect(await v.commands.get(key)).toBe("not a number");
  });

  valkeyIt("a pipeline with one command the server refuses for itself answers as the library does, pair by pair, and the gate stays open", async () => {
    const v = valkey();
    const text = v.name("ke:test:value");
    const count = v.name("ke:test:count");
    await v.commands.set(text, "not a number");
    const results = await v.commands.pipeline().incr(count).incr(text).get(text).exec();
    expect(results).toHaveLength(3);
    expect(results![0]).toEqual([null, 1]);
    expect(results![1]![0]).toBeInstanceOf(Error);
    expect(results![1]![0]!.message).toMatch(/not an integer/);
    expect(results![2]).toEqual([null, "not a number"]);
    expect(valkeyGateShut()).toBe(false);
    // A transaction: the commands' own answers, in order.
    expect(await v.commands.multi().incr(count).get(text).exec()).toEqual([[null, 2], [null, "not a number"]]);
    expect(v.available()).toBe(true);
  });

  valkeyIt("a script named with defineCommand runs, alone and in a pipeline, and its error is its own", async () => {
    const v = valkey();
    const commands = v.commands as typeof v.commands & {
      keAddTo(key: string, by: number): Promise<number>;
      keAddToBuffer(key: string, by: number): Promise<number>;
    };
    commands.defineCommand("keAddTo", { numberOfKeys: 1, lua: "return redis.call('INCRBY', KEYS[1], ARGV[1])" });
    const count = v.name("ke:test:count");
    expect(await commands.keAddTo(count, 5)).toBe(5);
    expect(await commands.keAddToBuffer(count, 2)).toBe(7);
    const chain = commands.pipeline() as ReturnType<typeof commands.pipeline> & { keAddTo(key: string, by: number): typeof chain };
    expect(await chain.keAddTo(count, 3).get(count).exec()).toEqual([[null, 10], [null, "10"]]);
    // The script fails on a value that is not a number: the server's own error, and the gate stays open.
    await v.commands.set(v.name("ke:test:value"), "not a number");
    const failed = await failsAfter(() => commands.keAddTo(v.name("ke:test:value"), 1));
    expect(failed.error).not.toBeInstanceOf(ValkeyUnavailable);
    expect(failed.message).toMatch(/not an integer/);
    expect(valkeyGateShut()).toBe(false);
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
    expect(first.error).toBeInstanceOf(ValkeyUnavailable);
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
    expect(failed.error).toBeInstanceOf(ValkeyUnavailable);
    expect(failed.ms).toBeLessThan(COMMAND_TIMEOUT_MS);
    expect(v.available()).toBe(false);
  });

  describe("the gate", () => {
    let fake: FakeValkey;
    afterEach(async () => { await fake?.close(); });

    it("connected, then no answers: the first command waits the command timeout, the gate shuts and the rest are refused at once without being sent; one probe when the gate's time is over; open again by itself once there are answers", async () => {
      fake = await startFakeValkey();
      const GATE = 700;
      setValkeyGateMs(GATE);
      const states: string[] = [];
      const v = open(fake.url, { onState: (of, state) => states.push(`${of} ${state}`) });
      await untilAvailable(v);
      const key = v.name("ke:test:value");
      expect(await v.commands.set(key, "before")).toBe("OK");
      expect(valkeyGateShut()).toBe(false);

      fake.silence(true);
      const first = await failsAfter(() => v.commands.incr(v.name("ke:test:count")));
      expect(first.error).toBeInstanceOf(ValkeyUnavailable);
      expect(first.message).toMatch(/timed out/i);
      expect(first.ms).toBeGreaterThanOrEqual(COMMAND_TIMEOUT_MS - 50);
      expect(first.ms).toBeLessThan(COMMAND_TIMEOUT_MS + 250);
      expect(valkeyGateShut()).toBe(true);
      expect(v.available()).toBe(false);
      expect(states).toContain("gate down");
      // The connection itself never went away: without the gate nothing would have said so.
      expect(states).not.toContain("commands down");

      // Shut: refused at once, and nothing reaches the server.
      const sentBefore = fake.received.length;
      await refusedAtOnce(() => v.commands.get(key), 20);
      await refusedAtOnce(() => v.publish("ke:test:channel", "x"), 5);
      await refusedAtOnce(() => v.commands.pipeline().set(key, "x").exec(), 5);
      expect(fake.received.length).toBe(sentBefore);

      // The gate's time is over and still no answers: exactly one probe goes out, nobody waits for it, and the
      // gate stays shut for another round.
      await sleep(GATE);
      await refusedAtOnce(() => v.commands.get(key), 20);
      await until(() => fake.received.length === sentBefore + 1, 1000, "the probe is sent");
      expect(fake.received.at(-1)![0]!.toUpperCase()).toBe("PING");
      await sleep(COMMAND_TIMEOUT_MS + 100); // the probe has timed out by now
      await refusedAtOnce(() => v.commands.get(key), 20);
      expect(fake.received.length).toBe(sentBefore + 1);
      expect(valkeyGateShut()).toBe(true);

      // Answers again. Nothing is done by hand: the next probe is answered and the gate opens.
      fake.silence(false);
      const from = performance.now();
      await until(async () => (await v.commands.get(key).catch(() => null)) === "before", GATE + 2000, "it works again by itself");
      expect(performance.now() - from).toBeLessThan(GATE + 500);
      expect(valkeyGateShut()).toBe(false);
      expect(v.available()).toBe(true);
      expect(states.filter((s) => s.startsWith("gate "))).toEqual(["gate down", "gate ready"]);
      // The command that timed out had reached the server: it was applied.
      expect(await v.commands.get(v.name("ke:test:count"))).toBe("1");
    }, 30_000);

    it("the server refuses writes for want of memory (OOM), or is loading: unavailable, and the gate shuts", async () => {
      fake = await startFakeValkey();
      setValkeyGateMs(300);
      const v = open(fake.url);
      await untilAvailable(v);
      for (const refusal of ["OOM command not allowed when used memory > 'maxmemory'.", "LOADING Valkey is loading the dataset in memory"]) {
        fake.refuse(refusal);
        const failed = await failsAfter(() => v.commands.set(v.name("ke:test:value"), "x"));
        expect(failed.error).toBeInstanceOf(ValkeyUnavailable);
        expect(failed.message).toContain(refusal.split(" ")[0]);
        expect(failed.ms).toBeLessThan(AT_ONCE_MS);
        expect(valkeyGateShut()).toBe(true);
        await refusedAtOnce(() => v.commands.get(v.name("ke:test:value")), 3);
        fake.refuse("");
        await until(() => v.available(), 2000, "the gate opens again");
      }
    });

    it("a pipeline with no answers: exec() waits the command timeout once, fails as unavailable and shuts the gate; the next is refused without being sent", async () => {
      fake = await startFakeValkey();
      setValkeyGateMs(60_000);
      const v = open(fake.url);
      await untilAvailable(v);
      const key = v.name("ke:test:value");
      fake.silence(true);
      const first = await failsAfter(() => v.commands.pipeline().set(key, "x").incr(v.name("ke:test:count")).get(key).exec());
      expect(first.error).toBeInstanceOf(ValkeyUnavailable);
      expect(first.message).toMatch(/timed out/i);
      // Three commands, one wait.
      expect(first.ms).toBeGreaterThanOrEqual(COMMAND_TIMEOUT_MS - 50);
      expect(first.ms).toBeLessThan(COMMAND_TIMEOUT_MS + 250);
      expect(valkeyGateShut()).toBe(true);
      const sentBefore = fake.received.length;
      await refusedAtOnce(() => v.commands.pipeline().set(key, "y").exec(), 5);
      await refusedAtOnce(() => v.commands.multi().set(key, "y").exec(), 5);
      await refusedAtOnce(() => v.commands.get(key), 5);
      expect(fake.received.length).toBe(sentBefore);
    });

    it("a pipeline or a transaction with a command refused for want of memory (OOM): unavailable, and the gate shuts, also when the other commands were answered", async () => {
      fake = await startFakeValkey();
      setValkeyGateMs(300);
      const v = open(fake.url);
      await untilAvailable(v);
      const key = v.name("ke:test:value");
      const OOM = "OOM command not allowed when used memory > 'maxmemory'.";

      // Writes refused, reads answered: the pipeline is lost as a whole.
      fake.refuse(OOM, ["SET"]);
      const piped = await failsAfter(() => v.commands.pipeline().get(key).set(key, "x").get(key).exec());
      expect(piped.error).toBeInstanceOf(ValkeyUnavailable);
      expect(piped.message).toContain("OOM");
      expect(piped.ms).toBeLessThan(AT_ONCE_MS);
      expect(valkeyGateShut()).toBe(true);
      await refusedAtOnce(() => v.commands.get(key), 3);
      await until(() => v.available(), 2000, "the gate opens again"); // the probe is a PING, which is answered

      // A transaction: the server takes MULTI, refuses the queued write and discards the lot at EXEC. What the
      // caller gets names EXECABORT; that it was for want of memory is what shuts the gate.
      const transaction = await failsAfter(() => v.commands.multi().set(key, "x").exec());
      expect(transaction.error).toBeInstanceOf(ValkeyUnavailable);
      expect(transaction.message).toContain("EXECABORT");
      expect(valkeyGateShut()).toBe(true);
      fake.refuse("");
      await until(() => v.available(), 2000, "the gate opens again");
      expect(await v.commands.multi().set(key, "x").exec()).toEqual([]); // the stand-in answers EXEC with nothing
      expect(valkeyGateShut()).toBe(false);
    });

    it("a script named with defineCommand is behind the gate like any command: no answer shuts it, shut means refused without being sent", async () => {
      fake = await startFakeValkey();
      setValkeyGateMs(300);
      const v = open(fake.url);
      await untilAvailable(v);
      const commands = v.commands as typeof v.commands & {
        keTouch(key: string): Promise<unknown>;
        keTouchBuffer(key: string): Promise<unknown>;
      };
      commands.defineCommand("keTouch", { numberOfKeys: 1, lua: "return redis.call('INCR', KEYS[1])" });
      const key = v.name("ke:test:count");
      expect(await commands.keTouch(key)).toBe("OK"); // the stand-in says OK to what it does not know

      fake.refuse("LOADING Valkey is loading the dataset in memory");
      const loading = await failsAfter(() => commands.keTouch(key));
      expect(loading.error).toBeInstanceOf(ValkeyUnavailable);
      expect(loading.message).toContain("LOADING");
      expect(valkeyGateShut()).toBe(true);
      const sentBefore = fake.received.length;
      await refusedAtOnce(() => commands.keTouch(key), 5);
      await refusedAtOnce(() => commands.keTouchBuffer(key), 5);
      expect(fake.received.length).toBe(sentBefore);
      fake.refuse("");
      await until(() => v.available(), 2000, "the gate opens again");

      fake.silence(true);
      const silent = await failsAfter(() => commands.keTouch(key));
      expect(silent.error).toBeInstanceOf(ValkeyUnavailable);
      expect(silent.message).toMatch(/timed out/i);
      expect(silent.ms).toBeLessThan(COMMAND_TIMEOUT_MS + 250);
      expect(valkeyGateShut()).toBe(true);
      await refusedAtOnce(() => commands.keTouch(key), 5);
    });

    it("is one for the process, has a time that can be set, and can be put back", async () => {
      fake = await startFakeValkey();
      expect(VALKEY_GATE_MS).toBe(10_000);
      const v = open(fake.url);
      const other = open(fake.url);
      await untilAvailable(v);
      await untilAvailable(other);
      fake.refuse("OOM command not allowed");
      await failsAfter(() => v.commands.set(v.name("ke:test:value"), "x"));
      fake.refuse("");
      // With the time it has unless told otherwise it is still shut a moment later, for the other client too.
      await sleep(300);
      expect(other.available()).toBe(false);
      await refusedAtOnce(() => other.commands.get(other.name("ke:test:value")), 1);
      resetValkeyGate();
      expect(valkeyGateShut()).toBe(false);
      expect(other.available()).toBe(true);
      expect(await other.commands.set(other.name("ke:test:value"), "y")).toBe("OK");
      expect(() => setValkeyGateMs(-1)).toThrow();
    });
  });

  describe("a Valkey of its own", () => {
    let container: ValkeyContainer | undefined;
    beforeAll(async () => {
      if (provided.docker) container = await startValkeyContainer();
    }, 120_000);
    afterAll(() => container?.remove());

    dockerIt("frozen (docker pause): the first command fails at the command timeout, the rest at once while the gate is shut; unfrozen: it works again by itself once the gate's time is over. Stopped: every command fails at once; back: it works again by itself", async () => {
      const c = container!;
      const GATE = 2000;
      setValkeyGateMs(GATE);
      const states: string[] = [];
      const v = open(c.url, { onState: (of, state) => states.push(`${of} ${state}`) });
      await untilAvailable(v);
      const key = v.name("ke:test:value");
      const count = v.name("ke:test:count");
      expect(await v.commands.set(key, "before")).toBe("OK");

      // Frozen (the process is paused: the connection is open, nothing answers).
      c.pause();
      let unpaused = 0;
      try {
        const frozen = await failsAfter(() => v.commands.incr(count));
        expect(frozen.error).toBeInstanceOf(ValkeyUnavailable);
        expect(frozen.message).toMatch(/timed out/i);
        expect(frozen.ms).toBeGreaterThanOrEqual(COMMAND_TIMEOUT_MS - 50);
        expect(frozen.ms).toBeLessThan(COMMAND_TIMEOUT_MS + 250);
        expect(v.available()).toBe(false);
        expect(states).toContain("gate down");
        // Over more than the gate's time, a probe and its timeout included: no command waits.
        const end = performance.now() + GATE + COMMAND_TIMEOUT_MS + 500;
        while (performance.now() < end) {
          await refusedAtOnce(() => v.commands.get(key), 10);
          await sleep(100);
        }
      } finally {
        c.unpause();
        unpaused = performance.now();
      }
      // Nobody does anything: a probe is answered and the gate opens, at the latest one gate time after the unfreeze
      // (plus the probe that was on its way when it happened).
      await until(async () => (await v.commands.get(key).catch(() => null)) === "before", GATE + COMMAND_TIMEOUT_MS + 3000, "it answers again after the freeze");
      expect(performance.now() - unpaused).toBeLessThan(GATE + COMMAND_TIMEOUT_MS + 1000);
      expect(states.filter((s) => s.startsWith("gate "))).toEqual(["gate down", "gate ready"]);
      // The INCR that timed out was applied when the server woke up: a timeout says "not known", not "not done".
      expect(await v.commands.get(count)).toBe("1");

      // Stopped: not connected, so nothing is tried and nothing waits; the gate has no part in it.
      c.stop();
      await until(() => !v.available(), 5000, "the client sees Valkey gone");
      for (let i = 0; i < 5; i++) {
        const stopped = await failsAfter(() => v.commands.get(key));
        expect(stopped.error).toBeInstanceOf(ValkeyUnavailable);
        expect(stopped.ms).toBeLessThan(AT_ONCE_MS);
        await sleep(200);
      }
      expect(v.available()).toBe(false);

      // Back, empty (nothing is kept on disk): the same client object works, nobody reconnected it by hand.
      await c.start();
      await until(() => v.available(), GATE + 10_000, "the request-path connection is back");
      expect(await v.commands.get(key)).toBeNull();
      expect(await v.commands.set(key, "after")).toBe("OK");
    }, 90_000);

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
