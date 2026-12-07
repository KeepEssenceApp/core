// An item without a title is named by its kind, in the one sentence the notification uses too
// ("A page you saved"). What a person sees follows; what an assistant is given stays the bare kind.
import { describe, expect, it } from "vitest";
import { CONTRACT } from "../src/generated/contract";
import { displayTitle, titleForAssistant, titleShows } from "../src/services/items";
import { call, idem, makeEnv, signIn } from "./helpers";

const N = CONTRACT.sharedRules.notifications;
const KINDS = ["link", "text", "image", "file"] as const;

describe("the name of an item without a title", () => {
  it("is the `one_untitled_*` sentence of its kind for a person, and the bare kind for an assistant", () => {
    for (const lang of ["zh", "en"] as const) {
      for (const kind of KINDS) {
        expect(displayTitle({ title: "", kind }, lang)).toBe(N[`one_untitled_${kind}`][lang]);
        expect(titleForAssistant({ title: "", kind }, lang)).not.toBe(N[`one_untitled_${kind}`][lang]);
      }
      expect(displayTitle({ title: "", kind: "something new" }, lang)).toBe(N.one_untitled_other[lang]);
    }
    expect(KINDS.map((kind) => titleForAssistant({ title: "", kind }, "zh"))).toEqual(["网页", "文字", "图片", "文件"]);
    expect(KINDS.map((kind) => titleForAssistant({ title: "", kind }, "en"))).toEqual(["Web page", "Text", "Image", "File"]);
  });

  it("no title means no character that shows: blanks, a zero-width space, a byte-order mark alone are no title; a title with one is given as stored", () => {
    for (const none of ["", " ", "\n\t", "\u200b", "\ufeff\u200b ", "\u2060"]) {
      expect(titleShows(none), JSON.stringify(none)).toBe(false);
      expect(displayTitle({ title: none, kind: "link" }, "en")).toBe("A page you saved");
      expect(titleForAssistant({ title: none, kind: "link" }, "en")).toBe("Web page");
    }
    // As stored: nothing trimmed, nothing run together.
    for (const own of [" Tea\u200b ", "a\n b", "…", "0"]) {
      expect(displayTitle({ title: own, kind: "text" }, "zh")).toBe(own);
      expect(titleForAssistant({ title: own, kind: "text" }, "zh")).toBe(own);
    }
  });

  it("an image titled by its file's name and a link titled only by its site's name keep that title on the pages (only the notification names them by their kind)", () => {
    expect(displayTitle({ title: "IMG_1234.PNG", kind: "image" }, "zh")).toBe("IMG_1234.PNG");
    expect(displayTitle({ title: "Example", kind: "link" }, "zh")).toBe("Example");
    expect(displayTitle({ title: "example.org", kind: "link" }, "en")).toBe("example.org");
  });

  it("no title is ever the sentence for an item that could not be read", async () => {
    const said = [CONTRACT.sharedRules.content_unavailable.zh, CONTRACT.sharedRules.content_unavailable.en];
    for (const lang of ["zh", "en"] as const) {
      for (const kind of [...KINDS, "other"]) {
        // The row may say nothing was read of it: `displayTitle` does not look.
        for (const content_unavailable of [0, 1]) {
          const row = { title: "", kind, content_unavailable };
          expect(said, `${lang} ${kind}`).not.toContain(displayTitle(row, lang));
          expect(said, `${lang} ${kind}`).not.toContain(titleForAssistant(row, lang));
          expect(displayTitle(row, lang)).not.toBe("");
        }
      }
    }
    // Through the API: a link nothing was read of, whose title is empty. On the item, in the list, in the search.
    const env = makeEnv({ OUTBOUND: async () => new Response("gone", { status: 404 }) });
    const li = await signIn(env, "li@example.com", "zh");
    const saved = await call(env, "POST", "/v1/items", { token: li.token, body: { kind: "link", url: "https://example.org/gone" }, idem: idem() });
    await env.DB.prepare("UPDATE items SET title = '', content_unavailable = 1 WHERE id = ?").bind(saved.json.item_id).run();
    const read = async (path: string, lang: string) => (await call(env, "GET", path, { token: li.token, headers: { "accept-language": lang } })).json;
    expect((await read(`/v1/items/${saved.json.item_id}`, "zh")).title).toBe("你存的网页");
    expect((await read(`/v1/items/${saved.json.item_id}`, "en")).title).toBe("A page you saved");
    const today = (await read("/v1/items?state=today", "zh")).items;
    expect(today.map((x: any) => x.title)).toEqual(["你存的网页"]);
    // In the deep-read queue.
    expect((await call(env, "PUT", `/v1/deep-read-queue/${saved.json.item_id}`, { token: li.token })).status).toBeLessThan(300);
    const queue = (await read("/v1/deep-read-queue", "zh")).entries;
    expect(queue.map((x: any) => x.title)).toEqual(["你存的网页"]);
  });
});
