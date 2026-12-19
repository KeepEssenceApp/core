// What an assistant is told when it has only an address (core#186, spec#66 K35): the page at /llms.txt, the
// sentence a 401 of the assistant endpoint ends with, and the line of a 404 of an address that has no content.
//
// All three are words of the user experience (spec#67) and are not in this repository yet. Until they are, nothing
// stands in for them, and that is what is held here: /llms.txt has no content (404, and never a page of the web
// app), the 401 of the assistant endpoint says what the 401 of every operation says, and an address outside the
// core's own is answered as it was before keys: by the web app where there is one, by the error shape where not.
import { describe, expect, it } from "vitest";
import { isCorePath } from "../src/index";
import { call, makeEnv, makeKey, rpc, signIn } from "./helpers";

/** No answer may carry a word that stands in for the ones that are not written yet. */
const STAND_INS = ["llms.txt", "AI assistants", "How to connect", "接入的办法"];
const standIns = (text: string) => STAND_INS.filter((w) => text.includes(w));

describe("K35 what an assistant reads first: nothing stands in for the words that are not written yet", () => {
  it("K35 guide: /llms.txt answers 404 until its words are here, to everybody, and is never a page of the web app", async () => {
    const env = makeEnv();
    const nothing = await call(env, "GET", "/v1/nope");
    const r = await call(env, "GET", "/llms.txt");
    expect([r.status, r.json.error.code, r.json.error.message]).toEqual([404, "not_found", nothing.json.error.message]);
    expect(r.headers.get("content-type")).toContain("application/json");
    expect(standIns(r.text)).toEqual([]);
    // The same with a credential, with a key, with a wrong one: nothing of the caller decides it.
    const ann = await signIn(env);
    const key = await makeKey(env, ann, "analyzer");
    for (const token of [ann.token, key.key, "nonsense"]) {
      const again = await call(env, "GET", "/llms.txt", { token });
      expect([again.status, again.json.error.code, again.json.error.message]).toEqual([404, "not_found", r.json.error.message]);
    }
    // In the caller's language, as the 404 of any address of the core that names nothing.
    const zh = await call(env, "GET", "/llms.txt", { headers: { "accept-language": "zh" } });
    const nothingZh = await call(env, "GET", "/v1/nope", { headers: { "accept-language": "zh" } });
    expect([zh.status, zh.json.error.message]).toEqual([404, nothingZh.json.error.message]);
    expect(zh.json.error.message).not.toBe(r.json.error.message);
    // It is the core's own address: where a web app is served from the same host, the app is not asked, so the page
    // the app gives for an address it has no file for (status 200, HTML) is never what an assistant reads here.
    const seen: string[] = [];
    const web = { fetch: async (req: Request) => (seen.push(new URL(req.url).pathname), new Response("<html>app</html>", { headers: { "content-type": "text/html" } })) } as unknown as Fetcher;
    const withApp = makeEnv({ WEB: web });
    const behind = await call(withApp, "GET", "/llms.txt");
    expect([behind.status, behind.json.error.code, seen]).toEqual([404, "not_found", []]);
    expect((await call(withApp, "GET", "/today")).text).toBe("<html>app</html>");
    expect(isCorePath("/llms.txt")).toBe(true);
    expect(["/llms.txt/", "/llms-full.txt", "/x/llms.txt", "/LLMS.txt"].map(isCorePath)).toEqual([false, false, false, false]);
    // No other method has anything there either.
    for (const method of ["POST", "PUT", "DELETE"]) {
      const other = await call(env, method, "/llms.txt");
      expect(`${method} ${other.status >= 400 && other.status < 500} ${standIns(other.text).length}`).toBe(`${method} true 0`);
    }
  });

  it("K35 401: the assistant endpoint's 401 says what the 401 of every operation says, and keeps its header", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const key = await makeKey(env, ann, "writer");
    await call(env, "DELETE", `/v1/keys/${key.id}`, { token: ann.token });
    const plain = await call(env, "GET", "/v1/items?state=today", { token: "nonsense" });
    expect([plain.status, plain.json.error.code]).toEqual([401, "unauthorized"]);
    for (const token of [null, "nonsense", key.key, ann.token]) {
      const r = await rpc(env, token, "tools/list");
      expect([r.status, r.json.error.code, r.json.error.message]).toEqual([401, "unauthorized", plain.json.error.message]);
      expect(r.headers.get("www-authenticate")).toBe('Bearer resource_metadata="https://core.test/.well-known/oauth-protected-resource"');
      expect(standIns(r.text)).toEqual([]);
      expect(r.text).not.toContain(key.key.slice(3, 20));
    }
    const zhPlain = await call(env, "GET", "/v1/items?state=today", { token: "nonsense", headers: { "accept-language": "zh" } });
    const zh = await call(env, "POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { "accept-language": "zh" } });
    expect([zh.status, zh.json.error.message]).toEqual([401, zhPlain.json.error.message]);
    expect(zh.json.error.message).not.toBe(plain.json.error.message);
    expect(standIns(zh.text)).toEqual([]);
  });

  it("K35 404: an address outside the core's own is answered as before keys: by the web app where there is one, by the error shape where not", async () => {
    const paths = ["/", "/today", "/items/itm_1", "/robots.txt", "/.well-known/security.txt", "/openapi.json", "/favicon.ico", "/llms-full.txt", "/gone.png"];
    // No app on the host: the 404 of the error shape, as it always was.
    const bare = makeEnv();
    for (const path of paths) {
      const r = await call(bare, "GET", path);
      expect(`${path} ${r.status} ${r.json?.error?.code} ${standIns(r.text).length}`).toBe(`${path} 404 not_found 0`);
      expect(r.headers.get("content-type")).toContain("application/json");
    }
    // With an app: whatever the app answers, a page, a file or a 404 of its own, is passed on as it is.
    const seen: string[] = [];
    const web = {
      fetch: async (req: Request) => {
        const path = new URL(req.url).pathname;
        seen.push(path);
        if (path === "/favicon.ico") return new Response("icon", { headers: { "content-type": "image/x-icon" } });
        if (path === "/gone.png") return new Response("nothing here", { status: 404, headers: { "content-type": "text/plain" } });
        if (path.startsWith("/.well-known/")) return new Response(null, { status: 404 });
        return new Response("<html>app</html>", { headers: { "content-type": "text/html; charset=utf-8" } });
      },
    } as unknown as Fetcher;
    const env = makeEnv({ WEB: web });
    const got: string[] = [];
    for (const path of paths) {
      const r = await call(env, "GET", path);
      got.push(`${path} ${r.status} ${r.text}`);
    }
    expect(got).toEqual([
      "/ 200 <html>app</html>",
      "/today 200 <html>app</html>",
      "/items/itm_1 200 <html>app</html>",
      "/robots.txt 200 <html>app</html>",
      "/.well-known/security.txt 404 ",
      "/openapi.json 200 <html>app</html>",
      "/favicon.ico 200 icon",
      "/llms-full.txt 200 <html>app</html>",
      "/gone.png 404 nothing here",
    ]);
    expect(seen).toEqual(paths);
    // Under the core's own prefixes an address that is no operation is the 404 of the error shape, and the app is
    // not asked.
    for (const path of ["/v1/nope", "/oauth/nope", "/mcp/nope", "/c/nope", "/.well-known/oauth-nope"]) {
      const r = await call(env, "GET", path);
      expect(`${path} ${r.status} ${r.json?.error?.code}`).toBe(`${path} 404 not_found`);
    }
    expect(seen).toEqual(paths);
  });
});
