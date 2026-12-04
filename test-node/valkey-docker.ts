// A throwaway Valkey in Docker for the tests: nothing on disk, published on 127.0.0.1 only, on a port the system
// hands out (never 6379, which may belong to something else on the machine), removed when the tests are done.
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { valkeyAnswers } from "../src/node/valkey";

export const VALKEY_IMAGE = "valkey/valkey:9.2.1";

function docker(args: string[], timeout = 120_000): { ok: boolean; out: string } {
  const ran = spawnSync("docker", args, { encoding: "utf8", timeout });
  return { ok: ran.status === 0, out: `${ran.stdout ?? ""}${ran.stderr ?? ""}`.trim() };
}

export function hasDocker(): boolean {
  return docker(["version", "--format", "{{.Server.Version}}"], 10_000).ok;
}

/** A port of 127.0.0.1 that was free a moment ago. */
export function freePort(): Promise<number> {
  return new Promise((found, failed) => {
    const probe = createServer();
    probe.once("error", failed);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => found(port));
    });
  });
}

export interface ValkeyContainer {
  name: string;
  url: string;
  port: number;
  stop(): void;
  start(): Promise<void>;
  restart(): Promise<void>;
  pause(): void;
  unpause(): void;
  remove(): void;
}

let serial = 0;

/** Starts one and waits until it answers. Throws with Docker's own words when it cannot. */
export async function startValkeyContainer(): Promise<ValkeyContainer> {
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freePort();
    if (port === 6379) continue;
    const name = `ke-test-valkey-${process.pid}-${Date.now().toString(36)}-${serial++}`;
    const url = `redis://127.0.0.1:${port}`;
    const ran = docker([
      "run", "-d", "--name", name, "--label", "ke-test-valkey=1", "-p", `127.0.0.1:${port}:6379`,
      VALKEY_IMAGE, "valkey-server", "--save", "", "--appendonly", "no",
    ]);
    const remove = () => void docker(["rm", "-f", "-v", name], 30_000);
    if (!ran.ok) {
      last = ran.out;
      remove();
      continue; // the port may have been taken in between
    }
    const answers = async () => {
      if (!(await valkeyAnswers(url, 30_000))) throw new Error(`the Valkey container ${name} does not answer`);
    };
    try {
      await answers();
    } catch (error) {
      remove();
      throw error;
    }
    return {
      name, url, port, remove,
      stop: () => void docker(["stop", "-t", "1", name]),
      start: async () => { docker(["start", name]); await answers(); },
      restart: async () => { docker(["restart", "-t", "1", name]); await answers(); },
      pause: () => void docker(["pause", name]),
      unpause: () => void docker(["unpause", name]),
    };
  }
  throw new Error(`could not start ${VALKEY_IMAGE}: ${last}`);
}
