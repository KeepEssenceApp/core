import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, beforeEach } from "vitest";
import { setNow } from "../src/clock";
import { setJobWaker } from "../src/services/job-runner";
import { T0 } from "./helpers";

beforeEach(async () => {
  await reset();
  await applyD1Migrations((env as any).DB, (env as any).TEST_MIGRATIONS);
  setNow(T0);
  // State of the process, not of the database: the worker a test registered is not the next test's.
  setJobWaker(null);
});

afterEach(() => {
  setNow(null);
});
