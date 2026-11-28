// core#3 / internal-qa #27: a daily digest's summary does not state a count that is not the digest's.
// The pure rule; the digest flow is in digest-count.test.ts. Every sentence here is made up.
import { describe, expect, it } from "vitest";
import { builtinCorrection, fallbackSummary, mismatchReason, statedTotals, wrongScope, wrongTotal } from "../src/services/digestcheck";

describe("the numbers a summary states as how many items it covers", () => {
  it("English: digits and number words, before or after the item word", () => {
    const cases: [string, number[]][] = [
      ["You saved 15 items today.", [15]],
      ["You saved fifteen items today, mostly about tea.", [15]],
      ["You saved twenty-three things.", [23]],
      ["You saved twenty three things.", [23]],
      ["Today's digest covers 16 analyses.", [16]],
      ["It covers a total of 16 links.", [16]],
      ["15 items were saved, and most were about tea.", [15]],
      ["Sixteen things have been collected so far.", [16]],
      ["A total of 15 across the day.", [15]],
      ["16 items in total, none urgent.", [16]],
      ["You collected about 15 articles.", [15]],
      ["You added just 1 item.", [1]],
    ];
    for (const [text, want] of cases) expect(`${text} => ${statedTotals(text)}`).toBe(`${text} => ${want}`);
  });

  it("Chinese: digits and numerals up to 99", () => {
    const cases: [string, number[]][] = [
      ["今天存入了 15 条，大多和茶有关。", [15]],
      ["今天存入了十五条。", [15]],
      ["一共有二十三篇。", [23]],
      ["总共存入了 16 条内容。", [16]],
      ["共 16 条，其中有几条值得读。", [16]],
      ["共计十六份。", [16]],
      ["这份每日摘要汇总了 16 条解读。", [16]],
      ["15 条已存入。", [15]],
      ["解读了约两篇。", [2]],
    ];
    for (const [text, want] of cases) expect(`${text} => ${statedTotals(text)}`).toBe(`${text} => ${want}`);
  });

  it("a number that is not stated as the total is not a claim, and prose without a number is fine", () => {
    for (const text of [
      "Mostly about tea, with a few notes on brewing.",
      "3 of them are about tea and 2 about coffee.",
      "Steep green tea for 2 minutes; the second cup needs 90 seconds.",
      "In the 21st century, 4 items stand out: the first two are about tea.",
      "You saved a lot today, mostly about tea.",
      "今天的内容大多和茶有关，其中 3 条值得细读。",
      "第二条讲了 5 个步骤。",
      "",
    ]) {
      expect(`${text} => ${statedTotals(text)}`).toBe(`${text} => `);
    }
  });
});

describe("the number that is not the digest's", () => {
  it("is the first stated total that differs; the right number, or none, is fine", () => {
    expect(wrongTotal("You saved 15 items today.", 16)).toBe(15);
    expect(wrongTotal("You saved 16 items today.", 16)).toBeNull();
    expect(wrongTotal("Mostly about tea.", 16)).toBeNull();
    expect(wrongTotal("今天存入了十五条。", 16)).toBe(15);
    expect(wrongTotal("共 16 条，其中 3 条值得读。", 16)).toBeNull();
    // Two totals that disagree with each other: the one that is wrong is named.
    expect(wrongTotal("You saved 16 items; 15 items were analysed.", 16)).toBe(15);
    expect(wrongTotal("You saved 1 item.", 1)).toBeNull();
  });

  it("the fallback sentence is the snapshot's own and always agrees; the reason names the number the digest has", () => {
    for (const total of [1, 2, 16, 200]) {
      for (const lang of ["en", "zh"] as const) {
        const s = fallbackSummary(total, lang);
        expect(`${lang} ${total} ${wrongTotal(s, total)}`).toBe(`${lang} ${total} null`);
        expect(statedTotals(s)).toEqual([total]);
      }
    }
    expect(fallbackSummary(1, "en")).toBe("This daily digest covers 1 analysis.");
    expect(fallbackSummary(16, "en")).toBe("This daily digest covers 16 analyses.");
    expect(fallbackSummary(16, "zh")).toBe("这份每日摘要汇总了 16 条解读。");
    const why = mismatchReason(15, 16);
    expect(why.en).toContain("15");
    expect(why.en).toContain("16");
    expect(why.zh).toContain("16");
  });
});

describe("internal-qa #27 (QA's reproduction on c9b9fea): a quantity that is not the whole set's is not a claim", () => {
  it("the three summaries QA found refused although they agree with the digest's 16: a duration, a subset, a weight", () => {
    const cases: [string, number[]][] = [
      ["You saved 16 items today. Steep the tea for a total of 5 minutes.", [16]],
      ["今天存入了16条。其中共3条讲茶。", [16]],
      ["今天存入了16条。茶叶合计50克。", [16]],
      ["You saved 16 items today.", [16]], // QA's control
    ];
    for (const [text, want] of cases) {
      expect(`${text} => ${statedTotals(text)}`).toBe(`${text} => ${want}`);
      expect(`${text} => ${wrongTotal(text, 16)}`).toBe(`${text} => null`);
    }
  });

  it("other quantities of the same kind: time, weight, money, steps, a price, a number of cups", () => {
    for (const text of [
      "You saved 16 items today. The reading adds up to a total of 3 hours.",
      "You saved 16 items today. Brew with a total of 4 grams of leaves and a total of 200 ml of water.",
      "You saved 16 items today. The three tea shops charge a total of 30 dollars.",
      "You saved 16 items today. The recipe has a total of 6 steps.",
      "今天存入了16条。阅读时间共3个小时。",
      "今天存入了16条。泡茶要两个步骤，一共花了10分钟。",
      "今天存入了16条。三种茶共5斤，合计120元。",
      "今天存入了16条。这个月共4次存入过茶的文章。",
    ]) {
      expect(`${text} => ${statedTotals(text)}`).toBe(`${text} => 16`);
    }
  });

  it("subsets and topics are not claims about the whole: said as such, or a topic or a source right after the number", () => {
    for (const text of [
      "You saved 16 items today. Of these, 3 items were saved from videos.",
      "You saved 16 items, including 3 items saved from videos.",
      "You saved 16 items, and 3 items were saved from videos.",
      "You saved 16 items, among them 4 analysed items about tea.",
      "You saved 16 items. Out of 16 items, 3 items were analysed twice.",
      "今天存入了16条，其中存入了3条视频。",
      "今天存入了16条，当中共3条讲茶，其余讲咖啡。",
      "今天存入了16条。茶叶共3条。", // a count of one topic, in a later sentence
    ]) {
      expect(`${text} => ${statedTotals(text)}`).toBe(`${text} => 16`);
    }
    // A part said alone (no whole stated) is no claim either.
    for (const text of ["You saved 3 items about tea and 13 about coffee.", "今天存入了3条讲茶的，13条讲咖啡的。"]) expect(`${text} => ${statedTotals(text)}`).toBe(`${text} => `);
  });

  it("the whole set's total is still a claim, whatever else the summary says about quantities", () => {
    expect(wrongTotal("You saved 15 items today. Steep the tea for a total of 5 minutes.", 16)).toBe(15);
    expect(wrongTotal("今天存入了十五条。茶叶合计50克。", 16)).toBe(15);
    expect(wrongTotal("今天共15条，其中3条讲茶。", 16)).toBe(15);
    expect(wrongTotal("共计十五份。其中共3条讲茶。", 16)).toBe(15);
    expect(wrongTotal("A total of 15 items, mostly about tea.", 16)).toBe(15);
    expect(wrongTotal("A total of 15 across the day, and 5 minutes of reading in total.", 16)).toBe(15);
    expect(wrongTotal("You saved 16 items. Altogether 15 items were analysed.", 16)).toBe(15);
    expect(wrongTotal("这份每日摘要汇总了 15 条解读，阅读共需 3 个小时。", 16)).toBe(15);
    // The same sentences with the right number are fine.
    expect(wrongTotal("You saved 16 items today. Steep the tea for a total of 5 minutes.", 16)).toBeNull();
    expect(wrongTotal("今天共16条，其中3条讲茶。", 16)).toBeNull();
  });
});

describe("internal-qa #27 (QA's review of a3c855e): the digest as the subject of a verb of scope counts the whole set, whatever is said of it after the number", () => {
  it("QA's two examples: a wrong 15 for 16 items is refused; the same sentences with 16 are accepted", () => {
    const wrong = ["This digest covers 15 items, which span tea and coffee.", "这份每日摘要汇总了15条关于茶的解读。"];
    const right = ["This digest covers 16 items, which span tea and coffee.", "这份每日摘要汇总了16条关于茶的解读。"];
    for (const text of wrong) {
      expect(`${text} ${JSON.stringify(statedTotals(text))} ${wrongTotal(text, 16)}`).toBe(`${text} [15] 15`);
    }
    for (const text of right) {
      expect(`${text} ${JSON.stringify(statedTotals(text))} ${wrongTotal(text, 16)}`).toBe(`${text} [16] null`);
    }
  });

  it("other ways to say the digest covers a number, with a topic or a clause after it", () => {
    const wrong: [string, number][] = [
      ["Today's digest covers fifteen items about tea.", 15],
      ["The summary covers 15 items, mostly about tea.", 15],
      ["This daily digest has covered 15 links that are mostly about tea.", 15],
      ["本份摘要涵盖了十五条讲茶的内容。", 15],
      ["这份摘要包含了15条与茶有关的解读。", 15],
      ["这一份每日摘要汇总了15篇和茶相关的文章。", 15],
    ];
    for (const [text, n] of wrong) expect(`${text} ${wrongTotal(text, 16)}`).toBe(`${text} ${n}`);
  });

  it("the controls QA asked to keep: quantities, subsets and topics that are not about the whole set are still not claims", () => {
    const fine = [
      "You saved 16 items today. Steep the tea for a total of 5 minutes.",
      "今天存入了16条。其中共3条讲茶。",
      "今天存入了16条。茶叶合计50克。",
      // A topic after a count that is not the digest's own scope: still a part.
      "You saved 3 items about tea.",
      "这份摘要里共3条讲茶。",
      "The digest has 3 items saved from videos.",
      // The digest as the subject, but not a verb of scope, and not a count of the items.
      "This digest took 5 minutes to write.",
      "这份摘要大约要读5分钟。",
      // A subset marker still wins over the frame.
      "This digest covers 16 items, of these 3 items about tea.",
      "这份摘要汇总了16条，其中共3条讲茶。",
    ];
    for (const text of fine) expect(`${text} ${wrongTotal(text, 16)}`).toBe(`${text} null`);
  });

  it("a genuine miscount is still refused, with or without the frame", () => {
    for (const [text, n] of [
      ["You saved 15 items today. Steep the tea for a total of 5 minutes.", 15],
      ["今天共15条，其中3条讲茶。", 15],
      ["This digest covers 15 items.", 15],
      ["这份每日摘要汇总了15条解读。", 15],
    ] as const) {
      expect(`${text} ${wrongTotal(text, 16)}`).toBe(`${text} ${n}`);
    }
  });
});

describe("core#18 review: the digest's own count, said next to another count or the rest, is a part and not a claim", () => {
  it("a partition after the number is not the total; the digest's whole count beside a clause about the set still is", () => {
    for (const text of [
      "This digest covers 3 items about tea and 13 about coffee.",
      "This digest covers 3 items about tea and the rest about coffee.",
      "This digest covers 3 items about tea, 13 items about coffee.",
      "这份摘要汇总了3条关于茶的解读，其余13条关于咖啡。",
      "这份每日摘要汇总了3条讲茶的，13条讲咖啡的。",
    ]) expect(`${text} => ${statedTotals(text)}`).toBe(`${text} => `);
    // A summary that gives the whole and then its breakdown is read by the whole, right or wrong.
    expect(wrongTotal("This digest covers 16 items: 3 about tea and 13 about coffee.", 16)).toBeNull();
    expect(wrongTotal("This digest covers 16 items, 3 about tea and 13 about coffee.", 16)).toBeNull();
    expect(wrongTotal("This digest covers 15 items: 3 about tea and 12 about coffee.", 16)).toBe(15);
    expect(wrongTotal("这份每日摘要汇总了15条：3条讲茶，12条讲咖啡。", 16)).toBe(15);
    expect(wrongTotal("This digest covers 15 items, which span tea and coffee.", 16)).toBe(15);
    expect(wrongTotal("这份每日摘要汇总了15条关于茶的解读。", 16)).toBe(15);
  });
});

// core#24 / internal-qa #27 (Project's ruling 7243783544): the snapshot says how many items THIS digest covers; it cannot say how many
// were saved that day. A count framed as saved is the wrong scope for the built-in assistant even when the number is the snapshot's.
// Every sentence is made up, except the one QA observed on the deployed digest of 2026-11-28 (snapshot 3, a fourth item saved at 23:06).
describe("core#24: a count framed as saved is the wrong scope, even when it equals the snapshot", () => {
  it("the observed sentence and the ruling's other examples: the number is found, and the number check alone lets them through", () => {
    const cases: [string, number][] = [
      ["Three items were saved on 2026-11-28.", 3], // QA's observed sentence
      ["You saved 16 items today.", 16],
      ["今天存入了3条。", 3],
      ["今天共存了3条内容。", 3],
    ];
    for (const [text, total] of cases) {
      expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => ${total}`);
      // Before core#24 this was the whole check, and the number was right: it passed. That is the fault.
      expect(`${text} => ${wrongTotal(text, total)}`).toBe(`${text} => null`);
    }
  });

  it("the other ways to say the day's saves, en and zh: saved / collected / captured / added / came in, 存入 / 存了 / 保存 / 收藏 / 收集 / 记录", () => {
    const framed: [string, number][] = [
      ["You saved a total of 3 items today.", 3],
      ["You saved about three things.", 3],
      ["3 items were saved on 2026-11-28.", 3],
      ["Sixteen things have been collected so far.", 16],
      ["You collected 3 articles.", 3],
      ["You captured 3 links today.", 3],
      ["You added just 1 item.", 1],
      ["3 items came in today.", 3],
      ["A total of 3 items were saved today.", 3],
      ["Today you saved 3 items, mostly about tea and brewing.", 3],
      ["今天存入了 15 条，大多和茶有关。", 15],
      ["今天存入了十五条。", 15],
      ["总共存入了 16 条内容。", 16],
      ["当天保存了3条。", 3],
      ["今天收藏了3篇文章。", 3],
      ["今天收集了3条。", 3],
      ["今天记录了3条。", 3],
      ["15 条已存入。", 15],
      ["3条内容被保存。", 3],
      ["摘要显示今天存入了3条。", 3], // the digest named, but the count is still the day's saves
      ["This digest shows you saved 3 items today.", 3],
    ];
    for (const [text, n] of framed) expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => ${n}`);
  });

  it("a saved count among other sentences is still found, and the first one is named", () => {
    expect(wrongScope("This digest covers 3 items. You saved 3 items today.")).toBe(3);
    expect(wrongScope("Mostly tea. Three items were saved on 2026-11-28, and 5 minutes of reading in total.")).toBe(3);
    expect(wrongScope("今天存入了3条。这份每日摘要汇总了3条解读。")).toBe(3);
  });

  it("what the digest covers, no number, and the digest's own sentences are not the wrong scope", () => {
    for (const text of [
      "This digest covers 3 items.",
      "This digest covers three items, mostly about tea.",
      "Today's digest covers 16 analyses.",
      "It covers a total of 16 links.",
      "The summary covered 3 items.",
      "这份每日摘要汇总了3条解读。",
      "本份摘要涵盖了十五条讲茶的内容。",
      "这份摘要包含了15条与茶有关的解读。",
      "A short note on brewing tea.",
      "You saved a lot today, mostly about tea.",
      "",
    ]) expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => null`);
    for (const total of [1, 2, 3, 16, 200]) {
      for (const lang of ["en", "zh"] as const) {
        const s = fallbackSummary(total, lang);
        expect(`${lang} ${total} ${wrongScope(s)} ${builtinCorrection(s, total)}`).toBe(`${lang} ${total} null null`);
      }
    }
  });

  it("when the digest is what covers the count, the verb of scope decides, even if the items are said to have been saved", () => {
    for (const text of ["This digest covers 3 items saved on 2026-11-28.", "This digest covers 3 items saved today.", "这份每日摘要汇总了3条今天存入的解读。"]) {
      expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => null`);
    }
    // ... and a summary that says both still has its saved count found.
    expect(wrongScope("This digest covers 3 items. Three items were saved on 2026-11-28.")).toBe(3);
  });

  it("the controls from core#18 stay as they were: subsets, partitions, another quantity, a topic or a source are not the day's saves", () => {
    for (const text of [
      "这份每日摘要汇总了16条。其中共3条讲茶。",
      "This digest covers 3 items about tea and 13 about coffee.",
      "This digest covers 16 items. Of these, 3 items were saved from videos.",
      "This digest covers 16 items, including 3 items saved from videos.",
      "Steep the tea for a total of 5 minutes.",
      "This digest covers 16 items. The reading adds up to a total of 3 hours.",
      "这份每日摘要汇总了16条。茶叶合计50克。",
      "这份每日摘要汇总了16条。阅读时间共3个小时。",
    ]) expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => null`);
    // A part said alone, with no whole stated, is no claim at all.
    for (const text of ["You saved 3 items about tea.", "今天存入了3条讲茶的，13条讲咖啡的。"]) expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => null`);
    // A whole saved count with a part after it: the whole is still the wrong scope; the part is not.
    expect(wrongScope("今天存入了16条，其中存入了3条视频。")).toBe(16);
  });

  it("the edges the ruling does not name stay as they were: a bare total, and a count of analyses, name no saving", () => {
    for (const text of ["共 3 条，其中有几条值得读。", "A total of 3 items, none urgent.", "3 items in total.", "解读了约两篇。", "Two items were analysed."]) {
      expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => null`);
    }
  });

  // QA's review of 174faf3 (PR comment 7243998497): both sentences state the whole day's count, the number check finds it
  // (a total word), and the saving is said outside the words that matched, so 174faf3 stored them as written.
  it("QA's two sentences on 174faf3: the saving is in the sentence, not in the matched words, and the number check alone lets them through", () => {
    for (const text of ["You saved a grand total of three items today.", "今天存入的内容共3条。"]) {
      expect(`${text} => ${statedTotals(text)}`).toBe(`${text} => 3`);
      expect(`${text} => ${wrongTotal(text, 3)}`).toBe(`${text} => null`);
      expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => 3`);
      expect(builtinCorrection(text, 3)).toContain("3 items were saved");
    }
  });

  it("a total word with the saving said of it in its sentence, before or after, en and zh", () => {
    const framed: [string, number][] = [
      // the two siblings the ruling named (7244020429), then the same fault in other words: other verbs, other order, digits and number words
      ["Today you saved three items in total.", 3],
      ["今天存入的内容合计3条。", 3],
      ["Your saves today came to a total of 3 items.", 3],
      ["The items you collected today came to a total of sixteen items.", 16],
      ["Three items in total were saved on 2026-11-28.", 3],
      ["16 things altogether were saved today.", 16],
      ["3 things altogether were captured today.", 3],
      ["A total of three items saved on 2026-11-28.", 3],
      ["Today you captured a total of 3 links.", 3],
      ["Today you saved articles and videos, a total of 3 items.", 3],
      ["今天存的内容一共有3条。", 3],
      ["你今天收藏的内容总共16条。", 16],
      ["你今天收藏的内容总共三条。", 3],
      ["当天保存的内容一共3条。", 3],
      ["今天共3条内容已存入。", 3],
      ["今天共3条内容都已经被保存。", 3],
      ["当天保存的内容合计十五条。", 15],
      ["今天记录的内容共3条，大多和茶有关。", 3],
    ];
    for (const [text, n] of framed) expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => ${n}`);
    // In a later sentence of the summary, with a whole-day word: the bare-total rule for the first sentence is as it was.
    expect(wrongScope("喝茶的一天。今天存入的内容共3条。")).toBe(3);
    expect(wrongScope("A day of tea. You saved a grand total of three items today.")).toBe(3);
  });

  it("the controls: a total with no saving in its sentence, a verb of scope, a subset, a topic or another quantity are not the day's saves", () => {
    for (const text of [
      // no saving in the sentence: a bare total, as before
      "You will want to read a grand total of three items.",
      "今天的内容共3条。",
      "这份每日摘要共3条。",
      "A total of 3 items, none urgent.",
      "The items added up to a total of three items.",
      // the digest takes in what was saved: the verb of scope decides, as it does for "covers 3 items saved"
      "This digest covers the items you saved today, a total of 3 items.",
      "这份每日摘要汇总了今天存入的内容，共3条。",
      "The summary covered everything you collected, a total of three items.",
      // a subset or a topic, with the saving said: a part, not the whole
      "Of these, you saved a total of 3 items from videos.",
      "今天存入的内容中，其中共3条讲茶。",
      "今天存入的内容共3条讲茶的。",
      // another quantity
      "You saved tea for a grand total of 5 minutes.",
      "今天存入的茶叶合计50克。",
      // an analysis count names its own act, and the sentence does not change it
      "Two items were analysed, both from the ones you collected.",
      "今天共解读了3条你收藏的内容。",
    ]) expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => null`);
  });

  // QA's second brief on this PR: the saving has to be what the number counts. A saved word in the next sentence, or one that
  // gives the date of the items the digest has (the total is the digest's own), is not the number's: 174faf3 let these through,
  // f5c92ac (the sentence-wide reading) asked about the second group, and the third group is a noun, not a saving.
  it("a saved word in a neighbouring sentence is not the total's: each sentence is read on its own", () => {
    for (const text of [
      "You saved tea links today. A total of 3 items are covered.",
      "A total of 3 items are covered here. You saved them today.",
      "This digest covers a total of 3 items. You saved them on 2026-11-28.",
      "今天存入了茶的内容。这份摘要共3条。",
      "这份摘要共3条。这些是你今天存入的。",
    ]) expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => null`);
  });

  it("a saved word that gives the date of the items the digest has, or of one of them, is a description, not the day's saves", () => {
    for (const text of [
      "A total of 3 items, all saved on 2026-11-28, are in this digest.",
      "There are 3 items in total, all saved today.",
      "This digest has a total of 3 items, including a tea guide you saved on 2026-11-27.",
      "The tea guide saved on 2026-11-27 is one of a total of 3 items here.",
      "The tea guide, saved on 2026-11-27, is part of a total of 3 items.",
      "这份摘要共3条，都是11月28日存入的。",
      "这份摘要共3条，其中有一条是11月27日存入的。",
      "这份摘要共3条，最早的一条是11月27日存入的茶文章。",
      "今天共3条内容，包括11月27日存入的一篇茶文章。",
    ]) expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => null`);
    // The same date said of the count itself, with nothing between them but the noun and the helping verb, is the fault.
    for (const text of ["Three items in total were saved on 2026-11-28.", "A total of three items saved on 2026-11-28.", "今天共3条内容已存入。"]) {
      expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => 3`);
    }
  });

  it("a word that is a noun here, not a saving, does not frame the total: 记录 as in 3 records", () => {
    for (const text of ["今天共3条记录。", "这份摘要共3条记录，都是茶。"]) expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => null`);
  });

  it("a verb of scope rescues only a total the sentence frames as saved: a number whose own words say saved stays the wrong scope", () => {
    expect(wrongScope("This digest, covering tea, shows you saved 3 items today.")).toBe(3);
    expect(wrongScope("This digest covers tea and shows you saved a total of 3 items today.")).toBe(3);
    expect(wrongScope("今天存入的内容共3条，这份摘要汇总了它们。")).toBe(3); // said after the number: not the digest's count
  });

  // QA on f5c92ac (PR comment 7244123066, supplement 7244154854) and Project's ruling 7244142418: a verb of scope earlier in the
  // sentence took in a save count of its own clause. The saving has to be part of the verb's object, with no break between them.
  it("QA's two sentences on f5c92ac: a topic clause, then the day's saves in a clause of its own, is the wrong scope", () => {
    for (const text of ["This digest covers tea, and you saved a grand total of three items today.", "本期摘要涵盖茶艺，你今天存入的内容共3条。"]) {
      expect(`${text} => ${statedTotals(text)}`).toBe(`${text} => 3`);
      expect(`${text} => ${wrongTotal(text, 3)}`).toBe(`${text} => null`);
      expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => 3`);
      expect(builtinCorrection(text, 3)).toContain("3 items were saved");
    }
  });

  it("the ruling's siblings, the supplement's two counts, other breaks, and a break after the number: all the day's saves", () => {
    for (const text of [
      // the ruling's own siblings: no comma in English, two topics in Chinese
      "This digest covers tea and you saved a grand total of three items today.",
      "本期摘要涵盖茶艺和咖啡，你今天存入的内容共3条。",
      // QA's supplement: the digest's own count first, then the day's saves; both counts are found, the second is the fault
      "This digest covers 3 items, and you saved a grand total of three items today.",
      "这份摘要汇总了3条解读，今天存入的内容共3条。",
      // other breaks between the verb's object and the saving
      "This digest covers tea; you saved a grand total of three items today.",
      "This digest covers tea - you saved a grand total of three items today.",
      "This digest covers tea but you saved a grand total of three items today.",
      "This digest covers tea while you saved a grand total of three items today.",
      "This digest covers tea (you saved a grand total of three items today).",
      "本期摘要涵盖茶艺而你今天存入的内容共3条。",
      "本期摘要涵盖茶艺，并且你今天存入的内容共3条。",
      "本期摘要涵盖茶艺；你今天存入的内容共3条。",
      "本期摘要涵盖茶艺，同时今天存入的内容共3条。",
      // the saving stands after the number: a break between the verb and the number still makes it a clause of its own
      "This digest covers tea, and three items in total were saved today.",
      "本期摘要涵盖茶艺，今天共3条内容已存入。",
      // the same, with the saving's own total word
      "This digest covers tea, and today you saved three items in total.",
      "本期摘要涵盖茶艺，今天存入的内容合计3条。",
    ]) expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => 3`);
  });

  it("the ruling's positive controls and the digest taking in what was saved without a break: still the digest's count, in both languages", () => {
    for (const text of [
      "This digest covers the items you saved today, a total of 3 items.",
      "本期摘要涵盖你今天存入的内容，共3条。",
      "This digest covers everything you saved today, a grand total of three items.",
      "This digest covers all the items you collected today, a total of 3 items.",
      "这份每日摘要汇总了你今天收藏的内容，共3条。",
      "本期摘要包含你今天存入的全部内容，总共3条。",
      // two verbs of scope: the nearest one to the saving takes it in
      "This digest summarises tea and covers the items you saved today, a total of 3 items.",
      // the verb of scope stands between the saving and the number: it governs the number, only what lies after it is read
      "This digest shows the items you saved today and covers a grand total of 3 items.",
    ]) expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => null`);
  });

  it("the nearest verb of scope decides, and a verb of scope in another sentence is no help", () => {
    // the first verb is cut off by the comma, the second one takes the saving in
    expect(wrongScope("This digest covers tea, and it covers the items you saved today, a total of 3 items.")).toBeNull();
    // the verb of scope is in the sentence before: each sentence is read on its own
    expect(wrongScope("This digest covers the items about tea. You saved a grand total of three items today.")).toBe(3);
    expect(wrongScope("本期摘要涵盖茶艺。你今天存入的内容共3条。")).toBe(3);
  });

  it("tolerated, as the ruling asks (lean towards asking): a coordinated object is read as a break and costs one extra ask, never a wrong sentence stored", () => {
    for (const text of [
      "This digest covers the tea and coffee you saved today, a total of 3 items.",
      "本期摘要涵盖你今天在手机和电脑上存入的内容，共3条。",
    ]) expect(`${text} => ${wrongScope(text)}`).toBe(`${text} => 3`);
  });

  it("the same topic-clause sentences with a number that is not the digest's are refused by the number check first, as before", () => {
    for (const text of ["This digest covers tea, and you saved a grand total of three items today.", "本期摘要涵盖茶艺，你今天存入的内容共3条。"]) {
      expect(`${text} => ${wrongTotal(text, 16)}`).toBe(`${text} => 3`);
      expect(builtinCorrection(text, 16)).toMatch(/^Your summary said 3 items, but this digest covers 16\./);
    }
  });

  it("the same wording with a number that is not the digest's is refused by the number check, as before 174faf3", () => {
    for (const text of ["You saved a grand total of three items today.", "今天存入的内容共3条。"]) {
      expect(`${text} => ${wrongTotal(text, 16)}`).toBe(`${text} => 3`);
      expect(builtinCorrection(text, 16)).toMatch(/^Your summary said 3 items, but this digest covers 16\./);
    }
  });

  it("a wrong number is still the number check's: the same words with a number that is not the digest's are refused as before", () => {
    const wrong: [string, number][] = [
      ["This digest covers 15 items, which span tea and coffee.", 15],
      ["You saved 15 items today.", 15],
      ["这份每日摘要汇总了15条关于茶的解读。", 15],
      ["Three items were saved on 2026-11-28.", 3],
    ];
    for (const [text, n] of wrong) expect(`${text} => ${wrongTotal(text, 16)}`).toBe(`${text} => ${n}`);
    expect(statedTotals("Three items were saved on 2026-11-28.")).toEqual([3]);
  });
});

describe("core#24: the correction the built-in assistant sends back", () => {
  it("is null for a summary that agrees: the digest's own count, no number, a subset or another quantity", () => {
    for (const [text, total] of [
      ["This digest covers 3 items.", 3],
      ["这份每日摘要汇总了3条解读。", 3],
      ["A short note on brewing tea.", 3],
      ["This digest covers 3 items about tea and 13 about coffee.", 16],
      ["This digest covers 16 items. Steep the tea for a total of 5 minutes.", 16],
    ] as const) expect(`${text} => ${builtinCorrection(text, total)}`).toBe(`${text} => null`);
  });

  it("a number that is not the digest's: names both numbers, and says the number may be said only as what the digest covers", () => {
    const c = builtinCorrection("You saved 15 items today.", 16)!;
    expect(c).toContain("15");
    expect(c).toContain("16");
    expect(c).toMatch(/this digest covers 16 items/);
    expect(c).toMatch(/not that 16 were saved/);
    expect(c).toMatch(/no number/);
  });

  it("the digest's number said as how many were saved: says it counts what the digest covers, not the day's saves, and asks for that or no number", () => {
    const c = builtinCorrection("Three items were saved on 2026-11-28.", 3)!;
    expect(c).toContain("3 items were saved");
    expect(c).toMatch(/3 is how many this digest covers, not how many were saved that day/);
    expect(c).toMatch(/say that this digest covers 3 items, or give no number/);
    expect(builtinCorrection("今天存入了3条。", 3)).toContain("3 items were saved");
  });

  it("a wrong number wins when a summary has both faults: its correction already carries the scope", () => {
    expect(builtinCorrection("You saved 15 items today. Three items were saved.", 16)).toMatch(/^Your summary said 15 items, but this digest covers 16\./);
  });
});
