// core#146: the address under which a file is handed to the model, and to an assistant in an item's context, names
// the file and when it ends, and nothing of the account. The address the account's own client gets is as it was.
// The model is a stand-in; every file, name and text is made up.
import { afterEach, describe, expect, it, vi } from "vitest";
import { advance, MINUTE, now } from "../src/clock";
import { runMinute } from "../src/cron";
import { signedFileUrl } from "../src/services/assets";
import { ADMIN, builtinModel, call, coreTriage, db, idem, LLM, makeEnv, modelStub, PNG, sha, signIn, tool, withHelper, type Outbound, type Session } from "./helpers";

const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");

/** A file's address: the file, the time, the signature. Anchored at both ends: one more parameter (`u=`) does not match. */
const FILE = /^https:\/\/(?:app|core)\.test\/v1\/downloads\/(fil_[\w-]+)\?exp=(\d+)&sig=([0-9a-f]{64})$/;
/** The account's own address, as GET /v1/assets/{id} has always handed it out. */
const OWN = /^https:\/\/core\.test\/v1\/downloads\/(fil_[\w-]+)\?u=(usr_[\w-]+)&exp=(\d+)&sig=([0-9a-f]{64})$/;

/** The answerer says this in its first sentence; the three built-in jobs do not. */
const ASK_MARK = "in a reading app.";

/** The stand-in model: the three built-in jobs, and one sentence for a question about an item. */
function model(calls: any[]): Outbound {
  const jobs = builtinModel(calls);
  const asked = modelStub(() => "The picture shows a made-up chart.", calls);
  return (url, init) => (String(init?.body).includes(ASK_MARK) ? asked(url, init) : jobs(url, init));
}

const analyses = (calls: any[]) => calls.filter((c) => c.request.system.startsWith("You analyse"));
const asks = (calls: any[]) => calls.filter((c) => c.request.system.includes(ASK_MARK));
/** Everything of one request to the model: where it went, its headers, its body. */
const whole = (c: any) => `${c.url}\n${JSON.stringify(c.headers)}\n${JSON.stringify(c.request)}`;
/** Every address in a request to the model: the files of all its messages. */
const addresses = (c: any): string[] =>
  c.request.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((b: any) => b.type === "image" || b.type === "document").map((b: any) => b.source.url);
const titleOf = (c: any) => JSON.parse(c.request.messages[0].content.find((b: any) => b.type === "text").text).title;

/** Uploads a file the way a client does and saves it as an item. */
async function saveFile(env: any, token: string, bytes: Uint8Array, type: string, kind: "image" | "file", title: string): Promise<{ item: string; file: string }> {
  const up = await call(env, "POST", "/v1/assets", { token, body: { sha256: await sha(bytes), bytes: bytes.byteLength, content_type: type } });
  await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": type } });
  const done = await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token });
  if (done.status !== 204) throw new Error("upload failed " + done.text);
  const saved = await call(env, "POST", "/v1/items", { token, body: { kind, asset_id: up.json.asset_id, title }, idem: idem() });
  if (saved.status !== 201) throw new Error("save failed " + saved.text);
  return { item: saved.json.item_id, file: up.json.asset_id };
}

let asked = 0;
/** The next question of the conversation about an item, as a page sends it. */
async function ask(env: any, token: string, id: string, question: string) {
  const seen = (await call(env, "GET", `/v1/items/${id}/thread`, { token })).json?.turns?.at(-1)?.id ?? null;
  const r = await call(env, "POST", `/v1/items/${id}/thread`, { token, body: { turn_id: `turn-f146-0000-${String(++asked).padStart(6, "0")}`, after: seen, question } });
  return { ...r, answer: r.json?.turns?.at(-1)?.answer?.answer };
}

/** Fetched as the model fetches it: no credential, nothing but the address. */
const fetchFile = (env: any, url: string) => call(env, "GET", url, { token: null });

/** The same address with one part changed. */
const withFile = (url: string, file: string) => url.replace(/\/v1\/downloads\/[^?]+/, `/v1/downloads/${file}`);
const withParam = (url: string, name: string, value: string | null) => {
  const u = new URL(url);
  if (value === null) u.searchParams.delete(name);
  else u.searchParams.set(name, value);
  return u.toString();
};
const param = (url: string, name: string) => new URL(url).searchParams.get(name)!;

/** Nothing that names the account is anywhere in what the model was sent. */
function expectNothingOfAccount(calls: any[], account: Session) {
  expect(calls.length).toBeGreaterThan(0);
  for (const c of calls) {
    const sent = whole(c);
    expect(sent).not.toContain(account.userId);
    expect(sent).not.toContain(account.email);
    // Whatever an address in it is for, none carries an account.
    for (const url of addresses(c)) expect(new URL(url).searchParams.has("u")).toBe(false);
  }
}

describe("core#146 the model is handed a file under an address that names nothing of the account", () => {
  it("the analysis of an image and of a PDF: the address is the file, the time and a signature, the account's id is nowhere in the request, and the model can fetch the file", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const ann = await signIn(env);
    const shot = await saveFile(env, ann.token, PNG([1, 2, 3]), "image/png", "image", "Screenshot");
    const paper = await saveFile(env, ann.token, PDF, "application/pdf", "file", "Paper.pdf");
    await runMinute(env);

    const byTitle = new Map(analyses(calls).map((c) => [titleOf(c), c]));
    expect([...byTitle.keys()].sort()).toEqual(["Paper.pdf", "Screenshot"]);
    for (const [title, saved, type, bytes] of [["Screenshot", shot, "image/png", PNG([1, 2, 3])], ["Paper.pdf", paper, "application/pdf", PDF]] as const) {
      const [url] = addresses(byTitle.get(title));
      // The whole address: the file, when it ends, the signature. No `u=`, and the file is this item's.
      expect(url).toMatch(FILE);
      expect(url.match(FILE)![1]).toBe(saved.file);
      expect(Number(param(url, "exp"))).toBe(now() + 5 * MINUTE);
      // The model still gets the file: no credential, the right type, every byte.
      const got = await fetchFile(env, url);
      expect(got.status).toBe(200);
      expect(got.headers.get("content-type")).toBe(type);
      expect(got.headers.get("content-length")).toBe(String(bytes.byteLength));
      if (type === "application/pdf") expect(got.text).toBe(new TextDecoder().decode(PDF));
      expect((await call(env, "GET", `/v1/items/${saved.item}`, { token: ann.token })).json.stage).toBe("analysed");
    }
    // Every request that went to the model for this account (the sort and the two analyses).
    expectNothingOfAccount(calls, ann);
  });

  it("a question about an image and about a PDF: the same in the first question and in every later one of the conversation", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const ann = await signIn(env);
    const shot = await saveFile(env, ann.token, PNG([4, 5, 6]), "image/png", "image", "Chart");
    const paper = await saveFile(env, ann.token, PDF, "application/pdf", "file", "Report.pdf");
    await runMinute(env);

    for (const [saved, kind] of [[shot, "image"], [paper, "document"]] as const) {
      const before = asks(calls).length;
      const first = await ask(env, ann.token, saved.item, "What does it show?");
      expect(first.status).toBe(200);
      expect(first.answer).toBe("The picture shows a made-up chart.");
      const second = await ask(env, ann.token, saved.item, "And what else?");
      expect(second.answer).toBe("The picture shows a made-up chart.");
      const sent = asks(calls).slice(before);
      expect(sent).toHaveLength(2);
      // The second request carries the first question again, with the file: three messages, one address in each request.
      expect(sent.map((c) => c.request.messages.length)).toEqual([1, 3]);
      for (const c of sent) {
        expect(c.request.messages[0].content[0].type).toBe(kind);
        const urls = addresses(c);
        expect(urls).toHaveLength(1);
        expect(urls[0]).toMatch(FILE);
        expect(urls[0].match(FILE)![1]).toBe(saved.file);
        // The model was told it has the original, and it can fetch it.
        expect(JSON.parse(c.request.messages[0].content[1].text).context.item.original_available).toBe(true);
        expect((await fetchFile(env, urls[0])).status).toBe(200);
      }
    }
    expectNothingOfAccount(calls, ann);
  });

  it("an assistant's context of an item (by HTTP and as a tool): the file's address and the address of each picture name the file only", async () => {
    const env = makeEnv();
    const { ann, helper } = await withHelper(env);
    const shot = await saveFile(env, ann.token, PNG([7, 8, 9]), "image/png", "image", "Whiteboard");
    // A link with a picture the user added to it.
    const link = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "link", url: "https://example.com/tea", title: "A page", text: "The page's words." }, idem: idem() });
    const pictureBytes = PNG([9, 9, 9]);
    const up = await call(env, "POST", "/v1/assets", { token: ann.token, body: { sha256: await sha(pictureBytes), bytes: pictureBytes.byteLength, content_type: "image/png" } });
    await call(env, "PUT", up.json.upload_url, { raw: pictureBytes, headers: { "content-type": "image/png" } });
    expect((await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "POST", `/v1/items/${link.json.item_id}/attachments`, { token: ann.token, body: { asset_id: up.json.asset_id }, idem: idem() })).status).toBeLessThan(300);
    await coreTriage(env);

    const byHttp = await call(env, "GET", `/v1/assistant/items/${shot.item}/context?for=analysis`, { token: helper.access });
    expect(byHttp.status).toBe(200);
    const byTool = await tool(env, helper.access, "get_context", { id: shot.item, for: "analysis" });
    expect(byTool.isError).toBe(false);
    for (const item of [byHttp.json.item, byTool.data.item]) {
      expect(item.asset_type).toBe("image/png");
      expect(item.asset_url).toMatch(FILE);
      expect(item.asset_url.match(FILE)![1]).toBe(shot.file);
      expect((await fetchFile(env, item.asset_url)).status).toBe(200);
    }
    const withPicture = await call(env, "GET", `/v1/assistant/items/${link.json.item_id}/context?for=analysis`, { token: helper.access });
    expect(withPicture.json.item.attachments).toEqual([{ asset_type: "image/png", asset_url: expect.stringMatching(FILE) }]);
    expect(withPicture.json.item.attachments[0].asset_url.match(FILE)![1]).toBe(up.json.asset_id);
    expect((await fetchFile(env, withPicture.json.item.attachments[0].asset_url)).status).toBe(200);
    // Nothing else in what the assistant is handed names the account either.
    for (const text of [byHttp.text, JSON.stringify(byTool.data), withPicture.text]) expect(text).not.toContain(ann.userId);
  });
});

describe("core#146 a file's address reaches that one file until its time, and nothing else", () => {
  /**
   * Ann with a picture and a paper, Ben with a picture; each address is the one the model was handed for the
   * analysis, not one made for the test.
   */
  async function annAndBen() {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const ann = await signIn(env);
    const ben = await signIn(env, "ben@example.com");
    const annsPicture = await saveFile(env, ann.token, PNG([1, 1, 1]), "image/png", "image", "Ann's picture");
    const annsPaper = await saveFile(env, ann.token, PDF, "application/pdf", "file", "Ann's paper");
    const bensPicture = await saveFile(env, ben.token, PNG([2, 2, 2]), "image/png", "image", "Ben's picture");
    const given = (title: string) => analyses(calls).filter((c) => titleOf(c) === title).map((c) => addresses(c)[0])[0];
    // One minute's work does not always get to both accounts.
    for (let i = 0; i < 4 && !(given("Ann's picture") && given("Ann's paper") && given("Ben's picture")); i++) await runMinute(env);
    const urls = { annsPicture: given("Ann's picture"), annsPaper: given("Ann's paper"), bensPicture: given("Ben's picture") };
    for (const url of Object.values(urls)) expect(url).toMatch(FILE);
    return { env, ann, ben, files: { annsPicture: annsPicture.file, annsPaper: annsPaper.file, bensPicture: bensPicture.file }, urls };
  }

  /** Refused as a wrong credential is, and with nothing of a file in the answer. */
  async function expectRefused(env: any, url: string) {
    const r = await fetchFile(env, url);
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe("unauthorized");
    expect(r.headers.get("content-type")).toContain("application/json");
  }

  it("another file's name in the address is refused: another account's file, and another file of the same account", async () => {
    const { env, files, urls } = await annAndBen();
    // The address as it was handed out works; only the change below is what is refused.
    for (const url of Object.values(urls)) expect((await fetchFile(env, url)).status).toBe(200);
    await expectRefused(env, withFile(urls.annsPicture, files.bensPicture));
    await expectRefused(env, withFile(urls.bensPicture, files.annsPicture));
    await expectRefused(env, withFile(urls.bensPicture, files.annsPaper));
    await expectRefused(env, withFile(urls.annsPicture, files.annsPaper));
    await expectRefused(env, withFile(urls.annsPaper, files.annsPicture));
  });

  it("another time in the address is refused: later, earlier, or written another way", async () => {
    const { env, urls } = await annAndBen();
    const exp = Number(param(urls.annsPicture, "exp"));
    expect((await fetchFile(env, urls.annsPicture)).status).toBe(200);
    for (const other of [exp + 1, exp - 1, exp + 5 * MINUTE, exp + 365 * 24 * 60 * MINUTE, now() + 1]) await expectRefused(env, withParam(urls.annsPicture, "exp", String(other)));
    for (const other of ["", "soon", "Infinity", "NaN", "1e99", "-1", `${exp}0`, `${exp}.5`]) await expectRefused(env, withParam(urls.annsPicture, "exp", other));
    await expectRefused(env, withParam(urls.annsPicture, "exp", null));
  });

  it("another account's address does not open this account's file: its time and signature, whole or in part, are refused on it", async () => {
    const { env, ann, ben, files, urls } = await annAndBen();
    expect((await fetchFile(env, urls.bensPicture)).status).toBe(200);
    // Ben's time and signature, on Ann's files.
    const bens = { exp: param(urls.bensPicture, "exp"), sig: param(urls.bensPicture, "sig") };
    for (const file of [files.annsPicture, files.annsPaper]) {
      await expectRefused(env, `https://app.test/v1/downloads/${file}?exp=${bens.exp}&sig=${bens.sig}`);
      // And said to be Ann's, or Ben's, besides.
      await expectRefused(env, `https://app.test/v1/downloads/${file}?u=${ann.userId}&exp=${bens.exp}&sig=${bens.sig}`);
      await expectRefused(env, `https://app.test/v1/downloads/${file}?u=${ben.userId}&exp=${bens.exp}&sig=${bens.sig}`);
    }
    // Ben's signature alone on Ann's address (the times are the same: both were made in the same minute).
    await expectRefused(env, withParam(urls.annsPicture, "sig", bens.sig));
    // The address Ben's own client gets (it names his account), pointed at Ann: at her file, at her account, at both.
    const bensOwn = (await call(env, "GET", `/v1/assets/${files.bensPicture}`, { token: ben.token })).json.download_url as string;
    expect(bensOwn).toMatch(OWN);
    expect((await fetchFile(env, bensOwn)).status).toBe(200);
    await expectRefused(env, withFile(bensOwn, files.annsPicture));
    await expectRefused(env, withParam(bensOwn, "u", ann.userId));
    await expectRefused(env, withParam(withFile(bensOwn, files.annsPicture), "u", ann.userId));
    // Ben cannot ask the core for an address of Ann's file either.
    expect((await call(env, "GET", `/v1/assets/${files.annsPicture}`, { token: ben.token })).status).toBe(404);
  });

  it("past its time it is refused: good to the last millisecond of five minutes, not at the end and not after", async () => {
    const { env, urls } = await annAndBen();
    const exp = Number(param(urls.annsPicture, "exp"));
    expect(exp - now()).toBeLessThanOrEqual(5 * MINUTE);
    advance(exp - now() - 1);
    expect((await fetchFile(env, urls.annsPicture)).status).toBe(200);
    advance(1);
    await expectRefused(env, urls.annsPicture);
    await expectRefused(env, urls.annsPaper);
    await expectRefused(env, urls.bensPicture);
    advance(24 * 60 * MINUTE);
    await expectRefused(env, urls.annsPicture);
  });

  it("the two kinds of address do not pass for each other: `u` taken off the account's own, or put on a file's, is refused", async () => {
    const { env, ann, ben, files, urls } = await annAndBen();
    const own = (await call(env, "GET", `/v1/assets/${files.annsPicture}`, { token: ann.token })).json.download_url as string;
    expect(own).toMatch(OWN);
    expect((await fetchFile(env, own)).status).toBe(200);
    expect((await fetchFile(env, urls.annsPicture)).status).toBe(200);
    // Both are for the same file and end at the same time; the signatures differ.
    expect(param(own, "exp")).toBe(param(urls.annsPicture, "exp"));
    expect(param(own, "sig")).not.toBe(param(urls.annsPicture, "sig"));
    // The account's own, without the account.
    await expectRefused(env, withParam(own, "u", null));
    // A file's, with an account: the owner, nobody, somebody else.
    for (const u of [ann.userId, "", ben.userId]) await expectRefused(env, `${urls.annsPicture}&u=${u}`);
    // The signature of one on the other.
    await expectRefused(env, withParam(own, "sig", param(urls.annsPicture, "sig")));
    await expectRefused(env, withParam(urls.annsPicture, "sig", param(own, "sig")));
  });

  it("without a whole signature nothing is served, and a file nobody has is refused the same way as one that is there", async () => {
    const { env, urls } = await annAndBen();
    const sig = param(urls.annsPicture, "sig");
    expect((await fetchFile(env, urls.annsPicture)).status).toBe(200);
    await expectRefused(env, withParam(urls.annsPicture, "sig", null));
    for (const other of ["", sig.slice(0, 63), sig + "0", sig.toUpperCase(), "0".repeat(64), sig.replace(/^./, (c) => (c === "0" ? "1" : "0"))]) await expectRefused(env, withParam(urls.annsPicture, "sig", other));
    await expectRefused(env, urls.annsPicture.split("?")[0]);
    // An id that is nobody's file: the same 401, so the answer does not say which ids exist.
    await expectRefused(env, withFile(urls.annsPicture, "fil_AAAAAAAAAAAAAAAA"));
    await expectRefused(env, withFile(urls.annsPicture, "fil_AAAAAAAAAAAAAAAA|" + param(urls.annsPicture, "exp")));
  });

  it("a file that is gone is not found, a file not yet stored is not served, and a suspended account's file is refused", async () => {
    const { env, ann, ben, files, urls } = await annAndBen();
    // Not stored yet: its bytes are uploaded, the core has not checked them. An address made for it (none is handed
    // out for such a file) gets nothing.
    const bytes = PNG([3, 3, 3]);
    const pending = await call(env, "POST", "/v1/assets", { token: ann.token, body: { sha256: await sha(bytes), bytes: bytes.byteLength, content_type: "image/png" } });
    expect(pending.json.status).toBe("upload");
    expect((await call(env, "PUT", pending.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } })).status).toBe(204);
    expect(await db(env, "SELECT status FROM assets WHERE id = ?", pending.json.asset_id)).toEqual([{ status: "pending" }]);
    expect((await fetchFile(env, await signedFileUrl(env, "https://app.test", pending.json.asset_id))).status).toBe(404);
    // Gone: the row is removed.
    expect((await fetchFile(env, urls.annsPaper)).status).toBe(200);
    await env.DB.prepare("DELETE FROM assets WHERE id = ?").bind(files.annsPaper).run();
    expect((await fetchFile(env, urls.annsPaper)).status).toBe(404);
    // Suspended: like the account's other credentials, and only that account's.
    expect((await fetchFile(env, urls.annsPicture)).status).toBe(200);
    expect((await call(env, "POST", `/admin/users/${ann.userId}/suspend`, { token: ADMIN })).status).toBeLessThan(300);
    await expectRefused(env, urls.annsPicture);
    expect((await fetchFile(env, urls.bensPicture)).status).toBe(200);
    expect(ben.userId).not.toBe(ann.userId);
  });
});

describe("core#146 what stays as it was", () => {
  it("the address the account's own client gets still names the account, is signed as before and ends after five minutes", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const shot = await saveFile(env, ann.token, PNG([5, 5, 5]), "image/png", "image", "Mine");
    const dl = await call(env, "GET", `/v1/assets/${shot.file}`, { token: ann.token });
    expect(dl.status).toBe(200);
    expect(dl.json.download_url).toMatch(OWN);
    const [, file, account, exp] = dl.json.download_url.match(OWN)!;
    expect([file, account, Number(exp)]).toEqual([shot.file, ann.userId, now() + 5 * MINUTE]);
    expect(dl.json).toMatchObject({ content_type: "image/png", bytes: 11 });
    const got = await fetchFile(env, dl.json.download_url);
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("image/png");
    // The signature is the one the account's address always had: HMAC-SHA-256 of `dl|account|file|time`.
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("test-signing-key"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`dl|${ann.userId}|${shot.file}|${exp}`)));
    expect(param(dl.json.download_url, "sig")).toBe([...mac].map((b) => b.toString(16).padStart(2, "0")).join(""));
    advance(5 * MINUTE - 1);
    expect((await fetchFile(env, dl.json.download_url)).status).toBe(200);
    advance(1);
    expect((await fetchFile(env, dl.json.download_url)).status).toBe(401);
  });
});

describe("core#146 the log", () => {
  afterEach(() => vi.restoreAllMocks());

  it("making a file's address, serving it and refusing it writes no file's id, no account's id and no signature", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const ann = await signIn(env);
    const shot = await saveFile(env, ann.token, PNG([6, 6, 6]), "image/png", "image", "Logged");
    await runMinute(env);
    await ask(env, ann.token, shot.item, "What does it show?");
    const [url] = addresses(asks(calls)[0]);
    expect(url).toMatch(FILE);
    expect((await fetchFile(env, url)).status).toBe(200);
    expect((await fetchFile(env, withParam(url, "exp", "1"))).status).toBe(401);
    expect((await fetchFile(env, withFile(url, "fil_AAAAAAAAAAAAAAAA"))).status).toBe(401);
    advance(6 * MINUTE);
    expect((await fetchFile(env, url)).status).toBe(401);
    // The refusals are counted by the minute; the line of that minute is written by the next failed request.
    advance(2 * MINUTE);
    expect((await call(env, "GET", "/v1/items/itm_nobody", { token: ann.token })).status).toBe(404);
    const written = lines.join("\n");
    // The refused downloads are in the log as a count under the route's own name, and as nothing more.
    expect(written).toContain("GET /v1/downloads/{id}");
    for (const secret of [shot.file, ann.userId, ann.email, param(url, "sig"), "fil_AAAAAAAAAAAAAAAA", "sig=", "exp="]) expect(written).not.toContain(secret);
    expect(await db(env, "SELECT COUNT(*) AS n FROM assets WHERE id = ?", shot.file)).toEqual([{ n: 1 }]);
  });
});
