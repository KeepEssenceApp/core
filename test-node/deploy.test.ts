// The deployment's example files (deploy/): complete against what the Node entry points read, V1's ordinary
// settings as wrangler.toml has them, no value for any secret, and in step with docker-compose.yml and the Dockerfile.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";

const server = readFileSync("src/node/server.ts", "utf8");
const example = readFileSync("deploy/app.env.example", "utf8");
const compose = readFileSync("deploy/docker-compose.yml", "utf8");
const dockerfile = readFileSync("deploy/Dockerfile", "utf8");
const steps = readFileSync("deploy/README.md", "utf8");
const caddyfile = readFileSync("deploy/proxy/Caddyfile", "utf8");
const upgrade = readFileSync("deploy/upgrade.sh", "utf8");
/** One service of docker-compose.yml, or the block both colours and the one-off commands share (`x-core`). */
function service(name: string): string {
  if (name === "x-core") return /\nx-core: &core\n([\s\S]*?\n)\nservices:\n/.exec(compose)![1]!;
  const from = compose.indexOf(`\n  ${name}:\n`) + name.length + 5;
  const next = /\n {2}[a-z#]/.exec(compose.slice(from));
  return compose.slice(from, next ? from + next.index + 1 : undefined);
}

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
  const block = /\n  environment:\n((?:    .*\n)+)/.exec(service("x-core"))![1]!;
  const byCompose = [...block.matchAll(/^    ([A-Z0-9_]+):/gm)].map((m) => m[1]!);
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
  it("publishes one port, the proxy's, on 127.0.0.1 only, and fixes the paths inside the container", () => {
    const ports = [...compose.matchAll(/^\s+- "([^"]*:\d+)"$/gm)].map((m) => m[1]!);
    expect(ports).toEqual(["127.0.0.1:${KE_PORT:-8801}:8801"]);
    expect(service("app")).toContain('- "127.0.0.1:${KE_PORT:-8801}:8801"');
    expect(compose.match(/^ *ports:$/gm)).toHaveLength(1);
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
    // COMPOSE_PROFILES and COMPOSE_PROJECT_NAME are compose's own: no `${…}` of the file asks for them. They are
    // there, commented out: the first with who writes it, the second for a second instance on the same machine only.
    const asked = [...new Set([...compose.matchAll(/\$\{([A-Z0-9_]+)/g)].map((m) => m[1]!)), "COMPOSE_PROFILES", "COMPOSE_PROJECT_NAME"].sort();
    const lines = linesOf(readFileSync("deploy/compose.env.example", "utf8"));
    expect(lines.map((l) => l.name).sort()).toEqual(asked);
    expect(lines.find((l) => l.name === "COMPOSE_PROFILES")).toEqual({ name: "COMPOSE_PROFILES", value: "", active: false });
    expect(lines.find((l) => l.name === "COMPOSE_PROJECT_NAME")).toEqual({ name: "COMPOSE_PROJECT_NAME", value: "", active: false });
    // The live deployment's name is the compose file's: the steps for a second instance rest on that.
    expect(compose).toMatch(/^name: keepessence$/m);
    expect(readFileSync("deploy/README.md", "utf8")).toContain("COMPOSE_PROJECT_NAME=keepessence-drill");
  });

  it("the service the tunnel points at, app, is the proxy: one pinned image, the uid of the others, nothing writable", () => {
    const proxy = service("app");
    expect(proxy).toMatch(/\n?    image: caddy:\d+\.\d+\.\d+-alpine\n/);
    expect(proxy).toContain('user: "${KE_UID:?set KE_UID in deploy/.env}:${KE_GID:?set KE_GID in deploy/.env}"');
    expect(proxy).toContain("read_only: true");
    expect(proxy).toMatch(/cap_drop:\n\s+- ALL/);
    expect(proxy).not.toContain("profiles:");
    // The tunnel waits for it, and its public hostname is still http://app:8801.
    expect(service("cloudflared")).toMatch(/depends_on:\n\s+app:\n\s+condition: service_healthy/);
    expect(caddyfile).toMatch(/^:8801 \{$/m);
  });

  it("the application is two services, one per colour, alike in everything; neither starts unless its profile is asked for", () => {
    for (const colour of ["blue", "green"]) {
      expect(service(`core-${colour}`)).toBe(`    <<: *core\n    profiles:\n      - ${colour}\n\n`);
    }
    const tools = service("core");
    expect(tools).toMatch(/^ {4}<<: \*core\n/);
    expect(tools).toMatch(/profiles:\n\s+- tools/);
    expect(tools).toContain('restart: "no"');
    // A one-off command does not build over the image that serves: no policy of its own (`build` would, at every run).
    expect(tools).not.toMatch(/^\s+pull_policy:/m);
    // What they share: the image by its tag, never fetched, and no port of the host.
    const shared = service("x-core");
    expect(shared).toContain("image: keepessence-core:${KE_TAG:?set KE_TAG in deploy/.env}");
    expect(shared).toContain("pull_policy: never");
    expect(shared).not.toContain("ports:");
    expect(shared).toContain("stop_grace_period: 40s");
  });
});

describe("deploy/proxy/Caddyfile", () => {
  it("sends everything to the colour named in the file the upgrade writes", () => {
    expect(caddyfile).toContain("import /etc/caddy/upstream");
    expect(upgrade).toContain("printf 'to core-%s:8801\\n'");
    expect(service("app")).toMatch(/source: \.\/proxy\n\s+target: \/etc\/caddy\n\s+read_only: true/);
    expect(readFileSync(".gitignore", "utf8")).toContain("deploy/proxy/upstream\n");
  });

  it("holds a request while the application cannot be connected to, and sends none a second time", () => {
    expect(caddyfile).toMatch(/\n\t\tlb_try_duration 90s\n/);
    expect(caddyfile).toMatch(/\n\t\tlb_try_interval 250ms\n/);
    // No request matches: a retry is left for the one case Caddy always allows, a connection that was not made.
    expect(caddyfile).toMatch(/\n\t\tlb_retry_match \{\n\t\t\tmethod NEVER\n\t\t\}\n/);
  });

  it("passes the tunnel's x-forwarded-proto on, and has no TLS, no cache and no compression of its own", () => {
    expect(caddyfile).toContain("trusted_proxies static private_ranges");
    expect(caddyfile).toContain("auto_https off");
    const directives = caddyfile.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
    expect(directives).not.toMatch(/\b(encode|cache|rewrite|redir|tls)\b/);
  });
});

describe("deploy/upgrade.sh", () => {
  it("can be run, and changes deploy/.env only after the new one serves", () => {
    expect(statSync("deploy/upgrade.sh").mode & 0o111).toBe(0o111);
    const main = upgrade.slice(upgrade.indexOf("\nold=$(live)"));
    expect(main.indexOf("through_the_proxy ||")).toBeGreaterThan(0);
    expect(main.indexOf("env_set KE_TAG")).toBeGreaterThan(main.indexOf("through_the_proxy ||"));
    // The tag is written in that one place. (The colour is also written when a stop-first upgrade fell back to the
    // image before, which then runs in the other colour.)
    expect(upgrade.match(/env_set KE_TAG /g)).toHaveLength(1);
  });

  it("moves the proxy before it stops the application that serves, in both ways of upgrading", () => {
    const stopFirst = /elif \[ "\$stop_first" = 1 \]; then\n([\s\S]*?)\nelse\n/.exec(upgrade)![1]!;
    expect(stopFirst.indexOf('point "$new"')).toBeLessThan(stopFirst.indexOf('compose stop "core-$old"'));
    expect(stopFirst.indexOf('compose stop "core-$old"')).toBeLessThan(stopFirst.indexOf("start_new"));
    const overlap = upgrade.slice(upgrade.indexOf('Starting core-$new on $tag beside it'), upgrade.indexOf("\nthrough_the_proxy ||"));
    expect(overlap.indexOf("start_new")).toBeLessThan(overlap.indexOf('point "$new"'));
    expect(overlap.indexOf('point "$new"')).toBeLessThan(overlap.indexOf('compose stop "core-$old"'));
  });

  it("stop first: the wait for the new one ends before the proxy gives up on what it holds, and a container that keeps restarting ends it at once", () => {
    const held = Number(/\n\t\tlb_try_duration (\d+)s\n/.exec(caddyfile)![1]);
    expect(Number(/^hold_seconds=(\d+)$/m.exec(upgrade)![1])).toBe(held);
    const wait = Number(/^stop_first_seconds=(\d+)$/m.exec(upgrade)![1]);
    // What is left is for the image before to start in its place: it has to be answering before `held` is over.
    expect(held - wait).toBeGreaterThanOrEqual(30);
    const stopFirst = /elif \[ "\$stop_first" = 1 \]; then\n([\s\S]*?)\nelse\n/.exec(upgrade)![1]!;
    expect(stopFirst).toContain('until=$((held_since + stop_first_seconds))');
    // The clock starts where the proxy begins to hold: at the move, before the old one is stopped.
    expect(stopFirst.indexOf('point "$new"\n    held_since=$SECONDS')).toBeGreaterThan(0);
    expect(stopFirst.indexOf("held_since=$SECONDS")).toBeLessThan(stopFirst.indexOf('compose stop "core-$old"'));
    const waiting = /\nwait_until_it_answers\(\) \{\n([\s\S]*?)\n\}\n/.exec(upgrade)![1]!;
    expect(waiting).toContain('[ "$(restarts "core-$1")" -ge 2 ]');
    expect(waiting.indexOf("restarts")).toBeLessThan(waiting.indexOf('"$SECONDS" -ge "$2"'));
  });

  it("the application is given less time to finish its requests than its container is given to stop", () => {
    const grace = Number(/\n  stop_grace_period: (\d+)s\n/.exec(service("x-core"))![1]);
    const requests = Number(/: (\d+)_000;\n/.exec(server.slice(server.indexOf("const asked = Number(process.env.STOP_REQUESTS_MS")))![1]);
    expect(requests).toBe(10);
    expect(grace).toBeGreaterThanOrEqual(requests + 30);
    // The application of the layout before the proxy has no such limit of its own: the upgrade sets one for it.
    expect(upgrade).toContain('compose stop -t "$legacy_stop_seconds" app');
    expect(upgrade).toMatch(/^legacy_stop_seconds=\$\{KE_UPGRADE_LEGACY_STOP:-10\}$/m);
  });

  it("the steps name no service that is not in docker-compose.yml, and never the flag that replaces COMPOSE_PROFILES", () => {
    const named = new Set([...steps.matchAll(/\$C (?:[a-z-]+ )(?:--?[a-zA-Z-]+(?: \d+[a-z]*)? )*([a-z][a-z-]*)\b/g)].map((m) => m[1]!));
    const services = ["app", "core", "core-blue", "core-green", "cloudflared"];
    expect([...named].filter((n) => !services.includes(n) && !["up", "ps", "stop", "start", "down", "logs", "config"].includes(n))).toEqual([]);
    expect(steps).not.toMatch(/\$C --profile/);
    // One-off commands run in `core`, not in the proxy. (The one section about the layout before the proxy names
    // the command as it was there.)
    const now = steps.replace(/\n## 从单容器的布局迁过来[\s\S]*?\n## /, "\n## ");
    expect(now.length).toBeLessThan(steps.length);
    expect(now).not.toMatch(/run --rm[^\n]* app( |$)/m);
    expect(steps).not.toContain("build app");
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
