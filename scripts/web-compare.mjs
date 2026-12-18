// Compares the web app as this server answers it (src/node/web.ts) with the platform's own asset server, on the
// same directory: `wrangler dev` runs an assets-only Worker configured as the web repository's wrangler.toml is.
//
//   node scripts/web-compare.mjs <directory of a built web app> [more paths to GET ...]
//
// Asked of both: every file of the directory, and a list of paths, methods and headers that cover the rules.
// Compared: status, Location, Content-Type, Cache-Control, whether there is an ETag and its form, the body.
// Not compared, and why: the ETag's value (another hash, see web.ts), CF-Cache-Status (the platform's cache),
// and what the transport adds (Date, Connection, Content-Length, Transfer-Encoding, Content-Encoding).
// Two differences are meant; each is counted apart and printed (`AS MEANT`):
//   - a file whose name has no known type has no Content-Type on the platform and "application/octet-stream"
//     here (contentTypeOf in web.ts says why);
//   - under /assets/, and where a part of the path starts with a dot, a path that names no file is the page on
//     the platform and here 404 with no body and `Cache-Control: no-store` (web.ts says why). Which requests
//     those are is not a list kept here: it is every request whose path is one of the two and that the platform
//     answers with the page. For such a request any other answer from here is reported, the page included.
// scripts/web-compare-lib.mjs holds the judging; test-node/web-compare.test.ts tries it on wrong answers.
// Nothing leaves this machine. Exit status 0 when every other answer is the same, 1 when one is not.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { serve } from "@hono/node-server";
import { WebApp } from "../src/node/web.ts";
import { judge, noPageThere, shown, sidesWithoutEtag } from "./web-compare-lib.mjs";

const dir = resolve(process.argv[2] ?? "");
if (!process.argv[2]) {
  console.error("usage: node scripts/web-compare.mjs <directory>");
  process.exit(2);
}
const PORT_WORKERS = Number(process.env.COMPARE_PORT ?? 8897);
const PORT_NODE = PORT_WORKERS + 1;

/** One request with the path exactly as written (no client-side normalising), over plain HTTP on this machine. */
function ask(port, method, path, headers = {}) {
  return new Promise((done, fail) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end();
  });
}

const files = readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => "/" + relative(dir, join(e.parentPath, e.name)).split(sep).map(encodeURIComponent).join("/"))
  .sort();
const GONE = "/assets/gone-123.js";
const first = files.find((f) => f !== "/index.html") ?? "/index.html";
const cases = [
  ...files.map((f) => ["GET", f]),
  ...files.map((f) => ["HEAD", f]),
  ...["/", "/index", "/index.html?a=1", "/today", "/a/b/c?x=1", GONE, "/authorize?request=req_1", "/share", "/calendar",
    "/v2/items", "//today", `/${first}`, first.replace(/\/([^/]*)$/, "//$1"), first + "/", first.toUpperCase(), first + "?v=1",
    first.replace(/\.([^.]*)$/, "%2E$1"), "/[x]", "/%5Bx%5D", "/a%2Fb", "/%E0%A4%A", "/caf%C3%A9", "/../x", "/a/../b", "/a/./b", "/a/", "/a.html",
    "/a/index.html", "/a/index", "/.well-known/x", "/.name", "/.folder/file", "/a/.b", "/robots.txt", "/favicon.ico"].map((p) => ["GET", p]),
  ...["POST", "PUT", "PATCH", "DELETE", "OPTIONS"].flatMap((m) => [[m, "/today"], [m, first]]),
  ...process.argv.slice(3).map((p) => ["GET", p]),
  ["HEAD", "/today"],
  ["GET", first, { authorization: "Bearer x" }],
  ["GET", first, { range: "bytes=0-3" }],
  ["GET", "/today", { authorization: "Bearer x" }],
];

const work = mkdtempSync(join(tmpdir(), "ke-web-compare-"));
writeFileSync(
  join(work, "wrangler.toml"),
  `name = "keepessence-web"\ncompatibility_date = "2026-11-01"\nworkers_dev = false\npreview_urls = false\n\n[assets]\ndirectory = ${JSON.stringify(dir)}\nnot_found_handling = "single-page-application"\n`,
);
const wrangler = spawn(resolve("node_modules/.bin/wrangler"), ["dev", "--port", String(PORT_WORKERS), "--ip", "127.0.0.1"], {
  cwd: work,
  env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
  stdio: "ignore",
});
const app = new WebApp(dir);
const node = serve({ fetch: (request) => app.fetch(request), port: PORT_NODE, hostname: "127.0.0.1" });

let different = 0;
let meant = 0;
let missing = 0;
try {
  for (let i = 0; ; i++) {
    try {
      await ask(PORT_WORKERS, "GET", "/");
      break;
    } catch (e) {
      if (i > 120) throw new Error("wrangler dev did not start", { cause: e });
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  const check = async (label, method, path, headers, workers, here) => {
    // What the platform answers for a path that names no file, asked the same way: only needed where node has no page.
    const page = noPageThere(path) ? await ask(PORT_WORKERS, method, "/", headers) : undefined;
    const { verdict, expected } = judge({ path, workers, here, page });
    if (verdict === "same") return;
    if (verdict === "meant-type") {
      meant++;
      console.log(`AS MEANT  ${label}: no Content-Type on workers, application/octet-stream on node`);
    } else if (verdict === "meant-404") {
      missing++;
      console.log(`AS MEANT  ${label}: under /assets/ or with a dot part, and no file; the page on workers, 404 with no body and no-store on node`);
    } else {
      different++;
      console.log(`DIFFERENT ${label}${expected ? `\n  expected ${expected}` : ""}\n  workers ${shown(workers)}\n  node    ${shown(here)}`);
    }
  };
  for (const [method, path, headers] of cases) {
    const label = `${method} ${path}${headers ? " " + JSON.stringify(headers) : ""}`;
    await check(label, method, path, headers, await ask(PORT_WORKERS, method, path, headers), await ask(PORT_NODE, method, path, headers));
  }
  // Conditional requests, each side with its own ETag.
  for (const path of [first, "/", "/today"]) {
    const firsts = [await ask(PORT_WORKERS, "GET", path), await ask(PORT_NODE, "GET", path)];
    // A side that sends no ETag has nothing to be asked again with: said, counted as a difference, and on to the next.
    const without = sidesWithoutEtag(firsts[0], firsts[1]);
    if (without.length > 0) {
      different++;
      console.log(`DIFFERENT GET ${path}: no etag on ${without.join(", nor on ")}`);
      continue;
    }
    const tags = [firsts[0].headers.etag, firsts[1].headers.etag];
    for (const form of [(t) => t, (t) => `W/${t}`, (t) => `${t}, "x"`, (t) => t.replace(/"/g, ""), () => "*", () => '"0"']) {
      const [a, b] = [await ask(PORT_WORKERS, "GET", path, { "if-none-match": form(tags[0]) }), await ask(PORT_NODE, "GET", path, { "if-none-match": form(tags[1]) })];
      await check(`GET ${path} if-none-match: ${form('"<its etag>"')}`, "GET", path, { "if-none-match": form(tags[0]) }, a, b);
      cases.push([]);
    }
  }
  console.log(`${files.length} files in ${dir}; ${cases.length} requests asked of both; ${different} answered differently; ${meant} with a type only here, as meant; ${missing} under /assets/ or with a dot part, with no file, 404 here, as meant`);
} finally {
  wrangler.kill("SIGTERM");
  node.close();
  rmSync(work, { recursive: true, force: true });
}
process.exit(different === 0 ? 0 : 1);
