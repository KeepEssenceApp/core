// internal-qa#134 / core#33: a page that gives no title of its own (no og:title, and no <title> or an empty one) has
// its formal title in its body. The item used to take the first sentence of the text, and on a document whose text
// opens with a header block that was the header, cut after an author's initial ("Network Working Group D.").
// Now the first <h1> with words in it is read, and failing that the first element of class "h1"; only then the first
// sentence. Nothing above that changes: a title the client sent, then og:title, then <title>.
// Every page here is made up. MEMO has the markup of a public RFC page as the RFC editor serves it (one <pre> from
// the first byte, no <html>, <head> or <title>, the title in <span class="h1"> after the header lines). Its title and
// the initial in its first header line are those of the report (RFC 2606), so the test holds the reported pair:
// "Network Working Group D." before, "Reserved Top Level DNS Names" after. The authors, numbers, dates and sentences
// are stand-ins.
import { describe, expect, it } from "vitest";
import { firstSentence } from "../src/util";
import { call, db, idem, makeEnv, signIn, type Outbound } from "./helpers";

const MEMO_TITLE = "Reserved Top Level DNS Names";
/** What the header block gives as a "first sentence": it ends at the full stop of the first author's initial. */
const MEMO_HEADER_SENTENCE = "Network Working Group D.";
const MEMO_PRE = `<pre>Network Working Group                                       D. Sample
Request for Comments: 9999                                  R. Madeup
BCP: 99                                                    March 2001
Category: Best Current Practice


                      <span class="h1">${MEMO_TITLE}</span>

Status of this Memo

   This document specifies a made-up practice for a test suite, and
   requests discussion and suggestions for improvements.  Distribution
   of this memo is unlimited.

Abstract

   To reduce the likelihood of conflict and confusion, a few names are
   set aside for use in private testing, as examples in documentation,
   and the like.  In addition, a few second level names kept for use as
   examples are documented.

Table of Contents

   <a href="#section-1">1</a>. Introduction............................................<a href="#page-1">1</a>
   <a href="#section-2">2</a>. Names for Testing, &amp; Documentation Examples.............<a href="#page-2">2</a>

<span class="h2"><a class="selflink" id="section-1" href="#section-1">1</a>. Introduction</span>

   The naming system of this made-up network is a tree of names starting
   with a root, immediately below which are the top level names.  Below
   them there are normally additional levels of names.




<span class="grey">Sample &amp; Madeup          Best Current Practice                  [Page 1]</span></pre>
<hr class='noprint'/><!--NewPage--><pre class='newpage'><span id="page-2" ></span>
<span class="grey"><a href="./rfc9999">RFC 9999</a>        ${MEMO_TITLE}        March 2001</span>


<span class="h2"><a class="selflink" id="section-2" href="#section-2">2</a>. Names for Testing, &amp; Documentation Examples</span>

   There is a need for names that can be used for creating examples
   without fear of conflicts with current or future actual names.




Sample &amp; Madeup          Best Current Practice                  [Page 2]
</pre>
`;

const html = (markup: string) => new Response(markup, { headers: { "content-type": "text/html" } });
const TEA = "Steep green tea for two minutes in water of about eighty degrees, and taste it before the second cup, because the leaves give more each time they are steeped.";
/** Two paragraphs: enough text to be content. Its first sentence is the first paragraph, too long for a title. */
const PARAGRAPHS = `<p>Green tea likes cooler water. ${TEA}</p><p>${TEA}</p>`;
const FIRST_SENTENCE = "Green tea likes cooler water.";
/** A whole document: what is in the head, then what is in the body. */
const doc = (head: string, body: string) => html(`<!doctype html><html><head>${head}</head><body>${body}</body></html>`);

/** Every address gets the page `pages` has for its path; an address that is not there is a failure of the test. */
function serving(pages: Record<string, () => Response>): Outbound {
  return async (url) => {
    const make = pages[new URL(url).pathname];
    return make ? make() : new Response("not a page of this test: " + url, { status: 599 });
  };
}

async function read(env: ReturnType<typeof makeEnv>, who: { token: string }, url: string, extra: Record<string, unknown> = {}) {
  const r = await call(env, "POST", "/v1/items", { token: who.token, body: { kind: "link", url, ...extra }, idem: idem() });
  expect(r.status).toBe(201);
  const item = (await call(env, "GET", `/v1/items/${r.json.item_id}`, { token: who.token })).json;
  const [row] = await db(env, "SELECT title, title_from, body, fetch_state, content_unavailable FROM items WHERE id = ?", r.json.item_id);
  return { item, title: item.title as string, from: row.title_from as string, body: (row.body ?? "") as string, state: row.fetch_state as string, unavailable: row.content_unavailable as number };
}

/** One world per test: the pages, and the title each address ends with. */
async function titles(pages: Record<string, () => Response>, expected: Record<string, string>) {
  const env = makeEnv({ OUTBOUND: serving(pages) });
  const ann = await signIn(env);
  const got: Record<string, string> = {};
  for (const path of Object.keys(expected)) {
    const r = await read(env, ann, `https://docs.example.org${path}`);
    // Each of these pages is read, and is content: only the title is in question.
    expect(`${path} ${r.state} ${r.unavailable} ${r.from}`).toBe(`${path} done 0 fetch`);
    got[path] = r.title;
  }
  expect(got).toEqual(expected);
}

describe("core#33: a page with no title of its own takes the formal title in its body", () => {
  it("a memo in one <pre>, its title in span.h1 after the header lines: the title, not the header cut at an initial", async () => {
    const env = makeEnv({ OUTBOUND: serving({ "/rfc/rfc9999.html": () => html(MEMO_PRE) }) });
    const ann = await signIn(env);
    const r = await read(env, ann, "https://docs.example.org/rfc/rfc9999.html");
    expect(r.item).toMatchObject({ title: MEMO_TITLE, content_unavailable: false });
    expect(r.from).toBe("fetch");
    expect(r.state).toBe("done");
    // The text is what it was: the header lines open it, and the first sentence of it is still the header's.
    expect(r.body.startsWith("Network Working Group D. Sample Request for Comments: 9999 R. Madeup BCP: 99 March 2001 Category: Best Current Practice " + MEMO_TITLE + " Status of this Memo")).toBe(true);
    expect(firstSentence(r.body)).toBe(MEMO_HEADER_SENTENCE);
    expect(r.body).toContain("Names for Testing, & Documentation Examples");
  });

  it("an empty <title>, one of spaces, and an empty og:title are no title: the first <h1> is the title", async () => {
    const body = `<h1>Brewing tea at home</h1>${PARAGRAPHS}`;
    await titles(
      {
        "/none": () => doc("", body),
        "/empty": () => doc("<title></title>", body),
        "/spaces": () => doc("<title> \n\t </title>", body),
        "/empty-og": () => doc('<meta property="og:title" content=""><title></title>', body),
        "/no-head": () => html(body),
      },
      { "/none": "Brewing tea at home", "/empty": "Brewing tea at home", "/spaces": "Brewing tea at home", "/empty-og": "Brewing tea at home", "/no-head": "Brewing tea at home" },
    );
  });

  it("a heading is read whole: the words inside links and emphasis, entities, and line breaks as single spaces", async () => {
    await titles(
      {
        "/nested": () => doc("", `<h1>\n   <a href="#top">Tea &amp; <em>water</em></a>\n   temperatures,   a&nbsp;guide\n</h1>${PARAGRAPHS}`),
        "/class": () => doc("", `<div class="lead h1 wide"><a href="#top">Kettles &lt;1 litre&gt;</a> compared</div>${PARAGRAPHS}`),
      },
      { "/nested": "Tea & water temperatures, a guide", "/class": "Kettles <1 litre> compared" },
    );
  });

  it("<h1> comes before class h1 wherever each stands, and the first one with words in it is the one", async () => {
    await titles(
      {
        "/class-then-tag": () => doc("", `<span class="h1">Marked like a heading</span>${PARAGRAPHS}<h1>The heading itself</h1>`),
        "/empty-ones-first": () => doc("", `<h1></h1><h1><img src="/logo.png" alt=""></h1><h1>The third one has words</h1><h1>The fourth is not asked</h1>${PARAGRAPHS}`),
        "/two-of-class": () => doc("", `<p class="h1">The first of the class</p><p class="h1">The second of the class</p>${PARAGRAPHS}`),
        "/tag-with-class": () => doc("", `<h1 class="h1">Both at once</h1>${PARAGRAPHS}`),
      },
      { "/class-then-tag": "The heading itself", "/empty-ones-first": "The third one has words", "/two-of-class": "The first of the class", "/tag-with-class": "Both at once" },
    );
  });

  it("a class that only looks like h1, a section heading, or a class called title is not it: the first sentence, as before", async () => {
    await titles(
      {
        "/h10": () => doc("", `<div class="h10">Not a heading class</div>${PARAGRAPHS}`),
        "/h1-wide": () => doc("", `<div class="h1-wide xh1">Not a heading class either</div>${PARAGRAPHS}`),
        "/h2": () => doc("", `${PARAGRAPHS}<h2>A section</h2><span class="h2">Another section</span>`),
        "/title-class": () => doc("", `${PARAGRAPHS}<div class="title">Related posts</div>`),
      },
      { "/h10": FIRST_SENTENCE, "/h1-wide": FIRST_SENTENCE, "/h2": FIRST_SENTENCE, "/title-class": FIRST_SENTENCE },
    );
  });

  it("a heading in the menu, the footer, a side column or a form is not the page's: the one in the page is", async () => {
    await titles(
      {
        "/menu": () => doc("", `<nav><h1>Menu</h1></nav><aside><div class="h1">Popular now</div></aside><h1>How to warm a pot</h1>${PARAGRAPHS}<footer><h1>About us</h1></footer>`),
        "/only-outside": () => doc("", `<nav><h1>Menu</h1></nav><form><span class="h1">Subscribe</span></form>${PARAGRAPHS}<footer><h1>About us</h1></footer>`),
        // The other way round: what a heading holds of those parts is not part of the title.
        "/inside": () => doc("", `<h1>How to warm a pot<script>track("heading")</script><svg><title>An icon</title></svg><nav>Skip to the text</nav></h1>${PARAGRAPHS}`),
      },
      { "/menu": "How to warm a pot", "/only-outside": FIRST_SENTENCE, "/inside": "How to warm a pot" },
    );
  });

  it("a heading that names nothing (an error, a sign-in word, an address, the site's own name, one character) is passed over: the first sentence, as before", async () => {
    const site = '<meta property="og:site_name" content="The Tea Blog">';
    const headings = ["404 Not Found", "Error", "Untitled", "https://docs.example.org/tea", "The Tea Blog", "docs.example.org", "A"];
    const pages: Record<string, () => Response> = {};
    const expected: Record<string, string> = {};
    headings.forEach((h, i) => {
      pages[`/h/${i}`] = () => doc(site, `${PARAGRAPHS}<h1>${h}</h1>`);
      expected[`/h/${i}`] = FIRST_SENTENCE;
    });
    // A heading that only starts like one of those is a title.
    pages["/h/ok"] = () => doc(site, `${PARAGRAPHS}<h1>Error handling in teapots</h1>`);
    expected["/h/ok"] = "Error handling in teapots";
    await titles(pages, expected);
  });

  it("an element of class h1 that cannot hold words (an image, a line break, an input) does not stop the page being read", async () => {
    await titles(
      {
        "/img": () => doc("", `<img class="h1" src="/banner.png" alt="Banner"><br class="h1"><input class="h1" value="typed"><hr class="h1">${PARAGRAPHS}`),
        "/img-then-words": () => doc("", `<img class="h1" src="/banner.png" alt="Banner"><span class="h1">After the banner</span>${PARAGRAPHS}`),
        "/self-closed": () => doc("", `<math><mi class="h1"/></math><svg><text class="h1">Drawn words</text></svg>${PARAGRAPHS}`),
      },
      { "/img": FIRST_SENTENCE, "/img-then-words": "After the banner", "/self-closed": FIRST_SENTENCE },
    );
  });

  it("a long heading is shortened like any title, with an ellipsis", async () => {
    const long = "A very long heading about tea " + "and water and leaves and cups ".repeat(14).trim();
    const env = makeEnv({ OUTBOUND: serving({ "/long": () => doc("", `<h1>${long}</h1>${PARAGRAPHS}`) }) });
    const ann = await signIn(env);
    const { title } = await read(env, ann, "https://docs.example.org/long");
    expect([...long].length).toBeGreaterThan(400);
    expect(title.startsWith("A very long heading about tea and water and leaves and cups")).toBe(true);
    expect(title.endsWith("…")).toBe(true);
    expect([...title].length).toBeLessThanOrEqual(300);
  });
});

describe("core#33: whatever had a title keeps it", () => {
  it("<title> is the title whatever the headings say, and og:title comes before <title>: the same memo with a title, and ordinary pages", async () => {
    const headings = `<h1>A heading that is not the title</h1><span class="h1">Nor is this one</span>${PARAGRAPHS}`;
    await titles(
      {
        "/memo-titled": () => html(`<title>RFC 9999: the memo's own title</title>\n${MEMO_PRE}`),
        "/memo-og": () => html(`<meta property="og:title" content="The memo as it is shared">\n${MEMO_PRE}`),
        "/title": () => doc("<title>How to brew tea</title>", headings),
        "/og": () => doc('<meta property="og:title" content="Brewing, as shared">', headings),
        "/og-and-title": () => doc('<title>How to brew tea | The Tea Blog</title><meta property="og:title" content="Brewing, as shared">', headings),
        "/title-in-body": () => html(`<h1>A heading that is not the title</h1>${PARAGRAPHS}<title>A title low in the page</title>`),
      },
      {
        "/memo-titled": "RFC 9999: the memo's own title",
        "/memo-og": "The memo as it is shared",
        "/title": "How to brew tea",
        "/og": "Brewing, as shared",
        "/og-and-title": "Brewing, as shared",
        "/title-in-body": "A title low in the page",
      },
    );
  });

  it("a title the client sent stays, on a page that has only a heading", async () => {
    const env = makeEnv({ OUTBOUND: serving({ "/rfc/rfc9999.html": () => html(MEMO_PRE), "/tea": () => doc("", `<h1>Brewing tea at home</h1>${PARAGRAPHS}`) }) });
    const ann = await signIn(env);
    for (const path of ["/rfc/rfc9999.html", "/tea"]) {
      const r = await read(env, ann, `https://docs.example.org${path}`, { title: "My own name for this" });
      expect(`${path} ${r.title} ${r.from} ${r.state}`).toBe(`${path} My own name for this client done`);
    }
  });

  it("a <title> that is there but names nothing still gives the first sentence: the heading is only for a page with no title", async () => {
    const site = '<meta property="og:site_name" content="The Tea Blog">';
    const pages: Record<string, () => Response> = {};
    const expected: Record<string, string> = {};
    ["The Tea Blog", "docs.example.org", "404 Not Found", "Untitled"].forEach((t, i) => {
      pages[`/t/${i}`] = () => doc(`<title>${t}</title>${site}`, `<h1>Brewing tea at home</h1>${PARAGRAPHS}`);
      expected[`/t/${i}`] = "Brewing tea at home Green tea likes cooler water.";
    });
    await titles(pages, expected);
  });

  it("no title and no heading: the first sentence, as before; a plain text file too", async () => {
    await titles(
      {
        "/plain-page": () => doc("", PARAGRAPHS),
        "/text-file": () => new Response(`Green tea likes cooler water. ${TEA}\n\n${TEA}`, { headers: { "content-type": "text/plain; charset=utf-8" } }),
      },
      { "/plain-page": FIRST_SENTENCE, "/text-file": FIRST_SENTENCE },
    );
  });

  it("a page that is only a shell does not give its heading: the item keeps the title it had", async () => {
    const env = makeEnv({ OUTBOUND: serving({ "/app": () => doc("", '<h1>Some App</h1><p>Home</p><script>window.__INIT__ = {"feed":"synthetic"};</script>') }) });
    const ann = await signIn(env);
    const r = await read(env, ann, "https://docs.example.org/app");
    expect(`${r.title} ${r.state} ${r.unavailable}`).toBe("docs.example.org failed 1");
  });

  it("text saved with the link: a heading that is only a piece of the item's own title does not replace it, a fuller one does", async () => {
    const env = makeEnv({ OUTBOUND: serving({ "/piece": () => doc("", `<h1>Tea</h1>${PARAGRAPHS}`), "/fuller": () => doc("", `<h1>Brewing tea at home</h1>${PARAGRAPHS}`) }) });
    const ann = await signIn(env);
    const text = "Tea is best brewed slowly. The rest of the note is about cups.";
    expect((await read(env, ann, "https://docs.example.org/piece", { text })).title).toBe("Tea is best brewed slowly.");
    expect((await read(env, ann, "https://docs.example.org/fuller", { text })).title).toBe("Brewing tea at home");
  });
});

// QA's return on dec979c8 (core#35, 7289602436). The reader chose between the raw strings (`ogTitle || title`) and
// only then took the white space off. An og:title of three spaces is a string, so it won over a <title> with words in
// it, came out empty, and the page counted as one with no title: its first <h1> became the title (before core#33 it
// was the first sentence; either way the <title> was lost). Blank is empty before anything is chosen.
describe("core#33: a title with nothing in it is no title, and hides none", () => {
  const TITLE = "How to brew tea | The Tea Blog";
  const HEADINGS = `<h1>A heading that is not the title</h1><span class="h1">Nor is this one</span>${PARAGRAPHS}`;
  const og = (content: string) => `<meta property="og:title" content="${content}">`;

  it("QA's page: an og:title of three spaces beside a <title>, in either order: the <title>, not the heading", async () => {
    await titles(
      {
        // The control /og-and-title above, its og:title made of three spaces.
        "/og-and-title": () => doc(`<title>${TITLE}</title>${og("   ")}`, HEADINGS),
        "/og-then-title": () => doc(`${og("   ")}<title>${TITLE}</title>`, HEADINGS),
      },
      { "/og-and-title": TITLE, "/og-then-title": TITLE },
    );
  });

  it("the other ways an og:title has nothing in it (a tab and a line break, &nbsp;, the character itself, a zero-width space, no content): the <title>", async () => {
    await titles(
      {
        "/tab-newline": () => doc(`<title>${TITLE}</title>${og("\t\n ")}`, HEADINGS),
        "/nbsp": () => doc(`<title>${TITLE}</title>${og("&nbsp;")}`, HEADINGS),
        "/nbsp-spaces": () => doc(`<title>${TITLE}</title>${og(" &nbsp; &nbsp; ")}`, HEADINGS),
        "/nbsp-char": () => doc(`<title>${TITLE}</title>${og("\u00a0 \u00a0")}`, HEADINGS),
        "/zero-width": () => doc(`<title>${TITLE}</title>${og("\u200b")}`, HEADINGS),
        "/zero-width-mixed": () => doc(`<title>${TITLE}</title>${og(" \u200b&nbsp;\ufeff\u2060 ")}`, HEADINGS),
        "/empty": () => doc(`<title>${TITLE}</title>${og("")}`, HEADINGS),
        "/no-content": () => doc(`<title>${TITLE}</title><meta property="og:title">`, HEADINGS),
        "/by-name": () => doc(`<title>${TITLE}</title><meta name="og:title" content="   ">`, HEADINGS),
      },
      { "/tab-newline": TITLE, "/nbsp": TITLE, "/nbsp-spaces": TITLE, "/nbsp-char": TITLE, "/zero-width": TITLE, "/zero-width-mixed": TITLE, "/empty": TITLE, "/no-content": TITLE, "/by-name": TITLE },
    );
  });

  it("a blank og:title before one with words in it: the one with words is the og:title, and the first of those", async () => {
    await titles(
      {
        "/blank-then-og": () => doc(`${og("   ")}${og("Brewing, as shared")}<title>${TITLE}</title>`, HEADINGS),
        "/nbsp-then-og": () => doc(`${og("&nbsp;")}${og("Brewing, as shared")}<title>${TITLE}</title>`, HEADINGS),
        "/og-then-og": () => doc(`${og("Brewing, as shared")}${og("A second one")}<title>${TITLE}</title>`, HEADINGS),
        "/og-then-blank": () => doc(`${og("Brewing, as shared")}${og("   ")}<title>${TITLE}</title>`, HEADINGS),
      },
      { "/blank-then-og": "Brewing, as shared", "/nbsp-then-og": "Brewing, as shared", "/og-then-og": "Brewing, as shared", "/og-then-blank": "Brewing, as shared" },
    );
  });

  it("a blank og:title beside a <title> that names nothing: the page has a title, so the first sentence, not the heading", async () => {
    const site = '<meta property="og:site_name" content="The Tea Blog">';
    const pages: Record<string, () => Response> = {};
    const expected: Record<string, string> = {};
    ["The Tea Blog", "docs.example.org", "404 Not Found", "Untitled"].forEach((t, i) => {
      pages[`/t/${i}`] = () => doc(`${og("   ")}<title>${t}</title>${site}`, `<h1>Brewing tea at home</h1>${PARAGRAPHS}`);
      expected[`/t/${i}`] = "Brewing tea at home Green tea likes cooler water.";
    });
    await titles(pages, expected);
  });

  it("both blank, each in its own way: the page has no title, so the heading; with no heading, the first sentence", async () => {
    const body = `<h1>Brewing tea at home</h1>${PARAGRAPHS}`;
    await titles(
      {
        "/og-spaces": () => doc(og("   "), body),
        "/og-spaces-title-spaces": () => doc(`${og("   ")}<title> \n\t </title>`, body),
        "/og-nbsp-title-nbsp": () => doc(`${og("&nbsp;")}<title>&nbsp;</title>`, body),
        "/title-nbsp": () => doc("<title> &nbsp; </title>", body),
        "/title-nbsp-char": () => doc("<title>\u00a0</title>", body),
        "/title-zero-width": () => doc(`${og("\u200b")}<title>\u200b</title>`, body),
        "/og-spaces-no-heading": () => doc(`${og("   ")}<title>&nbsp;</title>`, PARAGRAPHS),
      },
      {
        "/og-spaces": "Brewing tea at home",
        "/og-spaces-title-spaces": "Brewing tea at home",
        "/og-nbsp-title-nbsp": "Brewing tea at home",
        "/title-nbsp": "Brewing tea at home",
        "/title-nbsp-char": "Brewing tea at home",
        "/title-zero-width": "Brewing tea at home",
        "/og-spaces-no-heading": FIRST_SENTENCE,
      },
    );
  });

  it("a heading with nothing in it but &nbsp; or a zero-width space is not the first with words in it: the next one is, or the one of class h1", async () => {
    await titles(
      {
        "/nbsp-ones-first": () => doc("", `<h1>&nbsp;</h1><h1> &nbsp;\n&nbsp; </h1><h1>The third one has words</h1><h1>The fourth is not asked</h1>${PARAGRAPHS}`),
        "/zero-width-first": () => doc("", `<h1>\u200b</h1><h1>The second one has words</h1>${PARAGRAPHS}`),
        "/nbsp-tag-then-class": () => doc("", `<h1>&nbsp;</h1><span class="h1">&nbsp;</span><span class="h1">Marked like a heading</span>${PARAGRAPHS}`),
        "/nbsp-only": () => doc("", `<h1>&nbsp;</h1><span class="h1">&nbsp;</span>${PARAGRAPHS}`),
      },
      { "/nbsp-ones-first": "The third one has words", "/zero-width-first": "The second one has words", "/nbsp-tag-then-class": "Marked like a heading", "/nbsp-only": FIRST_SENTENCE },
    );
  });

  it("a blank og:title does not hide a sign-in page's <title> from the wall check either: the page ends as the same page without the og:title does", async () => {
    const env = makeEnv({
      OUTBOUND: serving({
        "/sign-in": () => doc("<title>Continue with Google</title>", HEADINGS),
        "/sign-in-blank-og": () => doc(`${og("   ")}<title>Continue with Google</title>`, HEADINGS),
      }),
    });
    const ann = await signIn(env);
    const ends: Record<string, string> = {};
    for (const path of ["/sign-in", "/sign-in-blank-og"]) {
      const r = await read(env, ann, `https://docs.example.org${path}`);
      ends[path] = `${r.title} | ${r.state} ${r.unavailable}`;
    }
    expect(ends).toEqual({ "/sign-in": "docs.example.org | failed 1", "/sign-in-blank-og": "docs.example.org | failed 1" });
  });

  it("white space and &nbsp; around and inside a title that has words: the words, single spaces between them", async () => {
    await titles(
      {
        "/og-padded": () => doc(`${og("  Brewing,&nbsp;&nbsp;as \n shared&nbsp; ")}<title>${TITLE}</title>`, HEADINGS),
        "/title-padded": () => doc("<title>\n  &nbsp;How to   brew&nbsp;tea \n</title>", HEADINGS),
        // A character that shows nothing, inside a title that has words: the title as it was written.
        "/zero-width-inside": () => doc("<title>Tea\u200btime, a guide</title>", HEADINGS),
      },
      { "/og-padded": "Brewing, as shared", "/title-padded": "How to brew tea", "/zero-width-inside": "Tea\u200btime, a guide" },
    );
  });
});
