// A throwaway Valkey in Docker for the tests: nothing on disk, published on 127.0.0.1 only, on a port the system
// hands out (never 6379, which may belong to something else on the machine), removed when the tests are done.
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { hostname } from "node:os";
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

const NAME = "ke-test-valkey-";
const MARK = "ke-test-valkey=1";
const OWNER = "ke-test-valkey-owner";
/** A container older than this belongs to no run that is still going. */
const STALE_MS = 60 * 60_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Removes the containers an earlier run left behind (a test process that is killed cannot remove its own). Only
 * containers these tests started are touched: the name and the label both have to match. One is left over when the
 * process that started it, on this machine, is gone, or when it is older than any run; a container of a run that is
 * going on beside this one is neither. Returns the names it removed.
 */
export function removeLeftoverValkeyContainers(now = Date.now()): string[] {
  const listed = docker(["ps", "-aq", "--filter", `name=^/?${NAME}`, "--filter", `label=${MARK}`], 30_000);
  const ids = listed.ok ? listed.out.split(/\s+/).filter(Boolean) : [];
  if (ids.length === 0) return [];
  const format = `{{.Name}}\t{{.Created}}\t{{index .Config.Labels "${OWNER}"}}`;
  const seen = docker(["inspect", "--format", format, ...ids], 30_000);
  const removed: string[] = [];
  for (const line of seen.ok ? seen.out.split("\n") : []) {
    const [rawName = "", created = "", owner = ""] = line.split("\t");
    const name = rawName.replace(/^\//, "");
    if (!name.startsWith(NAME)) continue;
    const at = owner.lastIndexOf(":");
    const pid = Number(owner.slice(at + 1));
    const ownerGone = at > 0 && owner.slice(0, at) === hostname() && Number.isInteger(pid) && pid > 0 && !alive(pid);
    const old = now - Date.parse(created) > STALE_MS;
    if (!ownerGone && !old) continue;
    if (docker(["rm", "-f", "-v", name], 30_000).ok) removed.push(name);
  }
  return removed;
}

let serial = 0;

/** Starts one and waits until it answers. Throws with Docker's own words when it cannot. */
export async function startValkeyContainer(): Promise<ValkeyContainer> {
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freePort();
    if (port === 6379) continue;
    const name = `${NAME}${process.pid}-${Date.now().toString(36)}-${serial++}`;
    const url = `redis://127.0.0.1:${port}`;
    const ran = docker([
      "run", "-d", "--name", name, "--label", MARK, "--label", `${OWNER}=${hostname()}:${process.pid}`, "-p", `127.0.0.1:${port}:6379`,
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
