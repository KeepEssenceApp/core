// The deployment's example files (deploy/): complete against what the Node entry points read, V1's ordinary
// settings as wrangler.toml has them, no value for any secret, and in step with docker-compose.yml and the Dockerfile.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const server = readFileSync("src/node/server.ts", "utf8");
const example = readFileSync("deploy/app.env.example", "utf8");
const compose = readFileSync("deploy/docker-compose.yml", "utf8");
const dockerfile = readFileSync("deploy/Dockerfile", "utf8");
const steps = readFileSync("deploy/README.md", "utf8");
const caddyfile = readFileSync("deploy/proxy/Caddyfile", "utf8");
const upgrade = readFileSync("deploy/upgrade.sh", "utf8");
const webScript = readFileSync("deploy/web.sh", "utf8");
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
    // KE_WEB_DIR_BEFORE is deploy/upgrade.sh's: the web directory served before the one of KE_WEB_DIR.
    const asked = [...new Set([...compose.matchAll(/\$\{([A-Z0-9_]+)/g)].map((m) => m[1]!)), "COMPOSE_PROFILES", "COMPOSE_PROJECT_NAME", "KE_WEB_DIR_BEFORE"].sort();
    const lines = linesOf(readFileSync("deploy/compose.env.example", "utf8"));
    expect(lines.map((l) => l.name).sort()).toEqual(asked);
    expect(lines.find((l) => l.name === "COMPOSE_PROFILES")).toEqual({ name: "COMPOSE_PROFILES", value: "", active: false });
    expect(lines.find((l) => l.name === "COMPOSE_PROJECT_NAME")).toEqual({ name: "COMPOSE_PROJECT_NAME", value: "", active: false });
    expect(lines.find((l) => l.name === "KE_WEB_DIR_BEFORE")).toEqual({ name: "KE_WEB_DIR_BEFORE", value: "", active: false });
    expect(compose).not.toContain("KE_WEB_DIR_BEFORE");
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

// The two scripts run for real below, in a copy of deploy/ in a temporary directory, against a stand-in for
// `docker` that writes down how it was called and does nothing: what they refuse, and what they would ask docker
// to do. What docker then does is walked on a machine with docker (the pull request says how).
const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const hasCurl = spawnSync("curl", ["--version"]).status === 0;

interface Stage {
  root: string;
  envFile: string;
  /** Every call of the stand-in docker, one line each. */
  calls: () => string[];
  run: (script: "web.sh" | "upgrade.sh", args: string[], more?: Record<string, string>) => { status: number | null; out: string; err: string };
  /** A release of the web repository: the files of a build, as the tar.gz the release has. Returns its SHA-256. */
  release: (tag: string, files: Record<string, string>, links?: Record<string, string>) => string;
}

function stage(): Stage {
  const root = mkdtempSync(join(tmpdir(), "ke-test-deploy-"));
  made.push(root);
  for (const d of ["deploy/proxy", "bin", "data", "downloads", "tmp"]) mkdirSync(join(root, d), { recursive: true });
  for (const f of ["web.sh", "upgrade.sh"]) {
    copyFileSync(join("deploy", f), join(root, "deploy", f));
    chmodSync(join(root, "deploy", f), 0o755);
  }
  const envFile = join(root, "deploy/.env");
  writeFileSync(envFile, `KE_TAG=abc1234\nKE_UID=10001\nKE_GID=10001\nKE_DATA_DIR=${root}/data\nKE_WEB_DIR=${root}/web\nKE_BACKUP_DIR=${root}/backups\n`);
  writeFileSync(join(root, "deploy/app.env"), "");
  // `docker run` of the step that puts a build in place ends with $INSTALL_STATUS; everything else succeeds, silent.
  writeFileSync(
    join(root, "bin/docker"),
    '#!/bin/sh\nprintf \'%s\\n\' "$(echo "$*" | tr \'\\n\' \' \')" >> "$DOCKER_CALLS"\ncase "$*" in *"cp -R /build"*) exit "${INSTALL_STATUS:-0}" ;; esac\nexit 0\n',
  );
  chmodSync(join(root, "bin/docker"), 0o755);
  const log = join(root, "docker-calls");
  return {
    root,
    envFile,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
    run: (script, args, more = {}) => {
      const r = spawnSync("bash", [join(root, "deploy", script), ...args], {
        encoding: "utf8",
        env: { PATH: `${join(root, "bin")}:${process.env.PATH}`, TMPDIR: join(root, "tmp"), DOCKER_CALLS: log, KE_WEB_DOWNLOAD: `file://${root}/downloads`, ...more },
      });
      return { status: r.status, out: r.stdout, err: r.stderr };
    },
    release: (tag, files, links = {}) => {
      const build = mkdtempSync(join(root, "build-"));
      for (const [name, content] of Object.entries(files)) {
        mkdirSync(dirname(join(build, name)), { recursive: true });
        writeFileSync(join(build, name), content);
      }
      for (const [name, target] of Object.entries(links)) symlinkSync(target, join(build, name));
      mkdirSync(join(root, "downloads", tag), { recursive: true });
      const file = join(root, "downloads", tag, `keepessence-web-${tag}.tar.gz`);
      expect(spawnSync("tar", ["-czf", file, "-C", build, "."]).status).toBe(0);
      return spawnSync("sha256sum", [file], { encoding: "utf8" }).stdout.split(" ")[0]!;
    },
  };
}

const BUILD = { "index.html": "<!doctype html>", "assets/index-abc.js": "1", "version.json": `{"name":"keepessence-web","version":"1.2.3","commit":"${"c0ffee".repeat(7).slice(0, 40)}"}` };

describe("deploy/upgrade.sh --web", () => {
  it("writes the web directory where it writes the tag, after the new one serves, and the one before beside it", () => {
    const end = upgrade.slice(upgrade.indexOf("\nthrough_the_proxy ||"));
    expect(end.indexOf("env_set KE_WEB_DIR ")).toBeGreaterThan(end.indexOf("env_set KE_TAG "));
    expect(upgrade.match(/env_set KE_WEB_DIR /g)).toHaveLength(1);
    expect(upgrade.match(/env_set KE_WEB_DIR_BEFORE /g)).toHaveLength(1);
    // Every `die` of a new one that did not come up is before that place: none of them is followed by the write.
    expect(end.match(/\bdie\b/g)).toHaveLength(1);
    // The new container gets the directory through the environment, as it gets the tag.
    expect(upgrade).toContain('if [ -n "$web" ]; then export KE_WEB_DIR=$web; fi');
    expect(upgrade.indexOf("export KE_WEB_DIR=$web")).toBeLessThan(upgrade.indexOf("\nold=$(live)"));
  });

  it("is refused with --stop-first, and for the move from the layout before the proxy, before anything is touched", () => {
    const refusal = upgrade.indexOf('if [ -n "$web" ] && [ "$stop_first" = 1 ]; then');
    expect(refusal).toBeGreaterThan(upgrade.indexOf("legacy=1; stop_first=1"));
    // Nothing is started, stopped or moved before it: the first of those is further down.
    for (const act of ["start_new\n", "compose stop", 'point "$new"', "write_upstream \"$new\"\n    #"]) {
      expect(upgrade.indexOf(act, upgrade.indexOf("\nold=$(live)"))).toBeGreaterThan(refusal);
    }
    const s = stage();
    const before = readFileSync(s.envFile, "utf8");
    const r = s.run("upgrade.sh", ["--stop-first", "--web", "/srv/web-releases/v1.2.3"]);
    expect([r.status, r.err]).toEqual([1, expect.stringContaining("--web and --stop-first do not go together")]);
    expect(s.calls().filter((c) => / (up|stop|start|exec|run) /.test(` ${c} `))).toEqual([]);
    expect(readFileSync(s.envFile, "utf8")).toBe(before);
  });

  it("takes an absolute path that is nothing but a path, and says so before anything else", () => {
    const s = stage();
    for (const dir of ["web-releases/v1.2.3", "/srv/web releases/v1", "/srv/x|y", "/srv/$HOME", "/srv/x/", "/", "--stop-first"]) {
      const r = s.run("upgrade.sh", ["--web", dir]);
      expect([dir, r.status]).toEqual([dir, 1]);
      expect(r.err).toContain("is not an absolute path");
    }
    expect(s.run("upgrade.sh", ["--web"]).err).toContain("--web needs a directory");
    expect(s.calls()).toEqual([]);
  });
});

describe("deploy/web.sh", () => {
  it("can be run, and uses nothing the server's host lacks: no git, no rsync, no sudo, no Node of the host", () => {
    expect(statSync("deploy/web.sh").mode & 0o111).toBe(0o111);
    const commands = webScript.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
    // None of them where a command stands: at the start of a line, after ; & | ( or in $( ).
    expect(commands).not.toMatch(/(^|[;&|(]|\$\()\s*(git|rsync|sudo|npm|npx|node|jq|python3?)\s/m);
    // The one mention of sudo is in a message: how the directory is made, once, by hand.
    expect(commands.match(/\bsudo\b/g)).toHaveLength(1);
    expect(commands).toContain("Once: sudo install -d");
  });

  it("neither script calls git or rsync, and the README says how its git steps run on a host that has no git", () => {
    for (const script of [webScript, upgrade]) {
      const commands = script.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
      expect(commands).not.toMatch(/(^|[;&|(]|\$\()\s*(git|rsync)\s/m);
    }
    const readme = readFileSync("deploy/README.md", "utf8");
    // One definition; every `git …` line after it is the same text with and without git on the host.
    expect(readme).toContain('git() { docker run --rm --user "$(stat -c %u:%g .)" -e HOME=/tmp -v "$PWD":"$PWD" -w "$PWD" alpine/git:v2.54.1 "$@"; }');
    // No step clones into a path given to git: the function sees the current directory only.
    expect(readme).not.toMatch(/git clone \S+ \//);
    // rsync is named only to say that it is not used, and what not to do with it.
    const rsync = readme.split("\n").filter((line) => line.includes("rsync"));
    expect(rsync.length).toBeGreaterThan(0);
    for (const line of rsync) expect(line).toMatch(/用不到|不用 git、rsync|需要 rsync|不要往正在用的目录里换文件/);
  });

  it("works inside web-releases only in a container: as the owner of the directory, no network, nothing else writable", () => {
    const run = /\nin_releases\(\) \{\n([\s\S]*?)\n\}\n/.exec(webScript)![1]!;
    for (const part of ["--rm", "--network none", "--read-only", "--cap-drop ALL", '--user "$uid:$gid"', '"type=bind,source=$releases,target=/releases"']) expect(run).toContain(part);
    // Nothing else of the script changes a file under it: no command of the host that writes is given a path there.
    expect(webScript).not.toMatch(/\b(cp|mv|rm|chmod|chown|mkdir|ln|tar|touch)\s[^\n;|]*\$releases/);
  });

  it("the files it refuses a build for are the ones the application refuses to start on", () => {
    const refused = /^const CONFIG_FILES = \[(.*)\];$/m.exec(readFileSync("src/node/web.ts", "utf8"))![1]!.replace(/[" ]/g, "").split(",");
    expect(/^config_files="(.*)"$/m.exec(webScript)![1]!.split(" ")).toEqual(refused);
  });

  it.skipIf(!hasCurl)("fetch: a build whose SHA-256 and content are right is handed over to be put in web-releases/<tag>, as 10001", () => {
    const s = stage();
    const sha = s.release("v1.2.3", BUILD);
    const r = s.run("web.sh", ["fetch", "v1.2.3", `sha256:${sha.toUpperCase()}`]);
    expect([r.status, r.err]).toEqual([0, ""]);
    expect(r.out).toContain(`sha256 matches: ${sha}`);
    expect(r.out).toContain(`3 files, version 1.2.3, commit ${"c0ffee".repeat(7).slice(0, 40)}`);
    expect(r.out).toContain(`ready: ${s.root}/web-releases/v1.2.3`);
    const install = s.calls().filter((c) => c.includes("cp -R /build"));
    expect(install).toHaveLength(1);
    for (const part of ["run --rm --network none --read-only --cap-drop ALL --user 10001:10001", `type=bind,source=${s.root}/web-releases,target=/releases`, "-e TAG=v1.2.3", ",target=/build,readonly", "--entrypoint sh keepessence-core:abc1234", 'mv -T "/releases/.tmp-$TAG" "/releases/$TAG"']) {
      expect(install[0]).toContain(part);
    }
    // Nothing that runs was touched, and nothing is left in the temporary directory.
    expect(s.calls().filter((c) => c.startsWith("compose"))).toEqual([]);
    expect(readdirSync(join(s.root, "tmp"))).toEqual([]);
  });

  it.skipIf(!hasCurl)("fetch: refuses, before docker is asked for anything, a file with another SHA-256 and a build that is not in order", () => {
    const s = stage();
    const refusedFor = (tag: string, files: Record<string, string>, why: RegExp, links?: Record<string, string>) => {
      const r = s.run("web.sh", ["fetch", tag, s.release(tag, files, links)]);
      expect([tag, r.status, r.err]).toEqual([tag, 1, expect.stringMatching(why)]);
    };
    const { "index.html": _page, ...noIndex } = BUILD;
    const { "version.json": _version, ...noVersion } = BUILD;
    refusedFor("v1.2.3", noIndex, /no index\.html/);
    for (const name of ["_headers", "_redirects", ".assetsignore", "_worker.js"]) refusedFor("v1.2.3", { ...BUILD, [name]: "x" }, new RegExp(`has ${name.replace(".", "\\.")} at its top`));
    refusedFor("v1.2.3", BUILD, /neither a file nor a folder.*assets\/link\.js/, { "assets/link.js": "/etc/passwd" });
    refusedFor("v1.2.3", noVersion, /no version\.json/);
    refusedFor("v1.2.4", BUILD, /version\.json says version "1\.2\.3", the tag is v1\.2\.4/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": "{}" }, /version\.json says version ""/);
    // What the web repository's release writes, and nothing that only resembles it (web#100): the name and a commit's full id.
    refusedFor("v1.2.3", { ...BUILD, "version.json": '{"name":"something-else","version":"1.2.3","commit":"' + "a".repeat(40) + '"}' }, /version\.json says name "something-else", not "keepessence-web"/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": '{"version":"1.2.3"}' }, /version\.json says name ""/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": '{"name":"keepessence-web","version":"1.2.3","commit":"abc1234"}' }, /version\.json says commit "abc1234", which is not a commit's full id/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": '{"name":"keepessence-web","version":"1.2.3"}' }, /version\.json says commit ""/);

    s.release("v1.2.3", BUILD);
    const other = s.run("web.sh", ["fetch", "v1.2.3", "0".repeat(64)]);
    expect([other.status, other.err]).toEqual([1, expect.stringMatching(/SHA-256 does not match: the file is [0-9a-f]{64}, expected 0{64}\. Nothing was unpacked/)]);
    const missing = s.run("web.sh", ["fetch", "v9.9.9", "0".repeat(64)]);
    expect([missing.status, missing.err]).toEqual([1, expect.stringContaining("could not download")]);

    expect(s.calls()).toEqual([]);
    expect(readdirSync(join(s.root, "tmp"))).toEqual([]);
    expect(existsSync(join(s.root, "web-releases"))).toBe(false);
  });

  it.skipIf(!hasCurl)("fetch: a version that is there already is refused, not written over", () => {
    const s = stage();
    const sha = s.release("v1.2.3", BUILD);
    const r = s.run("web.sh", ["fetch", "v1.2.3", sha], { INSTALL_STATUS: "4" });
    expect([r.status, r.err]).toEqual([1, expect.stringContaining("web-releases/v1.2.3 is there already")]);
    // The check and the copy are one run of one script, under the lock: the check comes first in it.
    const script = /\n  in_releases '\n([\s\S]*?)\n  ' -e "TAG=\$tag"/.exec(webScript)![1]!;
    expect(script.indexOf('if [ -e "/releases/$TAG" ]; then exit 4; fi')).toBeGreaterThan(0);
    expect(script.indexOf("exit 4")).toBeLessThan(script.indexOf("rm -rf"));
    expect(script.indexOf("exit 4")).toBeLessThan(script.indexOf("cp -R"));
  });

  it("a tag is a version of the web repository and a SHA-256 is 64 hex digits: nothing else gets as far as a download", () => {
    const s = stage();
    for (const tag of ["1.2.3", "v1.2", "../v1.2.3", "v1.2.3/..", "-v1.2.3", "v1.2.3 x", "latest", ""]) {
      const r = s.run("web.sh", ["fetch", tag, "0".repeat(64)]);
      expect([tag, r.status, r.err]).toEqual([tag, 1, expect.stringContaining("is not a tag like v1.12.15")]);
      expect(s.run("web.sh", ["use", tag || "x"]).status).toBe(1);
    }
    for (const sha of ["", "abc", "0".repeat(63), "g".repeat(64), `${"0".repeat(64)} x`]) {
      expect([sha, s.run("web.sh", ["fetch", "v1.2.3", sha]).err]).toEqual([sha, expect.stringContaining("64 hex digits")]);
    }
    expect(s.run("web.sh", ["fetch", "v1.2.3"]).status).toBe(1);
    expect(s.run("web.sh", ["nonsense"]).err).toContain("unknown command");
    expect(s.calls()).toEqual([]);
  });

  it("use: hands the version's directory to deploy/upgrade.sh --web, and that is the only way it changes what is served", () => {
    const use = /\nuse\(\) \{\n([\s\S]*?)\n\}\n/.exec(webScript)![1]!;
    expect(use).toContain('"$here/upgrade.sh" --web "$dir"');
    expect(use).toContain("dir=$releases/$target");
    // Nothing in the script starts, stops or recreates a container of the deployment, or writes deploy/.env.
    expect(webScript).not.toMatch(/compose (up|stop|start|restart|down|rm|run)\b/);
    expect(webScript).not.toMatch(/env_set|>> ?"\$envfile"|sed -i/);
  });

  it("prune: never the directory deploy/.env names, the one before it, or one a container has mounted; the newest of the rest stay", () => {
    const held = /\nheld\(\) \{\n([\s\S]*?)\n\}\n/.exec(webScript)![1]!;
    for (const part of ["env_get KE_WEB_DIR)", "env_get KE_WEB_DIR_BEFORE)", '<<< "$mounts"']) expect(held).toContain(part);
    // Every container, running or not, of any compose project.
    expect(/\nmounted\(\) \{\n([\s\S]*?)\n\}\n/.exec(webScript)![1]!).toContain("docker ps -aq");
    const prune = /\nprune\(\) \{\n([\s\S]*?)\n\}\n/.exec(webScript)![1]!;
    expect(prune).toContain("local keep=2");
    expect(prune.indexOf('if [ -n "$why" ]; then say "keep')).toBeLessThan(prune.indexOf('remove+=("$name")\n  done'));
    // Not beside an upgrade, which may be starting a container on a directory nothing names yet.
    expect(prune).toContain('exec 9> "$here/.upgrade.lock"');
    expect(prune.indexOf("flock -n 9")).toBeLessThan(prune.indexOf("rm -rf"));
  });
});

describe("deploy/Dockerfile", () => {
  it("pins one exact Node version, the one the steps name where a version of the web app has to be built by hand", () => {
    const image = /^ARG NODE_IMAGE=(\S+)$/m.exec(dockerfile)![1]!;
    expect(image).toMatch(/^node:26\.\d+\.\d+-bookworm-slim$/);
    const named = [...new Set(steps.match(/node:[0-9][0-9A-Za-z.-]*/g))];
    expect(named).toEqual([image]);
  });
});
