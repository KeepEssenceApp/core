// The deployment's example files (deploy/): complete against what the Node entry points read, V1's ordinary
// settings as wrangler.toml has them, no value for any secret, and in step with docker-compose.yml and the Dockerfile.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const server = readFileSync("src/node/server.ts", "utf8");
const example = readFileSync("deploy/app.env.example", "utf8");
const compose = readFileSync("deploy/docker-compose.yml", "utf8");
const dockerfile = readFileSync("deploy/Dockerfile", "utf8");
const steps = readFileSync("deploy/README.md", "utf8");

/** Every name the Node entry points read: the application's settings, and the process's own (the server, the commands). */
function namesRead(): string[] {
  const settings = /const SETTINGS = \[([\s\S]*?)\] as const/.exec(server)![1]!.match(/"[A-Z0-9_]+"/g)!.map((n) => n.slice(1, -1));
  const own = readdirSync("src/node", { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) => [...readFileSync(`src/node/${file}`, "utf8").matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((m) => m[1]!))
    .filter((n) => n !== "TZ");
  return [...new Set([...settings, ...own])];
}

/** `NAME=value` lines, commented out or not. */
function linesOf(text: string): { name: string; value: string; active: boolean }[] {
  return text
    .split("\n")
    .map((line) => /^(# )?([A-Z0-9_]+)=(.*)$/.exec(line))
    .filter((m) => m !== null)
    .map((m) => ({ name: m[2]!, value: m[3]!, active: m[1] === undefined }));
}

/** What the container is given without app.env: `environment:` of the app in docker-compose.yml, and ENV in the Dockerfile. */
function fixedForTheContainer(): string[] {
  const block = /\n    environment:\n((?:      .*\n)+)/.exec(compose)![1]!;
  const byCompose = [...block.matchAll(/^      ([A-Z0-9_]+):/gm)].map((m) => m[1]!);
  const byImage = [...dockerfile.matchAll(/^(?:ENV | {4})([A-Z0-9_]+)=/gm)].map((m) => m[1]!);
  return [...new Set([...byCompose, ...byImage])];
}

/** The [vars] of wrangler.toml: what V1 runs with, by name. */
function varsOfV1(): Record<string, string> {
  const block = /\n\[vars\]\n([\s\S]*?)\n\n/.exec(readFileSync("wrangler.toml", "utf8"))![1]!;
  return Object.fromEntries([...block.matchAll(/^([A-Z0-9_]+) = "([^"]*)"/gm)].map((m) => [m[1]!, m[2]!]));
}

describe("deploy/app.env.example", () => {
  it("names every setting the server and the commands read, and nothing they do not", () => {
    const listed = linesOf(example).map((l) => l.name);
    const fixed = fixedForTheContainer();
    const read = namesRead();
    expect(read.length).toBeGreaterThan(40);
    // Each name is either a line of the example, or fixed for the container; never both, never neither.
    expect(read.filter((n) => !listed.includes(n) && !fixed.includes(n))).toEqual([]);
    expect(listed.filter((n) => fixed.includes(n))).toEqual([]);
    expect([...listed, ...fixed].filter((n) => !read.includes(n))).toEqual([]);
    expect(listed.length).toBe(new Set(listed).size);
    // The example says which names are not to be set in it: exactly the fixed ones.
    const notHere = /# Not to be set here[^\n]*\n((?:# .*\n)+)/.exec(example)![0].match(/\b[A-Z][A-Z0-9_]{2,}\b/g)!;
    expect([...notHere].sort()).toEqual([...fixed].sort());
  });

  it("holds no value for a secret, and neither do the other two examples", () => {
    for (const file of ["deploy/app.env.example", "deploy/compose.env.example", "deploy/cloudflared.env.example"]) {
      for (const line of linesOf(readFileSync(file, "utf8"))) {
        if (/TOKEN|SECRET|KEY/.test(line.name)) expect(line, `${file}: ${line.name}`).toMatchObject({ value: "" });
      }
    }
  });

  it("sets every [vars] line of wrangler.toml, with the value V1 has: on Node nothing else supplies them", () => {
    const v1 = varsOfV1();
    expect(Object.keys(v1)).toHaveLength(20);
    const set = Object.fromEntries(linesOf(example).filter((l) => l.active && l.value !== "").map((l) => [l.name, l.value]));
    // ARCHIVE_RETENTION_DAYS is empty in wrangler.toml and empty here.
    const v1Set = Object.fromEntries(Object.entries(v1).filter(([, value]) => value !== ""));
    expect(set).toEqual(v1Set);
    const active = linesOf(example).filter((l) => l.active).map((l) => l.name);
    expect([...active].sort()).toEqual([...Object.keys(v1), "SIGNING_KEY", "ADMIN_SECRET"].sort());
    // Nothing that is commented out carries a value, and no line is one Docker Compose would misread: a setting is
    // NAME=value from the start of the line, without quotes, without a space at either end, without " #".
    expect(linesOf(example).filter((l) => !l.active && l.value !== "")).toEqual([]);
    for (const line of example.split("\n")) {
      if (line.startsWith("#") || line.trim() === "") continue;
      expect(line).toMatch(/^[A-Z0-9_]+=([^\s"'#]([^"'#]*[^\s"'#])?)?$/);
    }
  });

  it("there is no outbound switch in this version, and the examples do not offer one", () => {
    expect(namesRead()).not.toContain("OUTBOUND");
    expect(linesOf(example).map((l) => l.name)).not.toContain("OUTBOUND");
  });
});

describe("deploy/docker-compose.yml", () => {
  it("publishes the core on 127.0.0.1 only, and fixes the paths inside the container", () => {
    const ports = [...compose.matchAll(/^\s+- "([^"]*:\d+)"$/gm)].map((m) => m[1]!);
    expect(ports).toEqual(["127.0.0.1:${KE_PORT:-8801}:8801"]);
    for (const fixed of ["DATA_DIR: /data", "DB_PATH: /data/core.sqlite", "FILES_DIR: /data/files", "WEB_DIR: /web", "BACKUP_DIR: /backups", 'PORT: "8801"']) {
      expect(compose).toContain(fixed);
    }
  });

  it("the tunnel does not start unless its profile is asked for", () => {
    const tunnel = compose.slice(compose.indexOf("\n  cloudflared:"));
    expect(tunnel).toMatch(/profiles:\n\s+- tunnel/);
  });

  it("runs the container as the uid and gid of the example, 10001:10001, which is not root", () => {
    const set = Object.fromEntries(linesOf(readFileSync("deploy/compose.env.example", "utf8")).map((l) => [l.name, l.value]));
    expect([set.KE_UID, set.KE_GID]).toEqual(["10001", "10001"]);
    expect(compose).toContain('user: "${KE_UID:?set KE_UID in deploy/.env}:${KE_GID:?set KE_GID in deploy/.env}"');
  });

  it("every name compose itself asks for is in deploy/compose.env.example, and nothing else is", () => {
    const asked = [...new Set([...compose.matchAll(/\$\{([A-Z0-9_]+)/g)].map((m) => m[1]!))].sort();
    const listed = linesOf(readFileSync("deploy/compose.env.example", "utf8")).map((l) => l.name).sort();
    expect(listed).toEqual(asked);
  });
});

describe("deploy/Dockerfile", () => {
  it("pins one exact Node version, the one the steps build the web app with", () => {
    const image = /^ARG NODE_IMAGE=(\S+)$/m.exec(dockerfile)![1]!;
    expect(image).toMatch(/^node:26\.\d+\.\d+-bookworm-slim$/);
    const named = [...new Set(steps.match(/node:[0-9][0-9A-Za-z.-]*/g))];
    expect(named).toEqual([image]);
  });
});
