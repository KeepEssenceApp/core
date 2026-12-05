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
//
// The gate. A command timeout alone is not enough: when Valkey has stopped answering (the connection is open, nothing
// comes back) every command would wait the whole COMMAND_TIMEOUT_MS. So after one command on the request path that
// failed or timed out, nothing more is tried for a while (VALKEY_GATE_MS, setValkeyGateMs()): every command on the
// request path fails at once with ValkeyUnavailable. When that time is over one PING is sent as a probe, and only its
// answer opens the gate again; no caller waits for the probe. There is one gate for the whole process, it runs on
// real time (not the application's clock: it is about the network), and resetValkeyGate() puts it back.
import { Redis, type RedisOptions } from "ioredis";

export type ValkeyConnection = Redis;

/** A command on the request path that has no answer after this long fails. */
export const COMMAND_TIMEOUT_MS = 1000;
/** A blocking read gives up (answers null, as when nothing came) this long after its own BLOCK time has passed. */
export const BLOCKING_GRACE_MS = 1000;
/** A blocking read that names no time, or 0 (forever), answers null after this long: the caller reads again. */
export const BLOCKING_MAX_MS = 30_000;
/** How long nothing is tried on the request path after a command there failed or timed out. */
export const VALKEY_GATE_MS = 10_000;
const CONNECT_TIMEOUT_MS = 2000;
const RECONNECT_MAX_MS = 2000;

/**
 * What a command on the request path fails with when Valkey cannot be used now: not connected, no answer in time,
 * the connection lost under the command, the server loading its data (LOADING) or refusing writes for want of memory
 * (OOM), or the gate shut after one of these. `cause` is the client's or the server's own error, when there is one.
 * A command that timed out may still have been applied: the server may have had it and only the answer is missing.
 */
export class ValkeyUnavailable extends Error {
  constructor(why: string, cause?: unknown) {
    super(`Valkey is unavailable: ${why}`, cause === undefined ? undefined : { cause });
    this.name = "ValkeyUnavailable";
  }
}

/** An answer of the server that is an ordinary error of one command (WRONGTYPE, BUSYGROUP ...) says Valkey is there. */
function meansUnavailable(error: unknown): boolean {
  if ((error as Error | undefined)?.name !== "ReplyError") return true;
  if (/^(LOADING|OOM)\b/.test((error as Error).message)) return true;
  // A transaction the server discarded (EXECABORT): the client hangs what the queued commands were answered on it.
  const previous = (error as { previousErrors?: unknown }).previousErrors;
  return Array.isArray(previous) && previous.some(meansUnavailable);
}

// The gate's state, one for the process. `shutUntil` is on performance.now(): real time that never jumps.
let gateMs = VALKEY_GATE_MS;
let shutUntil: number | null = null;
let probing = false;
let gateEpoch = 0;
const gateListeners = new Set<(state: "ready" | "down", error?: Error) => void>();

/** How long the gate stays shut after a failure. For the configuration (10b) and for tests. */
export function setValkeyGateMs(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) throw new Error(`not a time for the Valkey gate: ${ms}`);
  gateMs = ms;
}

/** Opens the gate and puts its time back to VALKEY_GATE_MS. The tests do this before every test. */
export function resetValkeyGate(): void {
  gateMs = VALKEY_GATE_MS;
  shutUntil = null;
  probing = false;
  gateEpoch++;
}

/** True from a failure on the request path until a probe has been answered. */
export function valkeyGateShut(): boolean {
  return shutUntil !== null;
}

function shutGate(error: unknown): void {
  const was = shutUntil;
  shutUntil = performance.now() + gateMs;
  if (was !== null) return;
  for (const listener of [...gateListeners]) listener("down", error instanceof Error ? error : undefined);
}

/** With the gate shut and its time over, sends the one probe, unless one is on its way or `connection` is not up. */
function probeIfDue(connection: Redis): void {
  if (shutUntil === null || probing || performance.now() < shutUntil || connection.status !== "ready") return;
  probing = true;
  const epoch = gateEpoch;
  connection.ping().then(() => true, (error: unknown) => !meansUnavailable(error)).then((answered) => {
    if (epoch !== gateEpoch) return; // the gate was reset meanwhile
    probing = false;
    if (!answered) {
      shutUntil = performance.now() + gateMs;
      return;
    }
    shutUntil = null;
    for (const listener of [...gateListeners]) listener("ready");
  });
}

/** Runs one command of the request path behind the gate. */
function throughGate<T>(connection: Redis, send: () => T): T {
  probeIfDue(connection);
  if (shutUntil !== null) return Promise.reject(new ValkeyUnavailable("not trying again yet after a failure")) as T;
  if (connection.status !== "ready") return Promise.reject(new ValkeyUnavailable("not connected")) as T;
  const sent = send();
  if (typeof (sent as { then?: unknown } | null)?.then !== "function") return sent;
  return (sent as Promise<unknown>).then(undefined, (error: unknown) => {
    if (!meansUnavailable(error)) throw error;
    shutGate(error);
    throw new ValkeyUnavailable((error as Error)?.message ?? String(error), error);
  }) as T;
}

/**
 * The request-path connection as the callers get it: the same object, with every command behind the gate, the
 * exec() of a pipeline or transaction, and a script's command from the moment defineCommand() names it. The client's
 * own traffic (the handshake after a reconnect, the probe) goes to the connection itself and is not held back.
 *
 * For whoever calls a pipeline or a script (10b on):
 *   1. exec() of a pipeline rejects with ValkeyUnavailable as soon as one of its commands was lost (no answer in
 *      time, connection gone, LOADING, OOM). The answers of the other commands are not handed over, though some of
 *      them may have been applied: treat it as one command that timed out, and write what must not be half done as
 *      a script or a transaction.
 *   2. An error of one command that says Valkey is there (WRONGTYPE, BUSYGROUP ...) does not reject exec(): it is
 *      in that command's [error, value], as the library gives it, and the gate stays open. Look at each pair.
 *   3. Only the promise of exec() is behind the gate. exec(callback) still calls back with the library's own
 *      answer, so do not pass a callback; and build the chain from `commands`, not from a connection kept aside.
 *   4. A script must be named with defineCommand() on `commands` (not with the `scripts` option of the library, and
 *      not on blocking()): only then are its method and its Buffer twin gated. The library sends EVALSHA and, on
 *      NOSCRIPT, EVAL once more: that is one call here, one wait of COMMAND_TIMEOUT_MS at most for each of the two.
 */
function gated(connection: Redis): Redis {
  const names = new Set<string>(["call", "callBuffer", "send_command", "sendCommand"]);
  for (const name of connection.getBuiltinCommands()) names.add(name).add(`${name}Buffer`);
  return new Proxy(connection, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function" || typeof property !== "string") return value;
      const method = value as (...args: unknown[]) => unknown;
      if (property === "pipeline" || property === "multi") {
        return (...args: unknown[]) => {
          const chain = method.apply(target, args) as { exec?: (...a: unknown[]) => unknown } | Promise<unknown>;
          if (chain && typeof (chain as { exec?: unknown }).exec === "function") {
            const exec = (chain as { exec: (...a: unknown[]) => unknown }).exec.bind(chain);
            (chain as { exec: (...a: unknown[]) => unknown }).exec = (...a: unknown[]) =>
              throughGate(target, () => (exec(...a) as Promise<unknown>).then((results) => {
                // A pipeline does not reject: it answers with one [error, value] for each command. One command
                // lost to a Valkey that cannot be used is the whole pipeline lost, and shuts the gate. A command
                // the server refused for itself (WRONGTYPE ...) stays in the answer, for the caller to look at.
                const lost = Array.isArray(results) ? results.find((r) => Array.isArray(r) && r[0] && meansUnavailable(r[0])) : undefined;
                if (lost) throw (lost as unknown[])[0];
                return results;
              }));
          }
          return chain;
        };
      }
      if (property === "defineCommand") {
        // A script gets a method of its own name on the connection: from here on that one is a command too.
        return (name: string, ...rest: unknown[]) => {
          names.add(name).add(`${name}Buffer`);
          return method.call(target, name, ...rest);
        };
      }
      if (!names.has(property)) return method.bind(target);
      return (...args: unknown[]) => throughGate(target, () => method.apply(target, args));
    },
  });
}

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
/** "gate": the gate shut ("down", with the error that shut it) or opened again ("ready"). */
export type ValkeyStateOf = ValkeyConnectionKind | "gate";

export interface ValkeyOptions {
  /** Put in front of every key and channel name. Default: nothing. */
  prefix?: string;
  /** The logical database, instead of the one in the address. */
  db?: number;
  /**
   * Told when a connection becomes usable ("ready") and when it stops being so ("down"), and the same for the gate.
   * A Valkey that stops answering keeps its connections: the gate going "down" is the only word about it.
   * Default: nothing.
   */
  onState?: (of: ValkeyStateOf, state: "ready" | "down", error?: Error) => void;
}

export interface ValkeySubscription {
  /** Settles when the server has taken the subscription. With Valkey away that is when it comes back. */
  ready: Promise<void>;
  close(): Promise<void>;
}

export interface Valkey {
  /** valkeyName() with this client's prefix. */
  name(name: string): string;
  /**
   * The request-path connection, behind the gate. Names passed to it must come from name(). A command fails with
   * ValkeyUnavailable when Valkey cannot be used now (at once, except the one command that finds out, which waits
   * COMMAND_TIMEOUT_MS at most), and with the server's own error when the server refused that one command.
   */
  readonly commands: ValkeyConnection;
  /** True while a command on the request path would be sent: the connection is up and the gate is open. */
  available(): boolean;
  /** Publishes on the request-path connection. `channel` is the name without the prefix. */
  publish(channel: string, message: string): Promise<number>;
  /** Hears a channel (name without the prefix). Returns at once, also when Valkey is away. */
  subscribe(channel: string, onMessage: (message: string) => void): ValkeySubscription;
  /**
   * A new connection for blocking reads, not behind the gate: its caller asks available() before it reads.
   * The caller closes it with disconnect(), or close() below does.
   */
  blocking(): ValkeyConnection;
  /** Closes every connection opened through this object. */
  close(): Promise<void>;
}

/** `valkey://` and `valkeys://` are accepted and mean what `redis://` and `rediss://` (TLS) mean. */
function address(url: string): string {
  return url.replace(/^valkey(s?):\/\//i, (_, s: string) => `redis${s}://`);
}

const COMMON: RedisOptions = {
  connectTimeout: CONNECT_TIMEOUT_MS,
  retryStrategy: (times) => Math.min(times * 200, RECONNECT_MAX_MS),
};
const REQUEST_PATH: RedisOptions = {
  enableOfflineQueue: false,
  commandTimeout: COMMAND_TIMEOUT_MS,
  autoResendUnfulfilledCommands: false,
  maxRetriesPerRequest: 0,
};

/** Opens the client. Nothing here waits for Valkey: the connections are made in the background. */
export function openValkey(url: string, options: ValkeyOptions = {}): Valkey {
  const prefix = options.prefix ?? "";
  const target = address(url);
  const common: RedisOptions = { ...COMMON, ...(options.db === undefined ? {} : { db: options.db }) };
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

  const direct = connect("commands", REQUEST_PATH);
  const commands = gated(direct);
  const gateListener = (state: "ready" | "down", error?: Error) => options.onState?.("gate", state, error);
  gateListeners.add(gateListener);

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
    available() {
      probeIfDue(direct);
      return direct.status === "ready" && shutUntil === null;
    },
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
      gateListeners.delete(gateListener);
      for (const connection of [...all]) connection.disconnect();
      all.clear();
      handlers.clear();
    },
  };
}

/**
 * Whether a Valkey answers PING at this address within `withinMs`. Opens and closes its own connection, and neither
 * asks the gate nor moves it: this is for looking at an address, not for the request path.
 */
export async function valkeyAnswers(url: string, withinMs = 5000): Promise<boolean> {
  const connection = new Redis(address(url), { ...COMMON, ...REQUEST_PATH });
  connection.on("error", () => undefined);
  const until = Date.now() + withinMs;
  try {
    for (;;) {
      if (connection.status === "ready" && (await connection.ping().catch(() => "")) === "PONG") return true;
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    connection.disconnect();
  }
}
