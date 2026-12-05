// Once per `npm run test:node`, before any test: find the Valkey the tests of test-node/ use.
//   KE_VALKEY_URL set       that one. If nothing answers there the run fails: an address that was given and does
//                           not work is a mistake, not a reason to skip.
//   not set, Docker here    a throwaway container (valkey-docker.ts), removed at the end. Before it is started, the
//                           containers an earlier, killed run left behind are removed.
//   neither                 the tests that need Valkey are skipped, and the end of the run says how many.
//   KE_VALKEY_REQUIRED=1    (CI) no test that needs Valkey may be skipped: without a Valkey the run fails here,
//                           before any test, and the exit status is not 0.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { valkeyAnswers } from "../src/node/valkey";
import { hasDocker, removeLeftoverValkeyContainers, startValkeyContainer, type ValkeyContainer } from "./valkey-docker";

export interface ProvidedValkey {
  /** Empty when there is no Valkey for this run. */
  url: string;
  docker: boolean;
  required: boolean;
  /** The tests that are skipped for want of Valkey write one line each here (the reason). */
  skipLog: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    valkey: ProvidedValkey;
  }
}

export default async function setup(project: TestProject) {
  const required = process.env.KE_VALKEY_REQUIRED === "1";
  const given = process.env.KE_VALKEY_URL ?? "";
  const docker = hasDocker();
  if (docker) {
    const removed = removeLeftoverValkeyContainers();
    if (removed.length > 0) console.log(`Valkey: removed ${removed.length} container${removed.length === 1 ? "" : "s"} an earlier test run left behind: ${removed.join(", ")}`);
  }
  let container: ValkeyContainer | undefined;
  let url = "";
  let why = "";

  if (given) {
    if (!(await valkeyAnswers(given, 10_000))) throw new Error("KE_VALKEY_URL is set, but no Valkey answers there");
    url = given;
  } else if (docker) {
    try {
      container = await startValkeyContainer();
      url = container.url;
    } catch (error) {
      why = `Docker could not start one (${(error as Error).message})`;
    }
  } else {
    why = "no KE_VALKEY_URL and no Docker";
  }
  if (!url && required) throw new Error(`KE_VALKEY_REQUIRED=1, but there is no Valkey to test against: ${why}`);

  const dir = mkdtempSync(join(tmpdir(), "ke-valkey-run-"));
  const skipLog = join(dir, "skipped");
  project.provide("valkey", { url, docker, required, skipLog });

  const removeContainer = () => { container?.remove(); container = undefined; };
  process.once("exit", removeContainer);
  return () => {
    removeContainer();
    process.off("exit", removeContainer);
    let lines: string[] = [];
    try {
      lines = readFileSync(skipLog, "utf8").split("\n").filter(Boolean);
    } catch { /* nothing was skipped */ }
    rmSync(dir, { recursive: true, force: true });
    if (lines.length === 0) return;
    const reasons = new Map<string, number>();
    for (const line of lines) reasons.set(line, (reasons.get(line) ?? 0) + 1);
    console.log(`\nValkey: ${lines.length} test${lines.length === 1 ? "" : "s"} that need${lines.length === 1 ? "s" : ""} it skipped${why ? ` (${why})` : ""}:`);
    for (const [reason, count] of reasons) console.log(`  ${count} × ${reason}`);
  };
}
