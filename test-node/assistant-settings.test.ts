// Two server processes on one database file (as during an upgrade): the one that handles the save uses the new
// number at once, the other within 30 seconds of the application's clock. Each "process" here is its own connection
// to the file, and what a process remembers is kept per connection (src/services/settings.ts).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { advance, SECOND } from "../src/clock";
import { NodeD1Database } from "../src/node/d1";
import { applyMigrations, readMigrations } from "../src/node/migrate";
import { modelInForce, modelsInForce } from "../src/services/model";
import { setting } from "../src/services/settings";
import { ADMIN, call, LLM, makeEnv, modelStub } from "../test/helpers";

let dir: string;
let a: NodeD1Database;
let b: NodeD1Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ke-settings-"));
  const file = join(dir, "core.sqlite");
  a = new NodeD1Database(file);
  applyMigrations(a, readMigrations("migrations"));
  b = new NodeD1Database(file);
});
afterEach(() => {
  a.close();
  b.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("assistant settings across two processes", () => {
  it("the saving process sees the change at once, the other one after its 30 seconds and not before", async () => {
    const envA = makeEnv({ DB: a as unknown as D1Database, ANALYSIS_BATCH: "3" });
    const envB = makeEnv({ DB: b as unknown as D1Database, ANALYSIS_BATCH: "3" });
    expect(await setting(envA, "analysis_batch")).toBe(3);
    expect(await setting(envB, "analysis_batch")).toBe(3); // B read the row just now

    const put = await call(envA, "PUT", "/admin/assistants/settings", { token: ADMIN, body: { analysis_batch: 6 } });
    expect(put.status).toBe(200);
    expect(await setting(envA, "analysis_batch")).toBe(6);
    expect(await setting(envB, "analysis_batch")).toBe(3);

    advance(29 * SECOND + 999);
    expect(await setting(envB, "analysis_batch")).toBe(3);
    advance(1);
    expect(await setting(envB, "analysis_batch")).toBe(6);

    // And the other way round: B takes the setting away; A's 30 seconds, counted from its save, are just over.
    expect((await call(envB, "PUT", "/admin/assistants/settings", { token: ADMIN, body: { analysis_batch: null } })).status).toBe(200);
    expect(await setting(envB, "analysis_batch")).toBe(3);
    expect(await setting(envA, "analysis_batch")).toBe(3); // 30 s after A's own save: A reads the row again
  });

  it("a model saved by one process is asked for by the other after its 30 seconds and not before", async () => {
    const OUTBOUND = modelStub(() => ({ ok: true }));
    const envA = makeEnv({ ...LLM, OUTBOUND, DB: a as unknown as D1Database });
    const envB = makeEnv({ ...LLM, OUTBOUND, DB: b as unknown as D1Database });
    expect((await modelInForce(envB, "worker")).model).toBe("claude-sonnet-5-5"); // B read the row just now
    const put = await call(envA, "PUT", "/admin/assistants/settings", { token: ADMIN, body: { llm_model_worker: "new-model", llm_effort_worker: "high" } });
    expect(put.status).toBe(200);
    expect(await modelInForce(envA, "worker")).toEqual({ model: "new-model", effort: "high" });
    advance(29 * SECOND + 999);
    expect(await modelInForce(envB, "worker")).toEqual({ model: "claude-sonnet-5-5", effort: "medium" });
    advance(1);
    expect(await modelInForce(envB, "worker")).toEqual({ model: "new-model", effort: "high" });
    // What B reports to the operator is what B uses.
    const overview = await call(envB, "GET", "/admin/overview", { token: ADMIN });
    expect(overview.json.config.models.worker).toEqual({ model: "new-model", effort: "high" });
  });

  it("a model and its effort come out of one read: what a process remembers running out in between does not pair the old model with the new effort", async () => {
    const envA = makeEnv({ ...LLM, OUTBOUND: modelStub(() => ({ ok: true })), DB: a as unknown as D1Database });
    const envB = makeEnv({ ...LLM, DB: b as unknown as D1Database });
    expect(await modelInForce(envB, "worker")).toEqual({ model: "claude-sonnet-5-5", effort: "medium" }); // B read the row just now
    const put = await call(envA, "PUT", "/admin/assistants/settings", { token: ADMIN, body: { llm_model_worker: "new-model", llm_effort_worker: "high" } });
    expect(put.status).toBe(200);
    advance(29 * SECOND + 999);
    // The question is asked in B's last millisecond of remembering, and the clock passes the 30 seconds before it is answered.
    const asked = modelInForce(envB, "worker");
    const both = modelsInForce(envB);
    advance(1);
    expect(await asked).toEqual({ model: "claude-sonnet-5-5", effort: "medium" });
    expect(await both).toEqual({ triage: { model: "claude-haiku-5-5", effort: "low" }, worker: { model: "claude-sonnet-5-5", effort: "medium" } });
    expect(await modelInForce(envB, "worker")).toEqual({ model: "new-model", effort: "high" });
  });
});
