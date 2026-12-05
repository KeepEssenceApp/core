// Runs before every test of `npm run test:node`, beside test/setup.ts (which also runs on the Workers runtime and
// so cannot import anything of src/node/). State that a process keeps and that only exists on Node is put back here.
import { beforeEach } from "vitest";
import { resetValkeyGate } from "../src/node/valkey";

beforeEach(() => {
  resetValkeyGate();
});
