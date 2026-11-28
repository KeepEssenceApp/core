// A daily digest's summary is prose written by a model (or another assistant); its header count and
// its lists are the snapshot's. This is the one place that says whether the prose contradicts the
// snapshot on the one fact that can be checked without understanding it: how many items it covers
// (core#3, internal-qa #27: a digest of 16 items whose summary said 15).
//
// Pure functions. It is a guard, not a proof: it finds a number stated as the total of items saved or
// covered, in digits, in English number words and in Chinese numerals up to 99. A number that is not
// stated as the total of the whole set is not a claim, and prose that states no number is always fine:
//   - a quantity of something else ("a total of 5 minutes", "茶叶合计50克", "共3个小时"): the thing counted
//     has to be the items (an item word or an item classifier), never a time, a weight or a price;
//   - a subset ("其中共3条", "of these, 3 items were saved from videos", "3 items about tea"): a subset
//     marker earlier in the sentence, or a topic or a source right after the number, makes it not a total;
//   - a bare total word ("共 3 条", "a total of 15") counts only where it is about the whole day: in the
//     summary's first sentence, or with a whole-day word beside it ("今天", "这份摘要", "across the day");
//   - but the digest itself as the subject is a whole-set claim, whatever is said about the set after the number:
//     "This digest covers 15 items, which span tea and coffee", "这份每日摘要汇总了15条关于茶的解读" count 15.
//     That needs both: the digest (or the summary) before the number, and a verb of scope (covers, 汇总了, 涵盖了 ...).
//     A topic after "saved 3 items" or "共 3 条" is still a part, and so is a number the digest gives next to
//     another count or "the rest" ("covers 3 items about tea and 13 about coffee", "其余 13 条").
// A summary that does not agree is never stored: the built-in assistant asks once more,
// then writes the sentence itself from the snapshot (see fallbackSummary); another assistant is
// refused with the reason, as the contract says for a result that breaks a field rule.
//
// What the number counts is a second question (core#24, internal-qa #27): the snapshot says how many items THIS digest covers,
// it cannot say how many were saved that day (an item saved after the digest was written is not in it). So for the built-in
// assistant only, a whole-set count framed as saved ("You saved 3 items today", "Three items were saved on 2026-11-28",
// "今天存入了3条") is the wrong scope even when the number equals the snapshot's: see wrongScope and builtinCorrection. The
// same counts said as what the digest covers ("This digest covers 3 items", "这份每日摘要汇总了3条解读") are fine, and so is no
// number. This is a guard on the forms statedTotals already finds; it adds none, and wrongTotal (which another assistant's
// result is checked with: the contract only refuses a different number) is not touched by it.

const EN_ONES: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const EN_TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const ZH_DIGITS: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** "fifteen", "twenty-three" or "twenty three" as a number up to 99; null when it is not one. */
function englishNumber(word: string): number | null {
  const w = word.toLowerCase().replace(/-/g, " ").trim();
  if (w in EN_ONES) return EN_ONES[w];
  const [tens, ones, ...rest] = w.split(/\s+/);
  if (rest.length === 0 && tens in EN_TENS) {
    if (ones === undefined) return EN_TENS[tens];
    if (ones in EN_ONES && EN_ONES[ones] >= 1 && EN_ONES[ones] <= 9) return EN_TENS[tens] + EN_ONES[ones];
  }
  return null;
}

/** "十五", "二十", "二十三", "三", "两" as a number up to 99; null when it is not one. */
function chineseNumber(s: string): number | null {
  if (s === "十") return 10;
  const m = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(s);
  if (m) return (m[1] ? ZH_DIGITS[m[1]] : 1) * 10 + (m[2] ? ZH_DIGITS[m[2]] : 0);
  return s.length === 1 && s in ZH_DIGITS ? ZH_DIGITS[s] : null;
}

function toNumber(token: string): number | null {
  if (/^\d{1,4}$/.test(token)) return Number(token);
  return englishNumber(token) ?? chineseNumber(token);
}

const EN_WORDS = [...Object.keys(EN_ONES), ...Object.keys(EN_TENS)].sort((a, b) => b.length - a.length).join("|");
const EN_TENS_ALT = Object.keys(EN_TENS).join("|");
const EN_NUM = `\\d{1,4}|(?:${EN_TENS_ALT})(?:[ -](?:one|two|three|four|five|six|seven|eight|nine))?|${EN_WORDS}`;
const ZH_NUM = "\\d{1,4}|[零〇一二两三四五六七八九十]{1,3}";

const EN_THING = "(?:items?|things?|links?|pieces?|articles?|posts?|pages?|analys[ie]s|entries)";
const ZH_UNIT = "(?:条|个|篇|份|项|则|件)";
const EN_SAVE_VERB = "(?:saved|collected|captured|added|covers?|covered|covering|analy[sz]ed|summari[sz]ed)";
const ZH_SAVE_VERB = "(?:存入了?|存了|收藏了?|收集了?|保存了?|记录了?|解读了?|分析了?|汇总了?|涵盖了?|包含了?)";

/**
 * How sure a pattern is that the number is the whole set's: "whole" says what it counted (it names a saving or covering
 * verb, or says "in total" after the item word); "bare" is a total word that could as well head a count of something
 * else or of a part of the day (see wholeDay).
 */
type Tier = "whole" | "bare";
/** What follows a number that is a part and not the whole: a topic ("3 items about tea", "共 3 条讲茶"). */
const TOPIC_AFTER_EN = /^\s*(?:,\s*)?(?:about|regarding|concerning|related\s+to|tagged|that|which|with)\b/i;
const TOPIC_AFTER_ZH = /^\s*(?:内容|条目|解读|链接|文章)?\s*(?:讲|谈|说|写|关于|有关|来自|涉及|提到|属于|出自|与|和|跟)/;
/** What follows "3 items were saved" that makes it a part: where they came from. */
const SOURCE_AFTER_EN = /^\s*(?:from|via|through|by|about)\b/i;
/** Said earlier in the same sentence: what comes next is a part of what was just counted. */
const SUBSET_BEFORE = /\b(?:of\s+(?:these|them|those|which)|among\s+(?:them|these|those|which|the)|including|such\s+as|out\s+of)\b|其中|当中|其余|另外|有的|有些|剩下/i;
/** The digest, or its summary, as what a sentence is about. */
const DIGEST_FRAME = /\bdigest\b|\bsummary\b|这份|本份|这一份|该份|摘要/i;
/** What the number is counted by, when the verb says what the digest takes in: not "saved" (which can be said of a part), but "covers". */
const SCOPE_VERB_EN = /^(?:covers?|covered|covering|summari[sz]ed)\b/i;
const SCOPE_VERB_ZH = /^(?:涵盖了?|包含了?|汇总了?)/;

/**
 * After a digest's own count and its topic: another count, or "the rest". Then what was just counted is one part of what the digest
 * covers ("This digest covers 3 items about tea and 13 about coffee", "这份摘要汇总了3条讲茶的，其余13条讲咖啡"), not the whole.
 */
const PARTITION_AFTER = new RegExp(
  `\\b(?:rest|others?|remaining|remainder)\\b|\\b(?:${EN_NUM})\\s+(?:more\\s+|other\\s+|further\\s+|new\\s+)?(?:${EN_THING}|about|on|regarding|from|in|for|were|are|came)\\b|其余|其他|其它|另外|另有|还有|剩下|(?:${ZH_NUM})\\s*${ZH_UNIT}`,
  "i",
);

/** The words that say a bare total is about the whole day, not about a topic. */
const WHOLE_DAY_ZH = /今天|今日|当天|本日|这份|摘要|每日|全部|所有|整天|一天|总体|汇总/;

const NOT_A_COUNT_ZH = "(?!小时|钟头|月|星期|礼拜|分钟|秒|人|步|克|斤|公斤|毫升|升|元|块|度|岁|次|遍)";

/**
 * Said by the matched words themselves: the number is how many were SAVED, the owner's own act (saved, collected, captured,
 * added, came in; 存入, 存了, 保存, 收藏, 收集, 记录), as opposed to what a digest takes in (covers, summarised, 汇总, 涵盖, 包含)
 * or what is done to an item afterwards (analysed, 解读, 分析). Only some patterns put the verb next to the number.
 */
const SAVED_VERB_EN = /^(?:saved|collected|captured|added)\b/i;
const SAVED_END_EN = /(?:saved|collected|captured|added|came\s+in)$/i;
const SAVED_VERB_ZH = /^(?:存入|存了|收藏|收集|保存|记录)/;
const SAVED_IN_ZH = /存入|收集|保存/;
const SAVED_END_ZH = /(?:存入|收集|保存)$/;

/**
 * Said beside the number, in the same sentence (core#24, QA's review of 174faf3), for a total the pattern found by its total word
 * alone ("total of", "in total", "共"; `total: true`): "You saved a grand total of three items today", "今天存入的内容共3条",
 * "Three items in total were saved", "今天共3条内容已存入". The same family of words as above, no more; "added up" is arithmetic,
 * not a saving. A sentence without them is a bare total, as before ("A total of 3 items, none urgent."). A pattern that names an
 * act of its own ("analysed 3 items you collected", "解读了3条") is not read this way: it says what was done.
 *
 * The saving has to be what the number counts (savedFrame), not only a word that stands somewhere in the sentence: a total
 * that is the digest's own, with the items' date said after it ("A total of 3 items, all saved on 2026-11-28", "这份摘要共3条，其中
 * 有一条是11月27日存入的", "a total of 3 items, including a tea guide you saved on 2026-11-27") is a description of the items, and
 * what is said in the next sentence is not about this number at all.
 */
const SAVED_WORD_EN = /\b(?:sav(?:ed|es|ing)|collected|captured|added(?!\s+up))\b|\bcame\s+in\b/gi;
const SAVED_WORD_ZH = /存入|存了|存的|存下|收藏|收集|保存|记录/g;
/** What may stand between the number and a saved word that follows it, for the number to be what was saved: the noun counted, "in total", a helping verb. No comma. */
const SAVED_RIGHT_AFTER_EN = new RegExp(
  `^\\s*(?:(?:new\\s+)?${EN_THING}\\s*)?(?:(?:in\\s+total|in\\s+all|altogether|overall)\\s+)?(?:(?:were|was|are|is|have|has|been|being|got|all|both|each|now|already|then)\\s+)*(?:saved|collected|captured|added(?!\\s+up)|came\\s+in)\\b`,
  "i",
);
const SAVED_RIGHT_AFTER_ZH = /^\s*(?:内容|条目|链接|文章)?\s*(?:(?:都|均|全部)?\s*(?:(?:已经|已)\s*被?|被)\s*(?:存入|存了|收藏|收集|保存|记录)|(?:都|均|全部)?\s*(?:存入|存了|收藏|收集|保存))/;
/** A break between clauses: what stands after it is said of something else, unless it is only the total itself, in apposition ("you saved articles and videos, a total of 3 items"). */
const CLAUSE_BREAK = /[,，;；:：、—–()（）]/;
const TOTAL_IN_APPOSITION = /[,，]\s*(?:(?:a|an|for|that\s+is|which\s+is)\s+)?$/i;
/** One of the items, a part of them: a date or a saving said of that one is not the count's. */
const PART_OF_THEM = /\b(?:one|part|some|most|many|few|several)\s+of\b|\bamong\b|之一|其中|当中/i;

/** The last saved word of `text`: where it starts and ends; null when there is none. */
function lastSaved(text: string): { start: number; end: number } | null {
  let last: { start: number; end: number } | null = null;
  for (const re of [SAVED_WORD_EN, SAVED_WORD_ZH]) {
    for (const m of text.matchAll(re)) {
      const end = m.index! + m[0].length;
      if (last === null || end > last.end) last = { start: m.index!, end };
    }
  }
  return last;
}

/**
 * Does the saving stand on the number: `before` is the sentence up to the words that found the number, `rest` what follows them.
 * Before the number: the last saved word, with nothing between it and the number that starts another clause or names a part
 * ("You saved a grand total of three items", "今天存入的内容共3条", "you saved articles and videos, a total of 3 items"). After it:
 * the noun counted, "in total" and helping verbs only ("Three items in total were saved on 2026-11-28", "今天共3条内容已存入");
 * after a comma it is a description of the items ("3 items in total, all saved today"), not the number's own.
 * Null when it does not; else `from`, where the saving's wording starts in `before` (`before.length` when it stands after the number).
 */
function savedFrame(before: string, rest: string): { from: number } | null {
  const last = lastSaved(before);
  if (last !== null) {
    const between = before.slice(last.end).replace(TOTAL_IN_APPOSITION, "");
    if (!CLAUSE_BREAK.test(between) && !PART_OF_THEM.test(between)) return { from: last.start };
  }
  return SAVED_RIGHT_AFTER_EN.test(rest) || SAVED_RIGHT_AFTER_ZH.test(rest) ? { from: before.length } : null;
}

/** A verb of scope, said before the number: the digest taking in what was saved ("This digest covers the items you saved today, a total of 3."). */
const SCOPE_BEFORE_EN = /\b(?:covers?|covered|covering|summari[sz](?:es|ed))\b/gi;
const SCOPE_BEFORE_ZH = /涵盖|包含|汇总/g;
/**
 * What ends a verb of scope's object (core#24, QA's review of f5c92ac, Project's ruling 7244142418): a clause break, or a word that
 * starts another clause or another object ("covers tea, and you saved ...", "covers tea and you saved ...", "涵盖茶艺而你今天存入的..."). The
 * ruling leaves the exact set to the code and says to lean towards asking: "covers the tea and coffee you saved today, a total of 3"
 * is read as a break too, and costs one extra ask. The relative clause ("the items you saved", "你今天存入的内容") is not a break.
 */
const SCOPE_BREAK_EN = /\b(?:and|but|while|whereas|although|though|because|so|yet|then|also|plus)\b|\s-\s/i;
const SCOPE_BREAK_ZH = /而|且|并|但|还|又|和|与|跟|以及|同时|另外|不过|然而|所以|因为/;

/**
 * Does a verb of scope take in the saving that frames the number: `from` is where the saving's wording starts in `before` (savedFrame).
 * The saving has to be part of that verb's object, so nothing that ends the object (SCOPE_BREAK, CLAUSE_BREAK) may stand between
 * the verb and the saving: "This digest covers the items you saved today, a total of 3 items" is the digest's count, and so is
 * "本期摘要涵盖你今天存入的内容，共3条"; "This digest covers tea, and you saved a grand total of three items today" and "本期摘要涵盖茶艺，
 * 你今天存入的内容共3条" are two clauses, the second of them the day's saves. A verb of scope that stands after the saving's wording
 * and before the number ("... the items you saved today and covers a grand total of 3 items") governs the number itself, so only what
 * is between it and the number is read. The nearest verb of scope decides; with none before the number there is nothing to rescue it.
 */
function scopeTakesSaving(before: string, from: number): boolean {
  let verb: { start: number; end: number } | null = null;
  for (const re of [SCOPE_BEFORE_EN, SCOPE_BEFORE_ZH]) {
    for (const m of before.matchAll(re)) if (verb === null || m.index! > verb.start) verb = { start: m.index!, end: m.index! + m[0].length };
  }
  if (verb === null) return false;
  const gap = verb.start < from ? before.slice(verb.end, from) : before.slice(verb.end).replace(TOTAL_IN_APPOSITION, "");
  return !CLAUSE_BREAK.test(gap) && !SCOPE_BREAK_EN.test(gap) && !SCOPE_BREAK_ZH.test(gap);
}

/** Each pattern has the number in its first capture group. They find a number stated as the total, never one that is only near an item word. `saved` is tested on the matched words: does the pattern itself frame the number as how many were saved (when it does not, the sentence is read: SAVED_IN_SENTENCE). */
const PATTERNS: { re: RegExp; tier: Tier; after: RegExp; scope?: RegExp; saved?: RegExp; total?: true }[] = [
  // saved 15 items / saved a total of fifteen things / covers about 16 links
  { re: new RegExp(`\\b${EN_SAVE_VERB}\\s+(?:(?:a\\s+)?total\\s+of\\s+|about\\s+|around\\s+|roughly\\s+|only\\s+|just\\s+|exactly\\s+)?(${EN_NUM})\\s+(?:new\\s+|different\\s+|separate\\s+)?${EN_THING}\\b`, "dgi"), tier: "whole", after: TOPIC_AFTER_EN, scope: SCOPE_VERB_EN, saved: SAVED_VERB_EN },
  // 15 items were saved / 15 things have been collected
  { re: new RegExp(`\\b(${EN_NUM})\\s+(?:new\\s+)?${EN_THING}\\s+(?:were\\s+|was\\s+|have\\s+been\\s+|got\\s+)?(?:saved|collected|captured|added|analy[sz]ed|summari[sz]ed|came\\s+in)\\b`, "dgi"), tier: "whole", after: SOURCE_AFTER_EN, saved: SAVED_END_EN },
  // a total of 15 items / a total of 15 across the day: the thing counted is the items, or the whole day is said
  { re: new RegExp(`\\btotal\\s+of\\s+(${EN_NUM})(?=\\s+(?:new\\s+)?${EN_THING}\\b|\\s+(?:across|over|during|within|for)\\s+(?:the|this|that|all)\\s+(?:day|digest|summary)\\b|\\s+(?:today|altogether|overall|in\\s+all|in\\s+total)\\b)`, "dgi"), tier: "whole", after: TOPIC_AFTER_EN, total: true },
  // 16 items in total / 15 things altogether
  { re: new RegExp(`\\b(${EN_NUM})\\s+${EN_THING}\\s+(?:in\\s+total|in\\s+all|altogether|overall)\\b`, "dgi"), tier: "whole", after: TOPIC_AFTER_EN, total: true },
  // 共 15 条 / 一共有十五条 / 总共存入了 15 条 : the unit is the items' (not 小时, 克 ...), and the word is a bare one
  { re: new RegExp(`(?:共计|合计|总计|一共|总共|共)\\s*(?:有|是|为|存入了?|收集了?|保存了?|解读了?)?\\s*(${ZH_NUM})\\s*${ZH_UNIT}${NOT_A_COUNT_ZH}`, "dg"), tier: "bare", after: TOPIC_AFTER_ZH, saved: SAVED_IN_ZH, total: true },
  // 存入了 15 条 / 解读了约十五篇
  { re: new RegExp(`${ZH_SAVE_VERB}\\s*(?:共|总共|一共|大约|约|差不多)?\\s*(${ZH_NUM})\\s*${ZH_UNIT}${NOT_A_COUNT_ZH}`, "dg"), tier: "whole", after: TOPIC_AFTER_ZH, scope: SCOPE_VERB_ZH, saved: SAVED_VERB_ZH },
  // 15 条已存入 / 15 条内容被收集
  { re: new RegExp(`(${ZH_NUM})\\s*${ZH_UNIT}\\s*(?:内容|条目|解读|链接|文章)?\\s*(?:已经|已|都)?\\s*(?:被)?(?:存入|收集|保存|解读|汇总)`, "dg"), tier: "whole", after: TOPIC_AFTER_ZH, saved: SAVED_END_ZH },
];

/** The sentences of a summary, with where each stands. */
function sentences(text: string): { start: number; end: number }[] {
  return [...text.matchAll(/[^.!?;。！？；\n]+/g)].map((m) => ({ start: m.index!, end: m.index! + m[0].length }));
}

/**
 * A number stated as the total, with how it is framed: `saved` when some pattern that found it says it is how many were saved,
 * `covers` when some pattern that found it says what the digest covers (a verb of scope). A claim can be both ("This digest
 * covers 3 items saved on 2026-11-28": the digest's count, said of items that were saved); then the verb of scope decides.
 */
type Claim = { at: number; n: number; saved: boolean; covers: boolean };
/** What the patterns that found one number said of it, before they are put together as a Claim. */
type Seen = { at: number; n: number; ownSaved: boolean; sentenceSaved: boolean; ownCovers: boolean; sentenceCovers: boolean };

function claims(summary: string): Claim[] {
  const all = sentences(summary);
  // Keyed by where the number itself stands: two patterns that find the same number found one claim.
  const found = new Map<number, Seen>();
  for (const { re, tier, after, scope, saved, total } of PATTERNS) {
    for (const m of summary.matchAll(re)) {
      const n = toNumber(m[1]);
      const at = m.indices?.[1]?.[0];
      if (n === null || at === undefined) continue;
      const from = m.index!;
      const sentenceIndex = all.findIndex((x) => from >= x.start && from < x.end);
      const sentence = all[sentenceIndex] ?? { start: 0, end: summary.length };
      const before = summary.slice(sentence.start, from);
      // The digest itself as the subject of a verb of scope: the number is how many it covers, whatever is said of them after it.
      const ofTheDigest = scope !== undefined && scope.test(m[0]) && DIGEST_FRAME.test(before);
      // A part, not the whole: something said earlier makes what follows a subset, or a topic or a source follows.
      const rest = summary.slice(from + m[0].length, sentence.end);
      // ... unless the digest puts a topic after the number and then another count or "the rest" (PARTITION_AFTER): then
      // what was counted is one part of the set. A breakdown after the whole ("covers 15 items: 3 about tea and 12 ...") is not that.
      if (SUBSET_BEFORE.test(before) || (ofTheDigest ? after.test(rest) && PARTITION_AFTER.test(rest) : after.test(rest))) continue;
      // A bare total word is about the whole day only in the first sentence or beside a whole-day word.
      if (tier === "bare" && sentenceIndex > 0 && !WHOLE_DAY_ZH.test(before)) continue;
      // How it is framed: by the matched words, or by the words beside them (a total word with the saving said of it).
      // Only a total word names no act of its own; "analysed 3 items you collected" is an analysis count whatever else is said.
      const frame = total === true && !/解读/.test(m[0]) ? savedFrame(before, rest) : null;
      const prev = found.get(at);
      found.set(at, {
        at,
        n,
        ownSaved: (prev?.ownSaved ?? false) || (saved?.test(m[0]) ?? false),
        sentenceSaved: (prev?.sentenceSaved ?? false) || frame !== null,
        ownCovers: (prev?.ownCovers ?? false) || (scope?.test(m[0]) ?? false),
        // A verb of scope before the number takes in the saving only when the saving is part of its object, not a clause of its own.
        sentenceCovers: (prev?.sentenceCovers ?? false) || (frame !== null && scopeTakesSaving(before, frame.from)),
      });
    }
  }
  return [...found.values()]
    .sort((a, b) => a.at - b.at)
    .map((s) => ({
      at: s.at,
      n: s.n,
      saved: s.ownSaved || s.sentenceSaved,
      // A verb of scope before the number rescues only a number that is framed as saved by its sentence, and only when the saving
      // is part of that verb's object (scopeTakesSaving); a number whose own words say "saved" ("This digest, covering tea, shows
      // you saved 3 items") stays the wrong scope.
      covers: s.ownCovers || (s.sentenceCovers && !s.ownSaved),
    }));
}

/** The numbers the summary states as how many items were saved or covered, in the order they appear. */
export function statedTotals(summary: string): number[] {
  return claims(summary).map((c) => c.n);
}

/** The first number the summary states as the total that is not `total`; null when it states none, or only the right one. */
export function wrongTotal(summary: string, total: number): number | null {
  return statedTotals(summary).find((n) => n !== total) ?? null;
}

/**
 * The first number the summary states as how many items were SAVED (the day's saves, "today", "on 2026-11-28"); null when it
 * states none. The snapshot gives how many this digest covers and cannot give that, so such a sentence is the wrong scope even
 * when its number is the snapshot's (core#24): an item saved after the digest was written makes it false. A number said as what
 * the digest covers ("This digest covers 3 items"), a subset, another quantity and prose without a number are not found here;
 * neither is a bare total ("共 3 条", "a total of 3 items") with no saving said of it, nor an analysis count. A total word whose
 * own sentence says the saving of it ("You saved a grand total of three items today", "今天存入的内容共3条") is found, and a verb
 * of scope before it makes it the digest's count only when the saving is part of that verb's object ("This digest covers the items
 * you saved today, a total of 3 items", "本期摘要涵盖你今天存入的内容，共3条"); a clause of its own after the verb's object is still
 * the day's saves ("This digest covers tea, and you saved a grand total of three items today", "本期摘要涵盖茶艺，你今天存入的内容共3条":
 * scopeTakesSaving). A saved word in another sentence, or one that gives the date of the items the digest has ("共 3 条，都是 11 月
 * 28 日存入的") is not said of the number (savedFrame).
 */
export function wrongScope(summary: string): number | null {
  return claims(summary).find((c) => c.saved && !c.covers)?.n ?? null;
}

/**
 * What the built-in assistant tells the model when its summary will not do (a number that is not the digest's, or the digest's
 * number said as how many were saved), in the words of the one correction it is allowed; null when the summary will do.
 * The wrong number is named first: it is the plainer fault, and its correction also says what the number may be said as.
 */
export function builtinCorrection(summary: string, total: number): string | null {
  const stated = wrongTotal(summary, total);
  if (stated !== null) {
    return `Your summary said ${stated} items, but this digest covers ${total}. Write the summary again: say that this digest covers ${total} items (not that ${total} were saved), or give no number.`;
  }
  const saved = wrongScope(summary);
  if (saved !== null) {
    return `Your summary said ${saved} items were saved, but ${total} is how many this digest covers, not how many were saved that day (more can be saved after the digest is written). Write the summary again: say that this digest covers ${total} items, or give no number.`;
  }
  return null;
}

/**
 * What the built-in assistant writes itself when the model's summary will not agree with the snapshot: a
 * plain sentence from the snapshot's own number, in the language the digest was to be written in (the caller's
 * `digestTarget(...).check`: the day's majority, or the account's). Nothing is invented.
 */
export function fallbackSummary(total: number, lang: "zh" | "en"): string {
  return lang === "zh" ? `这份每日摘要汇总了 ${total} 条解读。` : `This daily digest covers ${total} ${total === 1 ? "analysis" : "analyses"}.`;
}

/** The refusal reason, in both languages: names the number the digest does cover. */
export function mismatchReason(stated: number, total: number): { zh: string; en: string } {
  return {
    zh: `总结里说的是 ${stated} 条，这份每日摘要实际汇总的是 ${total} 条。请改成 ${total} 条，或者不写数目`,
    en: `the summary says ${stated} items, but this digest covers ${total}. State ${total}, or no number`,
  };
}
