// What an assistant is told when it has only an address (core#186, spec#66 K35, core#140): the page at /llms.txt,
// the sentence a 401 of the assistant endpoint ends with, and the 404 of an address that has no content.
//
// The words of the page and of the 401 sentence are the user experience's (spec#67) and are not written yet: what
// is held here is where they are, their type, and that nothing of a key or of an account is in them.
import { afterEach, describe, expect, it, vi } from "vitest";
import { guideText } from "../src/handlers/keys";
import { looksLikePage } from "../src/index";
import { CONTRACT } from "../src/generated/contract";
import { call, makeEnv, makeKey, rpc, signIn } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const LINE = (origin: string) => `Not found. AI assistants: to connect to a user's KeepEssence, read ${origin}/llms.txt and follow it.\n`;

describe("K35 what an assistant reads first", () => {
  it("K35 guide: /llms.txt is plain text, public, the same for everybody, with the addresses of the host that was asked", async () => {
    const env = makeEnv();
    const r = await call(env, "GET", "/llms.txt");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("public, max-age=300");
    expect(r.text).toBe(guideText("https://core.test"));
    expect(r.text).toContain("https://core.test/mcp");
    expect(r.text).toContain("Authorization: Bearer <the key>");
    // The same with a credential, with a wrong one, in another language: nothing of the caller is in it.
    const ann = await signIn(env);
    const key = await makeKey(env, ann, "analyzer");
    for (const opts of [{ token: ann.token }, { token: key.key }, { token: "nonsense" }, { headers: { "accept-language": "zh" } }]) {
      const again = await call(env, "GET", "/llms.txt", opts);
      expect([again.status, again.text]).toEqual([200, r.text]);
    }
    expect(r.text).not.toContain(key.key.slice(3, 20));
    expect(r.text).not.toContain(ann.email);
    // Behind another public address, that address.
    const moved = await call(makeEnv({ PUBLIC_ORIGIN: "https://essence.example" }), "GET", "/llms.txt");
    expect(moved.text).toContain("https://essence.example/mcp");
    expect(moved.text).not.toContain("core.test");
    // It is the core's own: the app is not asked for it, and it answers GET only.
    const web = { fetch: async () => new Response("<html>app</html>", { headers: { "content-type": "text/html" } }) } as unknown as Fetcher;
    expect((await call(makeEnv({ WEB: web }), "GET", "/llms.txt")).text).toBe(r.text);
    expect((await call(env, "POST", "/llms.txt")).status).toBe(405);
    // The tools it names for each kind are the contract's: a writer key one, an analyzer key those not behind a switch.
    expect(r.text).toContain("can only save: save_item.");
    const analyzerLine = r.text.split("\n").find((l) => l.startsWith("- An analyzer key"))!;
    for (const t of CONTRACT.tools) expect(`${t.name}: ${analyzerLine.includes(t.name)}`).toBe(`${t.name}: ${t.name !== "delete_item"}`);
  });

  it("K35 401: the assistant endpoint's 401 ends with where to read how to connect, in the caller's language, and keeps its header", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const key = await makeKey(env, ann, "writer");
    await call(env, "DELETE", `/v1/keys/${key.id}`, { token: ann.token });
    for (const token of [null, "nonsense", key.key, ann.token]) {
      const r = await rpc(env, token, "tools/list");
      expect(r.status).toBe(401);
      expect(r.json.error.code).toBe("unauthorized");
      expect(r.json.error.message.endsWith(" How to connect: https://core.test/llms.txt")).toBe(true);
      expect(r.headers.get("www-authenticate")).toBe('Bearer resource_metadata="https://core.test/.well-known/oauth-protected-resource"');
      expect(r.text).not.toContain(key.key.slice(3, 20));
    }
    const zh = await call(env, "POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { "accept-language": "zh" } });
    expect(zh.json.error.message.endsWith(" 接入的办法见 https://core.test/llms.txt")).toBe(true);
    const moved = await rpc(makeEnv({ PUBLIC_ORIGIN: "https://essence.example" }), null, "tools/list");
    expect(moved.json.error.message.endsWith(" How to connect: https://essence.example/llms.txt")).toBe(true);
    // The 401 of every other operation is as it was: the error shape, no pointer.
    const plain = await call(env, "GET", "/v1/items?state=today", { token: key.key });
    expect(plain.status).toBe(401);
    expect(plain.json.error.message).not.toContain("llms.txt");
  });

  it("K35 404: an address without content answers 404 in plain text, one line that points at the guide, never a page", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...words: unknown[]) => void lines.push(words.join(" ")));
    // No app on the host: every address outside the core's own.
    const bare = makeEnv();
    for (const path of ["/", "/today", "/robots.txt", "/.well-known/security.txt", "/openapi.json", "/favicon.ico", "/llms-full.txt"]) {
      const r = await call(bare, "GET", path);
      expect(`${path} ${r.status} ${r.headers.get("content-type")} ${r.headers.get("cache-control")}`).toBe(`${path} 404 text/plain; charset=utf-8 no-store`);
      expect(r.text).toBe(LINE("https://core.test"));
    }
    expect((await call(bare, "HEAD", "/robots.txt")).text).toBe("");
    expect((await call(makeEnv({ PUBLIC_ORIGIN: "https://essence.example" }), "GET", "/robots.txt")).text).toBe(LINE("https://essence.example"));
    expect(lines.filter((l) => l.startsWith("request failed ")).every((l) => / 404 code=not_found /.test(l + " "))).toBe(true);

    // With an app: its pages for addresses that look like pages, its files where it has them, and for everything
    // else it would answer with a page, the 404 line.
    const seen: string[] = [];
    const web = {
      fetch: async (req: Request) => {
        const path = new URL(req.url).pathname;
        seen.push(path);
        if (path === "/assets/app.js") return new Response("app()", { headers: { "content-type": "text/javascript" } });
        if (path === "/manifest.webmanifest") return new Response("{}", { headers: { "content-type": "application/manifest+json" } });
        if (path === "/gone.png") return new Response("nothing here", { status: 404, headers: { "content-type": "text/plain" } });
        return new Response("<html>app</html>", { headers: { "content-type": "text/html; charset=utf-8" } });
      },
    } as unknown as Fetcher;
    const env = makeEnv({ WEB: web });
    const got = async (path: string) => {
      const r = await call(env, "GET", path);
      return `${path} ${r.status} ${r.text === LINE("https://core.test") ? "the line" : r.text}`;
    };
    expect(await got("/")).toBe("/ 200 <html>app</html>");
    expect(await got("/today")).toBe("/today 200 <html>app</html>");
    expect(await got("/items/itm_1")).toBe("/items/itm_1 200 <html>app</html>");
    expect(await got("/assets/app.js")).toBe("/assets/app.js 200 app()");
    expect(await got("/manifest.webmanifest")).toBe("/manifest.webmanifest 200 {}");
    expect(await got("/robots.txt")).toBe("/robots.txt 404 the line");
    expect(await got("/openapi.json")).toBe("/openapi.json 404 the line");
    expect(await got("/.well-known/security.txt")).toBe("/.well-known/security.txt 404 the line");
    expect(await got("/.well-known/openid-configuration")).toBe("/.well-known/openid-configuration 404 the line");
    expect(await got("/gone.png")).toBe("/gone.png 404 the line");
    // Under the core's own prefixes an address that is no operation is the 404 of the error shape, as it always was.
    for (const path of ["/v1/nope", "/oauth/nope", "/mcp/nope", "/c/nope", "/.well-known/oauth-nope"]) {
      const r = await call(env, "GET", path);
      expect(`${path} ${r.status} ${r.json?.error?.code}`).toBe(`${path} 404 not_found`);
    }
    expect(seen).not.toContain("/v1/nope");
    // What looks like a page and what does not.
    expect(["/", "/today", "/a/b", "/a.b/c", "/authorize"].map(looksLikePage)).toEqual([true, true, true, true, true]);
    expect(["/robots.txt", "/a/b.json", "/.well-known", "/.well-known/x", "/.well-known/a/b", "/x."].map(looksLikePage)).toEqual([false, false, false, false, false, false]);
  });
});
