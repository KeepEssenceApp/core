// Stopping the server (SIGTERM) while requests keep coming in on connections that stay open: it exits by itself,
// soon, with status 0, and what it answered 201 is in the database (the end of src/node/server.ts).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LIMITS } from "../src/env";
import { NodeD1Database } from "../src/node/d1";

const ADMIN = "stop-test-admin-secret";
const json = { "content-type": "application/json" };

// In ms, for the four cases that say "the stop did not wait for the cut". It is only a backstop, far from the cut:
// 10 000 ms after the signal the requests still being answered are cut off (STOP_REQUESTS_MS, by default), and a
// stop that waited for that is past this number (also in the last of the four, which counts from 500 ms after the
// signal). It does not measure how fast a stop is: one that takes seconds on a slow disk (core#152: 5906 ms on a CI
// machine) is still a stop that did not wait. What says that no request was cut off is the line the cut prints,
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
