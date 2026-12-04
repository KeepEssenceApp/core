// internal-qa#136 / core#36: a character reference in a page is read once, as the character it stands for.
// The direct read gets a page's words as the page wrote them, references and all. It read six named ones and "&#39;"
// with a chain of replacements, so: "Don&#8217;t boil" was stored as written; an og:title of "&#160;" counted as
// words and hid the page's <title> (the blank-title rule of core#35, undone by writing the blank as a number); and
// "&amp;#39;", which is the text "&#39;", was read twice, down to "'".
// Now every reference is read in one pass: the six named ones as before, "&#NNN;" and "&#xHH;" as their character.
// U+00A0 is white space, as "&nbsp;" is. A number that stands for no character stays as it was written.
// Every page here is made up. The first two tests hold QA's own rows (the three of the report, the six of its
// comment 7290331199), each inside a title of words, saved the way QA saved them: POST /v1/items, then the direct
// read. What main `565b46a5` stored for each row is written beside it.
import { describe, expect, it } from "vitest";
import { decodeReferences } from "../src/services/fetchpage";
import { call, db, idem, makeEnv, signIn, type Outbound } from "./helpers";

const html = (markup: string) => new Response(markup, { headers: { "content-type": "text/html" } });
const TEA = "Steep green tea for two minutes in water of about eighty degrees, and taste it before the second cup, because the leaves give more each time they are steeped.";
/** Two paragraphs: enough text to be content. Its first sentence is the first paragraph, too long for a title. */
const PARAGRAPHS = `<p>Green tea likes cooler water. ${TEA}</p><p>${TEA}</p>`;
const FIRST_SENTENCE = "Green tea likes cooler water.";
/** A whole document: what is in the head, then what is in the body. */
const doc = (head: string, body = PARAGRAPHS) => html(`<!doctype html><html><head>${head}</head><body>${body}</body></html>`);
const titled = (title: string) => doc(`<title>${title}</title>`);
const og = (content: string) => `<meta property="og:title" content="${content}">`;

/** Every address gets the page `pages` has for its path; an address that is not there is a failure of the test. */
function serving(pages: Record<string, () => Response>): Outbound {
  return async (url) => {
    const make = pages[new URL(url).pathname];
    return make ? make() : new Response("not a page of this test: " + url, { status: 599 });
  };
}

async function read(env: ReturnType<typeof makeEnv>, who: { token: string }, url: string) {
  const r = await call(env, "POST", "/v1/items", { token: who.token, body: { kind: "link", url }, idem: idem() });
  expect(r.status).toBe(201);
  const item = (await call(env, "GET", `/v1/items/${r.json.item_id}`, { token: who.token })).json;
  const [row] = await db(env, "SELECT title, title_from, site, body, opening, fetch_state, content_unavailable FROM items WHERE id = ?", r.json.item_id);
  return {
    item,
    title: item.title as string,
    from: row.title_from as string,
    site: (row.site ?? "") as string,
    body: (row.body ?? "") as string,
    opening: (row.opening ?? "") as string,
    state: row.fetch_state as string,
    unavailable: row.content_unavailable as number,
  };
}

/** One world per test: the pages, and the title each address ends with. Each page is read, and is content. */
async function titles(pages: Record<string, () => Response>, expected: Record<string, string>) {
  const env = makeEnv({ OUTBOUND: serving(pages) });
  const ann = await signIn(env);
  const got: Record<string, string> = {};
  for (const path of Object.keys(expected)) {
    const r = await read(env, ann, `https://docs.example.org${path}`);
    // Only the title is in question: the save was answered, the page was read, the title is the page's.
    expect(`${path} ${r.state} ${r.unavailable} ${r.from}`).toBe(`${path} done 0 fetch`);
    got[path] = r.title;
  }
  expect(got).toEqual(expected);
}

describe("core#36: QA's rows, saved as QA saved them", () => {
  it("the three pages of the report: the control, an og:title of &#160; beside a <title>, and Don&#8217;t boil", async () => {
    await titles(
      {
        "/control": () => titled("Tea and water"),
        "/og-160": () => doc(`${og("&#160;")}<title>Tea and water</title>`),
        "/8217": () => titled("Don&#8217;t boil"),
      },
      {
        "/control": "Tea and water", // 565b46a5: the same
        "/og-160": "Tea and water", // 565b46a5: "&#160;"
        "/8217": "Don’t boil", // 565b46a5: "Don&#8217;t boil"
      },
    );
  });

  it("the six titles of QA's comment: a hex reference is read, a reference is read once, a number that is no character stays", async () => {
    await titles(
      {
        "/hex": () => titled("Don&#x2019;t boil"),
        "/amp-8217": () => titled("Don&amp;#8217;t boil"),
        "/amp-39": () => titled("Don&amp;#39;t boil"),
        "/amp-lt": () => titled("Tea &amp;lt; water"),
        "/beyond": () => titled("Don&#x110000;t boil"),
        "/surrogate": () => titled("Don&#xD800;t boil"),
      },
      {
        "/hex": "Don’t boil", // 565b46a5: "Don&#x2019;t boil"
        "/amp-8217": "Don&#8217;t boil", // 565b46a5: the same
        "/amp-39": "Don&#39;t boil", // 565b46a5: "Don't boil", read twice
        "/amp-lt": "Tea &lt; water", // 565b46a5: "Tea < water", read twice
        "/beyond": "Don&#x110000;t boil", // 565b46a5: the same
        "/surrogate": "Don&#xD800;t boil", // 565b46a5: the same
      },
    );
  });
});

describe("core#36: a numeric reference is its character, wherever the page's words are read", () => {
  it("in a title: decimal and hex, either case of the x and of the digits, leading zeros, a character beyond U+FFFF, a title written wholly in numbers", async () => {
    await titles(
      {
        "/upper-x": () => titled("Don&#X2019;t boil"),
        "/hex-case": () => titled("&#x201c;Tea&#x201D; and water"),
        "/zeros": () => titled("Don&#0008217;t boil"),
        "/dashes": () => titled("Tea &#8211; a guide &#8212; part&#160;two &#8230;"),
        "/beyond-ffff": () => titled("Tea &#x1F375; time &#127807;"),
        "/all-numbers": () => titled("&#x8336;&#x548C;&#x6C34;"),
        "/og": () => doc(`${og("Don&#8217;t boil, as shared")}<title>Don&#8217;t boil | The Tea Blog</title>`),
        // What was read before is read as before.
        "/39": () => titled("Don&#39;t boil, don&#039;t stir"),
        "/named": () => titled("Tea &amp; water &lt;hot&gt; &quot;now&quot; &apos;here&apos;, a&nbsp;guide"),
        // A character that shows nothing, inside a title that has words: the title as it was written (core#35).
        "/zero-width-inside": () => titled("Tea&#8203;time, a guide"),
      },
      {
        "/upper-x": "Don’t boil",
        "/hex-case": "“Tea” and water",
        "/zeros": "Don’t boil",
        "/dashes": "Tea – a guide — part two …",
        "/beyond-ffff": "Tea 🍵 time 🌿",
        "/all-numbers": "茶和水",
        "/og": "Don’t boil, as shared",
        "/39": "Don't boil, don't stir",
        "/named": "Tea & water <hot> \"now\" 'here', a guide",
        "/zero-width-inside": "Tea\u200btime, a guide",
      },
    );
  });

  it("in the heading of a page with no title, and in the site's name", async () => {
    const env = makeEnv({
      OUTBOUND: serving({
        "/heading": () => doc("", `<h1>Don&#8217;t boil &#x2014; a guide</h1>${PARAGRAPHS}`),
        "/site": () => doc('<title>How to brew tea</title><meta property="og:site_name" content="Tea &#38; Water &#8212; a blog">'),
      }),
    });
    const ann = await signIn(env);
    const heading = await read(env, ann, "https://docs.example.org/heading");
    expect(`${heading.title} | ${heading.from} ${heading.state}`).toBe("Don’t boil — a guide | fetch done");
    const site = await read(env, ann, "https://docs.example.org/site");
    expect(`${site.title} | ${site.site} | ${site.item.site}`).toBe("How to brew tea | Tea & Water — a blog | Tea & Water — a blog");
  });

  it("in the text: the character, U+00A0 as a space, and a reference read once (text that shows markup stays markup shown)", async () => {
    const first = `Don&#8217;t boil the water for green&#160;tea &#x2014; let the kettle rest for a minute first. ${TEA}`;
    const second = `In a page&#8217;s source, &amp;lt;p&amp;gt; shows the reader &amp;#8217; and &lt;p&gt;. ${TEA}`;
    const env = makeEnv({ OUTBOUND: serving({ "/text": () => doc("<title>How to brew tea</title>", `<p>${first}</p><p>${second}</p>`) }) });
    const ann = await signIn(env);
    const r = await read(env, ann, "https://docs.example.org/text");
    expect(`${r.title} | ${r.state} ${r.unavailable}`).toBe("How to brew tea | done 0");
    expect(r.body).toBe(
      `Don’t boil the water for green tea — let the kettle rest for a minute first. ${TEA}\n` + `In a page’s source, &lt;p&gt; shows the reader &#8217; and <p>. ${TEA}`,
    );
    // The opening the lists show is cut from the same text.
    expect(r.opening.startsWith("Don’t boil the water for green tea — let the kettle rest")).toBe(true);
  });

  it("in the description: a short post's description is the post, and is stored as it reads", async () => {
    const caption = "Don&#8217;t boil the water for green tea &#8212; let the kettle rest for a minute first. &amp;lt;3 tea";
    const post = () =>
      html(`<html><head><title>A note on tea</title><meta property="og:description" content="${caption}"></head><body><p>Explore</p><p>Post</p><p>Notifications</p></body></html>`);
    const env = makeEnv({ OUTBOUND: async () => post() });
    const ann = await signIn(env);
    const r = await read(env, ann, "https://www.xiaohongshu.com/explore/36");
    expect(`${r.title} | ${r.state} ${r.unavailable}`).toBe("A note on tea | done 0");
    expect(r.body).toBe("Don’t boil the water for green tea — let the kettle rest for a minute first. &lt;3 tea");
  });
});

// The blank-title rule of core#35 asks whether a title has words in it before one is chosen over another. A blank
// written as a number ("&#160;", "&#32;") was not read, so it had "words" in it and won.
describe("core#36: white space written as a number is white space, so the blank-title rule holds for it", () => {
  const TITLE = "How to brew tea | The Tea Blog";
  const HEADINGS = `<h1>A heading that is not the title</h1><span class="h1">Nor is this one</span>${PARAGRAPHS}`;

  it("an og:title that is only white space or characters that show nothing, written as numbers: the <title>", async () => {
    const blanks: Record<string, string> = {
      "/160": "&#160;",
      "/xa0": "&#xA0;",
      "/xa0-lower": "&#xa0;",
      "/32": "&#32;",
      "/tab-lf-cr": "&#9;&#10;&#13;",
      "/ideographic": "&#12288;",
      "/zero-width": "&#8203;",
      "/byte-order-mark": "&#xFEFF;",
      "/mixed": " &#160;&nbsp;\u00a0&#x200B;&#32; ",
    };
    const pages: Record<string, () => Response> = {};
    const expected: Record<string, string> = {};
    for (const [path, blank] of Object.entries(blanks)) {
      pages[path] = () => doc(`<title>${TITLE}</title>${og(blank)}`, HEADINGS);
      expected[path] = TITLE;
    }
    // The other order in the head, QA's own.
    pages["/og-first"] = () => doc(`${og("&#160;")}<title>${TITLE}</title>`, HEADINGS);
    expected["/og-first"] = TITLE;
    await titles(pages, expected);
  });

  it("a blank one before one with words; both blank: the heading, then the first sentence; a blank heading is passed over", async () => {
    const body = `<h1>Brewing tea at home</h1>${PARAGRAPHS}`;
    await titles(
      {
        "/blank-then-og": () => doc(`${og("&#160;")}${og("Brewing, as shared")}<title>${TITLE}</title>`, HEADINGS),
        "/og-then-blank": () => doc(`${og("Brewing, as shared")}${og("&#160;")}<title>${TITLE}</title>`, HEADINGS),
        "/both-blank": () => doc(`${og("&#160;")}<title>&#160;</title>`, body),
        "/title-blank": () => doc("<title> &#xA0; &#32; </title>", body),
        "/both-blank-no-heading": () => doc(`${og("&#160;")}<title>&#8203;</title>`),
        "/blank-headings-first": () => doc("", `<h1>&#160;</h1><h1> &#xA0;\n&#8203; </h1><h1>The third one has words</h1>${PARAGRAPHS}`),
        "/blank-tag-then-class": () => doc("", `<h1>&#160;</h1><span class="h1">&#160;</span><span class="h1">Marked like a heading</span>${PARAGRAPHS}`),
      },
      {
        "/blank-then-og": "Brewing, as shared",
        "/og-then-blank": "Brewing, as shared",
        "/both-blank": "Brewing tea at home",
        "/title-blank": "Brewing tea at home",
        "/both-blank-no-heading": FIRST_SENTENCE,
        "/blank-headings-first": "The third one has words",
        "/blank-tag-then-class": "Marked like a heading",
      },
    );
  });

  it("white space written as a number around and inside a title that has words: the words, single spaces between them", async () => {
    await titles(
      {
        "/og-padded": () => doc(`${og("&#32;&#160;Brewing,&#160;&#160;as &#10; shared&#xA0; ")}<title>${TITLE}</title>`, HEADINGS),
        "/title-padded": () => doc("<title>\n  &#160;How to   brew&#160;tea&#13;&#10;</title>", HEADINGS),
      },
      { "/og-padded": "Brewing, as shared", "/title-padded": "How to brew tea" },
    );
  });

  it("a blank that the page escaped twice is not a blank: it is the text of a reference, and reads as that text", async () => {
    await titles(
      {
        "/amp-160": () => doc(`${og("&amp;#160;")}<title>${TITLE}</title>`, HEADINGS),
        // 565b46a5 read this one twice, down to a space, and so took the <title>.
        "/amp-nbsp": () => doc(`${og("&amp;nbsp;")}<title>${TITLE}</title>`, HEADINGS),
      },
      { "/amp-160": "&#160;", "/amp-nbsp": "&nbsp;" },
    );
  });

  it("a wall's words with their spaces written as numbers are a wall's words: the page ends as the same page written plainly does", async () => {
    const challenge = (line: string) =>
      html(`<html><head><title>Please wait</title><noscript><p>${line}</p></noscript></head><body><p>Checking your browser before you continue to the page you asked for.</p></body></html>`);
    const env = makeEnv({
      OUTBOUND: serving({
        "/plain": () => challenge("Enable JavaScript and cookies to continue"),
        "/numbered": () => challenge("Enable JavaScript&#32;and&#160;cookies to continue"),
      }),
    });
    const ann = await signIn(env);
    const ends: Record<string, string> = {};
    for (const path of ["/plain", "/numbered"]) {
      const r = await read(env, ann, `https://docs.example.org${path}`);
      ends[path] = `${r.title} | ${r.state} ${r.unavailable}`;
    }
    expect(ends).toEqual({ "/plain": "docs.example.org | failed 1", "/numbered": "docs.example.org | failed 1" });
  });
});

// The function itself, row by row: what is written, what it reads as.
describe("core#36: decodeReferences", () => {
  const reads = (rows: Record<string, string>) => {
    const got: Record<string, string> = {};
    for (const written of Object.keys(rows)) got[written] = decodeReferences(written);
    expect(got).toEqual(rows);
  };
  const staysAsWritten = (rows: string[]) => reads(Object.fromEntries(rows.map((r) => [r, r])));

  it("the six named references and the two spellings of the apostrophe, as before", () => {
    reads({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&nbsp;": " ", "&#39;": "'", "&#039;": "'" });
  });

  it("decimal and hex, either case, leading zeros, beyond U+FFFF, the last character before and the first after the surrogates", () => {
    reads({
      "&#8217;": "’",
      "&#x2019;": "’",
      "&#X2019;": "’",
      "&#x201c;": "“",
      "&#x201C;": "“",
      "&#65;": "A",
      "&#0000065;": "A",
      "&#x41;": "A",
      "&#x00041;": "A",
      "&#xabcd;": "\uabcd",
      "&#xABCD;": "\uabcd",
      "&#128293;": "🔥",
      "&#x1F375;": "🍵",
      "&#x10FFFD;": "\u{10fffd}",
      "&#xD7FF;": "\ud7ff",
      "&#xE000;": "\ue000",
      "&#161;": "¡",
      "&#72;&#101;&#108;&#108;&#111;": "Hello",
      "Tea &amp; water &#8212; don&#8217;t &lt;boil&gt; &#x1F375;": "Tea & water — don’t <boil> 🍵",
    });
  });

  it("white space and characters that show nothing are read too: U+00A0 as a plain space, like &nbsp;", () => {
    reads({
      "&#160;": " ",
      "&#0160;": " ",
      "&#xA0;": " ",
      "&#xa0;": " ",
      "&#32;": " ",
      "&#9;": "\t",
      "&#10;": "\n",
      "&#xA;": "\n",
      "&#11;": "\v",
      "&#12;": "\f",
      "&#13;": "\r",
      "&#12288;": "\u3000",
      "&#8203;": "\u200b",
      "&#xFEFF;": "\ufeff",
      "&#173;": "\u00ad",
      // A joiner holds a picture of several characters together: it must come through.
      "&#128104;&#8205;&#127859;": "👨\u200d🍳",
    });
  });

  it("one pass: what a reference gives is not read again, whichever kind gave the & and whichever kind follows it", () => {
    reads({
      "&amp;#8217;": "&#8217;",
      "&amp;#39;": "&#39;",
      "&amp;#x27;": "&#x27;",
      "&amp;lt;": "&lt;",
      "&amp;gt;": "&gt;",
      "&amp;quot;": "&quot;",
      "&amp;apos;": "&apos;",
      "&amp;nbsp;": "&nbsp;",
      "&amp;#160;": "&#160;",
      "&amp;amp;": "&amp;",
      "&amp;amp;amp;": "&amp;amp;",
      "&#38;lt;": "&lt;",
      "&#38;#39;": "&#39;",
      "&#x26;amp;": "&amp;",
      "&#38;#38;#38;": "&#38;#38;",
      "&&#39;&": "&'&",
      "&#38;&#38;": "&&",
      "&amp;lt;p&amp;gt; and &lt;p&gt;": "&lt;p&gt; and <p>",
    });
  });

  it("128 to 159 are read as a browser reads them, through Windows-1252: &#146; is ’", () => {
    reads({ "&#128;": "€", "&#133;": "…", "&#145;": "‘", "&#146;": "’", "&#x92;": "’", "&#147;": "“", "&#148;": "”", "&#150;": "–", "&#151;": "—", "&#153;": "™", "&#159;": "Ÿ" });
    // All thirty-two against the runtime's own Windows-1252: the twenty-seven it has a character for, and the five it
    // has none for, which are control characters and stay as written.
    const windows = new TextDecoder("windows-1252");
    const got: Record<string, string> = {};
    const expected: Record<string, string> = {};
    let characters = 0;
    for (let n = 128; n <= 159; n++) {
      const written = `&#${n};`;
      const ch = windows.decode(new Uint8Array([n]));
      const has = ch.codePointAt(0)! > 0x9f;
      if (has) characters++;
      expected[written] = has ? ch : written;
      got[written] = decodeReferences(written);
    }
    expect(characters).toBe(27);
    expect(got).toEqual(expected);
  });

  it("a number that stands for no character stays as it was written: zero, beyond U+10FFFF, half of a pair, a code point that is never a character", () => {
    staysAsWritten([
      "&#0;",
      "&#00;",
      "&#x0;",
      "&#x110000;",
      "&#1114112;",
      "&#99999999999999999999;",
      "&#xFFFFFFFFFFFFFFFFFFFFFFFF;",
      `&#${"9".repeat(400)};`,
      "&#xD800;",
      "&#xDBFF;",
      "&#xDC00;",
      "&#xDFFF;",
      "&#55296;",
      "&#xD83C;&#xDF75;",
      "&#xFDD0;",
      "&#xFFFE;",
      "&#xFFFF;",
      "&#x1FFFE;",
      "&#x10FFFF;",
    ]);
  });

  it("a control character that is not white space stays as it was written", () => {
    staysAsWritten(["&#1;", "&#8;", "&#14;", "&#27;", "&#31;", "&#127;", "&#129;", "&#141;", "&#143;", "&#144;", "&#157;", "&#x7f;", "&#x81;"]);
  });

  it("what is not a reference stays as it was written: no digits, no semicolon, other characters among the digits, a name that is not one of the six", () => {
    staysAsWritten([
      "&",
      "&&",
      "&;",
      "&#;",
      "&#x;",
      "&#X;",
      "&#xZZ;",
      "&#12a;",
      "&#x12g;",
      "&#-1;",
      "&#+65;",
      "&#1e3;",
      "&#12.5;",
      "&#8217",
      "&#x2019",
      "&#8217 ;",
      "& #8217;",
      "&# 8217;",
      "&amp",
      "&AMP;",
      "&Amp;",
      "&NBSP;",
      "&rsquo;",
      "&mdash;",
      "&unknown;",
      "AT&T; fees",
      "x &lt y",
    ]);
  });
});
