// The deployment's example files (deploy/): complete against what the Node entry points read, V1's ordinary
// settings as wrangler.toml has them, no value for any secret, and in step with docker-compose.yml and the Dockerfile.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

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

// upgrade.sh run for real, in a copy of deploy/ in a temporary directory, against a stand-in for `docker` that
// keeps, in files, which services have a container, in which state and on which image, writes down how it was
// called, and refuses what a test tells it to refuse. What the real docker does is walked on a machine with
// docker (the pull request says how).
const stages: string[] = [];
afterAll(() => stages.forEach((d) => rmSync(d, { recursive: true, force: true })));

const STAND_IN = `#!/bin/sh
S=$STAGE/state
printf 'KE_TAG=%s %s\\n' "\${KE_TAG:-}" "$*" >> "$STAGE/docker-calls"
refuse() { echo "Error response from daemon: $1" >&2; exit 1; }
among() { case " $1 " in *" $2 "* | *" all "*) return 0 ;; esac; return 1; }
for svc; do :; done
put() { echo "$2" > "$S/$1.state"; [ -z "\${3:-}" ] || echo "$3" > "$S/$1.image"; }
case "$*" in
  "image inspect keepessence-core:"*) among "\${NO_IMAGE:-}" "\${3#keepessence-core:}" && exit 1 ;;
  "inspect --format {{.Config.Image}} "*) cat "$S/\${4#id-}.image" ;;
  "inspect --format {{.RestartCount}} "*) echo 0 ;;
  "compose "*" ps -a --format {{.State}} "*) [ -f "$S/$svc.state" ] && cat "$S/$svc.state" ;;
  "compose "*" ps -a -q "*) [ -f "$S/$svc.state" ] && echo "id-$svc" ;;
  "compose "*" up --no-start "*)
    [ -z "\${REFUSE_MAKE:-}" ] || refuse 'invalid mount config for type "bind": bind source path does not exist: /srv/not-there'
    put "$svc" created "keepessence-core:$KE_TAG" ;;
  "compose "*"/layout-before.yml "*" up -d "*)
    [ -z "\${REFUSE_BEFORE:-}" ] || refuse "the layout before is refused"
    put app running "keepessence-core:$KE_TAG" ;;
  "compose "*" up -d --no-deps app")
    [ -z "\${REFUSE_PROXY:-}" ] || refuse "driver failed programming external connectivity: port is already allocated"
    put app running caddy:2.11.9-alpine ;;
  "compose "*" up -d "*)
    among "\${REFUSE_START:-}" "$KE_TAG" && refuse "failed to set up container networking"
    put "$svc" running "keepessence-core:$KE_TAG" ;;
  "compose "*" stop "*) [ -f "$S/$svc.state" ] && put "$svc" exited ;;
  "compose "*" start "*)
    [ -z "\${REFUSE_AGAIN:-}" ] || refuse "cannot start it again"
    put "$svc" running ;;
  "compose "*" exec -T app caddy reload "*) exit "\${RELOAD_STATUS:-0}" ;;
  "compose "*" exec -T "*" node -e "*)
    while [ "$1" != -T ]; do shift; done
    [ "$(cat "$S/$2.state" 2> /dev/null)" = running ] || exit 1
    image=$(cat "$S/$2.image")
    among "\${SILENT:-}" "\${image#keepessence-core:}" && exit 1 ;;
  "compose "*" run --rm --no-deps -T app caddy validate "*) [ -z "\${REFUSE_PROXY_CHECK:-}" ] || refuse "pull access denied for caddy" ;;
esac
exit 0
`;

interface UpgradeStage {
  envFile: string;
  upstream: () => string | null;
  /** Every call of the stand-in docker that does something (not the ones that only ask), as `KE_TAG=… arguments` without the compose flags. */
  acts: () => string[];
  state: (service: string) => string;
  image: (service: string) => string;
  run: (args: string[], more?: Record<string, string>) => { status: number | null; out: string; err: string };
}

/** `serving`: the colour that serves on abc1234 behind the proxy. `before`: the layout before the proxy, `app` on abc1234. */
function upgradeStage(layout: "blue" | "green" | "before"): UpgradeStage {
  const root = mkdtempSync(join(tmpdir(), "ke-test-upgrade-"));
  stages.push(root);
  for (const d of ["deploy/proxy", "bin", "state"]) mkdirSync(join(root, d), { recursive: true });
  for (const f of ["upgrade.sh", "layout-before.yml", "docker-compose.yml", "proxy/Caddyfile"]) copyFileSync(join("deploy", f), join(root, "deploy", f));
  chmodSync(join(root, "deploy/upgrade.sh"), 0o755);
  writeFileSync(join(root, "bin/docker"), STAND_IN);
  chmodSync(join(root, "bin/docker"), 0o755);
  const envFile = join(root, "deploy/.env");
  writeFileSync(join(root, "deploy/app.env"), "");
  const put = (service: string, state: string, image: string) => {
    writeFileSync(join(root, "state", `${service}.state`), `${state}\n`);
    writeFileSync(join(root, "state", `${service}.image`), `${image}\n`);
  };
  if (layout === "before") {
    writeFileSync(envFile, "KE_TAG=abc1234\nKE_UID=10001\n");
    put("app", "running", "keepessence-core:abc1234");
  } else {
    writeFileSync(envFile, `KE_TAG=abc1234\nKE_UID=10001\nCOMPOSE_PROFILES=${layout}\n`);
    put("app", "running", "caddy:2.11.9-alpine");
    put(`core-${layout}`, "running", "keepessence-core:abc1234");
    writeFileSync(join(root, "deploy/proxy/upstream"), `to core-${layout}:8801\n`);
  }
  const read = (file: string) => (existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8") : null);
  return {
    envFile,
    upstream: () => read("deploy/proxy/upstream"),
    acts: () =>
      (read("docker-calls") ?? "")
        .split("\n")
        .filter((c) => / (up|stop|start|run|reload) /.test(`${c} `))
        .map((c) => c.replace(/compose -f \S*\/(\S+) --env-file \S+/, (_, file: string) => (file === "docker-compose.yml" ? "compose" : `compose[${file}]`)).replace(/ node -e .*/, " node")),
    state: (service) => (read(`state/${service}.state`) ?? "").trim(),
    image: (service) => (read(`state/${service}.image`) ?? "").trim(),
    run: (args, more = {}) => {
      const r = spawnSync("bash", [join(root, "deploy/upgrade.sh"), ...args], {
        encoding: "utf8",
        env: { PATH: `${join(root, "bin")}:${process.env.PATH}`, STAGE: root, KE_UPGRADE_DRAIN: "0", ...more },
      });
      return { status: r.status, out: r.stdout, err: r.stderr };
    },
  };
}

describe("deploy/upgrade.sh --stop-first, when docker refuses the new one", () => {
  it("what docker would not make is found before anything is stopped: nothing is changed", () => {
    const s = upgradeStage("blue");
    const env = readFileSync(s.envFile, "utf8");
    const r = s.run(["--stop-first", "def5678"], { REFUSE_MAKE: "1" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("bind source path does not exist");
    expect(r.err).toContain("docker would not make core-green on def5678");
    expect(r.err).toContain("Nothing was stopped and nothing was changed: core-blue (abc1234) serves");
    // Asked once, on the new tag; nothing else was done.
    expect(s.acts()).toEqual(["KE_TAG=def5678 compose up --no-start --no-deps --force-recreate core-green"]);
    expect([s.state("core-blue"), s.upstream(), readFileSync(s.envFile, "utf8")]).toEqual(["running", "to core-blue:8801\n", env]);
    // The same command again says the same: core-blue serves, and it does.
    expect(s.run(["--stop-first", "def5678"], { REFUSE_MAKE: "1" }).err).toContain("core-blue (abc1234) serves");
  });

  it("the check comes before the proxy is moved and before the old one is stopped, in the script's text", () => {
    const stopFirst = /elif \[ "\$stop_first" = 1 \]; then\n([\s\S]*?)\nelse\n/.exec(upgrade)![1]!;
    expect(stopFirst.indexOf("can_be_made ||")).toBeGreaterThanOrEqual(0);
    for (const act of ['point "$new"', "compose stop", 'write_upstream "$new"', "start_new"]) {
      expect(stopFirst.indexOf(act)).toBeGreaterThan(stopFirst.indexOf("can_be_made ||"));
    }
    expect(stopFirst.indexOf("proxy_can_be_made ||")).toBeLessThan(stopFirst.indexOf("compose stop"));
    // No start in that branch can end the script by itself: each is asked whether it worked.
    expect(stopFirst).not.toMatch(/^\s*(start_new|compose up[^\n]*)$/m);
    expect(stopFirst).toContain("if ! start_new; then");
    expect(stopFirst).toContain("if ! compose up -d --no-deps app; then");
  });

  it("docker refuses to start the new image: the image before is started in its place, as when the new one does not answer", () => {
    const s = upgradeStage("blue");
    const r = s.run(["--stop-first", "def5678"], { REFUSE_START: "def5678" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("failed to set up container networking");
    expect(r.err).toContain("core-green on def5678 could not be started (what docker said is above). core-green now runs the image that served before (abc1234) and answers");
    expect([s.state("core-green"), s.image("core-green"), s.state("core-blue"), s.upstream()]).toEqual(["running", "keepessence-core:abc1234", "exited", "to core-green:8801\n"]);
    expect(readFileSync(s.envFile, "utf8")).toBe("KE_TAG=abc1234\nKE_UID=10001\nCOMPOSE_PROFILES=green\n");
    expect(s.acts().slice(1)).toEqual([
      "KE_TAG=def5678 compose exec -T app caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile",
      "KE_TAG=def5678 compose stop core-blue",
      "KE_TAG=def5678 compose up -d --no-deps --force-recreate core-green",
      "KE_TAG=abc1234 compose up -d --no-deps --force-recreate core-green",
    ]);
  });

  for (const [what, more, said] of [
    ["docker starts it on neither image", { REFUSE_START: "all" }, "core-green on def5678 could not be started (what docker said is above), and on abc1234 it could not be started (what docker said is above)"],
    ["it answers on neither image", { SILENT: "def5678", REFUSE_START: "abc1234", KE_UPGRADE_WAIT: "1" }, "core-green on def5678 did not answer in time, and on abc1234 it could not be started (what docker said is above)"],
  ] as const) {
    it(`${what}: the proxy goes back to the old colour, which is started again as it was; deploy/.env is as it was`, () => {
      const s = upgradeStage("blue");
      const env = readFileSync(s.envFile, "utf8");
      const r = s.run(["--stop-first", "def5678"], more);
      expect(r.status).toBe(1);
      expect(r.err).toContain(said);
      expect(r.err).toContain("The proxy is back on core-blue, which is started again as it was and answers");
      expect(r.err).toContain("the requests held meanwhile were answered 502. deploy/.env is unchanged");
      expect(r.err).not.toContain("NOTHING SERVES");
      expect([s.state("core-blue"), s.image("core-blue"), s.upstream(), readFileSync(s.envFile, "utf8")]).toEqual(["running", "keepessence-core:abc1234", "to core-blue:8801\n", env]);
      expect(s.state("core-green")).not.toBe("running");
      // The proxy first, then the old one: what arrives in between is held for it.
      const acts = s.acts();
      const back = acts.lastIndexOf("KE_TAG=def5678 compose exec -T app caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile");
      expect(acts.slice(back)).toEqual([acts[back], "KE_TAG=def5678 compose start core-blue"]);
      expect(acts.filter((c) => c.includes("caddy reload"))).toHaveLength(2);
      // Run again with nothing corrected: it begins by saying what is true, and ends the same way.
      const again = s.run(["--stop-first", "def5678"], more);
      expect(again.out).toContain("core-blue (abc1234) serves. Stop first");
      expect([again.status, s.state("core-blue"), s.upstream(), readFileSync(s.envFile, "utf8")]).toEqual([1, "running", "to core-blue:8801\n", env]);
    });
  }

  it("says that nothing serves only when that is so: the old colour could not be started again either", () => {
    const s = upgradeStage("green");
    const r = s.run(["--stop-first", "def5678"], { REFUSE_START: "all", REFUSE_AGAIN: "1" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("The proxy was sent back to core-green, and core-green could not be started again. NOTHING SERVES");
    expect(s.upstream()).toBe("to core-green:8801\n");
  });

  it("a colour the proxy is on that is not running is not said to serve, by either way of upgrading", () => {
    for (const args of [["--stop-first", "def5678"], ["def5678"]]) {
      const s = upgradeStage("blue");
      writeFileSync(s.envFile.replace(/deploy\/\.env$/, "state/core-blue.state"), "exited\n");
      const r = s.run(args);
      expect(r.out).not.toContain("serves.");
      expect(r.out).toContain("the proxy is on core-blue, which is not running (exited): nothing serves now.");
      expect([r.status, s.state("core-green"), s.upstream()]).toEqual([0, "running", "to core-green:8801\n"]);
      expect(readFileSync(s.envFile, "utf8")).toBe("KE_TAG=def5678\nKE_UID=10001\nCOMPOSE_PROFILES=green\n");
    }
    // And when the new one does not come up beside it, the end does not say that it served all along.
    const s = upgradeStage("blue");
    writeFileSync(s.envFile.replace(/deploy\/\.env$/, "state/core-blue.state"), "exited\n");
    const r = s.run(["def5678"], { SILENT: "def5678", KE_UPGRADE_WAIT: "1" });
    expect(r.status).toBe(1);
    expect(r.err).not.toContain("served all along");
    expect(r.err).toContain("core-blue was not running when this began and still is not: NOTHING SERVES, as before this run");
  });
});

describe("deploy/upgrade.sh, the move from the layout before the proxy, when the new layout does not come up", () => {
  const before = readFileSync("deploy/layout-before.yml", "utf8");

  it("deploy/layout-before.yml is the application as the service app, with the proxy's port: the service core, started and restarted like a colour", () => {
    expect(before).toMatch(/^name: keepessence$/m);
    expect(before).toMatch(/\n  app:\n    extends:\n      file: docker-compose\.yml\n      service: core\n    profiles: !reset \[\]\n    restart: unless-stopped\n    ports:\n      - "127\.0\.0\.1:\$\{KE_PORT:-8801\}:8801"\n$/);
    // The same port line as the proxy's, and no service but that one.
    expect(service("app")).toContain('- "127.0.0.1:${KE_PORT:-8801}:8801"');
    expect(before.match(/^ {2}[a-z-]+:$/gm)).toEqual(["  app:"]);
    // The script reads it by itself, beside docker-compose.yml, with the same deploy/.env.
    expect(upgrade).toContain('docker compose -f "$here/layout-before.yml" --env-file "$envfile"');
  });

  it("the image, a directory or the proxy that is missing is found while app still serves: nothing is stopped", () => {
    for (const [more, said, acts] of [
      [{ NO_IMAGE: "def5678" }, "there is no image keepessence-core:def5678 on this machine", []],
      [{ REFUSE_MAKE: "1" }, "docker would not make core-blue on def5678", ["KE_TAG=def5678 compose up --no-start --no-deps --force-recreate core-blue"]],
      [
        { REFUSE_PROXY_CHECK: "1" },
        "the proxy could not be run on deploy/proxy/Caddyfile (what docker said is above). Nothing was stopped: app (keepessence-core:abc1234) serves as before",
        ["KE_TAG=def5678 compose up --no-start --no-deps --force-recreate core-blue", "KE_TAG=def5678 compose run --rm --no-deps -T app caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile"],
      ],
    ] as const) {
      const s = upgradeStage("before");
      const env = readFileSync(s.envFile, "utf8");
      const r = s.run(["def5678"], more);
      expect([r.status, r.out]).toEqual([1, ""]);
      expect(r.err).toContain(said);
      expect(s.acts()).toEqual(acts);
      expect([s.state("app"), s.image("app"), s.upstream(), readFileSync(s.envFile, "utf8")]).toEqual(["running", "keepessence-core:abc1234", null, env]);
    }
  });

  for (const [what, more, said] of [
    ["the proxy cannot be started", { REFUSE_PROXY: "1" }, "the proxy could not be started (what docker said is above). The application runs again as app (keepessence-core:abc1234), as before this run, and answers"],
    [
      "docker starts core-blue on neither image",
      { REFUSE_START: "all" },
      "core-blue on def5678 could not be started (what docker said is above), and on abc1234 it could not be started (what docker said is above). The application runs again as app (keepessence-core:abc1234), in the layout before the proxy, and answers",
    ],
    [
      "core-blue answers on neither image",
      { SILENT: "def5678", REFUSE_START: "abc1234", KE_UPGRADE_WAIT: "1" },
      "core-blue on def5678 did not answer in time, and on abc1234 it could not be started (what docker said is above). The application runs again as app (keepessence-core:abc1234), in the layout before the proxy, and answers",
    ],
  ] as const) {
    it(`${what}: the application is started again as app, on the image app had; deploy/.env is as it was`, () => {
      const s = upgradeStage("before");
      const env = readFileSync(s.envFile, "utf8");
      const r = s.run(["def5678"], more);
      expect(r.status).toBe(1);
      expect(r.err).toContain(said);
      expect(r.err).toContain("deploy/.env is unchanged");
      expect(r.err).not.toContain("NOTHING SERVES");
      // From the file of that layout, on the tag app had (not the one asked for), and it was the last thing done.
      expect(s.acts().at(-1)).toBe("KE_TAG=abc1234 compose[layout-before.yml] up -d --no-deps --force-recreate app");
      expect([s.state("app"), s.image("app"), readFileSync(s.envFile, "utf8")]).toEqual(["running", "keepessence-core:abc1234", env]);
      expect(s.state("core-blue")).not.toBe("running");
      // No proxy reads the upstream now: --live does not name a colour, and the next run sees the layout before.
      expect(s.upstream()).toBeNull();
      expect(s.run(["--live"]).err).toContain("nothing serves yet");
      const again = s.run(["def5678"]);
      expect(again.out).toContain("the layout before the proxy (app is keepessence-core:abc1234)");
      expect([again.status, s.image("app"), s.state("core-blue"), s.upstream()]).toEqual([0, "caddy:2.11.9-alpine", "running", "to core-blue:8801\n"]);
      expect(readFileSync(s.envFile, "utf8")).toBe("KE_TAG=def5678\nKE_UID=10001\nCOMPOSE_PROFILES=blue\n");
    });
  }

  it("docker refuses to start the new image only: the image before is started behind the proxy, which answers what it held", () => {
    const s = upgradeStage("before");
    const r = s.run(["def5678"], { REFUSE_START: "def5678" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("core-blue on def5678 could not be started (what docker said is above). core-blue now runs the image that served before (abc1234) and answers");
    expect([s.image("app"), s.state("core-blue"), s.image("core-blue"), s.upstream()]).toEqual(["caddy:2.11.9-alpine", "running", "keepessence-core:abc1234", "to core-blue:8801\n"]);
    expect(readFileSync(s.envFile, "utf8")).toBe("KE_TAG=abc1234\nKE_UID=10001\nCOMPOSE_PROFILES=blue\n");
    expect(s.acts().some((c) => c.includes("layout-before.yml"))).toBe(false);
  });

  it("says that nothing serves when the application cannot be started again as app either", () => {
    const s = upgradeStage("before");
    const r = s.run(["def5678"], { REFUSE_PROXY: "1", REFUSE_BEFORE: "1" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("the proxy could not be started (what docker said is above), and the application could not be started again as app (what docker said is above). NOTHING SERVES");
  });
});
