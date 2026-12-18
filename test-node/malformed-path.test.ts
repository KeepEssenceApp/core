// A path whose percent-encoding cannot be decoded, over a real connection to the Node server (src/node/server.ts):
// the request line goes out byte for byte as written here, through the HTTP adapter and src/node/request.ts, and
// what is read is the answer on the wire and what the process wrote to its output. test/malformed-path.test.ts has
// the same for both runtimes without a connection. Every value is made up.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CODE, KINDS, NUMBER, QUERY, REFUSAL, SECRET, times } from "../test/malformed-paths";

const ADMIN = "malformed-path-test-admin";
const json = { "content-type": "application/json" };

let dist: string;
let top: string;
let child: ChildProcess;
let port: number;
let credential: string;
let device: string;
let out = "";
let exited: Promise<number | null>;

beforeAll(async () => {
  // Bundled as `npm run build:node` bundles it. Under node_modules, so that the packages it loads are found.
  dist = mkdtempSync(join(import.meta.dirname, "..", "node_modules", ".ke-test-malformed-path-"));
  await build({
    entryPoints: { server: join(import.meta.dirname, "..", "src", "node", "server.ts") },
    outdir: dist, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
  });
  top = mkdtempSync(join(tmpdir(), "ke-malformed-path-"));
  child = spawn(process.execPath, [join(dist, "server.mjs")], {
    env: {
      PATH: process.env.PATH ?? "", DATA_DIR: join(top, "data"), PORT: "0", CRON: "0",
      MIGRATIONS_DIR: join(import.meta.dirname, "..", "migrations"), ALLOW_HTTP: "1", APP_ORIGIN: "http://127.0.0.1",
      ADMIN_SECRET: ADMIN, SIGNING_KEY: "malformed-path-test-signing-0123456789abcdef0123456789abcdef",
      SAVE_RATE_PER_MINUTE: "100000000", PUBLIC_RATE_PER_10_MIN: "100000000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  exited = new Promise((done) => child.on("close", (status) => done(status)));
  port = await new Promise<number>((found, failed) => {
    const take = (chunk: Buffer) => {
      out += chunk.toString();
      const m = /listening on http:\/\/[^:]+:(\d+)/.exec(out);
      if (m) found(Number(m[1]));
    };
    child.stdout!.on("data", take);
    child.stderr!.on("data", take);
    void exited.then(() => failed(new Error(`the server exited before it listened:\n${out}`)));
  });
  // A signed-in device: the authorisation routes read their path only for one.
  const post = async (path: string, headers: Record<string, string>, body: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    const text = await r.text();
    if (r.status !== 201) throw new Error(`POST ${path}: ${r.status} ${text}`);
    return JSON.parse(text) as Record<string, any>;
  };
  const admin = { ...json, authorization: `Bearer ${ADMIN}` };
  await post("/admin/invites", admin, { email: "ann@example.com" });
  const { code } = await post("/admin/login-codes", admin, { email: "ann@example.com" });
  const session = await post("/v1/auth/sessions", json, { email: "ann@example.com", code, device_name: "test", client: "web", timezone: "UTC" });
  credential = session.credential;
  device = session.device.id;
}, 60_000);

afterAll(() => {
  child?.kill("SIGKILL");
  rmSync(top, { recursive: true, force: true });
  rmSync(dist, { recursive: true, force: true });
});

interface Answer {
  status: number;
  /** The status line and the headers, as they came. */
  head: string;
  body: string;
}

/** One request on a connection of its own; the request target is written as given, not parsed here. */
function send(target: string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((done, failed) => {
    const socket = connect(port, "127.0.0.1");
    const chunks: Buffer[] = [];
    socket.on("connect", () => {
      const lines = [`GET ${target} HTTP/1.1`, `Host: 127.0.0.1:${port}`, "Connection: close", "Accept-Language: en", ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
      socket.write(Buffer.from(lines.join("\r\n") + "\r\n\r\n", "latin1"));
    });
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", failed);
    socket.on("close", () => {
      const all = Buffer.concat(chunks).toString("utf8");
      const cut = all.indexOf("\r\n\r\n");
      const head = cut < 0 ? all : all.slice(0, cut);
      let body = cut < 0 ? "" : all.slice(cut + 4);
      if (/^transfer-encoding:\s*chunked/im.test(head)) {
        let rest = body;
        body = "";
        for (;;) {
          const end = rest.indexOf("\r\n");
          const size = parseInt(rest.slice(0, end), 16);
          if (!(size > 0)) break;
          body += Buffer.from(rest.slice(end + 2), "utf8").subarray(0, size).toString("utf8");
          rest = Buffer.from(rest.slice(end + 2), "utf8").subarray(size + 2).toString("utf8");
        }
      }
      done({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0), head, body });
    });
  });
}

/** The output of the process once it has the line of the request just answered (written right after the answer). */
async function outputWith(part: string, count: number): Promise<string> {
  for (let i = 0; i < 200 && times(out, part) < count; i++) await new Promise((r) => setTimeout(r, 10));
  return out;
}

const answerOf = (a: Answer) => `${a.head}\r\n\r\n${a.body}`;
/** How often the made-up values, and a percent sign at all, are in a text. */
const sent = (text: string) => ({
  "the calendar value": times(text, SECRET),
  "the pairing value": times(text, CODE),
  "the request value": times(text, NUMBER),
  "the query": times(text, QUERY),
  "a percent sign": times(text, "%"),
});
const NOTHING_SENT = { "the calendar value": 0, "the pairing value": 0, "the request value": 0, "the query": 0, "a percent sign": 0 };

describe("a path whose percent-encoding cannot be decoded, sent to the Node server as it is", () => {
  // Twenty of these requests have no device: the log writes the first twenty such lines of a minute one by one, so
  // each is looked for by itself. These cases come first for that reason.
  it.each(KINDS.map(([kind, bad], i) => [kind, bad, i + 1] as const))("%s: 400 for each of the three kinds of route, and one line each with the route's own path", async (_kind, bad, nth) => {
    const calendar = await send(`/c/${bad(SECRET)}.svg?q=${QUERY}`);
    const pairing = await send(`/v1/device-codes/${bad(CODE)}?q=${QUERY}`);
    const request = await send(`/v1/oauth/requests/${bad(NUMBER)}?q=${QUERY}`, { authorization: `Bearer ${credential}` });
    for (const a of [calendar, pairing, request]) {
      expect([a.status, a.body]).toEqual([400, JSON.stringify(REFUSAL.en)]);
      expect(sent(answerOf(a))).toEqual(NOTHING_SENT);
    }
    const lines = [
      ` GET /c/{secret}.svg 400 code=bad_request device=- client=-\n`,
      ` GET /v1/device-codes/{code} 400 code=bad_request device=- client=-\n`,
      ` GET /v1/oauth/requests/{request_id} 400 code=bad_request device=${device} client=web\n`,
    ];
    const output = await outputWith(lines[2]!, nth);
    expect(lines.map((line) => times(output, line))).toEqual([nth, nth, nth]);
  });

  it("the same with the whole address in the request line", async () => {
    const [, bad] = KINDS[0]!;
    const a = await send(`http://127.0.0.1:${port}/c/${bad(SECRET)}.svg?q=${QUERY}`);
    expect([a.status, a.body]).toEqual([400, JSON.stringify(REFUSAL.en)]);
    expect(sent(answerOf(a))).toEqual(NOTHING_SENT);
  });

  it("without a credential the authorisation route answers 401, before it reads the path", async () => {
    const [, bad] = KINDS[0]!;
    const a = await send(`/v1/oauth/requests/${bad(NUMBER)}?q=${QUERY}`);
    expect([a.status, JSON.parse(a.body).error.code]).toEqual([401, "unauthorized"]);
    expect(sent(answerOf(a))).toEqual(NOTHING_SENT);
  });

  it("nothing of what was sent is in what the process wrote, from its start to its end; no error was left uncaught", async () => {
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
    expect(sent(out)).toEqual(NOTHING_SENT);
    expect([times(out, "unhandled"), times(out, "URIError"), times(out, " 500 ")]).toEqual([0, 0, 0]);
    // Every line about a request is the line of a 4xx with a route's own path, or the count of a minute.
    const about = out.split("\n").filter((line) => line.startsWith("request"));
    const known = /^(request failed \S+ GET (\/c\/\{secret\}\.svg|\/v1\/device-codes\/\{code\}|\/v1\/oauth\/requests\/\{request_id\}) 400 code=bad_request device=(-|dev_[\w-]+) client=(-|web)|requests refused \S+( (400|401) x \d+ \((GET (\/c\/\{secret\}\.svg|\/v1\/oauth\/requests\/\{request_id\}) x \d+(, )?)+\);?)+)$/;
    expect(about.filter((line) => !known.test(line))).toEqual([]);
    expect(about.length).toBeGreaterThanOrEqual(30);
  });
});
