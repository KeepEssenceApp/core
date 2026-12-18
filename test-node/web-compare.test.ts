// How scripts/web-compare.mjs judges a pair of answers (scripts/web-compare-lib.mjs). The script itself needs
// `wrangler dev` and is run by hand; what is tried here is that the difference it lets through under /assets/ is
// that one and no other. The answers of this server are the real ones (src/node/web.ts); the platform's are
// written down as `wrangler dev` gives them: for a path that names no file, the page.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { WebApp } from "../src/node/web";
import { type Answer, MISSING, hasDotPart, judge, noPageThere, shown, sidesWithoutEtag, underAssets } from "../scripts/web-compare-lib.mjs";

const dir = mkdtempSync(join(tmpdir(), "ke-test-web-compare-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const INDEX = "<!doctype html><div id=app></div>";
for (const [name, content] of Object.entries({ "index.html": INDEX, "assets/index-abc.css": "body{}", LICENSE: "MIT" })) {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), content);
}
const app = new WebApp(dir);

/** What this server answers, in the form the script reads off the wire. */
async function node(path: string, method = "GET"): Promise<Answer> {
  const res = app.fetch(new Request(`https://core.test${path}`, { method }));
  return { status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) };
}
const answer = (status: number, headers: Record<string, string>, body = ""): Answer => ({ status, headers, body: Buffer.from(body) });
/** The platform's answer for a path that names no file: the page. Its ETag is its own, of the same form. */
const PAGE = answer(200, { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=0, must-revalidate", etag: `"${"0".repeat(32)}"` }, INDEX);
const HEAD_PAGE: Answer = { ...PAGE, body: Buffer.alloc(0) };

// Under /assets/ and no file, each made the way the script makes them or the way a release leaves them behind:
// a name that was never there, a file's name with "/" after it, a file's name with more after it, with a query.
const NO_FILE = ["/assets/gone-123.js", "/assets/index-abc.css/", "/assets/index-abc.css/x", "/assets/", "/assets/index-old.css?v=1"];

describe("web-compare: under /assets/, a path that names no file", () => {
  it("is as meant when workers answers the page and node 404, no body, no-store: by what was asked, not by a name", async () => {
    for (const path of NO_FILE) {
      expect([path, judge({ path, workers: PAGE, here: await node(path), page: PAGE }).verdict]).toEqual([path, "meant-404"]);
      expect([path, judge({ path, workers: HEAD_PAGE, here: await node(path, "HEAD"), page: HEAD_PAGE }).verdict]).toEqual([path, "meant-404"]);
    }
    expect(shown(await node("/assets/gone-123.js"))).toBe(MISSING);
  });

  it("is different when node answers anything else: the status, the body, the cache header, one header more", async () => {
    const path = "/assets/index-abc.css/";
    const wrong: Record<string, Answer> = {
      "the page, as before the change": await node("/today"),
      "the page, exactly as workers": PAGE,
      "404 with a body": answer(404, { "cache-control": "no-store" }, "Not Found"),
      "404 that may be kept": answer(404, { "cache-control": "public, max-age=0, must-revalidate" }),
      "404 with no cache header": answer(404, {}),
      "404 with a type": answer(404, { "cache-control": "no-store", "content-type": "text/html; charset=utf-8" }),
      "404 with an ETag": answer(404, { "cache-control": "no-store", etag: `"${"0".repeat(32)}"` }),
      "410": answer(410, { "cache-control": "no-store" }),
      "a redirect": answer(307, { location: "/assets/index-abc.css" }),
      "the file itself": await node("/assets/index-abc.css"),
    };
    for (const [what, here] of Object.entries(wrong)) {
      const { verdict, expected } = judge({ path, workers: PAGE, here, page: PAGE });
      expect([what, verdict]).toEqual([what, "different"]);
      expect(expected).toContain(MISSING);
    }
  });
});

// A part that starts with a dot and no file, as the script asks them and as they may be written.
const DOT_NO_FILE = ["/.name", "/.folder/file", "/a/.b", "/.well-known/x", "/%2Ename", "/.name?v=1", "/a/../.name"];

describe("web-compare: a path with a part that starts with a dot, and no file", () => {
  it("is as meant when workers answers the page and node 404, no body, no-store", async () => {
    for (const path of DOT_NO_FILE) {
      expect([path, hasDotPart(path), underAssets(path)]).toEqual([path, true, false]);
      const here = path === "/%2Ename" ? await node("/.name") : await node(path);
      expect([path, judge({ path, workers: PAGE, here, page: PAGE }).verdict]).toEqual([path, "meant-404"]);
    }
    expect(shown(await node("/.name"))).toBe(MISSING);
  });

  it("is different when node answers the page as before, or a 404 that is not that one", async () => {
    for (const here of [await node("/today"), PAGE, answer(404, { "cache-control": "no-store" }, "Not Found"), answer(404, {}), answer(403, { "cache-control": "no-store" })]) {
      const { verdict, expected } = judge({ path: "/.name", workers: PAGE, here, page: PAGE });
      expect(verdict).toBe("different");
      expect(expected).toContain(MISSING);
    }
  });

  it("goes no further: \".\" and \"..\" are no such part, nor is a dot inside a name", async () => {
    for (const path of ["/../x", "/a/../b", "/a/./b", "/%2e%2e/x", "/a.b", "/today.", "/robots.txt"]) {
      expect([path, noPageThere(path)]).toEqual([path, false]);
      expect([path, judge({ path, workers: PAGE, here: await node("/today") }).verdict]).toEqual([path, "same"]);
      expect([path, judge({ path, workers: PAGE, here: await node("/.name"), page: PAGE }).verdict]).toEqual([path, "different"]);
    }
  });
});

describe("web-compare: the rule for /assets/ goes no further", () => {
  it("a file that is there under /assets/ is compared in full", async () => {
    const path = "/assets/index-abc.css";
    const here = await node(path);
    const workers: Answer = { ...here, headers: { ...here.headers, etag: `"${"1".repeat(32)}"` } };
    expect(judge({ path, workers, here, page: PAGE }).verdict).toBe("same");
    // A 404 where the platform has the file is not let through because the path is under /assets/.
    expect(judge({ path, workers, here: await node("/assets/gone.css"), page: PAGE }).verdict).toBe("different");
    expect(judge({ path, workers, here: { ...here, body: Buffer.from("body{ }") }, page: PAGE }).verdict).toBe("different");
    expect(judge({ path, workers, here: { ...here, headers: { ...here.headers, "cache-control": "no-store" } }, page: PAGE }).verdict).toBe("different");
  });

  it("a path that is not under /assets/ is compared in full, a 404 there included", async () => {
    for (const path of ["/today", "/assets", "/assetsx/gone.js", "/a/assets/gone.js", "/ASSETS/INDEX-ABC.CSS"]) {
      expect(noPageThere(path)).toBe(false);
      expect([path, judge({ path, workers: PAGE, here: await node(path) }).verdict]).toEqual([path, "same"]);
      expect([path, judge({ path, workers: PAGE, here: await node("/assets/gone.js"), page: PAGE }).verdict]).toEqual([path, "different"]);
    }
  });

  it("when workers does not answer the page, the two are compared as anywhere", async () => {
    // "/assets//gone.js": both sides send the browser to the path with one "/".
    const path = "/assets//gone.js";
    const here = await node(path);
    expect(here.status).toBe(307);
    expect(judge({ path, workers: answer(307, { location: "/assets/gone.js" }), here, page: PAGE }).verdict).toBe("same");
    expect(judge({ path, workers: answer(307, { location: "/assets/gone.js" }), here: await node("/assets/gone.js"), page: PAGE }).verdict).toBe("different");
    // Another method: 405 on both, and a 404 from node is reported.
    const refused = await node("/assets/gone.js", "POST");
    expect(refused.status).toBe(405);
    expect(judge({ path: "/assets/gone.js", workers: refused, here: refused, page: refused }).verdict).toBe("same");
    expect(judge({ path: "/assets/gone.js", workers: refused, here: await node("/assets/gone.js"), page: refused }).verdict).toBe("different");
  });

  it("the type of a file with no known type is still the other difference that is meant, and only that", async () => {
    const here = await node("/LICENSE");
    const { "content-type": _, ...rest } = here.headers;
    expect(here.headers["content-type"]).toBe("application/octet-stream");
    expect(judge({ path: "/LICENSE", workers: { ...here, headers: rest }, here }).verdict).toBe("meant-type");
    expect(judge({ path: "/LICENSE", workers: { ...here, headers: rest, status: 404 }, here }).verdict).toBe("different");
  });

  it("a side that sends no ETag is named, so that the conditional requests are not asked with nothing", async () => {
    const here = await node("/");
    expect(sidesWithoutEtag(PAGE, here)).toEqual([]);
    expect(sidesWithoutEtag(answer(404, {}), here)).toEqual(["workers"]);
    expect(sidesWithoutEtag(PAGE, await node("/assets/gone.js"))).toEqual(["node"]);
    expect(sidesWithoutEtag(answer(404, {}), answer(404, { etag: "" }))).toEqual(["workers", "node"]);
  });
});
