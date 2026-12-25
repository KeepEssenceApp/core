// The deployment's example files (deploy/): complete against what the Node entry points read, V1's ordinary
// settings as wrangler.toml has them, no value for any secret, and in step with docker-compose.yml and the Dockerfile.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
    expect(Object.keys(v1)).toHaveLength(22);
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

  it("the service the tunnel points at, app, is the proxy: one pinned image, the uid of the others, nothing writable but the directory of its access log", () => {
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

describe("the proxy's access log (deploy/proxy/Caddyfile, deploy/docker-compose.yml, deploy/proxy-log-check.sh)", () => {
  /** The one line that is given the request's target as it was sent: it decides whether a path is plain. */
  const GATE = "\t@as_sent vars_regexp as_sent {http.request.orig_uri} ";
  const FROM = "\t# The access log: from here";
  const TO = "\t# The access log: to here.\n";
  const from = caddyfile.indexOf(FROM);
  const to = caddyfile.indexOf(TO);
  /** The lines between the two markers: everything the access log is, and what switching it off takes out. */
  const block = caddyfile.slice(from, to);
  /** What a text of the Caddyfile says to Caddy: its lines that are not comments. */
  const said = (text: string) => text.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
  const check = readFileSync("deploy/proxy-log-check.sh", "utf8");

  it("a line is six things named one by one, and what Caddy writes of a request by itself is deleted whole", () => {
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const appended = [...said(block).matchAll(/^\tlog_append (\S+) (\S+)$/gm)].map((m) => [m[1], m[2]]);
    expect(appended).toEqual([
      ["path", "{vars.ke_logged_path}"],
      ["user_agent", "{http.request.header.User-Agent}"],
      ["cf_connecting_ip", "{http.request.header.Cf-Connecting-IP}"],
      ["peer", "{http.request.remote.host}"],
    ]);
    expect(said(caddyfile).match(/log_append/g)).toHaveLength(4);
    // With the time and the status code that makes six. Caddy's own fields go, `request` first: the address with
    // its query string and every request header are inside it.
    const deleted = /\n\t\t\tfields \{\n((?:\t\t\t\t\S+ delete\n)+)\t\t\t\}\n/.exec(block)![1]!.trim().split("\n").map((line) => line.trim().split(" ")[0]);
    expect(deleted).toEqual(["request", "resp_headers", "user_id", "bytes_read", "size", "duration", "err_id", "err_trace"]);
    // No level, logger name or message of Caddy's in the line; the time written out, in UTC.
    expect(block).toMatch(/\n\t\t\twrap json \{\n\t\t\t\ttime_format iso8601\n\t\t\t\tmessage_key ""\n\t\t\t\tlevel_key ""\n\t\t\t\tname_key ""\n\t\t\t\}\n/);
    // Nothing asks Caddy to write the whole address, the query string, another header, or what it masks by itself.
    // The address as it was sent is named once, in the line that decides whether a path is plain: it is looked at
    // there, and of what that line matched only the path is ever written (the next test).
    const lines = said(caddyfile).split("\n");
    expect(lines.filter((line) => line.startsWith(GATE))).toHaveLength(1);
    expect(lines.filter((line) => !line.startsWith(GATE)).join("\n")).not.toMatch(/\{(http\.request\.)?(orig_)?uri\}|orig_uri|uri\.query|\{\??query\}|header\.(?!User-Agent\}|Cf-Connecting-IP\})|log_credentials|time_local/i);
  });

  it("a path is written as it was sent only when it is plain; every other path is one fixed word; a path that carries a credential is the route's own words and one fixed word", () => {
    // What is written as `path` is settled in one place, in this order, the last that fits winning: the fixed word
    // for a path that is not plain; the path as it was sent, when it is plain; then the three kinds with a credential.
    const settled = /\n\troute \{\n((?:\t\tvars .*\n)+)\t\}\n/.exec(said(block))![1]!.trim().split("\n").map((line) => line.trim().split(" ").slice(1));
    expect(settled).toEqual([
      ["ke_logged_path", "[not-plain]"],
      ["@as_sent", "ke_logged_path", "{re.as_sent.1}"],
      ["@cred_calendar", "ke_logged_path", "/c/[cred]"],
      ["@cred_pairing", "ke_logged_path", "/v1/device-codes/[cred]"],
      ["@cred_authorisation", "ke_logged_path", "/v1/oauth/requests/[cred]"],
    ]);
    // One line only takes anything from the request, the second: what `as_sent` itself matched as the path, of the
    // target as it stood in the request line. Everything else that is written is a constant: no placeholder in it,
    // so nothing of the request, not a part of it and not a hash of it. Caddy's own reading of the path (decoded,
    // `.` and `..` resolved, slashes merged) is written nowhere.
    expect(said(caddyfile).match(/\{re\.[^}]*\}/g)).toEqual(["{re.as_sent.1}"]);
    expect(said(caddyfile)).not.toMatch(/uri\.path|\{path\}|\{uri\}/);
    for (const line of settled.filter((l) => l[0] !== "@as_sent")) expect(line[line.length - 1]).not.toMatch(/[{}]/);
    expect(caddyfile).not.toContain("[backslash]");
    const gate = said(block).split("\n").find((line) => line.startsWith(GATE))!.slice(GATE.length);
    expect(gate).toBe("(?s)^(/|(/\\.*[0-9A-Za-z_~-][0-9A-Za-z._~-]*)+/?)(\\?.*)?$");
    // Plain: it begins with `/`; between the slashes only letters, digits and . _ ~ -; no segment empty, none dots
    // alone; one `/` at the end may be. What follows the first `?` is not looked at, and is not in what is written.
    // (The expression is Go's; `(?s)` there is the flag `s` here.)
    const plain = (target: string) => new RegExp(gate.replace(/^\(\?s\)/, ""), "s").exec(target)?.[1];
    for (const path of ["/", "/v1/meta", "/v1/items/", "/calendar/2026-12", "/x/a.b_c~d-e", "/.well-known/oauth-authorization-server", "/.env", "/a/.b", "/a/..b", "/a/b..", "/a/...x", "/x/MadeUp-Secret_1.svg"]) expect(plain(path), path).toBe(path);
    expect(plain("/v1/items?q=1&next=/../c/x")).toBe("/v1/items");
    expect(plain("/?")).toBe("/");
    expect(plain("/v1/items/?a=1\nb")).toBe("/v1/items/");
    const notPlain = [
      "", "x", "*", "//", "//x", "/x//y", "/x//", "/.", "/..", "/...", "/x/.", "/x/..", "/x/../y", "/x/./y", "/x/.../y",
      "/a%2Fb", "/a%2Fb/../c/x.svg", "/a%2fb/%2e%2e/c/x.svg", "/c//../x.svg", "/v1//../device-codes/x", "/%63/x", "/c/x%2Esvg", "/a%", "/a%zz",
      "/a\\b", "/c\\x", "/a b", "/a;b", "/a:b", "/a@b", "/a+b", "/a,b", "/a=b", "/a&b", "/a!b", "/a*b", "/a'b", "/a(b)", "/a{b}", "/a|b", '/a"b', "/a<b>", "/a\tb", "/a\nb", "/x\n/y", "/é", "/a#b",
      "/made-up/{http.request.header.Authorization}", "http://made-up.example/c/x.svg", "//made-up.example/c/x.svg",
    ];
    for (const target of notPlain) expect(plain(target), JSON.stringify(target)).toBeUndefined();
    const rules = Object.fromEntries([...said(block).matchAll(/^\t(@\w+) path_regexp (\S+)$/gm)].map((m) => [m[1], m[2]]));
    expect(rules).toEqual({
      "@cred_calendar": "(?i)^[/\\\\]+c[/\\\\]",
      "@cred_pairing": "(?i)^[/\\\\]+v1[/\\\\]+device-codes[/\\\\]",
      "@cred_authorisation": "(?i)^[/\\\\]+v1[/\\\\]+oauth[/\\\\]+requests[/\\\\]",
    });
    // A rule is by how the path begins, without regard to case, a `\` taken for a `/`: whatever follows the route's
    // own words is not looked at. It is given the path as Caddy reads one for a matcher (decoded, `.` and `..`
    // resolved, slashes merged). For a plain path that is the path itself, and the application reads the same.
    const fits = (rule: string, path: string) => new RegExp(rules[rule]!.replace(/^\(\?i\)/, ""), "i").test(path);
    for (const path of ["/c/x.svg", "/C/x", "/c/", "/c\\x", "/c/x/more", "/c/" + "x".repeat(5000)]) expect(fits("@cred_calendar", path), path).toBe(true);
    for (const path of ["/c", "/calendar/2026-12", "/v1/c/x", "/item/c"]) expect(fits("@cred_calendar", path), path).toBe(false);
    for (const path of ["/v1/device-codes/ABC-DEF", "/v1/device-codes/ABC-DEF/approve", "/V1/Device-Codes/x", "/v1\\device-codes\\x"]) expect(fits("@cred_pairing", path), path).toBe(true);
    for (const path of ["/v1/device-codes", "/v1/devices/x", "/v1/device-codesx/y"]) expect(fits("@cred_pairing", path), path).toBe(false);
    for (const path of ["/v1/oauth/requests/req_x", "/v1/oauth/requests/req_x/decision", "/V1/OAUTH/REQUESTS/x"]) expect(fits("@cred_authorisation", path), path).toBe(true);
    for (const path of ["/v1/oauth/requests", "/oauth/authorize", "/oauth/token", "/v1/oauth/request/x"]) expect(fits("@cred_authorisation", path), path).toBe(false);
    // Every path of the contract with a parameter that is a credential by its name begins with the words of one of
    // the rules: a new one of that kind is a new rule here, a new case in deploy/proxy-log-check.sh and a new row in
    // the steps. (The signed upload and download addresses carry theirs in the query string, which is never written.)
    const contract = readFileSync("contract/openapi.yaml", "utf8");
    const withOne = [...contract.matchAll(/^ {2}(\/\S*\{\w*(?:secret|code|token|key|sig|password|request_id)\w*\}\S*):$/gim)].map((m) => m[1]!);
    expect(withOne).toEqual([
      "/v1/device-codes/{code}",
      "/v1/device-codes/{code}/request",
      "/v1/device-codes/{code}/approve",
      "/v1/device-codes/{code}/deny",
      "/v1/oauth/requests/{request_id}",
      "/v1/oauth/requests/{request_id}/decision",
      "/c/{secret}.svg",
    ]);
    for (const path of withOne) expect(Object.keys(rules).filter((rule) => fits(rule, path)), path).toHaveLength(1);
    // Such a path as a client sends it, with a credential of the usual letters in it, is plain and begins with one
    // rule's words: the rule, which comes later in `route`, wins over the line that writes a plain path as sent.
    for (const path of withOne) {
      const sent = path.replace(/\{\w+\}/g, "MadeUp-1_2");
      expect(plain(sent), sent).toBe(sent);
      expect(Object.keys(rules).filter((rule) => fits(rule, sent)), sent).toHaveLength(1);
    }
    // The check sends, among the paths that are not plain: ones that leave each of the three places by `..`; ones
    // the application reads as a credential's address and Caddy does not (an encoded slash before `..`, and an
    // empty segment before `..`, which has no `%` in it); and two that name Caddy's placeholders.
    for (const sent of [
      'put "/c/$secret.svg/.." \'[not-plain]\'',
      'put "/a%2Fb/../c/$secret.svg" \'[not-plain]\'',
      'put "/c//../$secret.svg" \'[not-plain]\'',
      'put "/v1/device-codes//../$code" \'[not-plain]\'',
      'put "/v1//../device-codes/$code" \'[not-plain]\'',
      'put "/v1/oauth/requests//../$number" \'[not-plain]\'',
      'put "/v1/oauth//../requests/$number" \'[not-plain]\'',
    ]) expect(check).toContain(sent);
    expect(check).toContain("named='/made-up/{http.request.header.Authorization}/{http.request.uri.query}'");
    expect(check).toContain("named_plain='/made-up/{http.request.header.X-Made-Up}'");
    expect(check).toContain(`check "$(paths '[not-plain]') `);
    expect(steps).toContain("`[not-plain]`");
    // Each rule has its made-up case in the check, and its row in the steps.
    for (const written of ["/c/[cred]", "/v1/device-codes/[cred]", "/v1/oauth/requests/[cred]"]) {
      expect(check, written).toContain(`check "$(paths '${written}')"`);
      expect(check, written).toContain(`check "$(hits '${written}' `);
      expect(steps, written).toContain(`\`${written}\``);
    }
  });

  it("goes to one file in a directory of the host that only the proxy mounts, never to the container's output; the file is the proxy's user's alone", () => {
    expect([...said(caddyfile).matchAll(/^\s*output (.*)$/gm)].map((m) => m[1])).toEqual(["file /var/log/caddy/access.log {"]);
    expect(block).toMatch(/\n\t\t\tmode 0600\n/);
    const proxy = service("app");
    expect(proxy).toContain(
      "      - type: bind\n        source: ${KE_PROXY_LOG_DIR:?set KE_PROXY_LOG_DIR in deploy/.env}\n        target: /var/log/caddy\n        bind:\n          create_host_path: false\n",
    );
    // Its two mounts: the configuration, read-only, and this one. The root of the container stays read-only.
    expect(proxy.match(/- type: bind\n/g)).toHaveLength(2);
    expect(proxy.match(/^ {8}read_only: true$/gm)).toHaveLength(1);
    expect(proxy.match(/^ {4}read_only: true$/gm)).toHaveLength(1);
    // Not a directory of the application's containers, so not one the backup command (a one-off `core`) can see.
    expect(compose.match(/KE_PROXY_LOG_DIR/g)).toHaveLength(2);
    expect(service("x-core")).not.toContain("KE_PROXY_LOG_DIR");
    expect(linesOf(readFileSync("deploy/compose.env.example", "utf8")).find((l) => l.name === "KE_PROXY_LOG_DIR")).toEqual({ name: "KE_PROXY_LOG_DIR", value: "", active: true });
    // A directory the proxy's user cannot write to keeps the proxy from starting: the steps look at it, as deploy/.env
    // names it, before the proxy's container is made again.
    const live = steps.slice(steps.indexOf("### 在已经在跑的部署上打开"), steps.indexOf("### 确认它在工作"));
    const looks = live.indexOf(`sudo stat -c '%a %u:%g %n' "$(sed -n 's/^KE_PROXY_LOG_DIR=//p' deploy/.env | tail -n 1)"`);
    expect(looks).toBeGreaterThan(0);
    expect(live.indexOf("$C up -d --no-deps app")).toBeGreaterThan(looks);
    expect(live).toContain("sudo install -d -o 10001 -g 10001 -m 700 /srv/keepessence/proxy-logs");
  });

  it("a new file at 00:00 every day and at 100 MiB; a rolled-off file goes when its name is 11 days old, so that no line is kept 14 days; at most 30 are kept: the numbers the steps give", () => {
    const writer = /\n\t\toutput file \/var\/log\/caddy\/access\.log \{\n([\s\S]*?)\n\t\t\}\n/.exec(block)![1]!;
    expect(said(writer).split("\n").map((line) => line.trim()).filter(Boolean)).toEqual(["mode 0600", "roll_at 00:00", "roll_size 100MiB", "roll_keep_for 11d", "roll_keep 30", "roll_uncompressed"]);
    // A file is deleted by the time in its name, at a roll: it can be kept until that is `keep` days ago to the
    // millisecond, and then until the next daily roll; and its first line is a day older than its name. So a line
    // lives keep + 2 days at the most, and that has to be less than 14, not 14 give or take a timer's milliseconds.
    const keep = Number(/^\t\t\troll_keep_for (\d+)d$/m.exec(writer)![1]);
    expect(keep + 2).toBeLessThan(14);
    for (const told of ["每天 00:00 UTC", "满 100 MiB", `超过 ${keep} 天`, `最多 ${keep + 2} 天`, "最多留 30 个", "约 3 GiB"]) expect(steps, told).toContain(told);
  });

  it("the health check of the proxy's own container is the one request that is not written", () => {
    expect(block).toMatch(/\n\t@own_check \{\n\t\tpath \/v1\/meta\n\t\tremote_ip 127\.0\.0\.1 ::1\n\t\}\n\tlog_skip @own_check\n/);
    expect(said(caddyfile).match(/log_skip/g)).toHaveLength(1);
    // What is left out is what the health check and the upgrade ask, from where they ask it.
    expect(service("app")).toContain('"http://127.0.0.1:8801/v1/meta"]');
    expect(upgrade).toContain("--header 'x-forwarded-proto: https' http://127.0.0.1:8801/v1/meta");
  });

  it("Caddy's own log, the one docker keeps, leaves the request out of what it says about one that failed", () => {
    const globals = caddyfile.slice(caddyfile.indexOf("\n{\n"), caddyfile.indexOf("\n:8801 {"));
    expect(globals).toMatch(/\n\tlog default \{\n\t\tformat filter \{\n\t\t\twrap json\n\t\t\tfields \{\n\t\t\t\trequest delete\n\t\t\t\}\n\t\t\}\n\t\}\n/);
    // It stays when the access log is switched off, and nothing turns Caddy's debug lines on (they carry requests).
    expect(block).not.toContain("log default");
    expect(said(caddyfile)).not.toMatch(/\bdebug\b/);
  });

  it("switching it off is taking out the lines between the two markers: what is left is the proxy as it is without an access log", () => {
    expect(caddyfile.match(/# The access log: from here/g)).toHaveLength(1);
    expect(caddyfile.match(/# The access log: to here/g)).toHaveLength(1);
    const without = caddyfile.slice(0, from) + caddyfile.slice(to + TO.length);
    expect(said(without)).not.toMatch(/log_append|log_skip|@own_check|output file|\/var\/log|ke_logged_path|path_regexp|vars_regexp|orig_uri|\[cred\]|\[not-plain\]/);
    expect(without).toMatch(/\n\treverse_proxy \{\n\t\t# One line/);
    expect(without).toContain("import /etc/caddy/upstream");
    // The steps give the command that takes exactly those lines out, and the one that makes the proxy read the file.
    expect(steps).toContain("sed -i '/# The access log: from here/,/# The access log: to here/d' deploy/proxy/Caddyfile");
    expect(steps).toContain("$C exec -T app caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile");
  });

  it("deploy/proxy-log-check.sh can be run, takes the image and the two files from the deployment's, and writes nothing into the checkout", () => {
    expect(statSync("deploy/proxy-log-check.sh").mode & 0o111).toBe(0o111);
    expect(check).toContain(`image=$(sed -n 's/^    image: \\(caddy:[^ ]*\\)$/\\1/p' "$here/docker-compose.yml" | head -n 1)`);
    expect(check).toContain('cp "$here/docker-compose.yml" "$work/deploy/docker-compose.yml"');
    expect(check).toContain(`sed -e 's/^\\(\\t\\tlb_try_duration\\) 90s$/\\1 2s/' -e 's/^\\(\\t\\t\\troll_size\\) 100MiB$/\\1 1MiB/' "$here/proxy/Caddyfile" > "$work/deploy/proxy/Caddyfile"`);
    // And the minute of the day at which the copy rolls: 12 hours after the run began, never 00:00 UTC, or the
    // minute after that where it would be the Caddyfile's own (a run across 00:00 UTC failed for it, core#240).
    expect(check).toContain("at=$(( ($(date +%s) / 60 + 720) % 1440 ))");
    expect(check).toContain(`[ "$(printf '%02d:%02d' $((at / 60)) $((at % 60)))" != "$(sed -n 's/^\\t\\t\\troll_at \\([0-9][0-9]:[0-9][0-9]\\)$/\\1/p' "$here/proxy/Caddyfile")" ] || at=$(( (at + 1) % 1440 ))`);
    expect(check).toContain(`sed 's/^\\(\\t\\t\\troll_at\\) [0-9][0-9]:[0-9][0-9]$/\\1 '"$(printf '%02d:%02d' $((at / 60)) $((at % 60)))"'/' "$work/deploy/proxy/Caddyfile" > "$work/Caddyfile"`);
    expect(check).toContain('cat "$work/Caddyfile" > "$work/deploy/proxy/Caddyfile"');
    // The copy differs from the Caddyfile in those three lines and in no other, or the check does not begin.
    expect(check).toContain(`[ "$(diff "$here/proxy/Caddyfile" "$work/deploy/proxy/Caddyfile" | grep -c '^[<>]')" = 6 ] \\\n  || { echo "proxy-log-check: lb_try_duration 90s, roll_size 100MiB and roll_at with a minute of the day (00:00) are not in $here/proxy/Caddyfile, each as one line`);
    // The three lines of the Caddyfile its copy changes are there to be changed; how long a file is kept is read from
    // the Caddyfile and left as it is.
    expect(caddyfile.match(/^\t\tlb_try_duration 90s$/gm)).toHaveLength(1);
    expect(caddyfile.match(/^\t\t\troll_size 100MiB$/gm)).toHaveLength(1);
    expect(caddyfile.match(/^\t\t\troll_at 00:00$/gm)).toHaveLength(1);
    expect(check).toContain(`keep=$(sed -n 's/^\\t\\t\\troll_keep_for \\([0-9][0-9]*\\)d$/\\1/p' "$here/proxy/Caddyfile")`);
    expect(check).not.toMatch(/roll_keep_for[^\n]*\/[^\n]*> "\$work/);
    // $here is read from, never written to: not deploy/.env, not proxy/upstream. A project and a port of its own.
    expect(check).not.toMatch(/>{1,2} ?"?\$here|\$here\/\.env|\$here\/proxy\/upstream|\$here\/app\.env/);
    expect(check).toContain("COMPOSE_PROJECT_NAME=$project");
    expect(check).toContain("KE_PORT=0");
    expect(check).toContain("trap clean EXIT");
    // The line the steps give for counting, on the server, the lines that are not those six things is this script's.
    const shape = /^shape='(.*)'$/m.exec(check)![1]!;
    // (On the server a line the cleaning wrote over is a blank line, which is no line, and spaces before a line
    // are not part of it.)
    expect(steps).toContain(`sudo grep -v '^ *$' /srv/keepessence/proxy-logs/access.log | sed 's/^ *//' | grep -c -v -E '${shape}'\n`);
    // What it cleans with is the deployment's own script, as the host's timer runs it.
    expect(check).toContain('cp "$here/proxy-log-clean.sh" "$work/tools/proxy-log-clean.sh"');
    expect(check).toContain('"$image" sh /tools/proxy-log-clean.sh /srv/proxy-logs');
    // The steps say on which image this was last seen to hold: whoever pins another image changes that sentence too.
    const image = /^ {4}image: (caddy:\S+)$/m.exec(service("app"))![1]!;
    expect(steps).toContain(`代理的访问日志（“代理的访问日志”）在本机核对过（macOS 上的 Docker，linux/arm64，\`${image}\``);
  });

  // With a real docker, on the pinned image. Where there is no docker with the compose plugin this is skipped; in
  // CI there is one, and without it the test fails instead.
  const hasCompose = spawnSync("docker", ["compose", "version"]).status === 0 && spawnSync("docker", ["info"]).status === 0;
  it.skipIf(!hasCompose && !process.env.CI)(
    "run for real with made-up requests: every line of the log is those six things; nothing of a query string, a header, a body or a credential in a path is in the log, in a file rolled off it or in the container's output; after a roll no line of a file of one day is older than 13 x 24 h; after the cleaning no line at all is: while the proxy writes, after it was stopped 20 days, with the access log switched off",
    () => {
      // How long it takes is the machine's: 33 s to 36 s and 42 s to 43 s on two, 189 s and 191 s on a third
      // (deploy/README.md names them). The limit is a little more than twice the slowest of those.
      const r = spawnSync("bash", ["deploy/proxy-log-check.sh"], { encoding: "utf8", timeout: 420_000 });
      const told = `${r.stdout}${r.stderr}`;
      expect(told).toContain("proxy-log-check: all hold, on caddy:");
      expect(told).not.toContain("FAIL");
      expect(r.status, told).toBe(0);
      expect(r.stdout.match(/^ok {4}/gm)).toHaveLength(64);
      // Nothing is left that is only said and not held: the cases the proxy does not keep under 14 days by itself
      // are cleaned here, and no line older than 13 x 24 h is left after it.
      expect(r.stdout).not.toMatch(/^known/m);
      expect(r.stdout.match(/^ok {4}.*no line (in the directory )?is older than 13 x 24 h/gm)!.length).toBeGreaterThanOrEqual(4);
    },
    430_000,
  );
});

describe("the hourly cleaning of the proxy's access log on the host (deploy/proxy-log-clean.sh, its service and timer, deploy/proxy-log-clean-install.sh)", () => {
  const cleaner = readFileSync("deploy/proxy-log-clean.sh", "utf8");
  const unit = readFileSync("deploy/proxy-log-clean.service", "utf8");
  const timer = readFileSync("deploy/proxy-log-clean.timer", "utf8");
  const installer = readFileSync("deploy/proxy-log-clean-install.sh", "utf8");
  /** What a unit file says to systemd: its lines that are not comments, without the two that only describe it. */
  const told = (text: string) => text.split("\n").filter((line) => line && !line.startsWith("#") && !/^(Description|Documentation)=/.test(line));
  const asRoot = process.getuid?.() === 0;
  const SERVICE = "etc/systemd/system/keepessence-proxy-log-clean.service";
  const TIMER = "etc/systemd/system/keepessence-proxy-log-clean.timer";
  const SCRIPT = "usr/local/lib/keepessence/proxy-log-clean.sh";
  const install = (...args: string[]) => spawnSync("sh", ["deploy/proxy-log-clean-install.sh", ...args], { encoding: "utf8" });
  /** Every file under a directory, by its path from there. */
  const filesIn = (root: string, at = ""): string[] =>
    readdirSync(join(root, at), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesIn(root, join(at, e.name)) : [join(at, e.name)])).sort();

  it("a line goes when it is older than 13 x 24 h by its own time, every hour: the hour between two runs fits in the day that is left to 14 x 24 h", () => {
    const older = Number(/^older=(\d+)$/m.exec(cleaner)![1]);
    expect(older).toBe(13 * 24);
    expect(older + 1).toBeLessThan(14 * 24);
    expect(told(timer)).toEqual(["[Unit]", "[Timer]", "OnCalendar=*-*-* *:17:00 UTC", "Persistent=true", "[Install]", "WantedBy=timers.target"]);
    // What the proxy itself keeps a file for is not changed by this, and the steps give both numbers.
    expect(caddyfile.match(/^\t\t\troll_keep_for 11d$/gm)).toHaveLength(1);
    for (const said of ["每小时一次", "超过 13×24 小时的行去掉", "13 天加 1 小时", "`Persistent=true`", "不另起宿主机上的 cron"]) expect(steps, said).toContain(said);
    // The line a run leaves in the journal, as the steps show one: numbers, and nothing of the log.
    const line = /^echo "(proxy-log-clean: \$dir: .*)"$/m.exec(cleaner)![1]!;
    const shown = line.split(/\$\w+/).map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^$\\n]+?");
    expect(steps).toMatch(new RegExp(`^  ${shown}$`, "m"));
    expect(line).toContain("lines older than $older h");
  });

  it("the three scripts can be run by a POSIX sh; the cleaner names every tool it needs and refuses, before it changes anything, to run without one or as root", () => {
    for (const file of ["deploy/proxy-log-clean.sh", "deploy/proxy-log-clean-install.sh", "deploy/proxy-log-clean-check.sh"]) {
      expect(statSync(file).mode & 0o111, file).toBe(0o111);
      const text = readFileSync(file, "utf8");
      expect(text.startsWith("#!/bin/sh\n"), file).toBe(true);
      expect(text, file).not.toMatch(/\[\[ |<<<|\blocal \w|\bdeclare\b|\bpipefail\b/);
    }
    const needs = /^for tool in ([\w ]+); do$/m.exec(cleaner)![1]!.split(" ");
    expect(needs).toEqual(["awk", "tr", "dd", "tail", "head", "cksum", "wc", "find", "ls", "id", "date", "rm", "mv"]);
    expect(cleaner).toContain(`# Needs: a POSIX sh, awk (with fflush), ${needs.slice(1, -1).join(", ")}, mv; and for\n# access.log a /proc/self/fd as Linux has it.`);
    expect(steps).toContain(`\`awk\`（要有 \`fflush\`），${needs.slice(1).map((tool) => `\`${tool}\``).join("、")}，Linux 的 \`/proc/self/fd\``);
    const first = cleaner.indexOf("for tool in ");
    expect(cleaner.indexOf('[ "$(id -u)" != 0 ] || refuse "not as root: as the user the log belongs to"')).toBeGreaterThan(first);
    // Nothing is removed, moved or written before those two.
    expect(cleaner.slice(0, first)).not.toMatch(/^\s*(rm|mv|dd|exec) /m);
    // It is told nothing of the deployment but the directory: no docker, no deploy/.env, no checkout.
    expect(cleaner.split("\n").filter((l) => !l.startsWith("#")).join("\n")).not.toMatch(/docker|\.env\b|KE_[A-Z_]+|systemctl/);
  });

  it("the service runs the installed copy on one directory, as the log's user by number and not as root, with nothing else to write to and no network", () => {
    const service = told(unit);
    expect(service.filter((line) => line.startsWith("Exec"))).toEqual([
      "ExecStart=/usr/bin/setpriv --reuid=@UID@ --regid=@GID@ --clear-groups /bin/sh /usr/local/lib/keepessence/proxy-log-clean.sh @DIRECTORY@",
    ]);
    // The user by number: systemd's own User= wants an entry in the host's user database, which the proxy's user
    // does not need (the steps: "容器是怎么跑的").
    expect(service.filter((line) => /^(User|Group|DynamicUser|SupplementaryGroups)=/.test(line))).toEqual([]);
    for (const line of [
      "Type=oneshot", "TimeoutStartSec=15min", "UMask=0077", "IgnoreSIGPIPE=no",
      "ProtectSystem=strict", "ProtectHome=read-only", "ReadOnlyPaths=-/run -/dev/shm -/dev/mqueue", "ReadWritePaths=@DIRECTORY@",
      "PrivateTmp=yes", "PrivateDevices=yes", "PrivateNetwork=yes",
      "CapabilityBoundingSet=CAP_SETUID CAP_SETGID", "AmbientCapabilities=", "NoNewPrivileges=yes",
      "ProtectKernelTunables=yes", "ProtectKernelModules=yes", "ProtectControlGroups=yes",
      "RestrictSUIDSGID=yes", "RestrictRealtime=yes", "RestrictNamespaces=yes", "LockPersonality=yes",
    ]) expect(service, line).toContain(line);
    expect(service.filter((line) => line.startsWith("ReadWritePaths="))).toHaveLength(1);
    // Nothing of the checkout or of deploy/.env: switching the proxy's log off or going back a commit leaves it.
    expect(service.join("\n")).not.toMatch(/EnvironmentFile|Environment=|WorkingDirectory|\.env\b|deploy\//);
    expect([...new Set(service.join("\n").match(/@[A-Z]+@/g))].sort()).toEqual(["@DIRECTORY@", "@GID@", "@UID@"]);
    // The path in the service is the one the installer copies the script to; the installer wants setpriv there.
    expect(installer).toContain("lib=/usr/local/lib/keepessence\n");
    expect(installer).toContain('mv -f "$root$lib/proxy-log-clean.sh.new" "$root$lib/proxy-log-clean.sh"');
    expect(installer).toContain('[ "$remove" = 1 ] || [ -x /usr/bin/setpriv ] || stop ');
    expect(installer).toContain("umask 022\n");
  });

  it.skipIf(asRoot)("the installer writes three files and no other: the script's copy, the service with the directory and its owner's uid and gid in it, the timer; it refuses what it should not be given; --remove takes the three away", () => {
    const top = mkdtempSync(join(tmpdir(), "ke-clean-install-"));
    try {
      const root = join(top, "root");
      const dir = join(top, "proxy-logs");
      mkdirSync(root);
      mkdirSync(dir);
      mkdirSync(join(top, "with space"));
      symlinkSync(dir, join(top, "link"));
      writeFileSync(join(dir, "access.log"), "");
      const r = install("--root", root, dir);
      expect(r.status, r.stderr).toBe(0);
      expect(filesIn(root)).toEqual([SERVICE, TIMER, SCRIPT]);
      expect(readFileSync(join(root, SCRIPT), "utf8")).toBe(cleaner);
      expect(readFileSync(join(root, TIMER), "utf8")).toBe(timer);
      const { uid, gid } = statSync(dir);
      const rendered = readFileSync(join(root, SERVICE), "utf8");
      expect(rendered).toBe(unit.replaceAll("@DIRECTORY@", dir).replaceAll("@UID@", String(uid)).replaceAll("@GID@", String(gid)));
      expect(rendered).toContain(`ExecStart=/usr/bin/setpriv --reuid=${uid} --regid=${gid} --clear-groups /bin/sh /usr/local/lib/keepessence/proxy-log-clean.sh ${dir}\n`);
      expect(rendered).toContain(`ReadWritePaths=${dir}\n`);
      expect(told(rendered).join("\n")).not.toMatch(/@[A-Z]+@/);
      expect([SCRIPT, SERVICE, TIMER].map((f) => (statSync(join(root, f)).mode & 0o777).toString(8))).toEqual(["755", "644", "644"]);
      // Twice is the same as once.
      expect(install("--root", root, dir).status).toBe(0);
      expect(filesIn(root)).toEqual([SERVICE, TIMER, SCRIPT]);
      expect(readFileSync(join(root, SERVICE), "utf8")).toBe(rendered);
      // What it refuses, with a word why, a status of 1 and nothing written.
      const refused: [string, string[]][] = [
        ["a path that is not absolute", ["--root", root, "proxy-logs"]],
        ["a directory that is not there", ["--root", root, join(top, "not-there")]],
        ["a name with a space in it", ["--root", root, join(top, "with space")]],
        ["a link", ["--root", root, join(top, "link")]],
        ["a / at the end", ["--root", root, `${dir}/`]],
        ["a directory of root's", ["--root", root, "/usr"]],
        ["two directories", ["--root", root, dir, dir]],
        ["no directory", ["--root", root]],
        ["--remove with a directory", ["--root", root, "--remove", dir]],
        ["--root with nothing after it", ["--root", "", dir]],
        ["--root that is not absolute", ["--root", "root", dir]],
        ["an option it does not know", ["--root", root, "--all", dir]],
      ];
      for (const [why, args] of refused) {
        const no = install(...args);
        expect(no.status, why).toBe(1);
        expect(no.stdout, why).toBe("");
        expect(no.stderr, why).toMatch(/^proxy-log-clean-install: \S/);
      }
      expect(install("--root", root, "/usr").stderr).toContain("belongs to root");
      expect(filesIn(root)).toEqual([SERVICE, TIMER, SCRIPT]);
      expect(readFileSync(join(root, SERVICE), "utf8")).toBe(rendered);
      // Taking it off: the three files, and the log as it is.
      const off = install("--root", root, "--remove");
      expect(off.status, off.stderr).toBe(0);
      expect(filesIn(root)).toEqual([]);
      expect(readdirSync(dir)).toEqual(["access.log"]);
      expect(install("--root", root, "--remove").status).toBe(0);
      // And with them what an install that was cut off between its copy and its rename left beside the script.
      expect(install("--root", root, dir).status).toBe(0);
      writeFileSync(join(root, `${SCRIPT}.new`), cleaner);
      expect(install("--root", root, "--remove").status).toBe(0);
      expect(filesIn(root)).toEqual([]);
      expect(existsSync(join(root, "usr/local/lib/keepessence"))).toBe(false);
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
    // On the host it is root's to run, asks systemd to read the units, runs the service once and only then turns
    // the timer on; a first run that does not end well leaves the timer off. The steps give the two commands.
    const live = installer.slice(installer.indexOf("\nsystemctl daemon-reload\n# One run now"));
    expect(live.indexOf('if ! systemctl start "$name.service"; then')).toBeGreaterThan(0);
    expect(live.indexOf('systemctl disable --now "$name.timer" 2> /dev/null || true')).toBeGreaterThan(live.indexOf('if ! systemctl start "$name.service"; then'));
    expect(live.indexOf('systemctl enable --now "$name.timer"')).toBeGreaterThan(live.indexOf("\nfi\n"));
    expect(installer).toContain('[ "$(id -u)" = 0 ] || stop "as root: sudo $0 …"');
    expect(steps).toContain("sudo deploy/proxy-log-clean-install.sh /srv/keepessence/proxy-logs\n");
    expect(steps).toContain("sudo deploy/proxy-log-clean-install.sh --remove ");
    for (const path of [SCRIPT, SERVICE, TIMER]) expect(steps, path).toContain(`\`/${path}\``);
  });

  // Where systemd-analyze is (a Linux with systemd; CI has one): the units as the installer writes them are read by
  // systemd itself, and it has nothing to say about them. That it would say something is seen on a copy with a key
  // it does not know; where it says nothing about that either, it cannot read units here and this proves nothing.
  const hasAnalyze = spawnSync("systemd-analyze", ["--version"]).status === 0;
  it.skipIf(asRoot || !hasAnalyze)("systemd reads the service and the timer as they are installed, and has nothing to say about either", () => {
    const top = mkdtempSync(join(tmpdir(), "ke-clean-verify-"));
    try {
      const dir = join(top, "proxy-logs");
      mkdirSync(dir);
      expect(install("--root", top, dir).status).toBe(0);
      const verify = (...files: string[]) => {
        const r = spawnSync("systemd-analyze", ["verify", ...files], { encoding: "utf8", timeout: 60_000 });
        return `${r.stdout}${r.stderr}`;
      };
      const wrong = join(top, "wrong");
      mkdirSync(wrong);
      writeFileSync(join(wrong, "keepessence-proxy-log-clean.service"), readFileSync(join(top, SERVICE), "utf8").replace("\nType=oneshot\n", "\nType=oneshot\nMadeUpKey=1\n"));
      if (!verify(join(wrong, "keepessence-proxy-log-clean.service")).includes("MadeUpKey")) return;
      expect(verify(join(top, SERVICE), join(top, TIMER))).not.toMatch(/keepessence-proxy-log-clean/);
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  });

  // The cleaner itself, on made-up files in a temporary directory: no docker, no proxy. As root it only refuses.
  it.skipIf(asRoot)(
    "run for real on made-up files: what is too old goes and what is not stays, byte for byte, in files rolled off and in access.log; nothing else in the directory is touched",
    () => {
      const r = spawnSync("sh", ["deploy/proxy-log-clean-check.sh"], { encoding: "utf8", timeout: 170_000 });
      const out = `${r.stdout}${r.stderr}`;
      expect(out).not.toContain("FAIL");
      expect(r.status, out).toBe(0);
      const last = r.stdout.trim().split("\n").pop()!;
      expect(last).toMatch(/^proxy-log-clean-check: all hold, with \S/);
      // What it checks of access.log needs Linux's /proc/self/fd, as the cleaner does there: CI has it.
      if (existsSync("/proc/self/fd/0")) {
        expect(r.stdout.match(/^ok {4}/gm)).toHaveLength(49);
        expect(last).not.toContain("NOT made");
      } else {
        expect(process.env.CI, "CI runs on Linux").toBeFalsy();
        expect(r.stdout.match(/^ok {4}/gm)).toHaveLength(30);
        expect(last).toContain("19 checks of access.log were NOT made: there is no /proc/self/fd here");
      }
    },
    180_000,
  );
});

describe("deploy/upgrade.sh", () => {
  it("can be run, and changes deploy/.env only after the new one serves", () => {
    expect(statSync("deploy/upgrade.sh").mode & 0o111).toBe(0o111);
    const main = upgrade.slice(upgrade.indexOf("\nold=$(live)"));
    expect(main.indexOf("through_the_proxy ||")).toBeGreaterThan(0);
    expect(main.indexOf('lines=("KE_TAG=$tag" "COMPOSE_PROFILES=$profiles")')).toBeGreaterThan(main.indexOf("through_the_proxy ||"));
    expect(main.indexOf('env_write "${lines[@]}"')).toBeGreaterThan(main.indexOf('lines=("KE_TAG=$tag"'));
    // The tag is written in that one place. (The colour alone is also written when a stop-first upgrade fell back
    // to the image before, which then runs in the other colour.)
    expect(upgrade.match(/KE_TAG=\$tag"/g)).toHaveLength(1);
    expect(upgrade.match(/^\s*env_write /gm)).toHaveLength(2);
    // And with it the tag, only when the image that took over is not the one deploy/.env named.
    expect(upgrade).toContain('back=("COMPOSE_PROFILES=$(profiles_with "$new")")');
    expect(upgrade).toContain('if [ "$before" != "$was" ]; then back+=("KE_TAG=$before")');
    expect(upgrade).toContain('env_write "${back[@]}"');
    // The file is never changed where it lies, line by line: a copy, written to the disk, takes its name.
    const commands = upgrade.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
    expect(commands).not.toMatch(/sed -i|>> ?"\$envfile"|> ?"\$envfile"/);
    const write = /\nenv_write\(\) \{\n([\s\S]*?)\n\}\n/.exec(upgrade)![1]!;
    expect(write).toContain("local copy=$here/.env.upgrade-new");
    expect(write.indexOf('sync "$copy"')).toBeGreaterThan(write.indexOf('>> "$copy"'));
    expect(write.indexOf('mv -f "$copy" "$envfile"')).toBeGreaterThan(write.indexOf('sync "$copy"'));
    expect(write.match(/"\$envfile"/g)).toHaveLength(4); // the mode, the owner, what is read, the name it takes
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
    expect(stopFirst).toMatch(/\n    if ! point "\$new"; then\n(      [^\n]*\n)+    fi\n    held_since=\$SECONDS\n/);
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
// deploy/upgrade.sh and deploy/web.sh take their locks with flock, which the server's host has (util-linux) and a
// Mac does not. Every test that runs one of the two scripts is skipped where there is no flock, and counted as
// skipped; on Linux nothing changes.
const hasFlock = spawnSync("flock", ["--version"]).status === 0;
/** What a fetch left of its temporary directory, wherever it made it by default. */
const leftBy = (s: { root: string }) => readdirSync(s.root).filter((f) => f.startsWith(".web-fetch."));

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
  writeFileSync(join(root, "deploy/proxy/Caddyfile"), "");
  for (const f of ["web.sh", "upgrade.sh"]) {
    copyFileSync(join("deploy", f), join(root, "deploy", f));
    chmodSync(join(root, "deploy", f), 0o755);
  }
  const envFile = join(root, "deploy/.env");
  writeFileSync(envFile, `KE_TAG=abc1234\nKE_UID=10001\nKE_GID=10001\nKE_DATA_DIR=${root}/data\nKE_WEB_DIR=${root}/web\nKE_BACKUP_DIR=${root}/backups\n`);
  writeFileSync(join(root, "deploy/app.env"), "");
  // The stand-in writes down each call and succeeds, silent, except:
  //   - `docker run` of the step that puts a build in place ends with $INSTALL_STATUS
  //   - `docker run … --entrypoint node <image> …` (the check of version.json) runs this machine's node on the
  //     same arguments and input: the check is the script's own, run for real
  //   - with $RELEASES_REAL set, `docker run … --entrypoint sh <image> -c <script>` runs that script for real,
  //     with -e NAME=VALUE in its environment and that directory where the script says /releases
  //   - `compose … up` ends with $UP_STATUS; asked for a container's state it says running, for its image the proxy's
  writeFileSync(
    join(root, "bin/docker"),
    `#!/bin/sh
printf '%s\\n' "$(echo "$*" | tr '\\n' ' ')" >> "$DOCKER_CALLS"
case "$*" in
  *"cp -R /build"*) exit "\${INSTALL_STATUS:-0}" ;;
  *"--entrypoint node "*)
    while [ $# -gt 0 ]; do
      case "$1" in keepessence-core:*) shift; exec node "$@" ;; esac
      shift
    done ;;
  *"--entrypoint sh "*)
    if [ -n "\${RELEASES_REAL:-}" ]; then
      while [ $# -gt 1 ]; do
        case "$1" in -e) export "$2"; shift ;; esac
        shift
      done
      exec sh -c "$(printf '%s' "$1" | sed "s|/releases|$RELEASES_REAL|g")"
    fi ;;
  "compose "*" up -d "*) exit "\${UP_STATUS:-0}" ;;
  "ps -aq") [ -z "\${PS_IDS:-}" ] || echo "$PS_IDS" ;;
  "inspect --format {{\\$n := .Name}}"*)
    [ -z "\${INSPECT_DOWN:-}" ] || { echo "\${INSPECT_SAYS:-Cannot connect to the Docker daemon at unix:///var/run/docker.sock}" >&2; exit 1; }
    shift 3
    failed=0
    for id; do
      case " \${GONE:-} " in *" $id "*) echo "\${GONE_SAYS:-Error response from daemon: No such object}: $id" >&2; failed=1; continue ;; esac
      [ ! -f "$MOUNTS/$id" ] || printf '/name-%s\t%s\n' "$id" "$(cat "$MOUNTS/$id")"
    done
    exit $failed ;;
  "compose "*" ps -a --format "*) echo running ;;
  "compose "*" ps -a -q "*) for svc; do :; done; echo "id-$svc" ;;
  "inspect --format {{.Config.Image}} id-app") echo caddy:2 ;;
  "inspect --format {{.Config.Image}} "*) echo keepessence-core:abc1234 ;;
esac
exit 0
`,
  );
  chmodSync(join(root, "bin/docker"), 0o755);
  // chown and sync as they are, unless a test says that they fail: a file that cannot be given to its owner
  // ($CHOWN_REFUSED), a disk that is full ($SYNC_FAILS). Each call of chown is written down.
  for (const [name, fails, says] of [["chown", "CHOWN_REFUSED", "Operation not permitted"], ["sync", "SYNC_FAILS", "No space left on device"]] as const) {
    const real = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(root, "bin", name), `#!/bin/sh\necho "$*" >> "$STAGE_ROOT/${name}-calls"\n[ -z "\${${fails}:-}" ] || { echo "${name}: ${says}" >&2; exit 1; }\nexec ${real} "$@"\n`);
    chmodSync(join(root, "bin", name), 0o755);
  }
  mkdirSync(join(root, "mounts"));
  const log = join(root, "docker-calls");
  return {
    root,
    envFile,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
    run: (script, args, more = {}) => {
      const r = spawnSync("bash", [join(root, "deploy", script), ...args], {
        encoding: "utf8",
        env: { PATH: `${join(root, "bin")}:${process.env.PATH}`, TMPDIR: join(root, "tmp"), DOCKER_CALLS: log, STAGE_ROOT: root, MOUNTS: join(root, "mounts"), KE_WEB_DOWNLOAD: `file://${root}/downloads`, ...more },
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
    expect(end.indexOf('lines+=("KE_WEB_DIR=$web")')).toBeGreaterThan(end.indexOf('lines=("KE_TAG=$tag"'));
    expect(end.indexOf('env_write "${lines[@]}"')).toBeGreaterThan(end.indexOf('lines+=("KE_WEB_DIR=$web")'));
    expect(upgrade.match(/"KE_WEB_DIR=\$web"/g)).toHaveLength(1);
    expect(upgrade.match(/"KE_WEB_DIR_BEFORE=\$web_was"/g)).toHaveLength(1);
    // Every `die` of a new one that did not come up is before that place: none of them is followed by the write.
    // The two after it: the proxy that does not answer, and the write itself that failed.
    expect(end.match(/\bdie\b/g)).toHaveLength(2);
    expect(end).toContain('env_write "${lines[@]}" || die "THE SWITCH IS DONE');
    // The new container gets the directory through the environment, as it gets the tag.
    expect(upgrade).toContain('if [ -n "$web" ]; then export KE_WEB_DIR=$web; fi');
    expect(upgrade.indexOf("export KE_WEB_DIR=$web")).toBeLessThan(upgrade.indexOf("\nold=$(live)"));
  });

  // core-blue serves; the stand-in docker starts core-green, which answers at once.
  const serving = (s: Stage, env: string) => {
    writeFileSync(join(s.root, "deploy/proxy/upstream"), "to core-blue:8801\n");
    writeFileSync(s.envFile, env);
    chmodSync(s.envFile, 0o640);
  };
  const acted = (s: Stage) => s.calls().filter((c) => / (up|stop|start|exec|run|reload) /.test(` ${c} `));

  it.skipIf(!hasFlock)("after the switch deploy/.env is replaced once, by a copy with all four lines: every other line as it was, the mode kept, values written as they are", () => {
    const s = stage();
    // Other lines hold what sed would read as more than text; a line without a newline at the end; a comment
    // that looks like one of the names.
    const other = "# KE_WEB_DIR=/not/this/one\nKE_UID=10001\nKE_NOTE=a|b&c \\1 d\nKE_PORT=8811";
    serving(s, `KE_TAG=abc1234\nCOMPOSE_PROFILES=blue,a&b|c\nKE_WEB_DIR=/srv/web-releases/v1.2.2\n${other}`);
    const inode = statSync(s.envFile).ino;
    const r = s.run("upgrade.sh", ["--web", "/srv/web-releases/v1.2.3", "def5678"], { KE_UPGRADE_DRAIN: "0" });
    expect([r.status, r.err]).toEqual([0, ""]);
    expect(readFileSync(s.envFile, "utf8")).toBe(
      `KE_TAG=def5678\nCOMPOSE_PROFILES=green,a&b|c,tunnel\nKE_WEB_DIR=/srv/web-releases/v1.2.3\n${other}\nKE_WEB_DIR_BEFORE=/srv/web-releases/v1.2.2\n`,
    );
    // Another file under the same name (one rename), with the mode the file had; no copy is left beside it.
    expect(statSync(s.envFile).ino).not.toBe(inode);
    expect(statSync(s.envFile).mode & 0o777).toBe(0o640);
    expect(readdirSync(join(s.root, "deploy")).filter((f) => f.startsWith(".env"))).toEqual([".env"]);
    // The new one was started and the proxy moved before the file was touched.
    expect(acted(s).some((c) => c.includes("up -d --no-deps --force-recreate core-green"))).toBe(true);
    expect(readFileSync(join(s.root, "deploy/proxy/upstream"), "utf8")).toBe("to core-green:8801\n");

    // Going back: the two directories change places, each line written where it stands.
    const back = s.run("upgrade.sh", ["--web", "/srv/web-releases/v1.2.2"], { KE_UPGRADE_DRAIN: "0" });
    expect([back.status, back.err]).toEqual([0, ""]);
    expect(readFileSync(s.envFile, "utf8")).toBe(
      `KE_TAG=def5678\nCOMPOSE_PROFILES=blue,a&b|c,tunnel\nKE_WEB_DIR=/srv/web-releases/v1.2.2\n${other}\nKE_WEB_DIR_BEFORE=/srv/web-releases/v1.2.3\n`,
    );
  });

  it.skipIf(!hasFlock)("a KE_WEB_DIR in deploy/.env that is not a path by the rule of --web is refused before anything is touched", () => {
    for (const was of ["/srv/x|y", "/srv/x&y", "/srv/web releases/v1", "/srv/web/", "/srv/web/.", "/srv/../web", "web", "/srv/$(id)", "/srv/x\\1"]) {
      const s = stage();
      const env = `KE_TAG=abc1234\nKE_UID=10001\nCOMPOSE_PROFILES=blue\nKE_WEB_DIR=${was}\n`;
      serving(s, env);
      const r = s.run("upgrade.sh", ["--web", "/srv/web-releases/v1.2.3"], { KE_UPGRADE_DRAIN: "0" });
      expect([was, r.status]).toEqual([was, 1]);
      expect(r.err).toContain(`KE_WEB_DIR of ${s.envFile} is "${was}", which is not an absolute path`);
      expect(r.err).toContain("Nothing was changed");
      expect([was, acted(s)]).toEqual([was, []]);
      expect(readFileSync(s.envFile, "utf8")).toBe(env);
      expect(readFileSync(join(s.root, "deploy/proxy/upstream"), "utf8")).toBe("to core-blue:8801\n");
      // Without --web that line is not written again and an upgrade of the image goes on as before.
      const plain = s.run("upgrade.sh", [], { KE_UPGRADE_DRAIN: "0" });
      expect([was, plain.status, plain.err]).toEqual([was, 0, ""]);
      expect(readFileSync(s.envFile, "utf8")).toBe(`KE_TAG=abc1234\nKE_UID=10001\nCOMPOSE_PROFILES=green,tunnel\nKE_WEB_DIR=${was}\n`);
    }
    // No directory before (the first one ever): nothing to keep, nothing to refuse.
    const s = stage();
    serving(s, "KE_TAG=abc1234\nCOMPOSE_PROFILES=blue\n");
    expect(s.run("upgrade.sh", ["--web", "/srv/web-releases/v1.2.3"], { KE_UPGRADE_DRAIN: "0" }).status).toBe(0);
    expect(readFileSync(s.envFile, "utf8")).toBe("KE_TAG=abc1234\nCOMPOSE_PROFILES=green,tunnel\nKE_WEB_DIR=/srv/web-releases/v1.2.3\n");
  });

  it.skipIf(!hasFlock)("a deploy/.env that could not be replaced at the end is refused at the start", () => {
    if (process.getuid?.() === 0) return; // root may write anywhere
    const s = stage();
    serving(s, "KE_TAG=abc1234\nCOMPOSE_PROFILES=blue\nKE_WEB_DIR=/srv/web\n");
    chmodSync(s.envFile, 0o440);
    const r = s.run("upgrade.sh", ["--web", "/srv/web-releases/v1.2.3"]);
    expect([r.status, r.err]).toEqual([1, expect.stringContaining("cannot be written by")]);
    expect(acted(s)).toEqual([]);
  });

  it.skipIf(!hasFlock)("deploy/.env keeps its owner and group: a file whoever runs this cannot give to them, or a symbolic link, is refused before anything is touched", () => {
    const env = "KE_TAG=abc1234\nCOMPOSE_PROFILES=blue\nKE_WEB_DIR=/srv/web\n";
    // The copy is given the file's owner and group, by reference, and the script asks whether that worked.
    const ok = stage();
    serving(ok, env);
    expect(ok.run("upgrade.sh", ["--web", "/srv/web-releases/v1.2.3"], { KE_UPGRADE_DRAIN: "0" }).status).toBe(0);
    const given = readFileSync(join(ok.root, "chown-calls"), "utf8").split("\n").filter(Boolean);
    // Once to find out, at the start, and once for the copy that takes the file's name.
    expect(given).toEqual([`--reference=${ok.envFile} ${ok.envFile}.upgrade-new`, `--reference=${ok.envFile} ${ok.envFile}.upgrade-new`]);
    expect(upgrade).not.toMatch(/chown[^\n]*\|\| true/);

    const s = stage();
    serving(s, env);
    for (const args of [["--web", "/srv/web-releases/v1.2.3"], ["def5678"], ["--stop-first", "def5678"]]) {
      const r = s.run("upgrade.sh", args, { CHOWN_REFUSED: "1" });
      expect([args, r.status, r.out]).toEqual([args, 1, ""]);
      expect(r.err).toMatch(/deploy\/\.env belongs to \d+:\d+, and \S+ \(\d+:\d+\) cannot give a file to that owner and group/);
      expect(r.err).toContain("Nothing was changed");
    }
    expect(acted(s)).toEqual([]);
    expect(readFileSync(s.envFile, "utf8")).toBe(env);
    expect(readdirSync(join(s.root, "deploy")).filter((f) => f.startsWith(".env"))).toEqual([".env"]);

    // A link: a rename would put a file in its place. Refused, and it is still the link.
    const l = stage();
    serving(l, env);
    const kept = join(l.root, "kept.env");
    writeFileSync(kept, env);
    rmSync(l.envFile);
    symlinkSync(kept, l.envFile);
    const r = l.run("upgrade.sh", ["--web", "/srv/web-releases/v1.2.3"]);
    expect([r.status, r.out]).toEqual([1, ""]);
    expect(r.err).toContain("deploy/.env is a symbolic link");
    expect(r.err).toContain("Nothing was changed");
    expect(acted(l)).toEqual([]);
    expect(lstatSync(l.envFile).isSymbolicLink()).toBe(true);
    expect(readFileSync(kept, "utf8")).toBe(env);
  });

  it.skipIf(!hasFlock)("the switch is done and deploy/.env could not be written (a disk that is full): it says so, with what to do, and the same command again writes it", () => {
    const s = stage();
    const env = "KE_TAG=abc1234\nCOMPOSE_PROFILES=blue\nKE_WEB_DIR=/srv/web-releases/v1.2.2\n";
    serving(s, env);
    const r = s.run("upgrade.sh", ["--web", "/srv/web-releases/v1.2.3", "def5678"], { KE_UPGRADE_DRAIN: "0", SYNC_FAILS: "1" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("sync: No space left on device");
    expect(r.err).toContain("upgrade: THE SWITCH IS DONE: core-green serves keepessence-core:def5678 with the web app of /srv/web-releases/v1.2.3, and core-blue is stopped");
    expect(r.err).toContain("deploy/.env could not be written");
    expect(r.err).toContain("KE_TAG=def5678 COMPOSE_PROFILES=green,tunnel KE_WEB_DIR_BEFORE=/srv/web-releases/v1.2.2 KE_WEB_DIR=/srv/web-releases/v1.2.3 are not in it");
    expect(r.err).toContain("run the same command again");
    expect(r.out).not.toContain("done:");
    // The file is whole and as it was; no copy is left; the proxy is on the new one.
    expect(readFileSync(s.envFile, "utf8")).toBe(env);
    expect(readdirSync(join(s.root, "deploy")).filter((f) => f.startsWith(".env"))).toEqual([".env"]);
    expect(readFileSync(join(s.root, "deploy/proxy/upstream"), "utf8")).toBe("to core-green:8801\n");
    // The same command again, with room on the disk.
    const again = s.run("upgrade.sh", ["--web", "/srv/web-releases/v1.2.3", "def5678"], { KE_UPGRADE_DRAIN: "0" });
    expect([again.status, again.err]).toEqual([0, ""]);
    expect(readFileSync(s.envFile, "utf8")).toBe("KE_TAG=def5678\nCOMPOSE_PROFILES=blue,tunnel\nKE_WEB_DIR=/srv/web-releases/v1.2.3\nKE_WEB_DIR_BEFORE=/srv/web-releases/v1.2.2\n");
  });

  it.skipIf(!hasFlock)("docker refuses to start the new one (the directory is not there): it ends saying that nothing was changed", () => {
    const s = stage();
    const env = "KE_TAG=abc1234\nCOMPOSE_PROFILES=blue\nKE_WEB_DIR=/srv/web\n";
    serving(s, env);
    const r = s.run("upgrade.sh", ["--web", "/srv/web-releases/v9.9.9"], { UP_STATUS: "1" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("core-green could not be started on abc1234 with the web app of /srv/web-releases/v9.9.9");
    expect(r.err).toContain("core-blue (abc1234) served all along; nothing was changed");
    expect(readFileSync(s.envFile, "utf8")).toBe(env);
    expect(readFileSync(join(s.root, "deploy/proxy/upstream"), "utf8")).toBe("to core-blue:8801\n");
    expect(acted(s).filter((c) => c.includes(" stop ")).map((c) => c.trim().split(" ").pop())).toEqual(["core-green"]);
  });

  it.skipIf(!hasFlock)("is refused with --stop-first, and for the move from the layout before the proxy, before anything is touched", () => {
    const refusal = upgrade.indexOf('if [ -n "$web" ] && [ "$stop_first" = 1 ]; then');
    expect(refusal).toBeGreaterThan(upgrade.indexOf("legacy=1; stop_first=1"));
    // Nothing is started, stopped or moved before it: the first of those is further down.
    for (const act of ["start_new\n", "compose stop", 'point "$new"', 'write_upstream "$new" || ']) {
      expect(upgrade.indexOf(act, upgrade.indexOf("\nold=$(live)"))).toBeGreaterThan(refusal);
    }
    const s = stage();
    const before = readFileSync(s.envFile, "utf8");
    const r = s.run("upgrade.sh", ["--stop-first", "--web", "/srv/web-releases/v1.2.3"]);
    expect([r.status, r.err]).toEqual([1, expect.stringContaining("--web and --stop-first do not go together")]);
    expect(s.calls().filter((c) => / (up|stop|start|exec|run) /.test(` ${c} `))).toEqual([]);
    expect(readFileSync(s.envFile, "utf8")).toBe(before);
  });

  it.skipIf(!hasFlock)("takes an absolute path that is nothing but a path, and says so before anything else", () => {
    const s = stage();
    for (const dir of ["web-releases/v1.2.3", "/srv/web releases/v1", "/srv/x|y", "/srv/x&y", "/srv/$HOME", "/srv/x/", "/", "--stop-first", "/srv/web-releases/v1.2.3/.", "/srv/./web", "/srv/web-releases/../x", "/..", "/srv/.."]) {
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

  it.skipIf(!hasCurl || !hasFlock)("fetch: a build whose SHA-256 and content are right is handed over to be put in web-releases/<tag>, as 10001", () => {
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
    expect(leftBy(s)).toEqual([]);
    // version.json went to node of the application's image on its input: no network, nothing mounted.
    const check = s.calls().filter((c) => c.includes("--entrypoint node"));
    expect(check).toHaveLength(1);
    expect(check[0]).toContain("run --rm -i --network none --read-only --cap-drop ALL --user 10001:10001 --entrypoint node keepessence-core:abc1234 -e");
    expect(check[0]).not.toMatch(/--mount|-v /);
  });

  it.skipIf(!hasCurl || !hasFlock)("fetch: works beside web-releases, or where KE_WEB_TMP says, never in the system's temporary directory; what a killed fetch left is removed", () => {
    const s = stage();
    const sha = s.release("v1.2.3", BUILD);
    // Left by a fetch that was killed, with a folder nobody may enter.
    mkdirSync(join(s.root, ".web-fetch.killed/build/assets"), { recursive: true });
    chmodSync(join(s.root, ".web-fetch.killed/build"), 0o000);
    expect(s.run("web.sh", ["fetch", "v1.2.3", sha]).status).toBe(0);
    const mounted = (c: string) => /type=bind,source=(\S+)\/build,target=\/build,readonly/.exec(c)![1]!;
    const first = mounted(s.calls().filter((c) => c.includes("cp -R /build"))[0]!);
    expect(dirname(first)).toBe(s.root); // beside web-releases
    expect(leftBy(s)).toEqual([]);
    const elsewhere = join(s.root, "elsewhere");
    mkdirSync(elsewhere);
    expect(s.run("web.sh", ["fetch", "v1.2.3", sha], { KE_WEB_TMP: elsewhere }).status).toBe(0);
    expect(dirname(mounted(s.calls().filter((c) => c.includes("cp -R /build"))[1]!))).toBe(elsewhere);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(readdirSync(join(s.root, "tmp"))).toEqual([]);
    const none = s.run("web.sh", ["fetch", "v1.2.3", sha], { KE_WEB_TMP: join(s.root, "not-there") });
    expect([none.status, none.err]).toEqual([1, expect.stringContaining("KE_WEB_TMP")]);
  });

  it.skipIf(!hasCurl || !hasFlock)("fetch: a package larger than the limit, packed or unpacked, is refused before anything of it is unpacked; a folder of mode 000 in it is no obstacle to the checks or to cleaning up", () => {
    const s = stage();
    const big = { ...BUILD, "assets/big.bin": "\0".repeat(3 * 1048576) };
    const sha = s.release("v1.2.3", big);
    const unpacked = s.run("web.sh", ["fetch", "v1.2.3", sha], { KE_WEB_MAX_UNPACKED_MB: "2" });
    expect([unpacked.status, unpacked.err]).toEqual([1, expect.stringContaining("unpacks to more than 2 MB (KE_WEB_MAX_UNPACKED_MB). Nothing was unpacked")]);
    expect(s.run("web.sh", ["fetch", "v1.2.3", sha], { KE_WEB_MAX_UNPACKED_MB: "4" }).status).toBe(0);
    // Not compressible: 2 MB of it stay 2 MB.
    const noise = { ...BUILD, "assets/noise.bin": randomBytes(2 * 1048576).toString("latin1") };
    const packed = s.run("web.sh", ["fetch", "v1.2.3", s.release("v1.2.3", noise)], { KE_WEB_MAX_DOWNLOAD_MB: "1" });
    expect([packed.status, packed.err]).toEqual([1, expect.stringMatching(/could not download|more than 1 MB \(KE_WEB_MAX_DOWNLOAD_MB\)/)]);
    for (const bad of ["0", "abc", "1.5", "123456"]) {
      expect(s.run("web.sh", ["fetch", "v1.2.3", sha], { KE_WEB_MAX_DOWNLOAD_MB: bad }).err).toContain("KE_WEB_MAX_DOWNLOAD_MB is a number of megabytes");
    }
    expect(s.calls().filter((c) => c.includes("cp -R /build"))).toHaveLength(1);
    expect(leftBy(s)).toEqual([]);

    // A folder nobody may enter, as a package can have it: the checks see into it, and it is cleaned up after.
    const closed = stage();
    const pack = (links: Record<string, string>) => {
      const dir = mkdtempSync(join(closed.root, "closed-"));
      for (const [name, content] of Object.entries(BUILD)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), content);
      }
      for (const [name, target] of Object.entries(links)) symlinkSync(target, join(dir, name));
      mkdirSync(join(closed.root, "downloads/v1.2.3"), { recursive: true });
      const tar = join(dir, "..", "closed.tar");
      const file = join(closed.root, "downloads/v1.2.3/keepessence-web-v1.2.3.tar.gz");
      rmSync(tar, { force: true });
      rmSync(file, { force: true });
      // The folder's own entry says mode 000; what is in it follows, as tar writes any folder.
      expect(spawnSync("tar", ["-cf", tar, "-C", dir, "--no-recursion", "--mode=000", "./assets"]).status).toBe(0);
      expect(spawnSync("tar", ["-rf", tar, "-C", dir, ...readdirSync(join(dir, "assets")).map((f) => `./assets/${f}`), "./index.html", "./version.json"]).status).toBe(0);
      expect(spawnSync("sh", ["-c", 'gzip -c "$0" > "$1"', tar, file]).status).toBe(0);
      expect(spawnSync("tar", ["-tvzf", file], { encoding: "utf8" }).stdout).toMatch(/^d--------- .* \.\/assets\/$/m);
      return spawnSync("sha256sum", [file], { encoding: "utf8" }).stdout.split(" ")[0]!;
    };
    const linked = closed.run("web.sh", ["fetch", "v1.2.3", pack({ "assets/link.js": "/etc/passwd" })]);
    expect([linked.status, linked.err]).toEqual([1, expect.stringMatching(/neither a file nor a folder.*assets\/link\.js/)]);
    expect(leftBy(closed)).toEqual([]);
    const r = closed.run("web.sh", ["fetch", "v1.2.3", pack({})]);
    expect([r.status, r.err]).toEqual([0, ""]);
    expect(r.out).toContain("the build is in order: 3 files");
    expect(leftBy(closed)).toEqual([]);
  });

  it.skipIf(!hasCurl || !hasFlock)("fetch: refuses, before anything is handed over to be put in place, a file with another SHA-256 and a build that is not in order", () => {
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
    // The file is parsed. Text that holds the three names and values but is not JSON, or not an object, is not it.
    const said = BUILD["version.json"];
    refusedFor("v1.2.3", { ...BUILD, "version.json": `not json ${said.slice(1, -1)}` }, /version\.json is not JSON/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": `${said} trailing` }, /version\.json is not JSON/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": `// ${said}\n{}` }, /version\.json is not JSON/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": "" }, /version\.json is not JSON/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": `[${said}]` }, /version\.json is JSON, but not an object/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": "null" }, /version\.json is JSON, but not an object/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": `{"x":${said}}` }, /version\.json says version ""/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": '{"name":"keepessence-web","version":1.2,"commit":"' + "a".repeat(40) + '"}' }, /version\.json says version 1\.2, the tag is v1\.2\.3/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": '{"name":"keepessence-web","version":"1.2.3","commit":["' + "a".repeat(40) + '"]}' }, /version\.json says commit \["a{40}"\]/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": '{"name":"keepessence-web","version":"1.2.3","commit":"' + "A".repeat(40) + '"}' }, /which is not the full id of a commit/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": `{"name":"keepessence-web","version":"1.2.3","commit":"${"a".repeat(40)}","pad":"${"x".repeat(70000)}"}` }, /version\.json is larger than 64 kB/);
    // What the web repository's release writes, and nothing that only resembles it (web#100): the name and a commit's full id.
    refusedFor("v1.2.3", { ...BUILD, "version.json": '{"name":"something-else","version":"1.2.3","commit":"' + "a".repeat(40) + '"}' }, /version\.json says name "something-else", not "keepessence-web"/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": '{"version":"1.2.3"}' }, /version\.json says name ""/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": '{"name":"keepessence-web","version":"1.2.3","commit":"abc1234"}' }, /version\.json says commit "abc1234", which is not the full id of a commit/);
    refusedFor("v1.2.3", { ...BUILD, "version.json": '{"name":"keepessence-web","version":"1.2.3"}' }, /version\.json says commit ""/);

    s.release("v1.2.3", BUILD);
    const other = s.run("web.sh", ["fetch", "v1.2.3", "0".repeat(64)]);
    expect([other.status, other.err]).toEqual([1, expect.stringMatching(/SHA-256 does not match: the file is [0-9a-f]{64}, expected 0{64}\. Nothing was unpacked/)]);
    const missing = s.run("web.sh", ["fetch", "v9.9.9", "0".repeat(64)]);
    expect([missing.status, missing.err]).toEqual([1, expect.stringContaining("could not download")]);

    // docker was asked whether the image and the directory are there, and to read version.json: nothing else.
    expect(s.calls().filter((c) => !c.startsWith("image inspect ") && !c.includes("test -d /releases") && !c.includes("--entrypoint node"))).toEqual([]);
    expect(leftBy(s)).toEqual([]);
    expect(readdirSync(join(s.root, "tmp"))).toEqual([]);
    expect(existsSync(join(s.root, "web-releases"))).toBe(false);
  });

  it.skipIf(!hasCurl || !hasFlock)("fetch: a version that is there already is refused, not written over", () => {
    const s = stage();
    const sha = s.release("v1.2.3", BUILD);
    const r = s.run("web.sh", ["fetch", "v1.2.3", sha], { INSTALL_STATUS: "4" });
    expect([r.status, r.err]).toEqual([1, expect.stringContaining("web-releases/v1.2.3 is there already")]);
    // The check and the copy are one run of one script, under the lock: the check comes first in it.
    const script = /\n  in_releases '\n([\s\S]*?)\n  ' -e "TAG=\$tag"/.exec(webScript)![1]!;
    expect(script.indexOf('if [ -e "/releases/$TAG" ] || [ -L "/releases/$TAG" ]; then exit 4; fi')).toBeGreaterThan(0);
    expect(script.indexOf("exit 4")).toBeLessThan(script.indexOf("rm -rf"));
    expect(script.indexOf("exit 4")).toBeLessThan(script.indexOf("cp -R"));
  });

  it.skipIf(!hasFlock)("a tag is a version of the web repository and a SHA-256 is 64 hex digits: nothing else gets as far as a download", () => {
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

  // web-releases as a real directory, and the scripts that run in the container run on it for real.
  const releasesOf = (s: Stage, names: string[]) => {
    const dir = join(s.root, "web-releases");
    for (const name of names) {
      mkdirSync(join(dir, name, "assets"), { recursive: true });
      writeFileSync(join(dir, name, "index.html"), name);
      writeFileSync(join(dir, name, "version.json"), `{"name":"keepessence-web","version":"${name.slice(1)}","commit":"${"a".repeat(40)}"}`);
      chmodSync(join(dir, name, "index.html"), 0o400);
      chmodSync(join(dir, name, "assets"), 0o500);
      chmodSync(join(dir, name), 0o500);
    }
    return dir;
  };
  const open = (dir: string) => spawnSync("chmod", ["-R", "u+rwx", dir]);

  it.skipIf(!hasFlock)("prune --keep takes a number of one to four digits and nothing else: a number too large to count to removes nothing", () => {
    const s = stage();
    const dir = releasesOf(s, ["v1.0.0", "v1.0.1", "v1.0.2", "v1.0.3", "v1.0.4", "v1.0.5"]);
    writeFileSync(s.envFile, `${readFileSync(s.envFile, "utf8")}KE_WEB_DIR=${dir}/v1.0.5\nKE_WEB_DIR_BEFORE=${dir}/v1.0.0\n`);
    const real = { RELEASES_REAL: dir };
    for (const keep of ["99999999999999999999", "9223372036854775808", "12345", "-1", "1.5", "2x", " 2", "", "--dry-run"]) {
      for (const args of [["--keep", keep], ["--keep", keep, "--dry-run"], ["--dry-run", "--keep", keep]]) {
        const r = s.run("web.sh", ["prune", ...args], real);
        expect([keep, r.status, r.out]).toEqual([keep, 1, ""]);
        expect(r.err).toContain("--keep needs a number, 0 to 9999: nothing was removed");
      }
    }
    expect(s.run("web.sh", ["prune", "--keep"], real).err).toContain("--keep needs a number");
    // Refused before the directory, docker or the lock were looked at.
    expect(s.calls()).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(["v1.0.0", "v1.0.1", "v1.0.2", "v1.0.3", "v1.0.4", "v1.0.5"]);

    // The largest it takes keeps everything; 0008 is eight, not a number the shell stumbles over.
    for (const keep of ["9999", "0008", "4"]) {
      const r = s.run("web.sh", ["prune", "--keep", keep, "--dry-run"], real);
      expect([keep, r.status, r.err]).toEqual([keep, 0, ""]);
      expect(r.out).not.toMatch(/^remove /m);
      expect(r.out).toContain("nothing to remove");
    }
    // The default: the two newest of the four that nothing holds.
    const dry = s.run("web.sh", ["prune", "--dry-run"], real);
    expect(dry.out.split("\n").filter((l) => /^(keep|remove) /.test(l))).toEqual([
      "keep    v1.0.5 (deploy/.env names it)",
      "keep    v1.0.4 (one of the 2 newest of the rest)",
      "keep    v1.0.3 (one of the 2 newest of the rest)",
      "remove  v1.0.2",
      "remove  v1.0.1",
      "keep    v1.0.0 (the one before)",
    ]);
    expect(readdirSync(dir)).toHaveLength(6);
    const r = s.run("web.sh", ["prune", "--keep", "0"], real);
    expect([r.status, r.err]).toEqual([0, ""]);
    expect(readdirSync(dir).sort()).toEqual(["v1.0.0", "v1.0.5"]);
    open(dir);
  });

  it.skipIf(!hasFlock)("prune removes a symbolic link in web-releases as a link: what it points to keeps its files and its modes", () => {
    const s = stage();
    const dir = releasesOf(s, ["v1.0.0", "v1.0.1"]);
    const served = releasesOf({ ...s, root: join(s.root, "served") }, ["v2.0.0"]);
    writeFileSync(s.envFile, `${readFileSync(s.envFile, "utf8")}KE_WEB_DIR=${served}/v2.0.0\n`);
    // Put there by hand: a link to the version that is served, one to nothing, and a fetch's leftover that is a link.
    symlinkSync(join(served, "v2.0.0"), join(dir, "v0.9.0"));
    symlinkSync(join(s.root, "not-there"), join(dir, "v0.8.0"));
    symlinkSync(join(served, "v2.0.0"), join(dir, ".tmp-v3.0.0"));
    const modes = () => ["", "index.html", "assets"].map((f) => statSync(join(served, "v2.0.0", f)).mode & 0o777);
    expect(modes()).toEqual([0o500, 0o400, 0o500]);
    const r = s.run("web.sh", ["prune", "--keep", "0"], { RELEASES_REAL: dir });
    expect([r.status, r.err]).toEqual([0, ""]);
    expect(r.out).toContain("removed 5");
    expect(readdirSync(dir)).toEqual([]);
    expect(modes()).toEqual([0o500, 0o400, 0o500]);
    expect(readFileSync(join(served, "v2.0.0/index.html"), "utf8")).toBe("v2.0.0");
    // A link whose name deploy/.env names stays, like a directory of that name.
    symlinkSync(join(served, "v2.0.0"), join(dir, "v2.0.0"));
    const kept = s.run("web.sh", ["prune", "--keep", "0"], { RELEASES_REAL: dir });
    expect(kept.out).toContain("keep    v2.0.0 (deploy/.env names it)");
    expect(readdirSync(dir)).toEqual(["v2.0.0"]);
    expect(s.run("web.sh", ["list"], { RELEASES_REAL: dir }).out).toMatch(/v2\.0\.0\s+version link\s+deploy\/\.env names it/);
    open(served);
  });

  it.skipIf(!hasCurl || !hasFlock)("fetch: a file with holes in it does not get past the limit on what a package unpacks to", () => {
    const s = stage();
    // 3 MB as a reader sees it, a few bytes in the package and on the disk: tar writes it as a sparse entry.
    const build = mkdtempSync(join(s.root, "sparse-"));
    for (const [name, content] of Object.entries(BUILD)) {
      mkdirSync(dirname(join(build, name)), { recursive: true });
      writeFileSync(join(build, name), content);
    }
    expect(spawnSync("truncate", ["-s", "3M", join(build, "assets/holes.bin")]).status).toBe(0);
    mkdirSync(join(s.root, "downloads/v1.2.3"), { recursive: true });
    const file = join(s.root, "downloads/v1.2.3/keepessence-web-v1.2.3.tar.gz");
    expect(spawnSync("tar", ["-S", "-czf", file, "-C", build, "."]).status).toBe(0);
    expect(statSync(file).size).toBeLessThan(2000);
    // What comes out of gzip is far below the limit: the first measure lets it through.
    const stream = spawnSync("sh", ["-c", 'gzip -dc "$0" | wc -c', file], { encoding: "utf8" }).stdout.trim();
    expect(Number(stream)).toBeLessThan(1048576);
    const sha = spawnSync("sha256sum", [file], { encoding: "utf8" }).stdout.split(" ")[0]!;
    const r = s.run("web.sh", ["fetch", "v1.2.3", sha], { KE_WEB_MAX_UNPACKED_MB: "1" });
    expect([r.status, r.err]).toEqual([1, expect.stringMatching(/the file unpacks to 3\d{6} bytes as a reader counts them \(files with holes in them\), more than 1 MB \(KE_WEB_MAX_UNPACKED_MB\)\. Nothing was put in place/)]);
    expect(s.calls().filter((c) => c.includes("cp -R /build") || c.includes("--entrypoint node"))).toEqual([]);
    expect(leftBy(s)).toEqual([]);
    // With room for it, the same package is a build like any other.
    expect(s.run("web.sh", ["fetch", "v1.2.3", sha], { KE_WEB_MAX_UNPACKED_MB: "4" }).status).toBe(0);
  });

  it.skipIf(!hasCurl || !hasFlock)("fetch: KE_WEB_TMP is an absolute path that is nothing but a path, and is refused before anything is looked at or downloaded", () => {
    const s = stage();
    const sha = s.release("v1.2.3", BUILD);
    for (const dir of ["a,b", "a b"]) mkdirSync(join(s.root, dir));
    for (const tmp of ["tmp", "./tmp", "../tmp", join(s.root, "a,b"), join(s.root, "a b"), `${s.root}/tmp/`, `${s.root}/./tmp`]) {
      const r = s.run("web.sh", ["fetch", "v1.2.3", sha], { KE_WEB_TMP: tmp });
      expect([tmp, r.status, r.out]).toEqual([tmp, 1, ""]);
      expect(r.err).toContain(`web: KE_WEB_TMP: ${tmp} is not an absolute path`);
      expect(r.err).toContain("Nothing was downloaded");
    }
    // docker was not asked anything, and no lock was taken.
    expect(s.calls()).toEqual([]);
    expect(existsSync(join(s.root, "deploy/.web.lock"))).toBe(false);
    for (const ignore of [".gitignore", ".dockerignore"]) expect(readFileSync(ignore, "utf8")).toContain("deploy/.web-fetch.*\n");
  });

  it.skipIf(!hasCurl || !hasFlock)("fetch: the temporary directory of a fetch that is at work is not taken for one left behind: two deployments may share KE_WEB_TMP", async () => {
    const s = stage();
    const sha = s.release("v1.2.3", BUILD);
    const shared = join(s.root, "shared-tmp");
    // Another deployment's fetch, at work: it holds the lock on its directory. And one that was killed.
    for (const name of [".web-fetch.atwork", ".web-fetch.killed"]) mkdirSync(join(shared, name, "build"), { recursive: true });
    const other = spawn("flock", [join(shared, ".web-fetch.atwork"), "sleep", "60"], { stdio: "ignore" });
    try {
      const held = () => spawnSync("flock", ["-n", join(shared, ".web-fetch.atwork"), "true"]).status !== 0;
      for (let i = 0; i < 100 && !held(); i++) await new Promise((r) => setTimeout(r, 50));
      expect(held()).toBe(true);
      const r = s.run("web.sh", ["fetch", "v1.2.3", sha], { KE_WEB_TMP: shared });
      expect([r.status, r.err]).toEqual([0, ""]);
      expect(readdirSync(shared)).toEqual([".web-fetch.atwork"]);
      expect(readdirSync(join(shared, ".web-fetch.atwork"))).toEqual(["build"]);
    } finally {
      other.kill("SIGKILL");
    }
  });

  it.skipIf(!hasFlock)("list and prune: a container that is gone between the listing and the question is left out; when docker cannot be asked, nothing is removed", () => {
    const s = stage();
    const dir = releasesOf(s, ["v1.0.0", "v1.0.1", "v1.0.2"]);
    writeFileSync(s.envFile, `${readFileSync(s.envFile, "utf8")}KE_WEB_DIR=${dir}/v1.0.2\n`);
    writeFileSync(join(s.root, "mounts/c1"), `${dir}/v1.0.0`);
    const real = { RELEASES_REAL: dir, PS_IDS: "c1 c2 c3" };
    // c2 was listed and is gone when it is asked about: the others are still asked, one by one.
    const list = s.run("web.sh", ["list"], { ...real, GONE: "c2" });
    expect([list.status, list.err]).toEqual([0, ""]);
    expect(list.out).toMatch(/v1\.0\.0\s+version 1\.0\.0\s+mounted by name-c1\n/);
    const asked = s.calls().filter((c) => c.startsWith("inspect --format {{$n"));
    expect(asked.map((c) => c.split("}} ").pop())).toEqual(["c1 c2 c3 ", "c1 ", "c2 ", "c3 "]);
    const dry = s.run("web.sh", ["prune", "--keep", "0", "--dry-run"], { ...real, GONE: "c2" });
    expect([dry.status, dry.err]).toEqual([0, ""]);
    expect(dry.out.split("\n").filter((l) => /^(keep|remove) /.test(l))).toEqual(["keep    v1.0.2 (deploy/.env names it)", "remove  v1.0.1", "keep    v1.0.0 (mounted by name-c1)"]);

    // The other wordings docker has for a container that is gone (the last is docker 29's, in small letters).
    for (const says of ["Error response from daemon: No such container", "error: no such object"]) {
      const gone = s.run("web.sh", ["prune", "--keep", "0", "--dry-run"], { ...real, GONE: "c2", GONE_SAYS: says });
      expect([says, gone.status, gone.err]).toEqual([says, 0, ""]);
    }
    // "no such" of anything else is not a container that is gone: the socket is not there, the question was not answered.
    const socket = s.run("web.sh", ["prune", "--keep", "0"], { ...real, INSPECT_DOWN: "1", INSPECT_SAYS: "error during connect: dial unix /var/run/docker.sock: connect: no such file or directory" });
    expect(socket.status).toBe(1);
    expect(socket.err).toContain("could not ask docker what container c1 has mounted (error during connect: dial unix /var/run/docker.sock: connect: no such file or directory): nothing was removed");
    expect(readdirSync(dir).sort()).toEqual(["v1.0.0", "v1.0.1", "v1.0.2"]);

    // docker does not answer at all: which directory is mounted is not known, so none goes.
    for (const command of [["prune", "--keep", "0"], ["list"]]) {
      const r = s.run("web.sh", command, { ...real, INSPECT_DOWN: "1" });
      expect([command[0], r.status]).toEqual([command[0], 1]);
      expect(r.err).toContain("could not ask docker what container c1 has mounted (Cannot connect to the Docker daemon at unix:///var/run/docker.sock): nothing was removed");
      expect(r.out).not.toMatch(/^(keep|remove) /m);
    }
    expect(readdirSync(dir).sort()).toEqual(["v1.0.0", "v1.0.1", "v1.0.2"]);

    // And with the container gone, the real thing: the one nothing holds is removed, the mounted one stays.
    const done = s.run("web.sh", ["prune", "--keep", "0"], { ...real, GONE: "c2" });
    expect([done.status, done.err]).toEqual([0, ""]);
    expect(readdirSync(dir).sort()).toEqual(["v1.0.0", "v1.0.2"]);
    open(dir);
  });

  it.skipIf(!hasFlock)("a directory is told by the last part of its path, so no path with a part that is . or .. is taken: not for web-releases either", () => {
    const s = stage();
    for (const releases of ["/srv/web-releases/.", "/srv/../web-releases", "/srv/./web-releases", "/srv/web-releases/"]) {
      const r = s.run("web.sh", ["list"], { KE_WEB_RELEASES: releases });
      expect([releases, r.status, r.err]).toEqual([releases, 1, expect.stringContaining("is not an absolute path")]);
    }
    for (const dir of ["/srv/web-releases/v1.2.3/.", "/srv/web-releases/../v1.2.3"]) {
      const r = s.run("web.sh", ["use", dir]);
      expect([dir, r.status, r.err]).toEqual([dir, 1, expect.stringContaining("is not an absolute path")]);
    }
    expect(s.calls()).toEqual([]);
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
    # As docker does: the container is made anew, and it is the start that is refused.
    among "\${REFUSE_START:-}" "$KE_TAG" && { put "$svc" created "keepessence-core:$KE_TAG"; [ -z "\${BLOCK_UPSTREAM_AT_REFUSAL:-}" ] || mkdir -p "$BLOCK_UPSTREAM_AT_REFUSAL"; refuse "failed to set up container networking"; }
    put "$svc" running "keepessence-core:$KE_TAG" ;;
  "compose "*" stop "*) [ -f "$S/$svc.state" ] && [ "$(cat "$S/$svc.state")" != created ] && put "$svc" exited ;;
  "compose "*" rm -f "*) rm -f "$S/$svc.state" "$S/$svc.image" ;;
  "compose "*" start "*)
    [ -z "\${REFUSE_AGAIN:-}" ] || refuse "cannot start it again"
    put "$svc" running ;;
  "compose "*" exec -T app caddy reload "*)
    echo x >> "$S/reloads"
    [ -z "\${RELOAD_REFUSED_FROM:-}" ] || [ "$(wc -l < "$S/reloads")" -lt "$RELOAD_REFUSED_FROM" ] || exit 1 ;;
  "compose "*" exec -T "*" node -e "*)
    while [ "$1" != -T ]; do shift; done
    [ "$(cat "$S/$2.state" 2> /dev/null)" = running ] || exit 1
    image=$(cat "$S/$2.image")
    among "\${SILENT:-}" "\${image#keepessence-core:}" && exit 1 ;;
  "compose "*" exec -T app wget "*)
    echo x >> "$S/asked-through-the-proxy"
    [ "$(wc -l < "$S/asked-through-the-proxy")" -gt "\${PROXY_SILENT_FOR:-0}" ] || exit 1 ;;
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
        .filter((c) => / (up|stop|start|run|reload|rm) /.test(`${c} `))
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
  it.skipIf(!hasFlock)("what docker would not make is found before anything is stopped: nothing is changed", () => {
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

  it.skipIf(!hasFlock)("docker refuses to start the new image: the image before is started in its place, as when the new one does not answer", () => {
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
    it.skipIf(!hasFlock)(`${what}: the proxy goes back to the old colour, which is started again as it was; deploy/.env is as it was`, () => {
      const s = upgradeStage("blue");
      const env = readFileSync(s.envFile, "utf8");
      const r = s.run(["--stop-first", "def5678"], more);
      expect(r.status).toBe(1);
      expect(r.err).toContain(said);
      expect(r.err).toContain("The proxy is back on core-blue, which is started again as it was and answers");
      expect(r.err).toContain("the requests held meanwhile were answered 502. deploy/.env is unchanged");
      expect(r.err).not.toContain("NOTHING SERVES");
      expect([s.state("core-blue"), s.image("core-blue"), s.upstream(), readFileSync(s.envFile, "utf8")]).toEqual(["running", "keepessence-core:abc1234", "to core-blue:8801\n", env]);
      // The new colour's container was last made for a start docker refused: it never ran, and is gone.
      expect(s.state("core-green")).toBe("");
      expect(s.acts()).toContain("KE_TAG=def5678 compose rm -f core-green");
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

  it.skipIf(!hasFlock)("says that nothing serves only when that is so: the old colour could not be started again either", () => {
    const s = upgradeStage("green");
    const r = s.run(["--stop-first", "def5678"], { REFUSE_START: "all", REFUSE_AGAIN: "1" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("The proxy was sent back to core-green, and core-green could not be started again. NOTHING SERVES");
    expect(s.upstream()).toBe("to core-green:8801\n");
  });

  it.skipIf(!hasFlock)("says that the old colour is started again and answers only after a request through the proxy was answered 200", () => {
    // The proxy does not answer the first two times it is asked (it is still looking for the colour that was stopped).
    const s = upgradeStage("blue");
    const r = s.run(["--stop-first", "def5678"], { REFUSE_START: "all", PROXY_SILENT_FOR: "2" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("The proxy is back on core-blue, which is started again as it was and answers");
    expect(readFileSync(s.envFile.replace(/deploy\/\.env$/, "state/asked-through-the-proxy"), "utf8")).toBe("x\nx\nx\n");
    // And when it never does within the wait: that is not "answers".
    const t = upgradeStage("blue");
    const never = t.run(["--stop-first", "def5678"], { REFUSE_START: "all", PROXY_SILENT_FOR: "999", KE_UPGRADE_WAIT: "2" });
    expect(never.status).toBe(1);
    expect(never.err).not.toContain("started again as it was and answers");
    expect(never.err).toContain("The proxy was sent back to core-blue, and core-blue answers in its container, but no request through the proxy was answered 200 in time (see 'logs app'). NOTHING SERVES");
    // A new colour that ran and did not answer (on the image before too, here) stays, stopped, for its log.
    const ran = upgradeStage("blue");
    ran.run(["--stop-first", "def5678"], { SILENT: "all", KE_UPGRADE_WAIT: "1" });
    expect([ran.state("core-green"), ran.acts().some((c) => c.includes(" rm "))]).toEqual(["exited", false]);
    const back = /\nback_on_the_old_one\(\) \{\n([\s\S]*?)\n\}\n/.exec(upgrade)![1]!;
    expect(back.indexOf('answers_through_the_proxy "$until"')).toBeGreaterThan(back.indexOf('wait_until_it_answers "$old" "$until"'));
    // The image before, in the new colour's place, is asked the same way, after it answers in its container.
    const image = /\nback_on_the_image_before\(\) \{\n([\s\S]*?)\n\}\n/.exec(upgrade)![1]!;
    expect(image.indexOf('answers_through_the_proxy "$until"')).toBeGreaterThan(image.indexOf('wait_until_it_answers "$new" "$until"'));
    expect(upgrade).toContain("answers_through_the_proxy() {\n  until through_the_proxy; do");
  });
});

describe("deploy/upgrade.sh, either way of upgrading, when the colour the proxy is on was not running", () => {
  it.skipIf(!hasFlock)("it is not said to serve: not at the start, and not at the end when the new one does not come up beside it (the overlap)", () => {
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
    // The same when docker refuses to start the new one beside it.
    const t = upgradeStage("blue");
    writeFileSync(t.envFile.replace(/deploy\/\.env$/, "state/core-blue.state"), "exited\n");
    const refused = t.run(["def5678"], { REFUSE_START: "def5678" });
    expect(refused.status).toBe(1);
    expect(refused.err).not.toContain("served all along");
    expect(refused.err).toContain("core-green could not be started on def5678 (what docker said is above");
    expect(refused.err).toContain("core-blue was not running when this began and still is not: NOTHING SERVES, as before this run");
    expect(readFileSync(t.envFile, "utf8")).toBe("KE_TAG=abc1234\nKE_UID=10001\nCOMPOSE_PROFILES=blue\n");
  });
});

describe("deploy/upgrade.sh: the image before is the one the container has, and the proxy's file names the colour the proxy is on", () => {
  const RELOAD = "compose exec -T app caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile";

  it.skipIf(!hasFlock)("deploy/.env names another tag than the one that serves: the image started in the new one's place is the container's, and KE_TAG is set to it", () => {
    const s = upgradeStage("blue");
    writeFileSync(s.envFile, "KE_TAG=zzz9999\nKE_UID=10001\nCOMPOSE_PROFILES=blue\n");
    // The image deploy/.env names is not even on this machine: nothing asks for it.
    const r = s.run(["--stop-first", "def5678"], { REFUSE_START: "def5678", NO_IMAGE: "zzz9999" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("core-blue (abc1234) serves (KE_TAG of deploy/.env says zzz9999; the container is what counts). Stop first");
    expect(r.err).toContain("core-green now runs the image that served before (abc1234) and answers");
    expect(r.err).toContain("KE_TAG of deploy/.env, which said zzz9999, now says abc1234. If def5678 ran a migration before it failed, abc1234 is now on the changed database");
    expect([s.state("core-green"), s.image("core-green")]).toEqual(["running", "keepessence-core:abc1234"]);
    expect(s.acts().at(-1)).toBe("KE_TAG=abc1234 compose up -d --no-deps --force-recreate core-green");
    expect(readFileSync(s.envFile, "utf8")).toBe("KE_TAG=abc1234\nKE_UID=10001\nCOMPOSE_PROFILES=green\n");
    expect(s.acts().some((c) => c.includes("zzz9999"))).toBe(false);

    // The overlap says the container's tag too, when the new one is refused beside it.
    const o = upgradeStage("blue");
    writeFileSync(o.envFile, "KE_TAG=zzz9999\nKE_UID=10001\nCOMPOSE_PROFILES=blue\n");
    const refused = o.run(["def5678"], { REFUSE_START: "def5678" });
    expect(refused.err).toContain("core-blue (abc1234) served all along; nothing was changed");
    expect(readFileSync(o.envFile, "utf8")).toBe("KE_TAG=zzz9999\nKE_UID=10001\nCOMPOSE_PROFILES=blue\n");
    // The container docker refused to start is not left behind.
    expect([o.state("core-green"), o.acts().at(-1)]).toEqual(["", "KE_TAG=def5678 compose rm -f core-green"]);

    // The move from the layout before the proxy: the image app had, behind the proxy and as app alike.
    const l = upgradeStage("before");
    writeFileSync(l.envFile, "KE_TAG=zzz9999\nKE_UID=10001\n");
    const moved = l.run(["def5678"], { REFUSE_START: "def5678", NO_IMAGE: "zzz9999" });
    expect(moved.err).toContain("core-blue now runs the image that served before (abc1234) and answers");
    expect([l.state("core-blue"), l.image("core-blue")]).toEqual(["running", "keepessence-core:abc1234"]);
    expect(readFileSync(l.envFile, "utf8")).toBe("KE_TAG=abc1234\nKE_UID=10001\nCOMPOSE_PROFILES=blue\n");
  });

  it.skipIf(!hasFlock)("the colour the proxy is on has no container: there is no image before, and the end says so instead of naming KE_TAG", () => {
    const s = upgradeStage("blue");
    for (const f of ["state", "image"]) rmSync(s.envFile.replace(/deploy\/\.env$/, `state/core-blue.${f}`));
    const r = s.run(["--stop-first", "def5678"], { REFUSE_START: "def5678", REFUSE_AGAIN: "1" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("the proxy is on core-blue, which is not running (it has no container): nothing serves now.");
    expect(r.err).toContain("core-green on def5678 could not be started (what docker said is above), and the image before has no container to say which image that was.");
    // Nothing was started on the tag of deploy/.env in its place.
    expect(s.acts().filter((c) => c.startsWith("KE_TAG=abc1234 "))).toEqual([]);
  });

  it.skipIf(!hasFlock)("stop first, and the proxy refuses the move: its file names the old colour again, nothing was stopped, and the container made for the check is gone", () => {
    const s = upgradeStage("blue");
    const env = readFileSync(s.envFile, "utf8");
    const r = s.run(["--stop-first", "def5678"], { RELOAD_REFUSED_FROM: "1" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("the proxy did not take core-green as its upstream (see 'logs app'). Nothing was stopped and nothing was changed: core-blue (abc1234) serves");
    expect([s.upstream(), s.state("core-blue"), s.state("core-green"), readFileSync(s.envFile, "utf8")]).toEqual(["to core-blue:8801\n", "running", "", env]);
    expect(s.acts()).toEqual(["KE_TAG=def5678 compose up --no-start --no-deps --force-recreate core-green", `KE_TAG=def5678 ${RELOAD}`, "KE_TAG=def5678 compose rm -f core-green"]);
    expect(s.run(["--live"]).out).toBe("core-blue\n");
    // The next run goes the same way round: blue is the old one, green the new one.
    const again = s.run(["--stop-first", "def5678"]);
    expect([again.status, s.upstream(), s.state("core-blue"), s.image("core-green")]).toEqual([0, "to core-green:8801\n", "exited", "keepessence-core:def5678"]);
  });

  it.skipIf(!hasFlock)("the overlap, and the proxy refuses the move: the new one is stopped again, the file names the old colour, which served all along", () => {
    const s = upgradeStage("green");
    const env = readFileSync(s.envFile, "utf8");
    const r = s.run(["def5678"], { RELOAD_REFUSED_FROM: "1" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("core-blue on def5678 answers, but the proxy did not take core-blue as its upstream (see 'logs app'). core-blue is stopped again. core-green (abc1234) served all along; nothing was changed");
    expect([s.upstream(), s.state("core-green"), s.state("core-blue"), readFileSync(s.envFile, "utf8")]).toEqual(["to core-green:8801\n", "running", "exited", env]);
    expect(s.acts().at(-1)).toBe("KE_TAG=def5678 compose stop core-blue");
    expect(s.acts().some((c) => c.endsWith("stop core-green"))).toBe(false);
  });

  it.skipIf(!hasFlock)("the proxy took the move and refuses the way back: its file names the colour it is still on, and the end says that nothing serves", () => {
    const s = upgradeStage("blue");
    const r = s.run(["--stop-first", "def5678"], { REFUSE_START: "all", RELOAD_REFUSED_FROM: "2" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("The proxy was sent back to core-blue, and core-blue answers, but the proxy did not take core-blue as its upstream (see 'logs app') and is still on core-green. NOTHING SERVES");
    expect([s.upstream(), s.state("core-blue")]).toEqual(["to core-green:8801\n", "running"]);
    expect(s.run(["--live"]).out).toBe("core-green\n");
  });

  it.skipIf(!hasFlock)("the proxy's file cannot be written: the proxy is not taken to have moved, nothing that serves is stopped, and the end says so", () => {
    // Two ways of not being written: deploy/proxy has no write permission (root writes all the same, so not as
    // root), and the name of the copy is taken by a directory (which stops root too). A full disk is the second
    // kind: the copy cannot be written whole, and the file is not replaced by it.
    const ways: [string, (proxy: string) => void, (proxy: string) => void][] = [["a copy that cannot be made", (d) => mkdirSync(join(d, "upstream.new")), (d) => rmSync(join(d, "upstream.new"), { recursive: true })]];
    if (process.getuid?.() !== 0) ways.push(["no write permission", (d) => chmodSync(d, 0o555), (d) => chmodSync(d, 0o755)]);
    const WHY = /the proxy was not moved: \S+\/deploy\/proxy\/upstream could not be written \(is \S+\/deploy\/proxy writable by \S+\? is the disk full\? what failed is above\)/;
    for (const [way, close, open] of ways) {
      for (const args of [["def5678"], ["--stop-first", "def5678"]]) {
        const s = upgradeStage("blue");
        const proxy = s.envFile.replace(/\.env$/, "proxy");
        const env = readFileSync(s.envFile, "utf8");
        close(proxy);
        const r = s.run(args);
        const told = `${way}, ${args.join(" ")}`;
        expect(r.status, told).toBe(1);
        expect(r.err, told).toMatch(WHY);
        expect(r.err, told).toContain(args.length === 1 ? "core-green is stopped again. core-blue (abc1234) served all along; nothing was changed" : "Nothing was stopped and nothing was changed: core-blue (abc1234) serves");
        expect(r.out + r.err, told).not.toContain("done:");
        // The old colour runs, the file names it, the proxy was asked nothing, deploy/.env is as it was.
        expect([s.state("core-blue"), s.upstream(), readFileSync(s.envFile, "utf8")], told).toEqual(["running", "to core-blue:8801\n", env]);
        expect(s.acts().filter((c) => c.includes("reload") || c.endsWith("stop core-blue")), told).toEqual([]);
        expect(s.state("core-green"), told).toBe(args.length === 1 ? "exited" : "");
        // With the file writable again the same command goes through.
        open(proxy);
        const again = s.run(args);
        expect([again.status, s.upstream(), s.state("core-blue"), s.state("core-green")], told).toEqual([0, "to core-green:8801\n", "exited", "running"]);
      }
      // The move from the layout before the proxy: asked before app is stopped.
      const l = upgradeStage("before");
      const proxy = l.envFile.replace(/\.env$/, "proxy");
      close(proxy);
      const r = l.run(["def5678"]);
      expect(r.status, way).toBe(1);
      expect(r.err, way).toMatch(WHY);
      expect(r.err, way).toContain("Nothing was stopped: app (keepessence-core:abc1234) serves as before");
      expect([l.state("app"), l.image("app"), l.state("core-blue"), l.upstream()], way).toEqual(["running", "keepessence-core:abc1234", "", null]);
      expect(l.acts().filter((c) => c.includes(" stop ")), way).toEqual([]);
      open(proxy);
    }
  });

  it.skipIf(!hasFlock)("the way back to the old colour, and the file cannot be written back: the end says that the proxy was not moved and that nothing serves", () => {
    const s = upgradeStage("blue");
    const proxy = s.envFile.replace(/\.env$/, "proxy");
    // The copy's name is taken once the new colour is refused: the move there was written, the move back is not.
    const r = s.run(["--stop-first", "def5678"], { REFUSE_START: "all", BLOCK_UPSTREAM_AT_REFUSAL: join(proxy, "upstream.new") });
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/The proxy was sent back to core-blue, and core-blue answers, but the proxy was not moved: \S+ could not be written \([^)]*\) and is still on core-green\. NOTHING SERVES/);
    expect([s.upstream(), s.run(["--live"]).out]).toEqual(["to core-green:8801\n", "core-green\n"]);
    expect(s.acts().filter((c) => c.includes("reload")).length).toBe(1);
  });

  it.skipIf(!hasFlock)("a run killed between moving the proxy and starting the new colour: the same command again goes through, and the container that was made and never started is not left beside it", () => {
    const s = upgradeStage("blue");
    const root = s.envFile.replace(/deploy\/\.env$/, "");
    // As the killed run left it: the proxy's file names green, green's container was made and not started, blue still runs.
    writeFileSync(join(root, "deploy/proxy/upstream"), "to core-green:8801\n");
    writeFileSync(join(root, "state/core-green.state"), "created\n");
    writeFileSync(join(root, "state/core-green.image"), "keepessence-core:def5678\n");
    const r = s.run(["--stop-first", "def5678"]);
    expect(r.status).toBe(0);
    expect(r.out).toContain("the proxy is on core-green, which is not running (created): nothing serves now");
    expect([s.upstream(), s.state("core-blue"), s.image("core-blue"), s.state("core-green")]).toEqual(["to core-blue:8801\n", "running", "keepessence-core:def5678", ""]);
    expect(s.acts().at(-1)).toBe("KE_TAG=def5678 compose rm -f core-green");
    // A colour that ran and was stopped stays: it is the way back.
    const t = upgradeStage("blue");
    expect(t.run(["def5678"]).status).toBe(0);
    expect([t.state("core-blue"), t.acts().some((c) => c.includes(" rm "))]).toEqual(["exited", false]);
  });

  it.skipIf(!hasFlock)("says that the image before took over and answers only after a request through the proxy was answered 200", () => {
    const s = upgradeStage("blue");
    const r = s.run(["--stop-first", "def5678"], { REFUSE_START: "def5678", PROXY_SILENT_FOR: "2" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("core-green now runs the image that served before (abc1234) and answers");
    expect(readFileSync(s.envFile.replace(/deploy\/\.env$/, "state/asked-through-the-proxy"), "utf8")).toBe("x\nx\nx\n");
    // Never a 200 through the proxy: that is not "answers". The way back goes on to the old colour, and says what it found there.
    const t = upgradeStage("blue");
    const never = t.run(["--stop-first", "def5678"], { REFUSE_START: "def5678", PROXY_SILENT_FOR: "999", KE_UPGRADE_WAIT: "2" });
    expect(never.status).toBe(1);
    expect(never.err).not.toContain("now runs the image that served before");
    expect(never.err).toContain("and on abc1234 it answers in its container, but no request through the proxy was answered 200 in time (see 'logs app'). The proxy was sent back to core-blue");
    expect(never.err).toContain("NOTHING SERVES");
  });

  it("the script's text: every move of the proxy is asked whether it worked, and none ends the script from inside", () => {
    const point = /\npoint\(\) \{\n([\s\S]*?)\n\}\n/.exec(upgrade)![1]!;
    expect(point).not.toContain("die ");
    expect(point).toContain('if [ -n "$on" ]; then write_upstream "$on"; else rm -f "$upstream"; fi');
    const moves = upgrade.split("\n").filter((l) => /(^|[\s(!])point "\$(new|old)"/.test(l) && !l.trim().startsWith("#"));
    expect(moves.map((l) => l.trim().replace(/ \|\| .*$/, " || …"))).toEqual(['point "$old" || …', 'point "$new" || …', 'if ! point "$new"; then', 'if ! point "$new"; then']);
    // Each of them runs where the shell does not stop at a step that fails: the file's writing is asked too, at
    // every call, and the writing itself is one chain that ends at the first step that fails.
    const writes = upgrade.split("\n").filter((l) => /(^|[\s!;])write_upstream "\$/.test(l) && !l.trim().startsWith("#"));
    expect(writes.map((l) => l.trim().replace(/( \|\| |; then ).*$/, "$1…"))).toEqual(['if ! write_upstream "$1"; then …', 'if [ -n "$on" ]; then …', 'write_upstream "$new" || …']);
    expect(point).toContain('fi || proxy_why="$proxy_why; $upstream could not be put back either');
    const write = /\nwrite_upstream\(\) \{\n([\s\S]*?)\n\}\n/.exec(upgrade)![1]!;
    expect(write).toContain(`if printf 'to core-%s:8801\\n' "$1" > "$upstream.new" && chmod 644 "$upstream.new" && mv -f "$upstream.new" "$upstream" && [ "$(live)" = "$1" ]; then`);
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

  it.skipIf(!hasFlock)("the image, a directory or the proxy that is missing is found while app still serves: nothing is stopped", () => {
    for (const [more, said, acts] of [
      [{ NO_IMAGE: "def5678" }, "there is no image keepessence-core:def5678 on this machine", []],
      [{ REFUSE_MAKE: "1" }, "docker would not make core-blue on def5678", ["KE_TAG=def5678 compose up --no-start --no-deps --force-recreate core-blue"]],
      [
        { REFUSE_PROXY_CHECK: "1" },
        "the proxy could not be run on deploy/proxy/Caddyfile (what docker said is above). Nothing was stopped: app (keepessence-core:abc1234) serves as before",
        // The container made for the check was never started: it is taken away again.
        ["KE_TAG=def5678 compose up --no-start --no-deps --force-recreate core-blue", "KE_TAG=def5678 compose run --rm --no-deps -T app caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile", "KE_TAG=def5678 compose rm -f core-blue"],
      ],
    ] as const) {
      const s = upgradeStage("before");
      const env = readFileSync(s.envFile, "utf8");
      const r = s.run(["def5678"], more);
      expect([r.status, r.out]).toEqual([1, ""]);
      expect(r.err).toContain(said);
      expect(s.acts()).toEqual(acts);
      expect([s.state("app"), s.image("app"), s.upstream(), readFileSync(s.envFile, "utf8")]).toEqual(["running", "keepessence-core:abc1234", null, env]);
      expect(s.state("core-blue")).toBe("");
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
    it.skipIf(!hasFlock)(`${what}: the application is started again as app, on the image app had; deploy/.env is as it was`, () => {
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
      // A core-blue that was only made, or that docker refused to start, is gone.
      expect(s.state("core-blue")).toBe("");
      expect(s.acts()).toContain("KE_TAG=def5678 compose rm -f core-blue");
      // No proxy reads the upstream now: --live does not name a colour, and the next run sees the layout before.
      expect(s.upstream()).toBeNull();
      expect(s.run(["--live"]).err).toContain("nothing serves yet");
      const again = s.run(["def5678"]);
      expect(again.out).toContain("the layout before the proxy (app is keepessence-core:abc1234)");
      expect([again.status, s.image("app"), s.state("core-blue"), s.upstream()]).toEqual([0, "caddy:2.11.9-alpine", "running", "to core-blue:8801\n"]);
      expect(readFileSync(s.envFile, "utf8")).toBe("KE_TAG=def5678\nKE_UID=10001\nCOMPOSE_PROFILES=blue\n");
    });
  }

  it.skipIf(!hasFlock)("docker refuses to start the new image only: the image before is started behind the proxy, which answers what it held", () => {
    const s = upgradeStage("before");
    const r = s.run(["def5678"], { REFUSE_START: "def5678" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("core-blue on def5678 could not be started (what docker said is above). core-blue now runs the image that served before (abc1234) and answers");
    expect([s.image("app"), s.state("core-blue"), s.image("core-blue"), s.upstream()]).toEqual(["caddy:2.11.9-alpine", "running", "keepessence-core:abc1234", "to core-blue:8801\n"]);
    expect(readFileSync(s.envFile, "utf8")).toBe("KE_TAG=abc1234\nKE_UID=10001\nCOMPOSE_PROFILES=blue\n");
    expect(s.acts().some((c) => c.includes("layout-before.yml"))).toBe(false);
  });

  it.skipIf(!hasFlock)("says that nothing serves when the application cannot be started again as app either", () => {
    const s = upgradeStage("before");
    const r = s.run(["def5678"], { REFUSE_PROXY: "1", REFUSE_BEFORE: "1" });
    expect(r.status).toBe(1);
    expect(r.err).toContain("the proxy could not be started (what docker said is above), and the application could not be started again as app (what docker said is above). NOTHING SERVES");
  });
});
