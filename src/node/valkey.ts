// The Valkey client. This is the only file that imports the client library (ioredis); everything else, the tests
// included, goes through what is exported here. Code shared with Workers never imports this file.
//
// Three kinds of connection, because one connection cannot do all three at once:
//   commands    what a request may call. It never waits for a connection: with Valkey away a command fails at once,
//               and a command the server does not answer fails after COMMAND_TIMEOUT_MS. Nothing is sent a second
//               time by the client, so a command is applied at most once.
//   subscribe   one connection for all subscriptions. It waits for Valkey and subscribes again by itself after a
//               reconnect; messages published while it was away are lost (that is what a channel is).
//   blocking()  a connection of its own for each loop of blocking reads (BLPOP, XREADGROUP BLOCK ...), so that a
//               read that waits does not hold up anything else.
// Valkey being away is never fatal here: every connection keeps trying to reconnect, forever.
import { Redis, type RedisOptions } from "ioredis";

export type ValkeyConnection = Redis;

/** A command on the request path that has no answer after this long fails. */
export const COMMAND_TIMEOUT_MS = 1000;
/** A blocking read gives up (answers null, as when nothing came) this long after its own BLOCK time has passed. */
export const BLOCKING_GRACE_MS = 1000;
/** A blocking read that names no time, or 0 (forever), answers null after this long: the caller reads again. */
export const BLOCKING_MAX_MS = 30_000;
const CONNECT_TIMEOUT_MS = 2000;
const RECONNECT_MAX_MS = 2000;

/**
 * The name of a key or of a channel: every name used on Valkey is built here. Channels are not divided by logical
 * database, so the prefix is what keeps two users of one Valkey (two test processes, a rehearsal beside the live
 * instance) apart; it goes on channels as well as on keys.
 */
export function valkeyName(prefix: string, name: string): string {
  if (!name || /\s/.test(name)) throw new Error(`not a Valkey name: ${JSON.stringify(name)}`);
  return prefix + name;
}

export type ValkeyConnectionKind = "commands" | "subscribe" | "blocking";

export interface ValkeyOptions {
  /** Put in front of every key and channel name. Default: nothing. */
  prefix?: string;
  /** The logical database, instead of the one in the address. */
  db?: number;
  /** Told when a connection becomes usable ("ready") and when it stops being so ("down"). Default: nothing. */
  onState?: (connection: ValkeyConnectionKind, state: "ready" | "down", error?: Error) => void;
}

export interface ValkeySubscription {
  /** Settles when the server has taken the subscription. With Valkey away that is when it comes back. */
  ready: Promise<void>;
  close(): Promise<void>;
}

export interface Valkey {
  /** valkeyName() with this client's prefix. */
  name(name: string): string;
  /** The request-path connection. Names passed to it must come from name(). */
  readonly commands: ValkeyConnection;
  /** True while the request-path connection can take a command. */
  available(): boolean;
  /** Publishes on the request-path connection. `channel` is the name without the prefix. */
  publish(channel: string, message: string): Promise<number>;
  /** Hears a channel (name without the prefix). Returns at once, also when Valkey is away. */
  subscribe(channel: string, onMessage: (message: string) => void): ValkeySubscription;
  /** A new connection for blocking reads. The caller closes it with disconnect(), or close() below does. */
  blocking(): ValkeyConnection;
  /** Closes every connection opened through this object. */
  close(): Promise<void>;
}

/** `valkey://` and `valkeys://` are accepted and mean what `redis://` and `rediss://` (TLS) mean. */
function address(url: string): string {
  return url.replace(/^valkey(s?):\/\//i, (_, s: string) => `redis${s}://`);
}

/** Opens the client. Nothing here waits for Valkey: the connections are made in the background. */
export function openValkey(url: string, options: ValkeyOptions = {}): Valkey {
  const prefix = options.prefix ?? "";
  const target = address(url);
  const common: RedisOptions = {
    connectTimeout: CONNECT_TIMEOUT_MS,
    retryStrategy: (times) => Math.min(times * 200, RECONNECT_MAX_MS),
    ...(options.db === undefined ? {} : { db: options.db }),
  };
  const all = new Set<Redis>();
  let closed = false;

  function connect(kind: ValkeyConnectionKind, more: RedisOptions): Redis {
    const connection = new Redis(target, { ...common, ...more });
    all.add(connection);
    let last: Error | undefined;
    // Without a listener the library prints every error; the errors of a connection that is away are expected.
    connection.on("error", (error: Error) => { last = error; });
    connection.on("ready", () => { last = undefined; options.onState?.(kind, "ready"); });
    connection.on("close", () => { if (!closed) options.onState?.(kind, "down", last); });
    connection.on("end", () => all.delete(connection));
    return connection;
  }

  const commands = connect("commands", {
    enableOfflineQueue: false,
    commandTimeout: COMMAND_TIMEOUT_MS,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
  });

  // The subscribing connection is made at the first subscribe().
  let subscriber: Redis | undefined;
  const handlers = new Map<string, Set<(message: string) => void>>();
  function subscribing(): Redis {
    if (subscriber) return subscriber;
    subscriber = connect("subscribe", { enableOfflineQueue: true, maxRetriesPerRequest: null, autoResubscribe: true });
    subscriber.on("message", (channel: string, message: string) => {
      for (const handler of handlers.get(channel) ?? []) {
        try { handler(message); } catch { /* one listener's error is not the others' */ }
      }
    });
    return subscriber;
  }

  return {
    name: (name) => valkeyName(prefix, name),
    commands,
    available: () => commands.status === "ready",
    publish: (channel, message) => commands.publish(valkeyName(prefix, channel), message),
    subscribe(channel, onMessage) {
      const full = valkeyName(prefix, channel);
      const connection = subscribing();
      let set = handlers.get(full);
      const first = !set;
      if (!set) handlers.set(full, (set = new Set()));
      set.add(onMessage);
      const ready = first ? connection.subscribe(full).then(() => undefined) : Promise.resolve();
      ready.catch(() => undefined);
      return {
        ready,
        async close() {
          const now = handlers.get(full);
          if (!now?.delete(onMessage) || now.size > 0) return;
          handlers.delete(full);
          if (!closed) await connection.unsubscribe(full).catch(() => undefined);
        },
      };
    },
    blocking: () =>
      connect("blocking", {
        enableOfflineQueue: false,
        autoResendUnfulfilledCommands: false,
        maxRetriesPerRequest: 0,
        blockingTimeout: BLOCKING_MAX_MS,
        blockingTimeoutGrace: BLOCKING_GRACE_MS,
      }),
    async close() {
      closed = true;
      for (const connection of [...all]) connection.disconnect();
      all.clear();
      handlers.clear();
    },
  };
}

/** Whether a Valkey answers PING at this address within `withinMs`. Opens and closes its own connection. */
export async function valkeyAnswers(url: string, withinMs = 5000): Promise<boolean> {
  const valkey = openValkey(url);
  const until = Date.now() + withinMs;
  try {
    for (;;) {
      if (valkey.available() && (await valkey.commands.ping().catch(() => "")) === "PONG") return true;
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    await valkey.close();
  }
}
