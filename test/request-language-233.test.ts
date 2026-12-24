// core#233: three places that pick the language of a request, and that no case asked about what stands after a tag
// of `Accept-Language` (core#229: a tag followed by anything that is no weight as the standard writes it counts as
// not written). Each of the three hands the header to `pickLang` (src/errors.ts) as it came. A case here fails the
// day one of them reads the header its own way first.
//   1. The operator's addresses (`/admin/*`): what their routes answer a refusal with (`buildApp` in src/app.ts).
//   2. The answer to a failure nothing caught: `app.onError` (`buildApp` in src/app.ts).
//   3. What the worker answers with the language it picked before it asked the app (`answer` in src/index.ts): the
//      refusal of a write over plain http ("HTTPS only."), the 404 of a path that is not the core's when no web app
//      is bound, and the answer when the app itself fails.
// None of the three knows whose the request is: the header alone decides, and when it names neither zh nor en the
// answer is in English.
//
// The operator's secret is the made-up one of the test configuration (test/helpers.ts). No credential is written in
// this file.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import type { Env } from "../src/env";
import worker, { app as coreApp } from "../src/index";
import { ADMIN, BASE, makeEnv } from "./helpers";

const LANGS = ["zh", "en"] as const;
type Lang = (typeof LANGS)[number];
const other = (lang: Lang): Lang => (lang === "zh" ? "en" : "zh");

/**
 * What may stand after a tag and is no weight as the standard writes it: the same fifteen that are asked on every
 * other path (test/request-language-229.test.ts).
 */
const NOT_A_WEIGHT = [
  "q=much", "q=", "q=2", "q=-1", "q=1.5", "q=NaN",
  "q = 0.1", "q=0x1",
  "q=1e-1", "q=.95", "q= 0.95", "q=0.9999999", "q=+0.5", "q=0.5;q=1", "foo=bar",
];

const NOT_THERE = { zh: "没有这个东西。", en: "There is no such thing." };
const NO_CREDENTIAL = { zh: "没有凭据，或凭据无效、已撤销、已过期。", en: "No credential, or it is unknown, revoked or expired." };
const HTTPS_ONLY = { zh: "只接受 HTTPS。", en: "HTTPS only." };
const WENT_WRONG = { zh: "核心出了问题。", en: "Something went wrong in the core." };

/** An account the core has never had. */
const GONE = "usr_made-up-not-there";
/** A value that is not the operator's secret. Made up. */
const NOT_THE_SECRET = "made-up-not-the-secret";
const FAILURE = "Made-up failure";

afterEach(() => vi.restoreAllMocks());

/** What a request was refused with: the sentence, after its status and code. */
async function said(res: Response) {
  const json: any = await res.json().catch(() => null);
  return [res.status, json?.error?.code, json?.error?.message];
}

/** One request to the worker as it is on the wire, under one `Accept-Language`, and what it was refused with. */
async function refused(env: Env, method: string, address: string, named: string, more: { credential?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "accept-language": named, ...more.headers };
  if (more.credential) headers.authorization = `Bearer ${more.credential}`;
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(address.startsWith("http") ? address : BASE + address, { method, headers }), env, ctx);
  const sentence = await said(res);
  await waitOnExecutionContext(ctx);
  return sentence;
}

/**
 * The headers each place is asked under, `bad` standing after a tag where a weight would. `answers` is what the
 * place says under one `Accept-Language`, `saidIn` what that is in one language.
 * What each header notices, were a place to read the header its own way before it hands it to `pickLang`:
 *   - `<good>;q=0.9, <other>;<bad>`, the well-written tag listed first (the shape of the ticket's
 *     `en;q=0.9, zh; q = 0.1`). A place where what is no weight counts as no `q` at all, as a `q` that could not
 *     be read did before core#229, answers `<other>`, which then weighs 1. A place that drops what follows the
 *     tags is not noticed by this one: of two tags that weigh the same, the first is still `<good>`;
 *   - `<other>;<bad>, <good>;q=0.1`, the well-written tag listed second and weighing little. A place that still
 *     counts the first tag answers `<other>`, whether it drops what follows the tags or reads what is no weight
 *     as 1;
 *   - `<good>;<bad>` alone, and both tags written so: nothing is named, so English. A place that still counts the
 *     tag answers Chinese for `zh;<bad>`; one that falls back on anything but English answers that for `en;<bad>`.
 */
async function askedUnder(bad: string, answers: (named: string) => Promise<unknown>, saidIn: (lang: Lang) => unknown) {
  for (const good of LANGS) {
    expect(await answers(`${good};q=0.9, ${other(good)};${bad}`), `${good} written well and listed first`).toEqual(saidIn(good));
    expect(await answers(`${other(good)};${bad}, ${good};q=0.1`), `${good} written well and listed second`).toEqual(saidIn(good));
    expect(await answers(`${good};${bad}`), `${good} alone`).toEqual(saidIn("en"));
  }
  expect(await answers(`zh;${bad}, en;${bad}`), "both").toEqual(saidIn("en"));
}

describe("core#233: the operator's addresses read what stands after a tag of Accept-Language as every other path does", () => {
  for (const bad of NOT_A_WEIGHT) {
    it(`${bad}, at the operator's addresses: the other tag is the one named; alone, English`, async () => {
      const env = makeEnv();
      /** A core whose operator set no secret: its operator's addresses are not there. */
      const off = makeEnv({ ADMIN_SECRET: undefined });
      /** Every way an operator's address refuses: the guard of all of them, and a route of its own once past it. */
      const operator = async (named: string) => ({
        "no secret": await refused(env, "GET", "/admin/users", named),
        "a value that is not the secret": await refused(env, "GET", "/admin/users", named, { credential: NOT_THE_SECRET }),
        "the secret, for an account that is not there": await refused(env, "GET", `/admin/users/${GONE}`, named, { credential: ADMIN }),
        "the secret, on a core that has none set": await refused(off, "GET", "/admin/users", named, { credential: ADMIN }),
      });
      await askedUnder(bad, operator, (lang) => ({
        "no secret": [401, "unauthorized", NO_CREDENTIAL[lang]],
        "a value that is not the secret": [401, "unauthorized", NO_CREDENTIAL[lang]],
        "the secret, for an account that is not there": [404, "not_found", NOT_THERE[lang]],
        "the secret, on a core that has none set": [404, "not_found", NOT_THERE[lang]],
      }));
    });
  }
});

describe("core#233: the answer to a failure nothing caught reads what stands after a tag of Accept-Language as every other path does", () => {
  /** An address of this file's own. The core has none like it. */
  const FAILS = "/v1/made-up-address-whose-handler-fails";

  /**
   * The core's app as `buildApp` makes it, and one address more whose handler fails. The app's own routes each
   * catch what their handler throws and answer it there (src/app.ts), so what `app.onError` answers is a failure
   * outside those, and these tests know no request that causes one. The case brings its own: a handler nothing
   * stands around, on the very app, so the answer is the one `buildApp` registered.
   */
  function appWithAFailure() {
    const app = buildApp();
    app.get(FAILS, () => {
      throw new Error(FAILURE);
    });
    return app;
  }

  for (const bad of NOT_A_WEIGHT) {
    it(`${bad}, at a failure nothing caught: the other tag is the one named; alone, English`, async () => {
      const env = makeEnv();
      const app = appWithAFailure();
      // The failure is written where the operator reads it, once a request: not into the output of the tests.
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      // The address is this file's and on this app only: the worker's own app has no such address.
      expect(await refused(env, "GET", FAILS, "en")).toEqual([404, "not_found", NOT_THERE.en]);
      const failure = async (named: string) => {
        const ctx = createExecutionContext();
        const res = await app.fetch(new Request(BASE + FAILS, { headers: { "accept-language": named } }), env, ctx);
        const sentence = await said(res);
        await waitOnExecutionContext(ctx);
        return sentence;
      };
      await askedUnder(bad, failure, (lang) => [500, "server_error", WENT_WRONG[lang]]);
    });
  }
});

describe("core#233: what the worker answers itself reads what stands after a tag of Accept-Language as every other path does", () => {
  for (const bad of NOT_A_WEIGHT) {
    it(`${bad}, where the worker answers itself: the other tag is the one named; alone, English`, async () => {
      // No web app is bound, so a path that is not the core's is answered here.
      const env = makeEnv();
      // The app fails whenever it is asked. The first three below are answered before it is, or they would be a 500
      // too; the last one is the worker's answer to that failure.
      vi.spyOn(coreApp, "fetch").mockImplementation(() => {
        throw new Error(FAILURE);
      });
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const itself = async (named: string) => ({
        "a write over plain http, as the proxy in front says": await refused(env, "POST", "/v1/items", named, { headers: { "x-forwarded-proto": "http" } }),
        "a write over plain http, by its own address": await refused(env, "POST", "http://core.test/v1/items", named),
        "a path that is not the core's, with no web app": await refused(env, "GET", "/made-up-page", named),
        "the app fails": await refused(env, "GET", "/v1/meta", named),
      });
      await askedUnder(bad, itself, (lang) => ({
        "a write over plain http, as the proxy in front says": [400, "bad_request", HTTPS_ONLY[lang]],
        "a write over plain http, by its own address": [400, "bad_request", HTTPS_ONLY[lang]],
        "a path that is not the core's, with no web app": [404, "not_found", NOT_THERE[lang]],
        "the app fails": [500, "server_error", WENT_WRONG[lang]],
      }));
    });
  }
});
