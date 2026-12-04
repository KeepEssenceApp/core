// Whose address a request is counted against on Node (src/node/request.ts). On Workers the platform sets
// cf-connecting-ip; here the header is rebuilt from the connection, or taken from the one trusted proxy.
import { describe, expect, it } from "vitest";
import { incoming } from "../src/node/request";
import { ipKey } from "../src/services/guard";

const PEER = "203.0.113.7";
const spoofed = {
  "cf-connecting-ip": "198.51.100.1",
  "x-forwarded-for": "198.51.100.2, 10.0.0.1",
  "x-real-ip": "198.51.100.3",
  forwarded: "for=198.51.100.4",
  "true-client-ip": "198.51.100.5",
  "x-forwarded-proto": "https",
};
const get = (headers: Record<string, string>) => new Request("http://core.test/v1/status", { headers });
const forwarding = (r: Request) => ["x-forwarded-for", "x-real-ip", "forwarded", "true-client-ip"].map((n) => r.headers.get(n));

describe("the caller's address on Node", () => {
  it("is the peer of the connection by default, whatever headers the client sends", () => {
    const r = incoming(get(spoofed), { peer: PEER, trustedProxy: false });
    expect(r.headers.get("cf-connecting-ip")).toBe(PEER);
    expect(forwarding(r)).toEqual([null, null, null, null]);
    expect(r.headers.get("x-forwarded-proto")).toBeNull();
    expect(new URL(r.url).protocol).toBe("http:");
  });

  it("behind a trusted proxy is cf-connecting-ip and no other header", () => {
    const r = incoming(get(spoofed), { peer: "127.0.0.1", trustedProxy: true });
    expect(r.headers.get("cf-connecting-ip")).toBe("198.51.100.1");
    expect(forwarding(r)).toEqual([null, null, null, null]);
    expect(new URL(r.url).protocol).toBe("https:");
  });

  it("behind a trusted proxy stays http when x-forwarded-proto is http or missing", () => {
    const { "x-forwarded-proto": _, ...rest } = spoofed;
    for (const headers of [{ ...rest, "x-forwarded-proto": "http" }, rest]) {
      const r = incoming(get(headers), { peer: "127.0.0.1", trustedProxy: true });
      expect(new URL(r.url).protocol).toBe("http:");
    }
  });

  it("behind a trusted proxy falls back to the peer when cf-connecting-ip is missing or empty", () => {
    const { "cf-connecting-ip": _, ...rest } = spoofed;
    for (const headers of [rest, { ...rest, "cf-connecting-ip": " " }]) {
      const r = incoming(get(headers), { peer: "127.0.0.1", trustedProxy: true });
      expect(r.headers.get("cf-connecting-ip")).toBe("127.0.0.1");
      expect(forwarding(r)).toEqual([null, null, null, null]);
    }
  });

  it("names nobody when even the peer is unknown, rather than a header", () => {
    const r = incoming(get(spoofed), { peer: undefined, trustedProxy: false });
    expect(r.headers.get("cf-connecting-ip")).toBeNull();
    expect(forwarding(r)).toEqual([null, null, null, null]);
  });

  it("gives the rate limits one key per peer, which a client cannot change with headers", async () => {
    const env = { SIGNING_KEY: "k" } as any;
    const key = (headers: Record<string, string>, peer: string) => ipKey(env, incoming(get(headers), { peer, trustedProxy: false }));
    expect(await key(spoofed, PEER)).toBe(await key({}, PEER));
    expect(await key({ "x-forwarded-for": "1.2.3.4" }, PEER)).toBe(await key({ "x-forwarded-for": "5.6.7.8" }, PEER));
    expect(await key({}, PEER)).not.toBe(await key({}, "203.0.113.8"));
  });

  it("keeps the method, the other headers and the body", async () => {
    const r = incoming(new Request("http://core.test/v1/items?x=1", { method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" }, body: '{"a":1}' }), { peer: PEER, trustedProxy: false });
    expect([r.method, new URL(r.url).pathname + new URL(r.url).search, r.headers.get("authorization")]).toEqual(["POST", "/v1/items?x=1", "Bearer t"]);
    expect(await r.json()).toEqual({ a: 1 });
  });
});
