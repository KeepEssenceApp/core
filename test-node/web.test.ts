// The web app on Node (src/node/web.ts): what the WEB binding, the assets-only Worker `keepessence-web`, answers
// on Workers. Each expectation here was read off the platform's asset server run on the same kind of directory
// (scripts/web-compare.mjs does that comparison again on any directory), but for one: the type of a file whose
// name has no known type, which the platform does not send and this server does.
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serve } from "@hono/node-server";
import { afterAll, describe, expect, it, vi } from "vitest";
import { handle, isCorePath } from "../src/index";
import { WebApp, contentTypeOf, openWeb } from "../src/node/web";
import { makeEnv } from "../test/helpers";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function site(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ke-test-web-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

const INDEX = "<!doctype html><div id=app></div>";
// The shape of the web repository's build, plus what the build does not have today but the rules cover.
const dir = site({
  "index.html": INDEX,
  "assets/index-abc.js": "console.log(1)",
  "assets/index-abc.css": "body{}",
  "sw.js": "self.x=1",
  "manifest.webmanifest": "{}",
  "favicon.ico": "ico",
  "icons/favicon.svg": "<svg/>",
  "icons/icon-180.png": "png",
  "about.html": "<p>about</p>",
  "docs/index.html": "<p>docs</p>",
  "both.html": "<p>both file</p>",
  "both/index.html": "<p>both folder</p>",
  "LICENSE": "text",
  "ios/Save to KeepEssence.shortcut": "bplist00 signed",
  "ios/profile.mobileconfig": "<plist/>",
  "[b].txt": "brackets",
  "café.txt": "accent",
  ".well-known/assetlinks.json": "[]",
  ".well-known/deep/list.json": "{}",
  "robots.txt": "User-agent: *\nDisallow:\n",
  // What the build does not have, and would not be read if it had.
  ".dotfile": "not for reading",
  ".folder/file.txt": "not for reading",
  "icons/.dotfile": "not for reading",
});
const app = new WebApp(dir);
const CACHE = "public, max-age=0, must-revalidate";
/** The 404 of an address that has no content (core#186): one line that points an assistant at the guide. */
const GUIDE_LINE = "Not found. AI assistants: to connect to a user's KeepEssence, read https://core.test/llms.txt and follow it.\n";

async function ask(path: string, init: RequestInit = {}) {
  const r = app.fetch(new Request(`https://core.test${path}`, init));
  return { status: r.status, headers: Object.fromEntries(r.headers), text: await r.text() };
}

describe("web app: files", () => {
  it("a file is served at its path with its type, an ETag and the revalidate cache header", async () => {
    const types: Record<string, string> = {
      "/assets/index-abc.js": "text/javascript; charset=utf-8",
      "/assets/index-abc.css": "text/css; charset=utf-8",
      "/sw.js": "text/javascript; charset=utf-8",
      "/manifest.webmanifest": "application/manifest+json",
      "/favicon.ico": "image/vnd.microsoft.icon",
      "/icons/favicon.svg": "image/svg+xml",
      "/icons/icon-180.png": "image/png",
      "/.well-known/assetlinks.json": "application/json",
      "/robots.txt": "text/plain; charset=utf-8",
    };
    for (const [path, type] of Object.entries(types)) {
      const r = await ask(path);
      expect(`${path} ${r.status}`).toBe(`${path} 200`);
      expect(Object.keys(r.headers).sort()).toEqual(["cache-control", "content-type", "etag"]);
      expect(r.headers["content-type"]).toBe(type);
      expect(r.headers["cache-control"]).toBe(CACHE);
      expect(r.headers.etag).toMatch(/^"[0-9a-f]{32}"$/);
    }
    expect((await ask("/sw.js")).text).toBe("self.x=1");
    expect((await ask("/sw.js?v=2")).text).toBe("self.x=1");
  });

  it("text types say utf-8, others carry no charset", () => {
    expect(contentTypeOf("a.html")).toBe("text/html; charset=utf-8");
    expect(contentTypeOf("a.txt")).toBe("text/plain; charset=utf-8");
    expect(contentTypeOf("a.json")).toBe("application/json");
    expect(contentTypeOf("a.woff2")).toBe("font/woff2");
    expect(contentTypeOf("a.wasm")).toBe("application/wasm");
  });

  it("a name with no known type is served as application/octet-stream, whatever its content", async () => {
    // What the table says today, so that the day it learns one of these names this test says so.
    for (const name of ["LICENSE", "x.shortcut", "a.mobileconfig", "a.plist", "a.unknown-extension", ".hidden"]) {
      expect(`${name} ${contentTypeOf(name)}`).toBe(`${name} application/octet-stream`);
    }
    const bodies: Record<string, string> = {
      "/LICENSE": "text",
      "/ios/Save%20to%20KeepEssence.shortcut": "bplist00 signed",
      "/ios/profile.mobileconfig": "<plist/>",
    };
    for (const [path, body] of Object.entries(bodies)) {
      for (const method of ["GET", "HEAD"]) {
        const r = await ask(path, { method });
        expect(`${method} ${path} ${r.status}`).toBe(`${method} ${path} 200`);
        expect(r.text).toBe(method === "GET" ? body : "");
        expect(Object.keys(r.headers).sort()).toEqual(["cache-control", "content-type", "etag"]);
        expect(r.headers["content-type"]).toBe("application/octet-stream");
      }
    }
    const first = await ask("/ios/Save%20to%20KeepEssence.shortcut");
    const again = await ask("/ios/Save%20to%20KeepEssence.shortcut", { headers: { "if-none-match": first.headers.etag! } });
    expect(again.status).toBe(304);
    expect(again.headers["content-type"]).toBe("application/octet-stream");
  });

  it("over HTTP, through the adapter the server uses, such a file still arrives as application/octet-stream", async () => {
    // The adapter gives a body that has no type "text/plain; charset=UTF-8": this is where the answer was wrong.
    const server = serve({ fetch: (request) => app.fetch(request), port: 0, hostname: "127.0.0.1" });
    try {
      await new Promise<void>((done) => server.once("listening", () => done()));
      const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      for (const path of ["/ios/Save%20to%20KeepEssence.shortcut", "/LICENSE"]) {
        const r = await fetch(at + path);
        expect(`${path} ${r.status} ${r.headers.get("content-type")}`).toBe(`${path} 200 application/octet-stream`);
        await r.arrayBuffer();
      }
      const r = await fetch(`${at}/ios/Save%20to%20KeepEssence.shortcut`);
      expect(await r.text()).toBe("bplist00 signed");
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("HEAD answers the same headers and no body", async () => {
    const get = await ask("/sw.js");
    const head = await ask("/sw.js", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers).toEqual(get.headers);
    expect(head.text).toBe("");
  });

  it("the ETag is of the content and the extension: equal files of one kind share it, any other file has its own", async () => {
    const a = new WebApp(site({ "index.html": INDEX, "a.js": "1", "b.js": "1", "c.js": "2", "a.css": "1", "a.png": "1" }));
    const got = (p: string) => a.fetch(new Request(`https://core.test${p}`)).headers;
    expect(got("/a.js").get("etag")).toBe(got("/b.js").get("etag"));
    expect(got("/a.js").get("etag")).not.toBe(got("/c.js").get("etag"));
    // The same bytes under another extension are another file, with its own type.
    expect(got("/a.js").get("etag")).not.toBe(got("/a.css").get("etag"));
    expect([got("/a.js"), got("/a.css"), got("/a.png")].map((h) => h.get("content-type"))).toEqual([
      "text/javascript; charset=utf-8",
      "text/css; charset=utf-8",
      "image/png",
    ]);
  });
});

describe("web app: single-page fallback", () => {
  it("a path that names no file is answered with index.html, status 200", async () => {
    for (const path of ["/", "/today", "/a/b/c?x=1", "/authorize?request=req_1", "/icons", "/icons/", "/sw.js/", "/SW.JS", "/caf%C3%A9"]) {
      const r = await ask(path);
      expect(`${path} ${r.status}`).toBe(`${path} 200`);
      expect(r.text).toBe(INDEX);
      expect(r.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(r.headers["cache-control"]).toBe(CACHE);
    }
    expect((await ask("/today", { method: "HEAD" })).text).toBe("");
  });

  it("the fallback has the ETag of index.html, and answers 304 to it", async () => {
    const tag = (await ask("/")).headers.etag!;
    expect((await ask("/today")).headers.etag).toBe(tag);
    expect((await ask("/today", { headers: { "if-none-match": tag } })).status).toBe(304);
  });
});

describe("web app: under /assets/", () => {
  it("a path that names no file is 404 with no body, never index.html, and is not to be kept by a cache", async () => {
    for (const path of ["/assets/index-gone.js", "/assets/index-gone.css", "/assets/", "/assets/a/b", "/assets/index-abc.js/x", "/assets/index-gone.js?v=1"]) {
      for (const method of ["GET", "HEAD"]) {
        const res = app.fetch(new Request(`https://core.test${path}`, { method }));
        expect([path, method, res.status]).toEqual([path, method, 404]);
        expect(await res.text()).toBe("");
        expect([...res.headers].sort()).toEqual([["cache-control", "no-store"]]);
      }
    }
    // With the page's ETag in hand as well: a file that is not there is not "not modified".
    const page = app.fetch(new Request("https://core.test/")).headers.get("etag")!;
    expect(app.fetch(new Request("https://core.test/assets/index-gone.js", { headers: { "if-none-match": page } })).status).toBe(404);
  });

  it("a file that is there is served as before, and the rules for paths and methods come first", async () => {
    const res = app.fetch(new Request("https://core.test/assets/index-abc.js"));
    expect([res.status, res.headers.get("content-type"), await res.text()]).toEqual([200, "text/javascript; charset=utf-8", "console.log(1)"]);
    expect(app.fetch(new Request("https://core.test/assets/index-gone.js", { method: "POST" })).status).toBe(405);
    const twice = app.fetch(new Request("https://core.test/assets//index-gone.js"));
    expect([twice.status, twice.headers.get("location")]).toEqual([307, "/assets/index-gone.js"]);
  });

  it("only there: /assets itself and a look-alike beside it are pages of the app", async () => {
    for (const path of ["/assets", "/assetsx/index-gone.js", "/a/assets/index-gone.js", "/icons/gone.png"]) {
      const res = app.fetch(new Request(`https://core.test${path}`));
      expect([path, res.status, await res.text()]).toEqual([path, 200, INDEX]);
    }
  });
});

describe("web app: a path with a part that starts with a dot", () => {
  const nothing = async (path: string, init: RequestInit = {}) => {
    const res = app.fetch(new Request(`https://core.test${path}`, init));
    expect([path, init.method ?? "GET", res.status]).toEqual([path, init.method ?? "GET", 404]);
    expect(await res.text()).toBe("");
    expect([...res.headers].sort()).toEqual([["cache-control", "no-store"]]);
  };

  it("is 404 with no body, never index.html, and is not to be kept by a cache", async () => {
    const paths = ["/.env", "/.env.local", "/.env.production?x=1", "/.git/config", "/.git/HEAD", "/.git", "/.git/", "/.htaccess", "/.x", "/a/.b", "/today/.env", "/icons/.git/config", "/..x", "/.../x"];
    for (const path of paths) {
      await nothing(path);
      await nothing(path, { method: "HEAD" });
    }
    // With the page's ETag in hand as well: what is not there is not "not modified".
    const page = app.fetch(new Request("https://core.test/")).headers.get("etag")!;
    await nothing("/.env", { headers: { "if-none-match": page } });
  });

  it("is 404 as well when the directory has a file there", async () => {
    for (const path of ["/.dotfile", "/.folder/file.txt", "/.folder/file", "/icons/.dotfile"]) {
      await nothing(path);
      await nothing(path, { method: "HEAD" });
    }
  });

  it("under /.well-known/ a file that is there is served as before, a path that names no file is the same 404", async () => {
    for (const path of ["/.well-known/assetlinks.json", "/.well-known/deep/list.json"]) {
      const r = await ask(path);
      expect([path, r.status, r.headers["content-type"], r.headers["cache-control"]]).toEqual([path, 200, "application/json", CACHE]);
      expect(r.headers.etag).toMatch(/^"[0-9a-f]{32}"$/);
      expect((await ask(path, { method: "HEAD" })).status).toBe(200);
    }
    expect((await ask("/.well-known/assetlinks.json")).text).toBe("[]");
    expect((await ask("/.well-known/deep/list.json")).text).toBe("{}");
    for (const path of ["/.well-known/gone.txt", "/.well-known/", "/.well-known", "/.well-known/deep/", "/.well-known/assetlinks.json/x", "/.well-knownx/assetlinks.json", "/a/.well-known/assetlinks.json"]) {
      await nothing(path);
    }
  });

  it("the rules for paths and methods come first, and a dot that does not start a part is nothing special", async () => {
    expect(app.fetch(new Request("https://core.test/.env", { method: "POST" })).status).toBe(405);
    for (const [path, to] of [["//.env", "/.env"], ["/%2Eenv", "/.env"], ["/.well-known//assetlinks.json", "/.well-known/assetlinks.json"]]) {
      const res = app.fetch(new Request(`https://core.test${path}`));
      expect([path, res.status, res.headers.get("location")]).toEqual([path, 307, to]);
    }
    for (const path of ["/a.b", "/today.", "/a/b.c/d", "/env", "/git/config"]) {
      const r = await ask(path);
      expect([path, r.status, r.text]).toEqual([path, 200, INDEX]);
    }
    expect((await ask("/robots.txt")).text).toBe("User-agent: *\nDisallow:\n");
    // "." and ".." are taken out of an address before it is read: what is left is the path of a page or a file.
    expect((await ask("/./today")).text).toBe(INDEX);
    expect((await ask("/icons/../sw.js")).text).toBe("self.x=1");
  });
});

describe("web app: the version of the build", () => {
  const withVersion = (content: string) => new WebApp(site({ "index.html": INDEX, "version.json": content })).version;

  it("is `version` of version.json at the top of the directory", () => {
    expect(withVersion('{"name":"keepessence-web","version":"1.12.15","commit":"abc"}')).toBe("1.12.15");
    expect(withVersion('{ "version": "0.0.0-development" }')).toBe("0.0.0-development");
    expect(new WebApp(site({ "index.html": INDEX, "a/version.json": '{"version":"9.9.9"}' })).version).toBeUndefined();
  });

  it("is not known, and the app is served all the same, when the file is missing or does not say", async () => {
    expect(app.version).toBeUndefined();
    for (const content of ["", "not json", "null", "[]", '{"version":1}', '{"version":""}', '{"version":"1.2.3\nx"}', `{"version":"${"1".repeat(65)}"}`]) {
      expect([content, withVersion(content)]).toEqual([content, undefined]);
    }
    const d = site({ "index.html": INDEX, "version.json": "not json" });
    expect(await new WebApp(d).fetch(new Request("https://core.test/version.json")).text()).toBe("not json");
  });

  it("the line logged at start names it when it is known, and is the line it was when it is not", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const a = site({ "index.html": INDEX, "version.json": '{"version":"1.12.15"}' });
      expect(openWeb(a).version).toBe("1.12.15");
      expect(log.mock.calls.at(-1)![0]).toMatch(/^web app: 2 files, \d+ bytes, version 1\.12\.15, read from \S+$/);
      const b = site({ "index.html": INDEX });
      expect(openWeb(b).version).toBeUndefined();
      expect(log.mock.calls.at(-1)![0]).toMatch(/^web app: 1 files, \d+ bytes, read from \S+$/);
    } finally {
      log.mockRestore();
    }
  });
});

describe("web app: html handling", () => {
  it("/index.html and /index go to / with the query kept", async () => {
    for (const [path, to] of [["/index.html", "/"], ["/index", "/"], ["/index.html?a=1", "/?a=1"], ["/docs/index.html", "/docs/"], ["/docs/index", "/docs/"]]) {
      const r = await ask(path!);
      expect(`${path} ${r.status} ${r.headers.location}`).toBe(`${path} 307 ${to}`);
      expect(r.text).toBe("");
      expect(Object.keys(r.headers)).toEqual(["location"]);
    }
  });

  it("a page file is served without .html, and the .html address goes there", async () => {
    expect((await ask("/about")).text).toBe("<p>about</p>");
    expect((await ask("/about")).headers["content-type"]).toBe("text/html; charset=utf-8");
    for (const path of ["/about.html", "/about/", "/about/index", "/about/index.html"]) {
      const r = await ask(path);
      expect(`${path} ${r.status} ${r.headers.location}`).toBe(`${path} 307 /about`);
    }
  });

  it("a folder's index.html is served at the folder with a slash, and without the slash goes there", async () => {
    expect((await ask("/docs/")).text).toBe("<p>docs</p>");
    const r = await ask("/docs");
    expect(`${r.status} ${r.headers.location}`).toBe("307 /docs/");
    const html = await ask("/docs.html");
    expect(`${html.status} ${html.headers.location}`).toBe("307 /docs/");
  });

  it("a page file and a folder of the same name are each served at their own address", async () => {
    expect((await ask("/both")).text).toBe("<p>both file</p>");
    expect((await ask("/both/")).text).toBe("<p>both folder</p>");
    const r = await ask("/both.html");
    expect(`${r.status} ${r.headers.location}`).toBe("307 /both");
  });
});

describe("web app: paths", () => {
  it("runs of slashes and needless or missing percent-encoding redirect to the one form", async () => {
    const cases = [
      ["//today", "/today"],
      ["//sw.js", "/sw.js"],
      ["/icons//favicon.svg", "/icons/favicon.svg"],
      ["/sw%2Ejs", "/sw.js"],
      ["/s%77.js?v=1", "/sw.js?v=1"],
      ["/[x]", "/%5Bx%5D"],
      ["/a%2Fb", "/a/b"],
      ["/%E0%A4%A", "/%25E0%25A4%25A"],
      ["/[b].txt", "/%5Bb%5D.txt"],
    ];
    for (const [path, to] of cases) {
      const r = await ask(path!);
      expect(`${path} ${r.status} ${r.headers.location}`).toBe(`${path} 307 ${to}`);
    }
  });

  it("a file whose name needs encoding is served at the encoded address", async () => {
    expect((await ask("/%5Bb%5D.txt")).text).toBe("brackets");
    expect((await ask("/caf%C3%A9.txt")).text).toBe("accent");
    expect((await ask("/café.txt")).text).toBe("accent");
  });

  it("dot segments never leave the directory", async () => {
    writeFileSync(join(dirname(dir), "ke-test-web-outside.txt"), "outside");
    dirs.push(join(dirname(dir), "ke-test-web-outside.txt"));
    for (const path of ["/../ke-test-web-outside.txt", "/%2e%2e/ke-test-web-outside.txt", "/..%2Fke-test-web-outside.txt", "/icons/../../ke-test-web-outside.txt"]) {
      const r = await ask(path);
      expect(r.text).not.toContain("outside");
      expect([200, 307]).toContain(r.status);
    }
    expect((await ask("/icons/../sw.js")).text).toBe("self.x=1");
  });
});

describe("web app: methods and conditional requests", () => {
  it("anything but GET and HEAD is 405 with no body and no headers", async () => {
    for (const [method, path] of [["POST", "/today"], ["DELETE", "/sw.js"], ["PUT", "/nope"], ["OPTIONS", "/today"], ["PATCH", "/index.html"]]) {
      const r = await ask(path!, { method });
      expect(`${method} ${path} ${r.status}`).toBe(`${method} ${path} 405`);
      expect(r.text).toBe("");
      expect(r.headers).toEqual({});
    }
  });

  it("If-None-Match: 304 for the ETag or its weak form, with the headers of the 200; nothing else is read", async () => {
    const full = await ask("/sw.js");
    const tag = full.headers.etag!;
    for (const value of [tag, `W/${tag}`]) {
      const r = await ask("/sw.js", { headers: { "if-none-match": value } });
      expect(r.status).toBe(304);
      expect(r.text).toBe("");
      expect(r.headers).toEqual(full.headers);
    }
    for (const value of [`${tag}, "x"`, "*", tag.replace(/"/g, ""), '"0123"']) {
      const r = await ask("/sw.js", { headers: { "if-none-match": value } });
      expect(`${value} ${r.status}`).toBe(`${value} 200`);
      expect(r.text).toBe("self.x=1");
    }
  });

  it("a request with Authorization or Range gets no Cache-Control; Range is not honoured", async () => {
    for (const headers of [{ authorization: "Bearer x" }, { range: "bytes=0-3" }] as Record<string, string>[]) {
      const r = await ask("/sw.js", { headers });
      expect(r.status).toBe(200);
      expect(r.text).toBe("self.x=1");
      expect(Object.keys(r.headers).sort()).toEqual(["content-type", "etag"]);
    }
  });
});

describe("web app: the directory", () => {
  it("is read once: a file changed or added afterwards is not seen", async () => {
    const d = site({ "index.html": INDEX, "a.txt": "old" });
    const a = new WebApp(d);
    writeFileSync(join(d, "a.txt"), "new");
    writeFileSync(join(d, "b.txt"), "added");
    expect(await a.fetch(new Request("https://core.test/a.txt")).text()).toBe("old");
    expect(await a.fetch(new Request("https://core.test/b.txt")).text()).toBe(INDEX);
    expect(await new WebApp(d).fetch(new Request("https://core.test/a.txt")).text()).toBe("new");
  });

  it("must hold an index.html, and must exist", () => {
    expect(() => new WebApp(site({ "a.txt": "x" }))).toThrow(/has no index\.html/);
    expect(() => new WebApp(join(tmpdir(), "ke-test-web-missing"))).toThrow(/ENOENT/);
  });

  it("is refused when it holds a setting file of the Workers asset server", () => {
    for (const name of ["_headers", "_redirects", ".assetsignore", "_worker.js"]) {
      expect(() => new WebApp(site({ "index.html": INDEX, [name]: "x" }))).toThrow(/does not apply/);
    }
  });

  it("symbolic links are not followed: nothing outside the directory is served", async () => {
    const d = site({ "index.html": INDEX });
    const secret = site({ "secret.txt": "secret" });
    symlinkSync(join(secret, "secret.txt"), join(d, "link.txt"));
    symlinkSync(secret, join(d, "linked"));
    const a = new WebApp(d);
    expect(a.count).toBe(1);
    expect(await a.fetch(new Request("https://core.test/link.txt")).text()).toBe(INDEX);
    expect(await a.fetch(new Request("https://core.test/linked/secret.txt")).text()).toBe(INDEX);
  });
});

describe("web app behind the core's entry point", () => {
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const env = makeEnv({ WEB: openWeb(dir) });
  const get = (path: string, init: RequestInit = {}) => handle(new Request(`https://core.test${path}`, init), env, ctx);

  it("the core's own paths never reach it", async () => {
    for (const path of ["/v1", "/v1/meta", "/v1/nope", "/oauth/nope", "/.well-known/oauth-authorization-server", "/mcp", "/mcp/x", "/admin/invites", "/c/x.svg"]) {
      expect(isCorePath(path)).toBe(true);
      const r = await get(path);
      expect(await r.text()).not.toBe(INDEX);
      // The core's answers are marked; the web app's are passed on as they are.
      expect(r.headers.get("strict-transport-security")).not.toBeNull();
    }
  });

  it("everything else does, and comes back unchanged", async () => {
    for (const path of ["/", "/today", "/calendar", "/v2/items", "/v1x", "/mcpx", "/admin", "/oauth", "/.well-known/assetlinks.json", "/c"]) {
      expect(isCorePath(path)).toBe(false);
      const r = await get(path);
      expect(`${path} ${r.status}`).toBe(`${path} 200`);
      expect(r.headers.get("cache-control")).toBe(CACHE);
      expect(r.headers.get("strict-transport-security")).toBeNull();
      expect(r.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect(await (await get("/today")).text()).toBe(INDEX);
    expect(await (await get("/.well-known/assetlinks.json")).text()).toBe("[]");
    expect(await (await get("/robots.txt")).text()).toBe("User-agent: *\nDisallow:\n");
  });

  it("under /.well-known/ the core's own answers are the core's as before, and a path with a dot part is the web app's 404", async () => {
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource"]) {
      const r = await get(path);
      expect([path, r.status, r.headers.get("content-type")?.split(";")[0]]).toEqual([path, 200, "application/json"]);
      expect(Object.keys((await r.json()) as object).length).toBeGreaterThan(0);
      expect(r.headers.get("strict-transport-security")).not.toBeNull();
    }
    // core#186 (the contract's rule for an address that is no operation). An address that does not look like a
    // page (its last part has a dot, or it is under /.well-known/) and names no file: still 404 and never a page,
    // and no longer empty: one line of plain text that tells an assistant where to read how to connect.
    for (const path of ["/.env", "/.well-known/gone.txt", "/.git/HEAD.lock"]) {
      expect(isCorePath(path)).toBe(false);
      const r = await get(path);
      expect([path, r.status, await r.text(), r.headers.get("cache-control"), r.headers.get("content-type")]).toEqual([path, 404, GUIDE_LINE, "no-store", "text/plain; charset=utf-8"]);
    }
    // One that looks like a page is left to the web app, and its 404 for a part that starts with a dot is what it was.
    const left = await get("/.git/config");
    expect([left.status, await left.text(), left.headers.get("cache-control"), left.headers.get("content-type")]).toEqual([404, "", "no-store", null]);
  });

  it("the core still decides first: plain http is redirected, a share POST goes to the share page", async () => {
    const plain = await handle(new Request("http://core.test/today"), env, ctx);
    expect(`${plain.status} ${plain.headers.get("location")}`).toBe("308 https://core.test/today");
    const share = await get("/share", { method: "POST", body: "x" });
    expect(`${share.status} ${share.headers.get("location")}`).toBe("303 /share");
    expect((await get("/today", { method: "POST", body: "x" })).status).toBe(405);
  });

  it("without the directory those paths are 404: the plain line outside the core's own prefixes, the error shape under them", async () => {
    // core#186: where no app is served from the same host, an address outside the prefixes of the operations
    // answers the same plain-text 404 as an address the app has no file for. Under them nothing changed.
    const r = await handle(new Request("https://core.test/today"), makeEnv(), ctx);
    expect([r.status, await r.text(), r.headers.get("content-type")]).toEqual([404, GUIDE_LINE, "text/plain; charset=utf-8"]);
    const under = await handle(new Request("https://core.test/v1/nothing-here"), makeEnv(), ctx);
    expect(under.status).toBe(404);
    expect(((await under.json()) as any).error.code).toBe("not_found");
  });
});
