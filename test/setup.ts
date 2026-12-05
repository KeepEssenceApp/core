import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, beforeEach } from "vitest";
import { setNow } from "../src/clock";
import { setJobWaker } from "../src/services/job-runner";
import { resetRequestLog } from "../src/services/request-log";
import { resetSettingsCache } from "../src/services/settings";
import { T0 } from "./helpers";

beforeEach(async () => {
  await reset();
  await applyD1Migrations((env as any).DB, (env as any).TEST_MIGRATIONS);
  setNow(T0);
  // What a process remembers between requests is forgotten between tests.
  resetSettingsCache();
  // The worker a test registered is not the next test's.
  setJobWaker(null);
  resetRequestLog();
});

afterEach(() => {
  setNow(null);
});
