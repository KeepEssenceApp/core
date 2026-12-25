// The language a piece of writing is to be in, judged by the script of what it is written from. One copy of the
// judgement: the built-in assistant writes an analysis in the language it gives, and the context an assistant is
// given for an analysis names by it how a point that says something from an automatic lookup begins (core#238).
import type { Lang } from "../errors";

export const LANG_NAME: Record<Lang, string> = { zh: "简体中文", en: "English" };

/** Letters by script: Latin, Han, kana, and everything else (Hangul, Cyrillic, Arabic ...). */
export function scriptsOf(text: string): { letters: number; latin: number; han: number; foreign: number } {
  // What is not the writer's own words is left out: addresses and quotations (a quoted title may be in any language).
  const own = text
    .replace(/https?:\/\/\S+|[\w.+-]+@[\w-]+\.[\w.-]+/g, " ")
    .replace(/“[^”]*”|"[^"]*"|「[^」]*」|『[^』]*』|《[^》]*》|«[^»]*»/g, " ");
  let latin = 0;
  let han = 0;
  let foreign = 0;
  for (const ch of own) {
    if (!/\p{L}/u.test(ch)) continue;
    if (/\p{Script=Latin}/u.test(ch)) latin++;
    else if (/\p{Script=Han}/u.test(ch)) han++;
    else foreign++; // kana, Hangul, Cyrillic ...: neither English nor Chinese
  }
  return { letters: latin + han + foreign, latin, han, foreign };
}

/** Fewer letters than this is a name, an acronym or a short quotation (PDF 3 页, 张伟, "ok"): it is not judged. */
export const MIN_JUDGED_LETTERS = 5;

/**
 * What a piece of writing is to be in, and what its language check looks for (QA #18, Cheney's option 2).
 * `name` is what the model is told. `check` is what the answer is judged against: "zh" for Chinese; "en" means
 * "not in another script" (Latin script), because the script cannot tell English from French. `from` says why:
 * the account (the switch is on, or the item's own language cannot be told) or the item itself.
 */
export interface Target {
  name: string;
  check: Lang;
  from: "account" | "item";
}

export const accountTarget = (lang: Lang): Target => ({ name: LANG_NAME[lang], check: lang, from: "account" });

/**
 * The language of an item's own text, by script: Chinese, Latin, or null when it cannot be told (fewer than five
 * letters, or kana, Hangul, Cyrillic ... which are neither). Same thresholds as `writtenIn`, so a text that is
 * "zh" is one that `writtenIn("zh", …)` accepts and a text that is "latin" is one that `writtenIn("en", …)` does.
 */
export function scriptOf(text: string): "zh" | "latin" | null {
  const { letters, han, foreign } = scriptsOf(text);
  if (letters < MIN_JUDGED_LETTERS) return null;
  if (han / letters >= 0.3 && foreign / letters < 0.2) return "zh";
  if ((han + foreign) / letters < 0.3) return "latin";
  return null;
}

export const itemTarget = (script: "zh" | "latin"): Target =>
  script === "zh" ? { name: LANG_NAME.zh, check: "zh", from: "item" } : { name: "the language the item's own text is written in", check: "en", from: "item" };

/** The language of one analysis: the account's when the switch is on or the item's cannot be told, else the item's own. */
export function analysisTarget(account: Lang, alwaysMine: boolean, ownText: string): Target {
  if (alwaysMine) return accountTarget(account);
  const script = scriptOf(ownText);
  return script ? itemTarget(script) : accountTarget(account);
}

/**
 * The item's own words, as an analysis is written from them: its title, its text and what was recognized from its
 * video. Not the owner's rules, not a related item, and not what an automatic lookup found. `title` is the title an
 * assistant is given with the item where no request names a language: where the item has none of its own, the one
 * the core gives it in the language of the account.
 */
export const ownWords = (item: { title?: string | null; body?: string | null; recognized_text?: string | null }): string =>
  [item.title, item.body, item.recognized_text].filter(Boolean).join("\n");
