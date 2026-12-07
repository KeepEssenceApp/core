// The title an item is shown with on a page (`displayTitle`): the stored title when it has a
// character in it that shows something, otherwise the item is named by its kind, in the words the
// notification uses. The sentence for an item that could not be read is never a title.
import { describe, expect, it } from "vitest";
import { CONTRACT } from "../src/generated/contract";
import { displayTitle, showsSomething } from "../src/services/items";
import { composeNotification } from "../src/services/notify";
import { call, idem, makeEnv, signIn } from "./helpers";

const UNREADABLE = [CONTRACT.sharedRules.content_unavailable.zh, CONTRACT.sharedRules.content_unavailable.en];
const NAMES = CONTRACT.sharedRules.notifications;
/** Titles with nothing in them that shows: empty, blanks, a zero-width space, a byte-order mark, a word joiner, a control character. */
const NOTHING = ["", "   ", "\n\t", "\u200b", "\ufeff", "\u2060", " \u200b\u200d ", "\u0007", "\u3000"];

describe("the title an item is shown with", () => {
  it("an item without a title is named by its kind, in the notification's words, whether it could be read or not", () => {
    for (const lang of ["zh", "en"] as const) {
      for (const [kind, key] of [["link", "one_untitled_link"], ["text", "one_untitled_text"], ["image", "one_untitled_image"], ["file", "one_untitled_file"], ["video", "one_untitled_other"]] as const) {
        for (const title of [...NOTHING, null]) {
          for (const content_unavailable of [0, 1]) {
            const row = { title, kind, content_unavailable };
            expect(displayTitle(row, lang), `${lang} ${kind} ${JSON.stringify(title)}`).toBe(NAMES[key][lang]);
          }
        }
      }
    }
    expect(displayTitle({ title: "", kind: "link" }, "zh")).toBe("你存的网页");
    expect(displayTitle({ title: "", kind: "image" }, "en")).toBe("An image you saved");
  });

  it("no title is ever the sentence for an item that could not be read", () => {
    for (const lang of ["zh", "en"] as const) {
      for (const kind of ["link", "text", "image", "file", "video"]) {
        for (const title of [...NOTHING, null, "A title of its own"]) {
          const row = { title, kind, content_unavailable: 1 };
          expect(UNREADABLE, `${lang} ${kind} ${JSON.stringify(title)}`).not.toContain(displayTitle(row, lang));
          expect(displayTitle(row, lang)).not.toBe("");
        }
      }
    }
  });

  it("a title that shows something is given as it is stored: nothing taken off, nothing run together", () => {
    for (const title of ["  Two  spaces  ", "line\nbreak", "\u200bstarts with a zero-width space", "👨\u200d👩\u200d👧", "."]) {
      expect(showsSomething(title)).toBe(true);
      expect(displayTitle({ title, kind: "link" }, "en")).toBe(title);
    }
  });

  it("an image titled by its file's name and a link titled only by its site's name keep that title on the page; only the notification names them by their kind", async () => {
    const env = makeEnv({ OUTBOUND: async () => new Response("gone", { status: 404 }) });
    const ann = await signIn(env, "ann@example.com", "en");
    const saved = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "link", url: "https://www.example.org/a" }, idem: idem() });
    const id = saved.json.item_id;
    await env.DB.prepare("UPDATE items SET title = 'Example.org', site = 'example.org', analysed_at = 1 WHERE id = ?").bind(id).run();
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.title).toBe("Example.org");
    expect(displayTitle({ title: "IMG_1234.PNG", kind: "image" }, "en")).toBe("IMG_1234.PNG");
    const user = await env.DB.prepare("SELECT * FROM users WHERE email = 'ann@example.com'").first<any>();
    const note = await composeNotification(env, user, [{ item_id: id, step: "analysis" }]);
    expect(note?.body).toBe("A page you saved");
  });

  it("through the API: a link nothing was read of, whose title is only a zero-width space", async () => {
    const env = makeEnv({ OUTBOUND: async () => new Response("gone", { status: 404 }) });
    const li = await signIn(env, "li@example.com", "zh");
    const saved = await call(env, "POST", "/v1/items", { token: li.token, body: { kind: "link", url: "https://example.org/gone" }, idem: idem() });
    const id = saved.json.item_id;
    await env.DB.prepare("UPDATE items SET title = ?, content_unavailable = 1 WHERE id = ?").bind("\u200b", id).run();
    const page = (lang: string) => call(env, "GET", `/v1/items/${id}`, { token: li.token, headers: { "accept-language": lang } });
    expect((await page("zh")).json.title).toBe("你存的网页");
    expect((await page("en")).json.title).toBe("A page you saved");
    const listed = (await call(env, "GET", "/v1/items?state=today", { token: li.token })).json.items;
    expect(listed).toHaveLength(1);
    for (const x of listed) expect(UNREADABLE).not.toContain(x.title);
  });
});
