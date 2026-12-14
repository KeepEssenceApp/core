// What an automatic lookup found about a post that says little about itself (core#142).
//
// The reader service (the runner, in the `jina` slot) may answer with `related` beside `data`: a repository, an
// article of the author's, whatever it looked up from the post's caption, author and topics. None of it is the
// item's content. It is not the author's words and not what the video says, so it never goes into `body`,
// `opening` or `recognized_text`, and nothing that judges the page (`usable`, `longEnough`) looks at it. It is read
// here, kept in its own column (`items.auto_lookup`), and handed on apart from everything else: to the analysis as
// a block of its own, to a client as a field of its own.
//
// Whether the content of an item was had (`content_unavailable`) is decided without it as well, with one exception
// (core#167; `fetchItemContent` in `items.ts`, at `read`, where the comment says why). A post of a source in the
// list of sources a reader cannot get into (`sources.ts`), whose page was read, for which the client sent no text,
// whose author wrote too little (`saysEnough`) and which has no picture: with an entry kept here it is not "nothing
// was had"; it is that only when none was kept either. A page that was not read, or that came back as a shell, does
// not count as read because of a lookup, and an item whose address is not in the list is judged without it.
//
// The answer is read as an open structure. Every field is optional, a field of the wrong type is as good as
// absent, and an answer that cannot be understood is no answer: the item is then exactly what it would have been
// without one. `kind` is the service's own word and is kept as it came; no list of kinds is written down here, and
// the stored form is an object (`{ items }`) so that what a later lookup adds, such as what it checked and what
// came of it, gets a name of its own beside `items`.
//
// Only the entries the service itself marked as sure enough to put before a reader (`shown: true`) are kept. The
// others are not stored, not handed to the analysis and not given to a client: what the core keeps of a lookup is
// exactly what it hands on.
import { parseJson, shorten } from "../util";
import { isPublicUrl } from "./publicurl";

export interface LookupItem {
  /** The service's word for what the entry is (`repository`, `author_article` ...), as it came; "" when it gave none. */
  kind: string;
  title: string;
  /** A public http(s) address. An entry without one is not kept: what is said from it must be able to name where it is. */
  url: string;
  /** Where it was found (`github`, a host name). */
  source: string;
  /** Why the service takes it to be related. */
  reason: string;
  /** 0 to 1; null when the service gave no number that can be read as one. */
  confidence: number | null;
  summary: string;
}

export interface Lookup {
  items: LookupItem[];
}

/** How many entries of one answer are kept. */
export const LOOKUP_MAX_ITEMS = 10;
const URL_MAX = 2000;
const LIMIT = { title: 300, source: 100, reason: 500, summary: 1000 };

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** One line of text, without control characters, at most `max` characters; "" for anything that is not a text. */
function line(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  return shorten(v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim(), max);
}

function item(raw: unknown): LookupItem | null {
  if (!isObject(raw)) return null;
  const url = typeof raw.url === "string" ? raw.url.trim() : "";
  if (!url || url.length > URL_MAX || /\s/.test(url) || !isPublicUrl(url)) return null;
  const title = line(raw.title, LIMIT.title);
  const summary = line(raw.summary, LIMIT.summary);
  // An address alone says nothing about what was found.
  if (!title && !summary) return null;
  const kind = typeof raw.kind === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(raw.kind.trim()) ? raw.kind.trim() : "";
  const confidence = typeof raw.confidence === "number" && Number.isFinite(raw.confidence) && raw.confidence >= 0 && raw.confidence <= 1 ? raw.confidence : null;
  return { kind, title, url, source: line(raw.source, LIMIT.source), reason: line(raw.reason, LIMIT.reason), confidence, summary };
}

/** The entries of `raw.items` that can be read and that `keep` lets through, each address once. Never throws. */
function read(raw: unknown, keep: (entry: Record<string, unknown>) => boolean): Lookup | null {
  try {
    if (!isObject(raw) || !Array.isArray(raw.items)) return null;
    const items: LookupItem[] = [];
    for (const entry of raw.items) {
      if (items.length >= LOOKUP_MAX_ITEMS) break;
      const one = isObject(entry) && keep(entry) ? item(entry) : null;
      if (one && !items.some((i) => i.url === one.url)) items.push(one);
    }
    return items.length > 0 ? { items } : null;
  } catch {
    return null;
  }
}

/**
 * The reader service's `related` as the core keeps it: the entries marked `shown: true` (the boolean, nothing
 * else) that can be read. Null when there is nothing to keep: no answer, an answer that is not an object, no
 * `items`, no shown entry, or none that can be read (the service's `state: none` and `state: failed` come with
 * no entries). Never throws.
 */
export function parseLookup(raw: unknown): Lookup | null {
  return read(raw, (entry) => entry.shown === true);
}

/** The column `items.auto_lookup`, read with the same care as the service's answer was. */
export function storedLookup(column: string | null | undefined): Lookup | null {
  return column ? read(parseJson<unknown>(column, null), () => true) : null;
}

/** What is written into the column: the understood answer, or NULL. */
export function lookupColumn(lookup: Lookup | null | undefined): string | null {
  return lookup && lookup.items.length > 0 ? JSON.stringify({ items: lookup.items }) : null;
}

/** An entry as it is handed on, to a client or an assistant. */
export type LookupEntry = LookupItem;

/** What a client is given with the item (`Item.auto_lookup`): the entries kept, and nothing when there is none. */
export function lookupView(column: string | null | undefined): { items: LookupEntry[] } | null {
  const kept = storedLookup(column);
  return kept ? { items: kept.items } : null;
}

/**
 * A point of an analysis that says something from an entry holds the entry's address, and a point has a length
 * (`analysis_point_max_chars`). An entry whose address is longer than this leaves too little of the point for
 * anything to be said, so it is not handed to the analysis; a client is still given it.
 */
export const LOOKUP_URL_MAX_IN_POINT = 160;

/** The entries handed to the analysis: those kept whose address a point can hold. */
export function lookupForAnalysis(column: string | null | undefined): LookupEntry[] {
  return (lookupView(column)?.items ?? []).filter((i) => [...i.url].length <= LOOKUP_URL_MAX_IN_POINT);
}

// ---------------------------------------------------------------- the built-in assistant's analysis
// The built-in assistant does not write the mark and the link of such a point itself: it says, in a field of its
// own (`from_lookup`), which entry it relies on and what it takes from it, and the point is put together here.
// So the mark and the link are there by construction, and the other fields are about the item alone.

/** How many points of one analysis may come from the lookup. */
export const LOOKUP_POINTS_MAX = 2;
/**
 * What the model is asked to keep its sentence to; with the mark and the longest address it still fits a point.
 * The longer mark is the English one (42 characters): 300 - 42 - 1 - 160 leaves 97.
 */
export const LOOKUP_SAID_CHARS = 95;
/** A point with less room than this for what is said is not written. */
const SAID_MIN = 20;

const sameAddress = (a: string, b: string): boolean => a.trim().replace(/\/+$/, "") === b.trim().replace(/\/+$/, "");

/**
 * The points made from an answer's `from_lookup`: for each entry it names by its address, the mark, what the
 * answer says of it, and the address. An address that is not one of the entries handed out, an entry named twice,
 * and an entry with nothing said are left out. Never throws.
 */
export function lookupPoints(raw: unknown, entries: LookupEntry[], prefix: string, pointMax: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const used = new Set<string>();
  for (const given of raw) {
    if (out.length >= LOOKUP_POINTS_MAX) break;
    if (!isObject(given) || typeof given.url !== "string") continue;
    const from = entries.find((e) => sameAddress(e.url, given.url as string));
    if (!from || used.has(from.url)) continue;
    // The mark and the address are written here: an answer that wrote them too does not get them twice.
    let said = line(given.text, 2000).split(from.url).join(" ").replace(/\s+/g, " ").trim();
    if (prefix.trim() && said.startsWith(prefix.trim())) said = said.slice(prefix.trim().length).trim();
    const room = pointMax - [...prefix].length - 1 - [...from.url].length;
    if (!said || room < SAID_MIN) continue;
    out.push(`${prefix}${shorten(said, room)} ${from.url}`);
    used.add(from.url);
  }
  return out;
}

/**
 * A point that begins with the mark, in either language (`marks`: the `point_prefix` of each). Such a point is
 * about what was found automatically, not about the item, so the daily digest, which is written from what the
 * items say, is not given it.
 */
export function isMarkedPoint(text: unknown, marks: string[]): boolean {
  return typeof text === "string" && marks.some((m) => m.trim() !== "" && text.trim().startsWith(m.trim()));
}

/** A point that is already in the form `lookupPoints` writes: it begins with the mark and holds the address of an entry. */
export function isLookupPoint(text: string, entries: LookupEntry[], prefix: string): boolean {
  return !!prefix.trim() && text.trim().startsWith(prefix.trim()) && entries.some((e) => text.includes(e.url));
}

/**
 * The names only the lookup gave: the address of each entry (without `https://`), its title, and for a title of
 * the form `owner/name` the name alone. A name the item itself has (in its title, its text or what was recognized
 * from its video) is not one: the item may say it. Under four characters is too little to go by.
 */
export function lookupNames(entries: LookupEntry[], own: string): string[] {
  const has = own.toLowerCase();
  const names = new Set<string>();
  for (const e of entries) {
    const bare = e.url.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    const repo = /^[\w.-]+\/[\w.-]+$/.test(e.title) ? e.title.split("/")[1] : "";
    for (const candidate of [bare, e.title, repo]) {
      const name = candidate.trim().toLowerCase();
      if ([...name].length >= 4 && !has.includes(name)) names.add(name);
    }
  }
  return [...names];
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Does the text hold one of the names? A name in Latin letters counts only as a whole word (`core` is not in `score`). */
export function mentions(text: unknown, names: string[]): boolean {
  if (typeof text !== "string" || !text) return false;
  const t = text.toLowerCase();
  return names.some((n) => (/^[\x21-\x7e]+$/.test(n) ? new RegExp(`(?<![a-z0-9])${escapeRegex(n)}(?![a-z0-9])`).test(t) : t.includes(n)));
}
