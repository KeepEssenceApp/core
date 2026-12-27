// core#251: the one function that takes the `user:password@` part out of an address (`withoutUserInfo`,
// src/services/items.ts), at its edges. What comes of it for an item that is saved, by every way a save comes in:
// test/address-part-251.test.ts. Every name, word and address here is made up (example.com).
import { describe, expect, it } from "vitest";
import { urlKey, withoutUserInfo } from "../src/services/items";

/** The address as `new URL` reads it, or null when it cannot be read. */
const readAs = (address: string): URL | null => {
  try {
    return new URL(address);
  } catch {
    return null;
  }
};

/** [what, the address as it came, what is kept of it]. */
const WITH_PART: [what: string, came: string, kept: string][] = [
  ["a name and a word", "https://someone:made-up-word@example.com/reset?step=2&from=a-page#part-3", "https://example.com/reset?step=2&from=a-page#part-3"],
  ["a name alone", "https://someone@example.com/x", "https://example.com/x"],
  ["a word alone", "https://:made-up-word@example.com/x", "https://example.com/x"],
  ["nothing before the @", "https://@example.com/x", "https://example.com/x"],
  ["only a colon before the @", "https://:@example.com/x", "https://example.com/x"],
  ["characters of the part written with %", "https://someone%40example.com:made-up-word%3A%2F1@example.com/x?q=%40#%40", "https://example.com/x?q=%40#%40"],
  ["an @ inside the part: the part ends with the last one", "https://someone@made-up-word@example.com/x", "https://example.com/x"],
  ["colons inside the part", "https://someone:made:up:word@example.com/x", "https://example.com/x"],
  ["an @ later: in the path, in the query string and after #", "https://someone:made-up-word@example.com/a@b?to=another@example.com#c@d", "https://example.com/a@b?to=another@example.com#c@d"],
  ["the scheme, the part and the host in capitals", "HTTPS://Someone:Made-Up-Word@EXAMPLE.com/Capitals?A=b", "HTTPS://EXAMPLE.com/Capitals?A=b"],
  ["http", "http://someone:made-up-word@example.com/x", "http://example.com/x"],
  ["a port", "http://someone:made-up-word@example.com:8080/x", "http://example.com:8080/x"],
  ["a host written as an IPv6 address, with a port", "https://someone:made-up-word@[2001:db8::1]:8443/x", "https://[2001:db8::1]:8443/x"],
  ["a host that ends with a dot", "https://someone:made-up-word@example.com./x", "https://example.com./x"],
  ["a host that looks like a part of its own", "https://example.com@other.example.com/x", "https://other.example.com/x"],
  ["no path", "https://someone:made-up-word@example.com", "https://example.com"],
  ["nothing but a slash for the path", "https://someone@example.com/", "https://example.com/"],
  ["a slash at the end of the path", "https://someone:made-up-word@example.com/slash-at-the-end/", "https://example.com/slash-at-the-end/"],
  ["the query string begins right after the host", "https://someone:made-up-word@example.com?to=a@b", "https://example.com?to=a@b"],
  ["the # begins right after the host", "https://someone:made-up-word@example.com#a@b", "https://example.com#a@b"],
  ["a backslash where the path begins", "https://someone:made-up-word@example.com\\x?a=b", "https://example.com\\x?a=b"],
  ["a slash at the end, a query string out of order and an empty #", "https://someone:made-up-word@example.com/order/?b=2&a=1&b=1#", "https://example.com/order/?b=2&a=1&b=1#"],
  // After the colon the reading of an address takes any run of slashes of either kind, none included.
  ["one more slash before the part", "https:///someone:made-up-word@example.com/x", "https:///example.com/x"],
  ["a backslash before the part", "https://\\someone:made-up-word@example.com/x", "https://\\example.com/x"],
  ["backslashes for the two slashes", "https:\\\\someone:made-up-word@example.com/x", "https:\\\\example.com/x"],
  ["one slash after the scheme", "https:/someone:made-up-word@example.com/x", "https:/example.com/x"],
  ["no slash after the scheme", "https:someone:made-up-word@example.com/x", "https:example.com/x"],
  // It passes over tabs and line breaks wherever they stand, and over blanks and control characters in front.
  ["a tab before one more slash, then the part", "https://\t/someone:made-up-word@example.com/x?a=b#c", "https://\t/example.com/x?a=b#c"],
  ["a line feed before a backslash, then the part", "https://\n\\someone:made-up-word@example.com/x", "https://\n\\example.com/x"],
  ["a carriage return and a line feed between the two slashes", "https:/\r\n/someone@example.com/x", "https:/\r\n/example.com/x"],
  ["a tab inside the scheme", "ht\ttps://someone:made-up-word@example.com/x", "ht\ttps://example.com/x"],
  ["a line feed between the scheme and its colon", "https\n://someone:made-up-word@example.com/x", "https\n://example.com/x"],
  ["a tab and a line feed inside the part", "https://some\tone:made-up\n-word@example.com/x", "https://example.com/x"],
  ["a tab on either side of the @", "https://someone:made-up-word\t@\texample.com/x#c", "https://\texample.com/x#c"],
  ["the part, and a tab, a line feed and a carriage return later in the address", "https://someone:made-up-word@example.com/re\tset?a=\nb#c\rd", "https://example.com/re\tset?a=\nb#c\rd"],
  ["a blank before the scheme", " https://someone:made-up-word@example.com/x", " https://example.com/x"],
  ["a line feed and a control character before the scheme", "\n\u0001https://someone:made-up-word@example.com/x", "\n\u0001https://example.com/x"],
  ["a blank inside the part", "https://some one:made up@example.com/x", "https://example.com/x"],
];

/** Addresses that `new URL` does not take, and that hold what would be the part: the text loses it all the same. */
const CANNOT_BE_READ: [what: string, came: string][] = [
  ["no host after the part", "https://someone:made-up-word@/x"],
  ["nothing after the part", "https://someone:made-up-word@"],
  ["a port that is none", "https://someone:made-up-word@example.com:99999/x"],
  ["a blank in the host", "https://someone:made-up-word@exa mple.com/x"],
  // With the piece before the first `@` taken out, each of the next four would be read: three of them as an address
  // of example.com with a name and a word, the last as one of another host.
  ["nothing before the @, then a slash, a part and a host", "https://@/someone:made-up-word@example.com/x"],
  ["a part, then a slash, a part and a host", "https://another:other-word@/someone:made-up-word@example.com/x"],
  ["a backslash between the two", "https://@\\someone:made-up-word@example.com/x"],
  ["no host after the part, and a host as the first piece of the path", "https://someone:made-up-word@/www.example.com/x"],
  ["three in a row", "https://@/@/someone:made-up-word@example.com/x"],
  ["tabs and a line break in it, and no host after the part", " \thtt\nps:/\t/someone:made-up-word@\t/x"],
  ["capitals, and no host after the part", "HTTPS://Someone:Made-Up-Word@/X"],
];

/** Texts with no such part, and addresses that are not http or https addresses. */
const AS_IT_CAME = [
  "https://example.com/reset?step=2&from=a-page#part-3",
  "https://EXAMPLE.com:443/Host-In-Capitals?",
  "HTTPS://example.com/scheme-in-capitals",
  "https://example.com/slash-at-the-end/",
  "https://example.com/a@b?to=another@example.com#c@d",
  "https://example.com?to=a@b",
  "https://example.com#a@b",
  "https://example.com\\a@b",
  "https://example.com/next?next=https://a-name:a-word@example.com/x",
  "https://example.com/written-with-percent%09%0A%0D?q=%20%E4%BD%A0+x&e=%40#%E5%A5%BD%40",
  "https://example.com/a b?q=a b#c d",
  "https://example.com/a\u000Bb\u000Cc?q=\u00A0#\u2028",
  "https://example.com/re\tset?a=\nb#c\rd",
  "https://example.com/a/../dots/./c//d?x=1&x=1#",
  "https://example.com/你好?q=你好#你好",
  "https://example.com:8443/port",
  "https:///example.com/one-more-slash",
  "https://[2001:db8::1]/x",
  "https://example.com",
  "https://",
  "",
  // Not http or https: not an item's address, and not looked at.
  "ftp://someone:made-up-word@example.com/x",
  "httpx://someone:made-up-word@example.com/x",
  "made-up-app://someone@callback/done",
  "mailto:someone@example.com",
  "someone:made-up-word@example.com",
  "//someone:made-up-word@example.com/x",
  "see https://someone:made-up-word@example.com/x",
];

describe("core#251: the one function that takes the `user:password@` part out of an address", () => {
  it("core#251: the part is taken out of the text and nothing else is: the rest of the address is the text that came, and what is kept opens what came, without a name and without a word", () => {
    const read: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [what, came, kept] of WITH_PART) {
      const got = withoutUserInfo(came);
      // What was taken out is one piece of the text. It ends with the `@` and holds none of the signs that end that
      // part of an address; what stands before it and after it is the text that came.
      const from = [...came].findIndex((c, i) => c !== got[i]);
      const piece = came.slice(from, from + came.length - got.length);
      const before = readAs(came);
      const after = readAs(got);
      const bare = readAs(came);
      if (bare) [bare.username, bare.password] = ["", ""];
      read[what] = {
        kept: got,
        once_more: withoutUserInfo(got),
        one_piece: came.slice(0, from) + came.slice(from + piece.length) === got && piece.endsWith("@") && !/[\\/?#]/.test(piece),
        // As it came it can be read; without the part it has neither a name nor a word, and opens the same thing.
        read_before: before !== null,
        name_and_word_after: after ? [after.username, after.password] : null,
        opens: after?.href,
        // The key under which it is the same address is the one it had.
        key: urlKey(got),
      };
      want[what] = { kept, once_more: kept, one_piece: true, read_before: true, name_and_word_after: ["", ""], opens: bare?.href, key: urlKey(came) };
    }
    expect(read).toEqual(want);
  });

  it("core#251: a text with no such part, and an address that is not an http or https address, comes back as it came", () => {
    const read: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const came of AS_IT_CAME) {
      read[JSON.stringify(came)] = withoutUserInfo(came);
      want[JSON.stringify(came)] = came;
    }
    expect(read).toEqual(want);
  });

  it("core#251: an address that cannot be read comes back as it came: nothing is taken out of a text in which no part can be told from the rest", () => {
    const read: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [what, came] of CANNOT_BE_READ) {
      read[what] = { read_before: readAs(came) !== null, kept: withoutUserInfo(came) };
      want[what] = { read_before: false, kept: came };
    }
    expect(read).toEqual(want);
    // Why: without what stood before its `@`, the first of them can be read, as another address; and the fifth is
    // then read as an address with a name and a word.
    expect(readAs("https:///x")?.host).toBe("x");
    expect([readAs("https:///someone:made-up-word@example.com/x")?.username, readAs("https:///someone:made-up-word@example.com/x")?.host]).toEqual(["someone", "example.com"]);
  });

  it("core#251: whatever the function gives back is never read with a name or a word, and given to it once more comes back the same", () => {
    const all = [...WITH_PART.map(([, came]) => came), ...AS_IT_CAME, ...CANNOT_BE_READ.map(([, came]) => came)];
    const read: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const came of all) {
      const got = withoutUserInfo(came);
      const after = readAs(got);
      // Asked only of what is read as an http or https address: the function looks at no other.
      const web = after !== null && /^https?:$/.test(after.protocol);
      read[JSON.stringify(came)] = { name_and_word: web ? [after.username, after.password] : null, once_more: withoutUserInfo(got) === got };
      want[JSON.stringify(came)] = { name_and_word: web ? ["", ""] : null, once_more: true };
    }
    expect(read).toEqual(want);
  });

  it("core#251: a very long text is answered at once, whatever it is made of", () => {
    const n = 200_000;
    const long: [what: string, came: string, kept: string][] = [
      ["tabs after the two slashes", "https://" + "\t".repeat(n), "https://" + "\t".repeat(n)],
      ["slashes and tabs in turn", "https:" + "\t/".repeat(n) + "\t", "https:" + "\t/".repeat(n) + "\t"],
      ["a host with no end", "https://" + "a".repeat(n), "https://" + "a".repeat(n)],
      ["a part with no end", "https://" + "a@".repeat(n / 2) + "example.com/x", "https://example.com/x"],
      ["a path with no end, full of @", "https://example.com/" + "a@".repeat(n / 2), "https://example.com/" + "a@".repeat(n / 2)],
      ["letters of the scheme with no end", "h".repeat(n) + "ttps://someone@example.com/x", "h".repeat(n) + "ttps://someone@example.com/x"],
    ];
    const started = Date.now();
    for (const [what, came, kept] of long) expect([what, withoutUserInfo(came) === kept]).toEqual([what, true]);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
