// A question of a conversation about an item (project#8) that is being answered while the application is replaced:
// two real server processes on one database, as an upgrade has them for a few seconds (deploy/upgrade.sh), and a
// model that takes its time. Whatever happens to the process that was answering, the question ends answered or
// "no answer, ask again": no turn stays waiting. The model is a stand-in in this process; every text is made up.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NodeD1Database } from "../src/node/d1";

const ADMIN = "thread-upgrade-admin-secret";
const json = { "content-type": "application/json" };
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

let dist: string;
let top: string;
let children: ChildProcess[] = [];
/** The stand-in model: answers after `delay` ms, and counts what it was asked. */
let model: Server;
let modelUrl: string;
let delay = 0;
let asked = 0;
let answered = 0;

beforeAll(async () => {
  dist = mkdtempSync(join(import.meta.dirname, "..", "node_modules", ".ke-test-thread-"));
  await build({
    entryPoints: { server: join(import.meta.dirname, "..", "src", "node", "server.ts") },
    outdir: dist, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
  });
  model = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      asked++;
      const n = asked;
      setTimeout(() => {
        answered++;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ id: "msg", type: "message", role: "assistant", model: "stand-in", stop_reason: "end_turn", content: [{ type: "text", text: `Answer ${n}.` }], usage: { input_tokens: 10, output_tokens: 5 } }));
      }, delay);
    });
  });
  await new Promise<void>((done) => model.listen(0, "127.0.0.1", done));
  modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
});
afterAll(async () => {
  model.closeAllConnections();
  await new Promise((done) => model.close(done));
  rmSync(dist, { recursive: true, force: true });
});
beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "ke-thread-"));
  delay = 0;
  asked = 0;
  answered = 0;
});
afterEach(() => {
  for (const child of children) child.kill("SIGKILL");
  children = [];
  rmSync(top, { recursive: true, force: true });
});

/** One server process on the shared data directory. CRON=0: nothing but the requests of the test touches the database. */
async function start(settings: Record<string, string> = {}) {
  const started = spawn(process.execPath, [join(dist, "server.mjs")], {
    env: {
      PATH: process.env.PATH ?? "", DATA_DIR: join(top, "data"), PORT: "0", CRON: "0",
      MIGRATIONS_DIR: join(import.meta.dirname, "..", "migrations"), ALLOW_HTTP: "1", APP_ORIGIN: "http://127.0.0.1",
      ADMIN_SECRET: ADMIN, SIGNING_KEY: "thread-test-signing-key-0123456789abcdef0123456789abcdef",
      LLM_API_KEY: "stand-in-key", LLM_BASE_URL: modelUrl, ASK_PER_USER_PER_DAY: "50", ...settings,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(started);
  let out = "";
  const exited = new Promise<{ status: number | null; signal: string | null }>((done) => started.on("close", (status, signal) => done({ status, signal })));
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
  return { server: started, base: `http://127.0.0.1:${port}`, exited, out: () => out };
}

async function post(base: string, path: string, headers: Record<string, string>, body: unknown) {
  const r = await fetch(base + path, { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, json: text ? (JSON.parse(text) as any) : null };
}

/** A signed-in user with one saved text, through the first process. */
async function annWithItem(base: string) {
  const admin = { authorization: `Bearer ${ADMIN}` };
  await post(base, "/admin/invites", admin, { email: "ann@example.com" });
  const { code } = (await post(base, "/admin/login-codes", admin, { email: "ann@example.com" })).json;
  const { credential } = (await post(base, "/v1/auth/sessions", {}, { email: "ann@example.com", code, device_name: "test", client: "web", timezone: "UTC" })).json;
  const auth = { authorization: `Bearer ${credential}` };
  const saved = await post(base, "/v1/items", { ...auth, "idempotency-key": "thread-upgrade-item-0001" }, { kind: "text", text: "Green tea likes cooler water. Steep it for two minutes.", title: "Brewing green tea" });
  expect(saved.status).toBe(201);
  return { auth, id: saved.json.item_id as string };
}

const thread = async (base: string, auth: Record<string, string>, id: string) => (await (await fetch(`${base}/v1/items/${id}/thread`, { headers: auth })).json()) as any;
const rows = () => {
  const db = new NodeD1Database(join(top, "data", "core.sqlite"));
  try {
    return db.execute<{ id: string; status: string; attempt: number }>("SELECT id, status, attempt FROM item_thread_turns ORDER BY seq", []).results;
  } finally {
    db.close();
  }
};
const T1 = "turn-upgrade-0000-0001";
const T2 = "turn-upgrade-0000-0002";
/** Waits until the model has been asked `n` times: the question is recorded and its answer is being awaited. */
async function untilAsked(n: number) {
  for (let i = 0; i < 200 && asked < n; i++) await sleep(25);
  expect(asked).toBe(n);
}

describe("a question being answered while the application is replaced (two processes, one database)", () => {
  it("the old one is told to stop while the model is still answering: its request is answered, and the new one reads the answer and goes on from it", async () => {
    const old = await start();
    const { auth, id } = await annWithItem(old.base);
    delay = 1500;
    const waiting = post(old.base, `/v1/items/${id}/thread`, auth, { turn_id: T1, after: null, question: "Why two minutes?" });
    await untilAsked(1);
    expect(rows()).toEqual([{ id: T1, status: "pending", attempt: 1 }]);
    // The new one starts on the same database and serves; the old one is told to stop.
    const next = await start();
    expect((await thread(next.base, auth, id)).turns.map((t: any) => t.status)).toEqual(["pending"]);
    old.server.kill("SIGTERM");
    const r = await waiting;
    expect(r.status).toBe(200);
    expect(r.json.turns).toEqual([expect.objectContaining({ id: T1, status: "answered", attempt: 1, answer: expect.objectContaining({ answer: "Answer 1." }) })]);
    expect(await old.exited).toEqual({ status: 0, signal: null });
    // The new one has the same conversation, and the next question carries the first turn.
    delay = 0;
    expect((await thread(next.base, auth, id)).turns.map((t: any) => [t.id, t.status])).toEqual([[T1, "answered"]]);
    const second = await post(next.base, `/v1/items/${id}/thread`, auth, { turn_id: T2, after: T1, question: "And tea bags?" });
    expect(second.json.turns.map((t: any) => t.status)).toEqual(["answered", "answered"]);
    expect(asked).toBe(2);
  }, 30_000);

  it("the old one cuts the request off (the model is slower than STOP_REQUESTS_MS): the answer is still stored before it exits, and the new one reads it", async () => {
    const old = await start({ STOP_REQUESTS_MS: "300" });
    const { auth, id } = await annWithItem(old.base);
    delay = 2500;
    const waiting = post(old.base, `/v1/items/${id}/thread`, auth, { turn_id: T1, after: null, question: "Why two minutes?" }).then(
      (r) => ({ cut: false, status: r.status }),
      () => ({ cut: true, status: 0 }),
    );
    await untilAsked(1);
    const next = await start();
    old.server.kill("SIGTERM");
    // The page gets no reply: its connection is closed.
    expect(await waiting).toEqual({ cut: true, status: 0 });
    // The process waits for the answer it had begun, stores it, and exits by itself.
    expect(await old.exited).toEqual({ status: 0, signal: null });
    expect(answered).toBe(1);
    expect(rows()).toEqual([{ id: T1, status: "answered", attempt: 1 }]);
    // The page asks the new one what became of it: the same turn id again records nothing and asks nobody.
    const again = await post(next.base, `/v1/items/${id}/thread`, auth, { turn_id: T1, after: null, question: "Why two minutes?" });
    expect(again.status).toBe(200);
    expect(again.json.turns).toEqual([expect.objectContaining({ id: T1, status: "answered", answer: expect.objectContaining({ answer: "Answer 1." }) })]);
    expect(asked).toBe(1);
  }, 30_000);

  it("the old one is killed while the model is still answering: the turn waits until its deadline and no longer, then it is 'no answer' and can be asked again on the new one", async () => {
    // One second for the model, and the 15 seconds every turn has on top: the deadline is 16 seconds after the question.
    const settings = { ASK_TIMEOUT_MS: "1000" };
    const old = await start(settings);
    const { auth, id } = await annWithItem(old.base);
    delay = 60_000;
    const at = Date.now();
    const waiting = post(old.base, `/v1/items/${id}/thread`, auth, { turn_id: T1, after: null, question: "Why two minutes?" }).catch(() => null);
    await untilAsked(1);
    const next = await start(settings);
    old.server.kill("SIGKILL");
    await waiting;
    expect((await old.exited).signal).toBe("SIGKILL");
    // Nobody is answering it now. Until the deadline it is still shown as waiting, and it is the one question at a time.
    delay = 0;
    expect((await thread(next.base, auth, id)).turns.map((t: any) => [t.id, t.status])).toEqual([[T1, "pending"]]);
    const resent = await post(next.base, `/v1/items/${id}/thread`, auth, { turn_id: T1, after: null, question: "Why two minutes?" });
    expect([resent.status, resent.json.turns.map((t: any) => t.status)]).toEqual([200, ["pending"]]);
    expect((await post(next.base, `/v1/items/${id}/thread`, auth, { turn_id: T2, after: T1, question: "Another?" })).status).toBe(409);
    expect(asked).toBe(1);
    // At the deadline it is "no answer", in the row as well as in what is read.
    await sleep(Math.max(0, at + 16_500 - Date.now()));
    const late = await thread(next.base, auth, id);
    expect(late.turns).toEqual([{ id: T1, question: "Why two minutes?", attempt: 1, status: "failed", answer: null, failure: "No answer came this time. You can ask again.", note_id: null }]);
    expect(rows()).toEqual([{ id: T1, status: "failed", attempt: 1 }]);
    // Asked again on the new one: answered.
    const retried = await post(next.base, `/v1/items/${id}/thread/${T1}`, auth, { action: "retry", attempt: 1 });
    expect(retried.json.turns).toEqual([expect.objectContaining({ id: T1, status: "answered", attempt: 2 })]);
    expect(rows()).toEqual([{ id: T1, status: "answered", attempt: 2 }]);
  }, 60_000);
});
