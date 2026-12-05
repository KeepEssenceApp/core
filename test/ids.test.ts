// test/ids.ts takes the core's random ids out of a reply before a test says a short word is nowhere in it.
// Here: it takes out what `newId` makes, whole, and nothing that is not of that shape.
/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import { newId } from "../src/util";
import { ID_PREFIX, ID_RANDOM_LENGTH, withoutIds } from "./ids";

const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

// Ids written by hand, of the shape `newId` makes, whose sixteen random characters spell a word next to a `-` or a `_`.
const SPELLS_TEA = ["usr_rKfxQECM-TeaUzka", "itm_ab_teaQ9xLm03ZpW", "dev_TEA-4kQ9xLm03ZpW", "note_0000000000000tea", "fb_tea_tea-tea_tea-"];
const reply = (id: string) => `{"id":"${id}","devices":1,"path":"/admin/users/${id}"}`;

describe("ids: what newId makes", () => {
  it("is the prefix, an underscore and sixteen base64url characters, and is taken out whole", () => {
    expect(ID_RANDOM_LENGTH).toBe(16);
    for (let i = 0; i < 500; i++) {
      const id = newId("usr");
      expect(id).toMatch(/^usr_[A-Za-z0-9_-]{16}$/);
      expect(withoutIds(reply(id))).toBe(reply(""));
    }
  });

  it("is only ever called in src/ with a prefix written out, of two to four lower-case letters", () => {
    const calls = Object.entries(sources).flatMap(([file, text]) => [...text.matchAll(/\bnewId\(([^)]*)\)/g)].map((m) => ({ file, arg: m[1] })));
    const written = calls.filter((c) => /^"[^"]*"$/.test(c.arg));
    expect(written.length).toBeGreaterThan(10);
    // The one that is not a call with a prefix written out is the function itself, `newId(prefix: string)`.
    expect(calls.filter((c) => !written.includes(c))).toEqual([{ file: "../src/util.ts", arg: "prefix: string" }]);
    for (const c of written) expect(c.arg.slice(1, -1)).toMatch(ID_PREFIX);
  });
});

describe("ids: taken out of a reply before a word is looked for", () => {
  it.each(SPELLS_TEA)("%s is sixteen characters after its prefix, and leaves no letter behind", (id) => {
    expect(id).toMatch(/^[a-z]{2,4}_[A-Za-z0-9_-]{16}$/);
    expect(reply(id).toLowerCase()).toContain("tea");
    expect(withoutIds(reply(id))).toBe(reply(""));
    expect(withoutIds(reply(id)).toLowerCase()).not.toContain("tea");
  });

  it("the expression test/admin.test.ts used before left the word in each of them but one", () => {
    const before = (text: string) => text.toLowerCase().replace(/\b[a-z]{2,5}_[a-z0-9]{8,}\b/g, "");
    expect(SPELLS_TEA.filter((id) => before(reply(id)).includes("tea"))).toEqual(SPELLS_TEA.filter((id) => id !== "note_0000000000000tea"));
  });

  it("the word in what a user wrote stays, with the ids around it gone", () => {
    const text = `{"id":"itm_rKfxQECM-TeaUzka","title":"Ann's tea","note":"Tea is good.","user_id":"usr_ab_teaQ9xLm03ZpW"}`;
    expect(withoutIds(text)).toBe(`{"id":"","title":"Ann's tea","note":"Tea is good.","user_id":""}`);
  });

  it.each([
    ["one character short", "usr_rKfxQECM-TeaUzk"],
    ["one character long", "usr_rKfxQECM-TeaUzkaL"],
    ["more of the same letters after it", "usr_rKfxQECM-TeaUzka-tea"],
    ["letters before it", "teausr_rKfxQECM-TeaUzka"],
    ["a hyphen before it", "tea-usr_rKfxQECM-TeaUzka"],
    ["a prefix with a capital", "Usr_rKfxQECM-TeaUzka"],
    ["a prefix of five letters", "steam_rKfxQECM-TeaUzka"],
    ["no prefix", "_rKfxQECM-TeaUzka"],
    ["a setting's name", "digest_per_user_per_day"],
    ["another setting's name", "analysis_per_user_per_day"],
    ["a character that is not base64url in it", "usr_rKfxQECM.TeaUzka"],
  ])("nothing else is taken out: %s", (_, text) => {
    expect(withoutIds(reply(text))).toBe(reply(text));
  });
});
