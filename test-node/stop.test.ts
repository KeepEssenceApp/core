// Stopping the server (SIGTERM) while requests keep coming in on connections that stay open: it exits by itself,
// soon, with status 0, and what it answered 201 is in the database (the end of src/node/server.ts).
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LIMITS, type Env } from "../src/env";
import { NodeD1Database } from "../src/node/d1";
import { applyMigrations, readMigrations } from "../src/node/migrate";
import { mintKey, sealKey } from "../src/services/keys";

const ADMIN = "stop-test-admin-secret";
const json = { "content-type": "application/json" };

// In ms, for the four cases that say "the stop did not wait for the cut". It is only a backstop, far from the cut:
// 10 000 ms after the signal the requests still being answered are cut off (STOP_REQUESTS_MS, by default), and a
// stop that waited for that is past this number (also in the last of the four, which counts from 500 ms after the
// signal). It does not measure how fast a stop is: one that takes seconds on a slow disk (core#152: 5906 ms on a CI
// machine) is still a stop that did not wait. What says that nothing was cut off is that the cut printed neither
// of its lines (one for the requests still being answered, one for the connections still open with none: core#159),
// which each of the four looks for. The two cases of a held link use the same number against the hold, which they
// set themselves (SAVE_HOLD_SECONDS = 15, whatever the default is): a hold that is sat out prints no line, so there
// the number is all, and a process that sat the hold out exits 15 s after the save, 7 s past this number.
const WELL_BEFORE_THE_CUT = 8000;

let dist: string;
let top: string;
let child: ChildProcess | undefined;
beforeAll(async () => {
  // Bundled as `npm run build:node` bundles it. Under node_modules, so that the packages it loads are found.
  dist = mkdtempSync(join(import.meta.dirname, "..", "node_modules", ".ke-test-stop-"));
  await build({
    entryPoints: { server: join(import.meta.dirname, "..", "src", "node", "server.ts") },
    outdir: dist, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
  });
});
afterAll(() => rmSync(dist, { recursive: true, force: true }));
beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "ke-stop-"));
});
afterEach(() => {
  child?.kill("SIGKILL");
  child = undefined;
  rmSync(top, { recursive: true, force: true });
});

/** A server on a new data directory, a signed-in user, and what is needed to watch it stop. */
async function start(settings: Record<string, string> = {}) {
  const started = spawn(process.execPath, [join(dist, "server.mjs")], {
    env: {
      PATH: process.env.PATH ?? "", DATA_DIR: join(top, "data"), PORT: "0", CRON: "0",
      MIGRATIONS_DIR: join(import.meta.dirname, "..", "migrations"), ALLOW_HTTP: "1", APP_ORIGIN: "http://127.0.0.1",
      ADMIN_SECRET: ADMIN, SIGNING_KEY: "stop-test-signing-key-0123456789abcdef0123456789abcdef",
      SAVE_RATE_PER_MINUTE: "100000000", PUBLIC_RATE_PER_10_MIN: "100000000", ...settings,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child = started;
  let out = "";
  const exited = new Promise<{ status: number | null; signal: string | null; at: number }>((done) =>
    started.on("close", (status, signal) => done({ status, signal, at: Date.now() })),
  );
  const port = await new Promise<number>((found, failed) => {
    const take = (chunk: Buffer) => {
      out += chunk.toString();
      const m = /listening on http:\/\/[^:]+:(\d+)/.exec(out);
      if (m) found(Number(m[1]));
    };
    started.stdout!.on("data", take);
    started.stderr!.on("data", take);
    void exited.then(() => failed(new Error(`the server exited before it listened:\n${out}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const admin = { ...json, authorization: `Bearer ${ADMIN}` };
  const call = async (path: string, headers: Record<string, string>, body: unknown) => {
    const r = await fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
    const text = await r.text();
    if (r.status !== 201) throw new Error(`POST ${path}: ${r.status} ${text}`);
    return JSON.parse(text) as Record<string, string>;
  };
  await call("/admin/invites", admin, { email: "ann@example.com" });
  const { code } = await call("/admin/login-codes", admin, { email: "ann@example.com" });
  const { credential } = await call("/v1/auth/sessions", json, {
    email: "ann@example.com", code, device_name: "test", client: "web", timezone: "UTC",
  });
  const items = () => {
    const db = new NodeD1Database(join(top, "data", "core.sqlite"));
    try {
      return db.execute<{ n: number }>("SELECT count(*) AS n FROM items", []).results[0]!.n;
    } finally {
      db.close();
    }
  };
  return { server: started, port, base, auth: { authorization: `Bearer ${credential}` }, exited, items, out: () => out };
}

describe("SIGTERM while requests keep coming", () => {
  // Each caller sends its next request as soon as the one before is answered, so its connection is never idle:
  // what a reverse proxy or the tunnel does. Before, the server waited for such a connection until it was killed.
  it.each([1, 2, 3])("exits by itself with status 0, well inside the limit, and every 201 is in the database (run %i)", async () => {
    const s = await start();
    let stop = false;
    let written = 0;
    let answered = 0;
    const afterTheSignal: string[] = [];
    let signalled = 0;
    const caller = async (c: number) => {
      for (let i = 0; !stop; i++) {
        try {
          const write = i % 2 === 0;
          const r = write
            ? await fetch(`${s.base}/v1/items`, {
                method: "POST", headers: { ...s.auth, ...json, "idempotency-key": `stop-${c}-${i}` },
                body: JSON.stringify({ kind: "text", text: `stop ${c} ${i}` }),
              })
            : await fetch(`${s.base}/v1/meta`);
          await r.text();
          answered++;
          if (write && r.status === 201) written++;
          if (signalled) afterTheSignal.push(`${r.status} ${r.headers.get("connection")}`);
        } catch {
          if (signalled) return; // the server is gone, or going: nothing more to send
          throw new Error("a request failed before the server was told to stop");
        }
      }
    };
    const callers = Array.from({ length: 6 }, (_, c) => caller(c));
    // Until the callers are well under way, however slow the machine.
    for (let waited = 0; answered < 120 && waited < 15_000; waited += 50) await new Promise((r) => setTimeout(r, 50));
    expect(answered).toBeGreaterThanOrEqual(120);
    signalled = Date.now();
    s.server.kill("SIGTERM");
    const exit = await s.exited;
    stop = true;
    await Promise.all(callers);

    expect(exit).toMatchObject({ status: 0, signal: null });
    // Nothing here takes long to answer: far from the 10 s after which requests are cut off.
    expect(exit.at - signalled).toBeLessThan(WELL_BEFORE_THE_CUT);
    expect(s.out()).not.toContain("still being answered");
    expect(s.out()).not.toContain("still open");
    // A request answered after the signal was answered in full, and told that its connection ends there.
    // A request answered after the signal was answered in full. (Whether it was told `Connection: close` depends on
    // whether its response had begun when the signal reached the server: the last case below pins that down.)
    for (const line of afterTheSignal) expect(line).toMatch(/^(200|201) (close|keep-alive)$/);
    expect(afterTheSignal.filter((line) => line.endsWith(" close")).length).toBeLessThanOrEqual(callers.length);
    expect(written).toBeGreaterThan(20);
    expect(s.items()).toBe(written);
  });

  it("a request that does not finish is cut off after STOP_REQUESTS_MS, and the exit status is still 0", async () => {
    const s = await start({ STOP_REQUESTS_MS: "1500" });
    // An upload that stalls: the head and half of the body, then nothing.
    const socket = connect(s.port, "127.0.0.1");
    const ended = new Promise<number>((done) => {
      socket.on("error", () => {});
      socket.on("close", () => done(Date.now()));
    });
    socket.write(
      `POST /v1/items HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: ${s.auth.authorization}\r\ncontent-type: application/json\r\n` +
        `idempotency-key: stalled\r\ncontent-length: 400\r\n\r\n{"kind":"text","text":"`,
    );
    await new Promise((r) => setTimeout(r, 300));
    const signalled = Date.now();
    s.server.kill("SIGTERM");
    // Stopping, it takes no new connection.
    await new Promise((r) => setTimeout(r, 200));
    await expect(fetch(`${s.base}/v1/meta`)).rejects.toThrow();

    const exit = await s.exited;
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(exit.at - signalled).toBeGreaterThanOrEqual(1400);
    expect(exit.at - signalled).toBeLessThan(4000);
    expect((await ended) - signalled).toBeGreaterThanOrEqual(1400);
    expect(s.out()).toContain("1 request(s) still being answered after 1500 ms: their connections are closed");
    expect(s.items()).toBe(0);
  });

  it("a request that was arriving when the signal came is answered, told `Connection: close`, and the process exits right after it", async () => {
    const s = await start();
    // A request whose body is still arriving when the signal comes.
    const socket = connect(s.port, "127.0.0.1");
    let got = "";
    socket.on("data", (chunk) => (got += chunk.toString()));
    const closed = new Promise<void>((done) => socket.on("close", () => done()));
    const body = JSON.stringify({ kind: "text", text: "arrived in two parts" });
    socket.write(
      `POST /v1/items HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: ${s.auth.authorization}\r\ncontent-type: application/json\r\n` +
        `idempotency-key: two-parts\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body.slice(0, 10)}`,
    );
    await new Promise((r) => setTimeout(r, 300));
    const signalled = Date.now();
    s.server.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
    socket.write(body.slice(10));
    await closed;
    const exit = await s.exited;

    expect(got).toMatch(/^HTTP\/1\.1 201 /);
    expect(got.toLowerCase()).toContain("\r\nconnection: close\r\n");
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(exit.at - signalled).toBeLessThan(WELL_BEFORE_THE_CUT);
    expect(s.out()).not.toContain("still being answered");
    expect(s.out()).not.toContain("still open");
    expect(s.items()).toBe(1);
  });

  // core#155: step 3 of the stop (src/node/server.ts), the connections that become idle after it began. The
  // response here had begun before the signal, so it could not be told `Connection: close`; once it is written its
  // connection is one that nobody sends on again, and no other step closes it: without step 3 it stays until
  // Node's keep-alive time is over (5 s, and a second on top), and the process with it.
  // What makes the response span the signal: it is the export of an account that holds some 33 MB of text, and the
  // caller reads its head and then nothing. A connection that is not read keeps a few MB in the system's buffers
  // at the most (measured on macOS: under 3 MB; the default limits of Linux are 4 MB for what is sent and 6 MB for
  // what is received), so the server cannot have written the whole of it when the signal comes, whatever the
  // machine. The case checks that itself: the process is still there after the stop began, which it would not be
  // had the response been over. The only time the case looks at is the last one: about 0.1 s with step 3, 6 s without.
  it("a response that had begun before the signal is written to its end, and its connection, on which nothing more is sent, is closed within a second", async () => {
    const s = await start();
    let gone = false;
    void s.exited.then(() => (gone = true));
    // 56 texts, each as long as a text may be, three bytes a character: 33.6 MB in the export.
    for (let i = 0; i < 56; i++) {
      const r = await fetch(`${s.base}/v1/items`, {
        method: "POST", headers: { ...s.auth, ...json, "idempotency-key": `export-text-${i}` },
        body: JSON.stringify({ kind: "text", text: `${i} `.padEnd(LIMITS.text_max_chars, "字") }),
      });
      expect(r.status).toBe(201);
      await r.text();
    }

    const socket = connect(s.port, "127.0.0.1");
    const got: Buffer[] = [];
    let headEnd = -1;
    let lastByte = 0;
    let closed = 0;
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      got.push(chunk);
      lastByte = Date.now();
      if (headEnd < 0) {
        headEnd = Buffer.concat(got).indexOf("\r\n\r\n");
        if (headEnd >= 0) socket.pause(); // the head is here: from now on nothing is read
      }
    });
    const ended = new Promise<void>((done) => socket.on("close", () => ((closed = Date.now()), done())));
    socket.write(`GET /v1/export HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: ${s.auth.authorization}\r\n\r\n`);
    for (let waited = 0; headEnd < 0 && waited < 10_000; waited += 10) await new Promise((r) => setTimeout(r, 10));
    const head = Buffer.concat(got).subarray(0, Math.max(headEnd, 0)).toString().toLowerCase();
    expect(head).toMatch(/^http\/1\.1 200 /);
    // The response began before the stop: it does not say that its connection ends with it.
    expect(head).not.toContain("\r\nconnection: close");

    s.server.kill("SIGTERM");
    for (let waited = 0; !s.out().includes("SIGTERM: stopping") && waited < 10_000; waited += 10) await new Promise((r) => setTimeout(r, 10));
    expect(s.out()).toContain("SIGTERM: stopping");
    // The stop has begun and waits for this response: the process is there, and the connection is open.
    await new Promise((r) => setTimeout(r, 300));
    expect({ gone, closed }).toEqual({ gone: false, closed: 0 });

    // Now the caller reads to the end, and sends nothing.
    socket.resume();
    await ended;
    const exit = await s.exited;

    // The whole response arrived: its chunks, one after the other, up to the one of length 0 that ends it.
    const all = Buffer.concat(got);
    let at = headEnd + 4;
    let body = 0;
    let whole = false;
    while (!whole && at < all.length) {
      const line = all.indexOf("\r\n", at);
      if (line < 0) break;
      const size = Number.parseInt(all.subarray(at, line).toString(), 16);
      if (!Number.isFinite(size)) break;
      whole = size === 0 && line + 4 === all.length;
      body += size;
      at = line + 2 + size + 2;
    }
    expect({ whole, body: body > 30_000_000 }).toEqual({ whole: true, body: true });
    // And the server closed the connection right after the last byte of it: nobody else was there to do it.
    expect(closed - lastByte).toBeLessThan(1000);
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(s.out()).not.toContain("still being answered");
    expect(s.out()).not.toContain("still open");
  });
});

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * A caller on a connection of its own. It sends `request`, reads the head of the response and stops there; from
 * then on it reads only when it is told to, and never closes its side before the server has closed the other.
 * With `atFirst`, it sends that many bytes of the request and keeps the rest back until `sendTheRest()`.
 */
function caller(port: number, request: string, atFirst = request.length) {
  const socket = connect(port, "127.0.0.1");
  const first: Buffer[] = [];
  const hash = createHash("sha256");
  let head: string | undefined;
  let body = 0;
  let upTo = Infinity; // of the body: it stops reading there
  let reached = () => {};
  let slow = 0; // > 0: after each 64 KB, nothing is read for that many ms
  let sinceThePause = 0;
  let closed = 0;
  let gotHead = (_head: string) => {};
  const theHead = new Promise<string>((done) => (gotHead = done));
  const end = new Promise<void>((done) => socket.on("close", () => ((closed = Date.now()), done())));
  const take = (chunk: Buffer) => {
    hash.update(chunk);
    body += chunk.length;
    sinceThePause += chunk.length;
    if (body >= upTo) {
      upTo = Infinity;
      socket.pause();
      reached();
    } else if (slow && sinceThePause >= 65536) {
      sinceThePause = 0;
      socket.pause();
      setTimeout(() => socket.resume(), slow);
    }
  };
  socket.on("error", () => {});
  socket.on("data", (chunk: Buffer) => {
    if (head !== undefined) return take(chunk);
    first.push(chunk);
    const all = Buffer.concat(first);
    const at = all.indexOf("\r\n\r\n");
    if (at < 0) return;
    const text = all.subarray(0, at).toString().toLowerCase();
    head = text;
    socket.pause(); // the head is here: from now on nothing is read
    if (all.length > at + 4) take(all.subarray(at + 4));
    gotHead(text);
  });
  socket.write(request.slice(0, atFirst));
  return {
    /** What it had kept back of its request goes out. */
    sendTheRest: () => void socket.write(request.slice(atFirst)),
    /** The head of the response, in lower case, once it is here. */
    head: theHead,
    /** How much of the body has arrived. */
    body: () => body,
    /** When the server closed the connection (0: it has not). */
    closed: () => closed,
    /** Resolved when the connection is closed. */
    end,
    /** The SHA-256 of the body that arrived. Asked for once, at the end. */
    sha256: () => hash.digest("hex"),
    /** It reads on: to the end, or until that much of the body is here (the promise is then resolved). */
    readOn(until = Infinity) {
      upTo = until;
      const there = new Promise<void>((done) => (reached = done));
      socket.resume();
      return there;
    },
    /** It reads on to the end, a little at a time: after each 64 KB nothing is read for `ms`. */
    readSlowly(ms: number) {
      slow = ms;
      sinceThePause = 0;
      socket.resume();
    },
  };
}

// core#159: a response is finished when its last byte has been handed to the system, and that can be long after
// `end()` was called on it. Node's own `closeIdleConnections()` goes by `end()`: used in the stop, it closed the
// connection of such a response, which arrived cut short while the process exited with status 0 and said nothing.
// The stop keeps its own account of what is owed on each connection (src/node/server.ts, `endUnused`).
describe("SIGTERM and a response that is not written out yet (core#159)", () => {
  const BIG = 64 * 1024 * 1024;
  /**
   * A directory for WEB_DIR that holds, beside its index.html, one file of 64 MB, and that file's SHA-256; and
   * one file of 1 000 000 bytes.
   */
  const webWithBigFile = () => {
    const dir = join(top, "web");
    mkdirSync(dir);
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>stop</title>");
    const bytes = Buffer.alloc(BIG, "0123456789abcdef");
    bytes.write("the last sixteen", BIG - 16);
    writeFileSync(join(dir, "big.bin"), bytes);
    writeFileSync(join(dir, "mb.bin"), Buffer.alloc(1_000_000, "0123456789abcdef"));
    return { dir, sha256: sha256(bytes) };
  };
  const stopping = async (s: Awaited<ReturnType<typeof start>>) => {
    s.server.kill("SIGTERM");
    for (let waited = 0; !s.out().includes("SIGTERM: stopping") && waited < 10_000; waited += 10) await sleep(10);
    expect(s.out()).toContain("SIGTERM: stopping");
  };

  // The whole of the file is given to Node in one piece (web.ts holds it in memory): `end()` is called at once,
  // and all but the few MB the system takes for a caller that does not read waits in Node. Before: the process
  // exited 6 to 7 ms after the signal, and some 2.7 MB of the 64 had arrived.
  it("a file of 64 MB whose caller stops reading at the head, and reads on more than a second after the signal, arrives whole; the process is there until the caller has read to the end", async () => {
    const web = webWithBigFile();
    // The cut is far away: this case is about a caller that does read on.
    const s = await start({ WEB_DIR: web.dir, STOP_REQUESTS_MS: "45000" });
    let gone = false;
    void s.exited.then(() => (gone = true));
    const c = caller(s.port, "GET /big.bin HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n");
    const head = await c.head;
    expect(head).toMatch(/^http\/1\.1 200 /);
    expect(head).toContain(`\r\ncontent-length: ${BIG}`);
    expect(head).not.toContain("\r\nconnection: close");
    await sleep(300); // the server has written all that the system takes

    await stopping(s);
    await sleep(1200);
    // More than a second into the stop: it waits for this response.
    expect({ gone, closed: c.closed() }).toEqual({ gone: false, closed: 0 });

    // The caller reads on, and stops again a little before the end: the last byte of the response is handed to
    // the system (the little that is left fits there), and the caller has not read it. The process is still
    // there: closing the connection for good now would leave those bytes to the system, and they are lost when
    // the process is in a container that stops (measured: docs/pitfalls.md).
    await c.readOn(BIG - 100_000);
    await sleep(500);
    expect({ gone, closed: c.closed(), whole: c.body() === BIG }).toEqual({ gone: false, closed: 0, whole: false });

    void c.readOn();
    await c.end;
    const exit = await s.exited;
    expect({ bytes: c.body(), sha256: c.sha256() }).toEqual({ bytes: BIG, sha256: web.sha256 });
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(s.out()).not.toContain("still being answered");
    expect(s.out()).not.toContain("still open");
  }, 90_000);

  it("the same file, and a caller that never reads on: it is waited for until STOP_REQUESTS_MS and no longer, the line of the cut is printed, and the exit status is 0", async () => {
    const web = webWithBigFile();
    const s = await start({ WEB_DIR: web.dir, STOP_REQUESTS_MS: "1500" });
    const c = caller(s.port, "GET /big.bin HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n");
    expect(await c.head).toMatch(/^http\/1\.1 200 /);
    await sleep(300);
    const signalled = Date.now();
    s.server.kill("SIGTERM");
    const exit = await s.exited;

    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(exit.at - signalled).toBeGreaterThanOrEqual(1400);
    expect(exit.at - signalled).toBeLessThan(WELL_BEFORE_THE_CUT);
    expect(s.out()).toContain("1 request(s) still being answered after 1500 ms: their connections are closed");
    expect(s.out()).not.toContain("still open");
    // What had left the server before the cut is all there is.
    void c.readOn();
    await c.end;
    expect(c.body()).toBeLessThan(BIG);
  }, 60_000);

  // A response that begins after the stop began says `Connection: close`. After such a response Node closes the
  // connection itself, the moment the response is finished, with the socket's `destroySoon()`: `end()`, and then
  // `destroy()`. What the caller has not read yet is then left to the system, as after any `destroy()`: with the
  // server in a container that stops, 168 252 bytes of 1 000 000 arrived. The stop puts its own in that method's
  // place on every open connection (src/node/server.ts, `endHere`).
  // What makes a response begin after the stop began: the first 20 bytes of its request, the signal, then the rest.
  const answeredAfterTheSignal = async (s: Awaited<ReturnType<typeof start>>, path: string) => {
    const c = caller(s.port, `GET ${path} HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`, 20);
    await sleep(300);
    const signalled = Date.now();
    await stopping(s);
    await sleep(300);
    c.sendTheRest();
    // The head of the answer; nothing, when the connection is closed with no answer on it.
    const head = await Promise.race([c.head, c.end.then(() => "")]);
    expect(head).toMatch(/^http\/1\.1 200 /);
    expect(head).toContain("\r\nconnection: close");
    return { c, head, signalled };
  };

  it("the file of 64 MB as a response that begins after the signal, and says `Connection: close`: its caller stops reading at the head and reads on later, it arrives whole, and the process is there until the caller has read to the end", async () => {
    const web = webWithBigFile();
    const s = await start({ WEB_DIR: web.dir, STOP_REQUESTS_MS: "45000" });
    let gone = false;
    void s.exited.then(() => (gone = true));
    const { c, head } = await answeredAfterTheSignal(s, "/big.bin");
    expect(head).toContain(`\r\ncontent-length: ${BIG}`);
    await sleep(1200);
    expect({ gone, closed: c.closed() }).toEqual({ gone: false, closed: 0 });

    // As in the first case: the caller stops again a little before the end. The response is finished, and its end
    // is not read. Here Node's `destroySoon()` closed the connection for good, and the process was gone.
    await c.readOn(BIG - 100_000);
    await sleep(500);
    expect({ gone, closed: c.closed(), whole: c.body() === BIG }).toEqual({ gone: false, closed: 0, whole: false });

    void c.readOn();
    await c.end;
    const exit = await s.exited;
    expect({ bytes: c.body(), sha256: c.sha256() }).toEqual({ bytes: BIG, sha256: web.sha256 });
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(s.out()).not.toContain("still being answered");
    expect(s.out()).not.toContain("still open");
  }, 90_000);

  // The first: the response is not finished, and the cut says that a request was still being answered. The second:
  // the response is finished, all of it handed to the system, and the cut says that a connection was still open.
  // That one is the wait the stop has taken on in Node's place, and it has an end like the other.
  it.each([
    ["at the head of the 64 MB", "/big.bin", 0, "1 request(s) still being answered after 1500 ms: their connections are closed", "still open"],
    ["100 000 bytes before the end of 1 000 000", "/mb.bin", 900_000, "1 connection(s) still open after 1500 ms with no request being answered on them: they are closed", "still being answered"],
  ])("a response that begins after the signal, and a caller that stops reading for good %s: it is waited for until STOP_REQUESTS_MS and no longer, the line of the cut is printed, and the exit status is 0", async (_where, path, upTo, line, theOtherLine) => {
    const web = webWithBigFile();
    const s = await start({ WEB_DIR: web.dir, STOP_REQUESTS_MS: "1500" });
    const { c, signalled } = await answeredAfterTheSignal(s, path);
    if (upTo > 0) await c.readOn(upTo);
    const exit = await s.exited;

    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(exit.at - signalled).toBeGreaterThanOrEqual(1400);
    expect(exit.at - signalled).toBeLessThan(WELL_BEFORE_THE_CUT);
    expect(s.out()).toContain(line);
    expect(s.out()).not.toContain(theOtherLine);
  }, 60_000);

  // A response that is written piece by piece (a stored file): `end()` comes after the last piece, with that piece
  // still waiting in Node when the caller reads slowly. Before, the step that ran every 100 ms closed its
  // connection when it came by at that moment: 3 passes of 10 lost the last 2356 to 7220 bytes.
  it("a stored file of 3 100 000 bytes that its caller reads slowly after the signal arrives whole", async () => {
    const s = await start({ STOP_REQUESTS_MS: "60000" });
    const bytes = Buffer.alloc(3_100_000, "stored file ");
    bytes.write("%PDF-1.4\n");
    const send = async (method: string, path: string, headers: Record<string, string>, body?: BodyInit) => {
      const r = await fetch(path.startsWith("http") ? path : s.base + path, { method, headers, body });
      const text = await r.text();
      if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${text}`);
      return text ? (JSON.parse(text) as Record<string, string>) : {};
    };
    const asked = await send("POST", "/v1/assets", { ...s.auth, ...json }, JSON.stringify({ sha256: sha256(bytes), bytes: bytes.length, content_type: "application/pdf" }));
    await send("PUT", asked.upload_url!, { "content-type": "application/pdf" }, bytes);
    await send("POST", `/v1/assets/${asked.asset_id}/complete`, s.auth);
    const { download_url } = await send("GET", `/v1/assets/${asked.asset_id}`, s.auth);

    const c = caller(s.port, `GET ${download_url!.replace(/^https?:\/\/[^/]+/, "")} HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`);
    const head = await c.head;
    expect(head).toMatch(/^http\/1\.1 200 /);
    expect(head).not.toContain("\r\nconnection: close");
    await sleep(300);
    await stopping(s);
    await sleep(300);
    c.readSlowly(100);
    await c.end;
    const exit = await s.exited;

    expect({ bytes: c.body(), sha256: c.sha256() }).toEqual({ bytes: bytes.length, sha256: sha256(bytes) });
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(s.out()).not.toContain("still being answered");
    expect(s.out()).not.toContain("still open");
  }, 90_000);

  /** A connection that has had one request answered on it, and is kept: nobody is using it. It does not close its side when the server closes the other. */
  const keptConnection = async (s: Awaited<ReturnType<typeof start>>) => {
    const socket = connect({ port: s.port, host: "127.0.0.1", allowHalfOpen: true });
    let got = "";
    let told = false;
    socket.on("error", () => {});
    socket.on("data", (chunk) => (got += chunk.toString()));
    socket.on("end", () => (told = true));
    socket.write("GET /v1/meta HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n");
    const whole = () => {
      const at = got.indexOf("\r\n\r\n");
      const length = Number(/\r\ncontent-length: (\d+)/i.exec(got)?.[1] ?? NaN);
      return at >= 0 && Buffer.byteLength(got) - at - 4 === length;
    };
    for (let waited = 0; !whole() && waited < 10_000; waited += 10) await sleep(10);
    expect(got).toMatch(/^HTTP\/1\.1 200 /);
    expect(whole()).toBe(true);
    const answered = got.length;
    return { socket, told: () => told, after: () => got.slice(answered) };
  };

  // What a caller sees of `end()`: the end of what the server sends, with its own side still open. One that
  // sends a request at that moment (the proxy, on a connection it took for free) must not have it carried out
  // with no way left to tell it so.
  it("a request sent on a connection after it was told that it ends is not taken: nothing is saved, and the process does not wait for it", async () => {
    const s = await start();
    const kept = await keptConnection(s);
    const signalled = Date.now();
    s.server.kill("SIGTERM");
    for (let waited = 0; !kept.told() && waited < 10_000; waited += 10) await sleep(10);
    expect(kept.told()).toBe(true);
    const body = JSON.stringify({ kind: "text", text: "sent after the end" });
    kept.socket.write(
      `POST /v1/items HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: ${s.auth.authorization}\r\ncontent-type: application/json\r\n` +
        `idempotency-key: after-the-end\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
    const exit = await s.exited;
    kept.socket.destroy();

    expect(kept.after()).toBe("");
    expect(s.items()).toBe(0);
    expect(s.out()).not.toContain("still being answered");
    expect(s.out()).not.toContain("still open");
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(exit.at - signalled).toBeLessThan(WELL_BEFORE_THE_CUT);
  });

  // 7.5 s, and not a shorter time: Node closes a connection that is kept alive 6 s after its last response (5 s,
  // and a second on top), without a word. One that was told it ends is no longer Node's to close.
  it("a caller that does not close its side of a connection that was told it ends is waited for until STOP_REQUESTS_MS, and a line says so", async () => {
    const s = await start({ STOP_REQUESTS_MS: "7500" });
    const kept = await keptConnection(s);
    const signalled = Date.now();
    s.server.kill("SIGTERM");
    const exit = await s.exited;
    kept.socket.destroy();

    expect(kept.told()).toBe(true);
    expect(s.out()).toContain("1 connection(s) still open after 7500 ms with no request being answered on them: they are closed");
    expect(s.out()).not.toContain("still being answered");
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(exit.at - signalled).toBeGreaterThanOrEqual(7400);
  });

  // Nobody is using a connection only when no request is arriving on it either. Node's own check knew that from
  // its parser; the stop's account knows it from the bytes that have come in on the connection.
  it("a request whose head was still arriving when the signal came is answered, told `Connection: close`, and the process exits right after it", async () => {
    const s = await start();
    const socket = connect(s.port, "127.0.0.1");
    let got = "";
    socket.on("data", (chunk) => (got += chunk.toString()));
    socket.on("error", () => {});
    const closed = new Promise<void>((done) => socket.on("close", () => done()));
    const body = JSON.stringify({ kind: "text", text: "its head arrived in two parts" });
    const request =
      `POST /v1/items HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: ${s.auth.authorization}\r\ncontent-type: application/json\r\n` +
      `idempotency-key: head-in-two-parts\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    socket.write(request.slice(0, 40));
    await sleep(300);
    const signalled = Date.now();
    await stopping(s);
    await sleep(500);
    socket.write(request.slice(40));
    await closed;
    const exit = await s.exited;

    expect(got).toMatch(/^HTTP\/1\.1 201 /);
    expect(got.toLowerCase()).toContain("\r\nconnection: close\r\n");
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(exit.at - signalled).toBeLessThan(WELL_BEFORE_THE_CUT);
    expect(s.out()).not.toContain("still being answered");
    expect(s.out()).not.toContain("still open");
    expect(s.items()).toBe(1);
  });

  // A refusal is finished before the body it refuses has arrived. What comes in after it is still that request:
  // once it is all here, nobody is using the connection, and the stop does not take the rest of the body for a
  // request that is arriving. (Taken for one, the connection is open until the cut, 4 s here, sooner than Node
  // closes a connection that is kept alive; and the cut says so.)
  it("a request that was refused before all of it had arrived leaves a connection nobody is using, once the rest is in", async () => {
    const s = await start({ STOP_REQUESTS_MS: "4000" });
    const socket = connect(s.port, "127.0.0.1");
    let got = "";
    socket.on("data", (chunk) => (got += chunk.toString()));
    socket.on("error", () => {});
    const closed = new Promise<void>((done) => socket.on("close", () => done()));
    const body = JSON.stringify({ kind: "text", text: "refused".padEnd(300, ".") });
    socket.write(
      `POST /v1/items HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer not-a-credential\r\ncontent-type: application/json\r\n` +
        `idempotency-key: refused-early\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body.slice(0, 100)}`,
    );
    for (let waited = 0; !got.includes("\r\n\r\n") && waited < 10_000; waited += 10) await sleep(10);
    expect(got).toMatch(/^HTTP\/1\.1 401 /);
    expect(got.toLowerCase()).not.toContain("\r\nconnection: close");
    socket.write(body.slice(100));
    await sleep(200);

    const signalled = Date.now();
    s.server.kill("SIGTERM");
    await closed;
    const exit = await s.exited;
    expect(s.out()).not.toContain("still being answered");
    expect(s.out()).not.toContain("still open");
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(exit.at - signalled).toBeLessThan(WELL_BEFORE_THE_CUT);
  });
});

// core#161: the HTTP adapter answers some requests itself, 400, and never hands them to the application (it cannot
// make a request of them: a backslash in the path, a Host header that is no host, `OPTIONS *`). The stop's account
// was kept where the application is handed a request, so such a request was never known to have arrived whole and
// been answered: its connection, kept open, looked as if a request were arriving on it. A stop did not tell it
// that it ends, and waited until Node closed it, 6 s after that answer, without a line: 5.3 s after a signal that
// came 0.7 s after the answer. The account is now kept where a request arrives (the server's `request` event).
describe("SIGTERM and a request the HTTP adapter answers by itself (core#161)", () => {
  // In ms after the signal: by when a connection nobody is using has been told that it ends. The stop tells it
  // while it handles the signal, before anything is written to the disk, so this is not a measure of a slow
  // machine (see WELL_BEFORE_THE_CUT); a stop that left the connection to Node tells nothing, and the caller sees
  // the end when Node closes the connection, 6 s after the answer: more than 5 s after the signal in these cases.
  const TOLD_AT_ONCE = 2000;
  /** A caller on a connection of its own that closes its side when the server has closed the other, as a proxy, a browser and `fetch` do. */
  const direct = (port: number) => {
    const socket = connect(port, "127.0.0.1");
    let got = "";
    let told = 0;
    socket.on("data", (chunk) => (got += chunk.toString()));
    socket.on("error", () => {});
    socket.on("end", () => (told = Date.now()));
    const closed = new Promise<void>((done) => socket.on("close", () => done()));
    /** The head of the answer is here (or the connection is gone, and what follows fails on what was received). */
    const answered = async () => {
      for (let waited = 0; !got.includes("\r\n\r\n") && !told && waited < 10_000; waited += 10) await sleep(10);
    };
    return { socket, got: () => got, told: () => told, closed, answered };
  };

  for (const [what, request] of [
    ["a backslash in its path", "GET /a\\b HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n"],
    ["a Host header that is no host", "GET /v1/meta HTTP/1.1\r\nhost: a@b\r\n\r\n"],
    ["`OPTIONS *`", "OPTIONS * HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n"],
  ] as const)
    it(`a request with ${what} is answered 400 on a connection that stays open; a stop right after it tells that connection at once that it ends, and does not wait for Node to close it`, async () => {
      const s = await start();
      const c = direct(s.port);
      c.socket.write(request);
      await c.answered();
      expect(c.got()).toMatch(/^HTTP\/1\.1 400 /);
      expect(c.got().toLowerCase()).not.toContain("\r\nconnection: close");
      await sleep(200);
      expect(c.told()).toBe(0); // the connection is kept

      const signalled = Date.now();
      s.server.kill("SIGTERM");
      await c.closed;
      const exit = await s.exited;
      expect(c.told() - signalled).toBeLessThan(TOLD_AT_ONCE);
      expect(exit).toMatchObject({ status: 0, signal: null });
      expect(exit.at - signalled).toBeLessThan(WELL_BEFORE_THE_CUT);
      expect(s.out()).not.toContain("still being answered");
      expect(s.out()).not.toContain("still open");
    });

  // The same request on a connection where the stop finds something arriving: like every request answered after
  // the signal, it is the last one on its connection and its answer says so.
  it("such a request whose head was still arriving when the signal came is answered 400, told `Connection: close`, and the process exits right after it", async () => {
    const s = await start();
    const c = direct(s.port);
    const request = "GET /a\\b HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n";
    c.socket.write(request.slice(0, 20));
    await sleep(300);
    s.server.kill("SIGTERM");
    for (let waited = 0; !s.out().includes("SIGTERM: stopping") && waited < 10_000; waited += 10) await sleep(10);
    expect(s.out()).toContain("SIGTERM: stopping");
    await sleep(500);
    expect(c.told()).toBe(0); // a request is arriving on it: it was not told that it ends
    const sent = Date.now();
    c.socket.write(request.slice(20));
    await c.closed;
    const exit = await s.exited;

    expect(c.got()).toMatch(/^HTTP\/1\.1 400 /);
    expect(c.got().toLowerCase()).toContain("\r\nconnection: close\r\n");
    expect(c.told() - sent).toBeLessThan(TOLD_AT_ONCE);
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(s.out()).not.toContain("still being answered");
    expect(s.out()).not.toContain("still open");
  });

  // What is left (docs/pitfalls.md): Node answers this one by itself, without the event the account is kept at.
  // The case says how it is now, so that whoever changes it sees this: the connection is not told, and is closed
  // by Node some 6 s after the answer.
  it("left as it is: after Node's own 417 (an `Expect` header that does not say `100-continue`) the connection is not told that it ends; Node closes it, 6 s after the answer", async () => {
    const s = await start();
    const c = direct(s.port);
    c.socket.write("GET /v1/meta HTTP/1.1\r\nhost: 127.0.0.1\r\nexpect: something-else\r\n\r\n");
    await c.answered();
    const answeredAt = Date.now();
    expect(c.got()).toMatch(/^HTTP\/1\.1 417 /);
    expect(c.got().toLowerCase()).not.toContain("\r\nconnection: close");
    await sleep(200);

    const signalled = Date.now();
    s.server.kill("SIGTERM");
    await c.closed;
    const exit = await s.exited;
    expect(c.told() - signalled).toBeGreaterThanOrEqual(TOLD_AT_ONCE);
    expect(c.told() - answeredAt).toBeGreaterThanOrEqual(4500);
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(exit.at - signalled).toBeLessThan(WELL_BEFORE_THE_CUT);
    expect(s.out()).not.toContain("still being answered");
    expect(s.out()).not.toContain("still open");
  });
});

// What the stop takes from Node without Node's documentation saying it. A Node that does it differently fails here,
// by name, and not only in the cases above.
describe("what the stop takes from Node (core#159)", () => {
  it("`close()` of an HTTP server closes its idle connections by calling the server's own `closeIdleConnections`, and in no other way", async () => {
    const server = createServer((_request, response) => response.end("ok"));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
    let closed = false;
    socket.on("error", () => {});
    socket.on("close", () => (closed = true));
    try {
      const count = () => new Promise<number>((done) => server.getConnections((_error, n) => done(n)));
      for (let waited = 0; (await count()) < 1 && waited < 10_000; waited += 10) await sleep(10);
      expect(await count()).toBe(1);
      let calls = 0;
      server.closeIdleConnections = () => void calls++;
      server.close();
      await sleep(300);
      // The method put in its place was called, once, and the connection nobody is using is still open.
      expect({ calls, closed }).toEqual({ calls: 1, closed: false });
    } finally {
      socket.destroy();
      server.closeAllConnections();
    }
  });

  it("after a response that says `Connection: close` Node closes the connection by calling the socket's own `destroySoon`, once, and in no other way", async () => {
    let calls = 0;
    let serverSide: Socket | undefined;
    const server = createServer((_request, response) => {
      response.setHeader("Connection", "close");
      response.end("ok");
    });
    server.on("connection", (socket: Socket) => {
      serverSide = socket;
      // As much as what the stop puts in the method's place: the server's side is closed, the connection is not.
      socket.destroySoon = () => {
        calls++;
        socket.end();
      };
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    // A caller that does not close its side when the server closes the other.
    const socket = connect({ port: (server.address() as AddressInfo).port, host: "127.0.0.1", allowHalfOpen: true });
    let got = "";
    let told = false;
    let closed = false;
    socket.on("error", () => {});
    socket.on("data", (chunk) => (got += chunk.toString()));
    socket.on("end", () => (told = true));
    socket.on("close", () => (closed = true));
    try {
      socket.write("GET / HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n");
      for (let waited = 0; !told && waited < 10_000; waited += 10) await sleep(10);
      await sleep(300);
      expect(got).toMatch(/^HTTP\/1\.1 200 /);
      expect(got.toLowerCase()).toContain("\r\nconnection: close\r\n");
      expect(got.endsWith("\r\n\r\nok")).toBe(true);
      // The method put in its place was called, once; the caller has the response and its end; and the connection
      // is still open on the server's side.
      expect({ calls, told, closed, destroyed: serverSide?.destroyed }).toEqual({ calls: 1, told: true, closed: false, destroyed: false });
      // It is gone when its caller closes the other side.
      socket.end();
      for (let waited = 0; !serverSide?.destroyed && waited < 10_000; waited += 10) await sleep(10);
      expect({ calls, destroyed: serverSide?.destroyed }).toEqual({ calls: 1, destroyed: true });
    } finally {
      socket.destroy();
      server.closeAllConnections();
      server.close();
    }
  });
});

// core#141: for SAVE_HOLD_SECONDS after a link is saved its page is not asked for (the person may still undo the
// save). That wait is the server's own (env.WAIT in src/node/server.ts): it runs out by itself, and a stop ends it.
// The address is one the page fetch refuses before it sends anything (not a public address), so nothing here goes
// out, whichever way a case ends: `failed` in the row means the page was asked for, `pending` that it was not yet.
describe("a link that was just saved, on the server itself (core#141)", () => {
  const HELD = "http://127.0.0.1:9/a-page-nobody-asks-for";
  const saveLink = async (s: Awaited<ReturnType<typeof start>>) => {
    const r = await fetch(`${s.base}/v1/items`, {
      method: "POST", headers: { ...s.auth, ...json, "idempotency-key": "held-link" }, body: JSON.stringify({ kind: "link", url: HELD }),
    });
    expect(r.status).toBe(201);
    await r.text();
  };
  const row = () => {
    const db = new NodeD1Database(join(top, "data", "core.sqlite"));
    try {
      return db.execute<{ fetch_state: string; fetch_attempts: number }>("SELECT fetch_state, fetch_attempts FROM items", []).results[0];
    } finally {
      db.close();
    }
  };

  it("SIGTERM within the hold: the process does not sit the hold out, exits with status 0, and the page was not asked for", async () => {
    // The hold is this case's own, 15 s: sat out, the exit is 15 s after the save, far past the limit below. (The
    // time limit of the case is 30 s for that: a hold that is sat out fails at the `expect`, not as a timeout.)
    const s = await start({ SAVE_HOLD_SECONDS: "15" });
    await saveLink(s);
    const signalled = Date.now();
    s.server.kill("SIGTERM");
    const exit = await s.exited;
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(exit.at - signalled).toBeLessThan(WELL_BEFORE_THE_CUT);
    expect(s.out()).not.toContain("still being answered");
    expect(s.out()).not.toContain("still open");
    expect(s.out()).not.toContain("background work failed");
    // Left as it was saved, for the minute job of the next process.
    expect(row()).toEqual({ fetch_state: "pending", fetch_attempts: 0 });
  }, 30_000);

  it("a link whose save was still arriving when the signal came is saved, and its hold is not sat out either", async () => {
    // The wait of this save begins after the stop did: nobody is left to end it, so it has to end as it begins.
    // The hold is this case's own, 15 s, and the time limit of the case 30 s, as in the case above.
    const s = await start({ SAVE_HOLD_SECONDS: "15" });
    const socket = connect(s.port, "127.0.0.1");
    let got = "";
    socket.on("data", (chunk) => (got += chunk.toString()));
    socket.on("error", () => {});
    const closed = new Promise<void>((done) => socket.on("close", () => done()));
    const body = JSON.stringify({ kind: "link", url: HELD });
    socket.write(
      `POST /v1/items HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: ${s.auth.authorization}\r\ncontent-type: application/json\r\n` +
        `idempotency-key: held-arriving\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body.slice(0, 10)}`,
    );
    await new Promise((r) => setTimeout(r, 300));
    s.server.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
    const sent = Date.now();
    socket.write(body.slice(10));
    await closed;
    const exit = await s.exited;

    expect(got).toMatch(/^HTTP\/1\.1 201 /);
    expect(exit).toMatchObject({ status: 0, signal: null });
    expect(exit.at - sent).toBeLessThan(WELL_BEFORE_THE_CUT);
    expect(s.out()).not.toContain("still being answered");
    expect(s.out()).not.toContain("still open");
    expect(s.out()).not.toContain("background work failed");
    expect(row()).toEqual({ fetch_state: "pending", fetch_attempts: 0 });
  }, 30_000);

  it("left alone, its page is asked for once the hold is over and not before", async () => {
    const s = await start({ SAVE_HOLD_SECONDS: "1" });
    const before = Date.now();
    await saveLink(s);
    let asked = 0;
    for (let waited = 0; !asked && waited < 15_000; waited += 25) {
      if (row()?.fetch_state !== "pending") asked = Date.now();
      else await new Promise((r) => setTimeout(r, 25));
    }
    expect(row()).toMatchObject({ fetch_state: "failed" });
    // The save happened after `before`, so the page was asked for no sooner than a second after it.
    expect(asked - before).toBeGreaterThanOrEqual(1000);
  });

  it("with the hold turned off (0), its page is asked for at once", async () => {
    const s = await start({ SAVE_HOLD_SECONDS: "0" });
    await saveLink(s);
    for (let waited = 0; row()?.fetch_state === "pending" && waited < 15_000; waited += 25) await new Promise((r) => setTimeout(r, 25));
    expect(row()).toMatchObject({ fetch_state: "failed" });
  });
});

// core#72: removing archived items cannot be undone, so a value of ARCHIVE_RETENTION_DAYS that is not a whole
// number of days above zero turns nothing on, and the server says so once, when it starts.
describe("ARCHIVE_RETENTION_DAYS at the start", () => {
  it.each(["abc", "30d", "0", "-3"])("%j: one warning that names the variable and says the clean-up stays off", async (value) => {
    const s = await start({ ARCHIVE_RETENTION_DAYS: value });
    const lines = s.out().split("\n").filter((l) => l.includes("ARCHIVE_RETENTION_DAYS"));
    expect(lines).toEqual([`ARCHIVE_RETENTION_DAYS is ${JSON.stringify(value)}, which is not a whole number of days above zero: archived items are kept, the clean-up stays off`]);
  });

  it.each([undefined, "", "7"])("%j: no warning", async (value) => {
    const s = await start(value === undefined ? {} : { ARCHIVE_RETENTION_DAYS: value });
    expect(s.out()).not.toContain("ARCHIVE_RETENTION_DAYS");
  });
});

// core#186: copying a key needs a master key to encrypt with. Asked for without one, it does not work, and the
// server says so once, when it starts; it never prints anything of a master key.
describe("KEY_COPY at the start", () => {
  // Made here, at run time: no key of any kind is written in a file of this repository.
  const master = `1:${randomBytes(32).toString("base64url")}`;

  it.each<Record<string, string>>([{ KEY_COPY: "1" }, { KEY_COPY: "on", KEY_MASTER_KEYS: "1:mistyped" }])("%j: one warning, that copying is asked for and there is no master key", async (settings) => {
    const s = await start(settings);
    const lines = s.out().split("\n").filter((l) => l.includes("KEY_COPY"));
    expect(lines).toEqual(["KEY_COPY is on but KEY_MASTER_KEYS holds no usable master key: the switch is off, keys cannot be copied, no copy is made of a new key, and the copies kept so far are removed"]);
    expect(s.out()).not.toContain("mistyped");
  });

  it.each<Record<string, string>>([{}, { KEY_COPY: "0" }, { KEY_MASTER_KEYS: master }, { KEY_COPY: "1", KEY_MASTER_KEYS: master }])("no warning, and nothing of the master key in what the server prints (%#)", async (settings) => {
    const s = await start(settings);
    expect(s.out()).not.toContain("KEY_COPY");
    expect(s.out()).not.toContain(master.slice(2));
  });
});

// core#186 (core PR #198, cto's first point): a switch of keys is on or off by the deployment's own setting, and
// has the default of the contract where there is none. A setting that cannot be read is taken as none, and the
// server says so once for each, when it starts, without repeating what was written there.
describe("the switches of keys at the start", () => {
  const master = `1:${randomBytes(32).toString("base64url")}`;
  const MISTYPED = "made-up-value-that-is-no-switch";
  const sentence = (setting: string, name: string) =>
    `${setting} is set to a value that is neither on (1, true, on) nor off (0, false, off): it is taken as not set, so ${name} is off, the default of the contract` +
    (name === "key_copy" ? "; the copies of keys kept so far are removed" : "");
  const about = (out: string) => out.split("\n").filter((l) => /KEY_COPY|ANALYZER_KEY_DELETE|KEY_DELETE_KEEPS_TITLE/.test(l));

  it.each([
    ["KEY_COPY", "key_copy"],
    ["ANALYZER_KEY_DELETE", "analyzer_key_delete"],
    ["KEY_DELETE_KEEPS_TITLE", "key_delete_keeps_title"],
  ])("%s that cannot be read: one warning, the value not in it, and the server runs", async (setting, name) => {
    const s = await start({ [setting]: MISTYPED, KEY_MASTER_KEYS: master });
    expect(about(s.out())).toEqual([sentence(setting, name)]);
    expect(s.out()).not.toContain(MISTYPED);
    expect(s.out()).not.toContain(master.slice(2));
    expect((await fetch(`http://127.0.0.1:${s.port}/v1/meta`)).status).toBe(200);
  });

  it("all three unreadable: three warnings, one each", async () => {
    const s = await start({ KEY_COPY: "yes", ANALYZER_KEY_DELETE: "2", KEY_DELETE_KEEPS_TITLE: MISTYPED });
    expect(about(s.out())).toEqual([sentence("KEY_COPY", "key_copy"), sentence("ANALYZER_KEY_DELETE", "analyzer_key_delete"), sentence("KEY_DELETE_KEEPS_TITLE", "key_delete_keeps_title")]);
    expect(s.out()).not.toContain(MISTYPED);
  });

  it.each<Record<string, string>>([
    {},
    { KEY_COPY: "", ANALYZER_KEY_DELETE: "", KEY_DELETE_KEEPS_TITLE: "" },
    { KEY_COPY: "0", ANALYZER_KEY_DELETE: "off", KEY_DELETE_KEEPS_TITLE: "false" },
    { KEY_COPY: "1", KEY_MASTER_KEYS: master, ANALYZER_KEY_DELETE: "on", KEY_DELETE_KEEPS_TITLE: " TRUE " },
  ])("settings that can be read, or none: no warning (%#)", async (settings) => {
    const s = await start(settings);
    expect(about(s.out())).toEqual([]);
  });

  // core#200: while the switch `key_copy` is off the database is to hold no copy of a key. A server that starts
  // removes what was kept while it was on, by itself: here no request of keys is made and the hourly job is off
  // (CRON=0), which are the two other moments the copies are removed at.
  /** The database of this test, before any server ran on it, with one key made while copying was on: its hash and its encrypted copy. */
  async function keyWithCopy(): Promise<void> {
    mkdirSync(join(top, "data"), { recursive: true, mode: 0o700 });
    const db = new NodeD1Database(join(top, "data", "core.sqlite"));
    try {
      applyMigrations(db, readMigrations(join(import.meta.dirname, "..", "migrations")));
      // A key as `createKey` stores it while a copy is kept: made, sealed and written with the same functions.
      const minted = await mintKey("writer");
      const sealed = (await sealKey({ KEY_MASTER_KEYS: master } as unknown as Env, "key_made-up", "usr_made-up", minted.text))!;
      db.execute("INSERT INTO users (id, email, created_at) VALUES ('usr_made-up', 'made-up@example.com', 1)", []);
      db.execute("INSERT INTO keys (id, user_id, name, kind, key_hash, head, tail, cipher, cipher_version, created_at) VALUES ('key_made-up', 'usr_made-up', 'Made-up key', 'writer', ?, ?, ?, ?, ?, 2)", [
        minted.hash,
        minted.head,
        minted.tail,
        sealed.cipher,
        sealed.version,
      ]);
    } finally {
      db.close();
    }
  }
  /** What the database holds of that key now. */
  const kept = () => {
    const db = new NodeD1Database(join(top, "data", "core.sqlite"));
    try {
      return db.execute("SELECT cipher IS NOT NULL AS copy, cipher_version IS NOT NULL AS version, key_hash IS NOT NULL AS hash, revoked_at FROM keys WHERE id = 'key_made-up'", []).results;
    } finally {
      db.close();
    }
  };
  const REMOVED = "key copies: the switch is off, 1 removed";

  it.each<[string, Record<string, string>]>([
    ["not set", {}],
    ["set off", { KEY_COPY: "0", KEY_MASTER_KEYS: master }],
    ["set on with no master key", { KEY_COPY: "1" }],
  ])("the switch of copies off as the server starts (%s): the copy a key had is removed by the start itself, and the key keeps its hash", async (_how, settings) => {
    await keyWithCopy();
    expect(kept()).toEqual([{ copy: 1, version: 1, hash: 1, revoked_at: null }]);
    const s = await start(settings);
    expect(kept()).toEqual([{ copy: 0, version: 0, hash: 1, revoked_at: null }]);
    expect(s.out().split("\n").filter((l) => l.startsWith("key copies"))).toEqual([REMOVED]);
    expect(s.out()).not.toContain(master.slice(2));
  });

  it("the switch of copies on as the server starts: the copy a key has stays", async () => {
    await keyWithCopy();
    const s = await start({ KEY_COPY: "1", KEY_MASTER_KEYS: master });
    expect(kept()).toEqual([{ copy: 1, version: 1, hash: 1, revoked_at: null }]);
    expect(s.out()).not.toContain("key copies");
  });
});

// What a key was refused is counted by the process that refused it and written at most once an hour for a key and a
// kind (src/services/key-refusals.ts): the first as it is answered, the rest by the next refusal after the hour, at
// the full hour, and as the process stops. A process that is stopped writes what it holds before it closes the
// database. One that is killed cannot: what it held and had not written is lost, and nothing else is.
// The key is made by the server while the test runs. It is never printed: what is compared are statuses and counts.
describe("what a key was refused and is counted but not written yet, as the server stops (core#250)", () => {
  const lines = () => {
    const db = new NodeD1Database(join(top, "data", "core.sqlite"));
    try {
      return db.execute<{ action: string; client: string; count: number }>("SELECT action, client, count FROM key_activity_daily WHERE action IN ('blocked', 'tried_after_revoke') ORDER BY action", []).results;
    } finally {
      db.close();
    }
  };
  // The server writes what it holds five seconds past each full hour as well. These cases show what is held between
  // two writes, so they do not begin right before that moment.
  const notAtTheFullHour = async () => {
    const left = 3_600_000 - ((Date.now() - 5000) % 3_600_000);
    if (left < 15_000) await new Promise((later) => setTimeout(later, left + 1000));
  };
  /** A key the user made: used once, refused three times what no key may do, revoked, and sent four times more. */
  async function refused(s: Awaited<ReturnType<typeof start>>): Promise<void> {
    const made = await fetch(`${s.base}/v1/keys`, { method: "POST", headers: { ...s.auth, ...json }, body: JSON.stringify({ kind: "writer", name: "Clipper" }) });
    expect(made.status).toBe(201);
    const { id, key } = (await made.json()) as { id: string; key: string };
    const as = { authorization: `Bearer ${key}`, "user-agent": "Clipper/1" };
    const statuses: (number | string)[] = [];
    const ask = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
      const r = await fetch(s.base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await r.text();
      statuses.push(r.status === 401 || r.status === 403 ? `${r.status} ${(JSON.parse(text) as { error: { code: string } }).error.code}` : r.status);
    };
    // A use: a line of the record is left, so the key stays listed once it is revoked.
    await ask("POST", "/v1/items", { ...as, ...json, "idempotency-key": "refused-at-a-stop" }, { kind: "text", text: "A line." });
    for (let i = 0; i < 3; i++) await ask("GET", "/v1/keys", as);
    await ask("DELETE", `/v1/keys/${id}`, s.auth);
    for (let i = 0; i < 4; i++) await ask("GET", "/v1/items?state=today", as);
    expect(statuses).toEqual([201, "403 forbidden", "403 forbidden", "403 forbidden", 204, "401 key_revoked", "401 key_revoked", "401 key_revoked", "401 key_revoked"]);
    // While the process runs the database has the first of each kind, written as it was answered; the rest is held.
    expect(lines()).toEqual([
      { action: "blocked", client: "Clipper/1", count: 1 },
      { action: "tried_after_revoke", client: "Clipper/1", count: 1 },
    ]);
  }

  it("SIGTERM: what is held is written before the database is closed, every refusal is in the record, and the exit status is 0", async () => {
    await notAtTheFullHour();
    const s = await start();
    await refused(s);
    s.server.kill("SIGTERM");
    const end = await s.exited;
    expect([end.status, end.signal]).toEqual([0, null]);
    expect(lines()).toEqual([
      { action: "blocked", client: "Clipper/1", count: 3 },
      { action: "tried_after_revoke", client: "Clipper/1", count: 4 },
    ]);
    expect(s.out()).not.toContain("key record");
  }, 60_000);

  it("a process that is killed (SIGKILL) loses what it held and had not written: the record keeps what was written, and that is all that is lost", async () => {
    await notAtTheFullHour();
    const s = await start();
    await refused(s);
    s.server.kill("SIGKILL");
    const end = await s.exited;
    expect([end.status, end.signal]).toEqual([null, "SIGKILL"]);
    expect(lines()).toEqual([
      { action: "blocked", client: "Clipper/1", count: 1 },
      { action: "tried_after_revoke", client: "Clipper/1", count: 1 },
    ]);
  }, 60_000);
});

// A process whose scheduled work is off (CRON=0) still has a full hour of its own: five seconds past it, it writes
// what it counted of refusals and removes the hash kept of every revoked key whose thirty days are over, so that no
// deployment keeps such a hash for good (cto on core#250). An hour cannot be waited for here, so the server starts
// with its clock set to shortly before a full hour: a module loaded before the server (`--import`) adds a fixed
// number of milliseconds to what `Date.now()` says. Nothing of the server itself is changed, and its scheduled work
// stays off. The keys are made by the server while the test runs and are never printed: what is compared are
// statuses, codes and counts.
describe("a server whose scheduled work is off, at its own full hour (core#250)", () => {
  const DAY = 86_400_000;
  /** How long before a full hour the server's clock stands when the server starts. */
  const BEFORE = 15_000;
  const db = <T>(sql: string, values: unknown[] = []): T[] => {
    const d = new NodeD1Database(join(top, "data", "core.sqlite"));
    try {
      return d.execute<T>(sql, values).results;
    } finally {
      d.close();
    }
  };
  const asides = (ids: string[]) => ids.map((id) => db<{ aside: number }>("SELECT revoked_hash IS NOT NULL AS aside FROM keys WHERE id = ?", [id])[0]!.aside);
  const lines = () => db<{ name: string; action: string; count: number }>("SELECT k.name, a.action, a.count FROM key_activity_daily a JOIN keys k ON k.id = a.key_id WHERE a.action IN ('blocked', 'tried_after_revoke') ORDER BY k.name", []);

  it("writes what it counted of refusals and removes the hash of a revoked key whose 30 days are over; a hash whose days are not over stays, and what each key is answered is the same before and after", async () => {
    const preload = join(top, "before-the-hour.mjs");
    writeFileSync(preload, `const real = Date.now.bind(Date);\nconst shift = 3_600_000 - (real() % 3_600_000) - ${BEFORE};\nDate.now = () => real() + shift;\n`);
    const s = await start({ NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` });
    const asked = async (method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<number | string> => {
      const r = await fetch(s.base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await r.text();
      return r.status === 401 ? `401 ${(JSON.parse(text) as { error: { code: string } }).error.code}` : r.status;
    };
    /** A key the user made, used once (a line of its record is left, so it stays listed), then revoked by its user. */
    const revoked = async (name: string) => {
      const made = await fetch(`${s.base}/v1/keys`, { method: "POST", headers: { ...s.auth, ...json }, body: JSON.stringify({ kind: "writer", name }) });
      expect(made.status).toBe(201);
      const { id, key } = (await made.json()) as { id: string; key: string };
      const as = { authorization: `Bearer ${key}`, "user-agent": "Clipper/1" };
      expect(await asked("POST", "/v1/items", { ...as, ...json, "idempotency-key": `full-hour-${name}` }, { kind: "text", text: `A line of ${name}.` })).toBe(201);
      expect(await asked("DELETE", `/v1/keys/${id}`, s.auth)).toBe(204);
      return { id, again: () => asked("GET", "/v1/items?state=today", as) };
    };
    const [old, young, counted] = [await revoked("Old"), await revoked("Young"), await revoked("Sent again")];
    const ids = [old.id, young.id, counted.id];
    // The first was revoked thirty days and a minute ago, the second twenty-nine days ago: written into their rows,
    // since the clock of a running process cannot be moved further.
    db("UPDATE keys SET revoked_at = revoked_at - ? WHERE id = ?", [30 * DAY + 60_000, old.id]);
    db("UPDATE keys SET revoked_at = revoked_at - ? WHERE id = ?", [29 * DAY, young.id]);
    expect(asides(ids)).toEqual([1, 1, 1]);
    // What each is answered now. The first is past its thirty days: the old answer, with its hash still in the row.
    expect([await old.again(), await young.again(), await counted.again(), await counted.again(), await counted.again()]).toEqual([
      "401 unauthorized", "401 key_revoked", "401 key_revoked", "401 key_revoked", "401 key_revoked",
    ]);
    // Of what was refused, the first of each key is in the database; two more are held by the process.
    expect(lines()).toEqual([
      { name: "Sent again", action: "tried_after_revoke", count: 1 },
      { name: "Young", action: "tried_after_revoke", count: 1 },
    ]);
    expect(asides(ids)).toEqual([1, 1, 1]);

    // The server's full hour comes BEFORE ms after its start, and its own work five seconds later.
    const until = Date.now() + BEFORE + 5000 + 20_000;
    while (Date.now() < until && (asides([old.id])[0] === 1 || lines()[0]?.count !== 3)) await new Promise((later) => setTimeout(later, 250));
    // The hash whose thirty days are over is gone, the two others are where they were, and what was held is written.
    expect(asides(ids)).toEqual([0, 1, 1]);
    expect(lines()).toEqual([
      { name: "Sent again", action: "tried_after_revoke", count: 3 },
      { name: "Young", action: "tried_after_revoke", count: 1 },
    ]);
    // It was this process's own hour and not the scheduled work, which is off: no hour was claimed in the database.
    expect(db<{ n: number }>("SELECT COUNT(*) AS n FROM core_state WHERE key LIKE 'cron%'", [])[0]!.n).toBe(0);
    // Each key is answered as before.
    expect([await old.again(), await young.again(), await counted.again()]).toEqual(["401 unauthorized", "401 key_revoked", "401 key_revoked"]);
    expect(s.out()).not.toContain("background work failed");
    s.server.kill("SIGTERM");
    const end = await s.exited;
    expect([end.status, end.signal]).toEqual([0, null]);
  }, 120_000);
});
