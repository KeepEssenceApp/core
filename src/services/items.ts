// Items: saving helpers, the views the reading clients get, counts, and the page fetch result.
import { CONTRACT } from "../generated/contract";
import { DAY, MINUTE, now } from "../clock";
import { LIMITS, num, type Env } from "../env";
import type { Lang } from "../errors";
import { localDay } from "../time";
import type { AssistantRow, ItemRow, UserRow } from "../types";
import { firstSentence, iso, looksLikeUrl, parseJson, shorten, truncate } from "../util";
import { assetText, isTextType, type AssetRow } from "./assets";
import { cancelJob, fetchContent } from "./fetchers";
import { titleWins, usableTitle, withoutSiteTag } from "./pagerules";
import { siteOf } from "./fetchpage";

export const OPENING_CHARS = 500;

export function sharedText(key: string, lang: Lang): string {
  const node = key.split(".").reduce((o: any, k) => o?.[k], CONTRACT.sharedRules);
  return node?.[lang] ?? "";
}

/** A stable key for "the same address": no fragment, no tracking parameters, no trailing slash. */
export function urlKey(raw: string): string {
  const url = new URL(raw);
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$|mc_eid$|mc_cid$|spm$)/i.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  let path = url.pathname.replace(/\/+$/, "");
  if (path === "") path = "/";
  const query = url.searchParams.toString();
  return `${url.protocol}//${url.host.toLowerCase()}${path}${query ? "?" + query : ""}`;
}

/** A client-given title is used unless it is empty or just an address. */
export function cleanTitle(title: string | undefined): string {
  const t = (title ?? "").replace(/\s+/g, " ").trim();
  return t && !looksLikeUrl(t) ? shorten(t, 300) : "";
}

export function countStatement(
  env: Env,
  user: UserRow,
  column: "saved" | "analysed" | "digests" | "notes",
  source = "",
  at = now(),
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO daily_counts (user_id, day, source, ${column}) VALUES (?, ?, ?, 1)
     ON CONFLICT (user_id, day, source) DO UPDATE SET ${column} = ${column} + 1`,
  ).bind(user.id, localDay(at, user.timezone), source);
}

export interface ItemJoined extends ItemRow {
  a_unavailable: number | null;
  a_summary: string | null;
  a_key_fact: string | null;
  a_points: string | null;
  a_verdict: string | null;
  a_related_hint: string | null;
  a_assistant_id: string | null;
  a_created_at: number | null;
  q_item_id: string | null;
}

/**
 * `fetch_state` while the content of an item is still to come: its page is being read (`pending`),
 * or the words of its video are (`video_wait`). Such an item is neither triaged nor analysed yet.
 */
export const WAITING_STATES = "('pending', 'video_wait')";

// No `recognized_text` here: lists, digests and notifications never carry it. The detail view and
// the export add it themselves.
export const ITEM_SELECT = `
  i.id, i.user_id, i.kind, i.url, i.title, i.site, i.opening, i.asset_id, i.source, i.content_unavailable,
  i.fetch_state, i.video_state, i.pinned, i.expiry_days, i.expires_at, i.hard_expires_at, i.queue_holds, i.dispatch_to,
  i.triaged_at, i.analysed_at, i.digest_day, i.signal, i.created_at,
  a.unavailable AS a_unavailable, a.summary AS a_summary, a.key_fact AS a_key_fact, a.points AS a_points,
  a.verdict AS a_verdict, a.related_hint AS a_related_hint, a.assistant_id AS a_assistant_id, a.created_at AS a_created_at,
  q.item_id AS q_item_id`;

export const ITEM_FROM = `
  FROM items i
  LEFT JOIN analyses a ON a.item_id = i.id AND a.user_id = i.user_id
  LEFT JOIN deep_read_queue q ON q.item_id = i.id AND q.user_id = i.user_id`;

export type Names = Map<string, string>;

export function namesOf(assistants: AssistantRow[]): Names {
  return new Map(assistants.map((a) => [a.id, a.name]));
}

export function signature(names: Names, id: string | null, submittedByUser = false) {
  return { id: id ?? "", name: (id && names.get(id)) || "", ...(submittedByUser ? { submitted_by_user: true } : {}) };
}

/**
 * The two sentences the built-in assistant used to store as the `summary` of an item it gave up
 * on. They are still in the rows of that time; nothing rewrites them.
 */
const OLD_COULD_NOT_READ = new Set(["内容读不出来", "Content could not be read"]);

/**
 * What a person reads as the `summary` of an analysis that says the item could not be read: the
 * one sentence of the contract (`content_unavailable`), unless an assistant wrote words of its
 * own, which are shown as they are. A stored summary that is one of the two old sentences counts
 * as none.
 */
export function unreadableSummary(stored: string | null | undefined, lang: Lang): string {
  const own = stored ?? "";
  return own && !OLD_COULD_NOT_READ.has(own) ? own : sharedText("content_unavailable", lang);
}

/**
 * Whether a title has a character in it that shows something: one that is not a blank, not a
 * control character and not a format character (a zero-width space, a byte-order mark). A title
 * without one is no title. Asked in one place, here, by the pages and by the notification alike.
 * Not looked for: the few other characters that show nothing but are not in those categories
 * (U+3164, U+2800, a variation selector on its own).
 */
export const titleShows = (title: string | null | undefined): boolean => /[^\s\p{Cc}\p{Cf}]/u.test(title ?? "");

/** The kinds an item without a title is named by; any other value is "an item". */
const NAMED_KINDS = ["link", "text", "image", "file"];

/** What a person reads in place of the title of an item that has none: "A page you saved". */
export function untitledName(kind: string, lang: Lang): string {
  return sharedText(`notifications.one_untitled_${NAMED_KINDS.includes(kind) ? kind : "other"}`, lang);
}

/**
 * The title a person sees for an item: its own, as it is stored, or, when it has none
 * (`titleShows`), the sentence that names it by its kind. The sentence for an item that could
 * not be read is never a title.
 */
export function displayTitle(row: { title: string; kind: string }, lang: Lang): string {
  return titleShows(row.title) ? row.title : untitledName(row.kind, lang);
}

/**
 * The title an assistant (a model) is given for an item: its own, or, when it has none, the
 * bare name of its kind. Not the sentence a person reads: "A page you saved" in a model's
 * context reads as if it were the page's title.
 */
export function titleForAssistant(row: { title: string; kind: string }, lang: Lang): string {
  if (titleShows(row.title)) return row.title;
  const label: Record<string, Record<Lang, string>> = {
    link: { zh: "网页", en: "Web page" },
    text: { zh: "文字", en: "Text" },
    image: { zh: "图片", en: "Image" },
    file: { zh: "文件", en: "File" },
  };
  return label[row.kind]?.[lang] ?? "";
}

/** The moment the item is deleted as things stand now; null when it is kept without expiry. */
export function endsAt(row: Pick<ItemRow, "pinned" | "expires_at" | "hard_expires_at" | "queue_holds">, t = now()): number | null {
  if (row.pinned) return null;
  const soft = row.queue_holds > 0 ? Math.max(row.expires_at, t) : row.expires_at;
  return Math.min(soft, row.hard_expires_at);
}

/**
 * Days until the item goes, counted on the calendar in the user's time zone: the days between
 * today's date and the date it ends on. Saved today for 7 days reads 7; tomorrow it reads 6,
 * whatever the hour (QA #83). 0 means it ends today. Without a time zone: whole days, rounded up.
 */
export function daysLeft(row: Pick<ItemRow, "pinned" | "expires_at" | "hard_expires_at" | "queue_holds">, t = now(), tz?: string): number | null {
  const end = endsAt(row, t);
  if (end === null) return null;
  if (end <= t) return 0;
  if (!tz) return Math.ceil((end - t) / DAY);
  const utc = (day: string) => Date.parse(`${day}T00:00:00Z`);
  return Math.max(0, Math.round((utc(localDay(end, tz)) - utc(localDay(t, tz))) / DAY));
}

export function analysisView(row: ItemJoined, names: Names, lang: Lang) {
  if (row.a_assistant_id === null) return null;
  const base = { assistant: signature(names, row.a_assistant_id), created_at: iso(row.a_created_at) };
  if (row.a_unavailable) {
    return { unavailable: true, summary: unreadableSummary(row.a_summary, lang), ...base };
  }
  const fact = row.a_key_fact ?? "";
  return {
    unavailable: false,
    summary: row.a_summary ?? "",
    key_fact: fact,
    points: parseJson<string[]>(row.a_points, []),
    verdict: row.a_verdict,
    related_hint: row.a_related_hint,
    ...base,
  };
}

export function itemView(row: ItemJoined, names: Names, lang: Lang, tz?: string) {
  return {
    id: row.id,
    kind: row.kind,
    title: displayTitle(row, lang),
    site: row.site,
    url: row.url,
    created_at: iso(row.created_at),
    stage: row.analysed_at ? "analysed" : row.triaged_at ? "triaged" : "saved",
    content_unavailable: row.content_unavailable === 1,
    video_state: row.video_state ?? null,
    dispatch_to: row.dispatch_to ? { id: row.dispatch_to, name: names.get(row.dispatch_to) ?? "" } : null,
    days_left: daysLeft(row, now(), tz),
    pinned: row.pinned === 1,
    signal: row.signal,
    in_queue: row.q_item_id !== null,
    analysis: analysisView(row, names, lang),
  };
}

/** One live (not archived) item of this user, or null. */
export async function liveItem(env: Env, userId: string, itemId: string): Promise<ItemRow | null> {
  return env.DB.prepare("SELECT * FROM items WHERE id = ? AND user_id = ? AND archived_at IS NULL").bind(itemId, userId).first<ItemRow>();
}

/**
 * The title an item takes from a read page (QA #100): the page's own when it names the page; the
 * item's own when the page's is only a small piece of it; "" when the page offers nothing worth
 * having (empty, an address, a wall's or a login or error page's title, only the site's name).
 * A title the client sent never comes here: it stays, whatever the page says.
 */
function pageTitle(page: { title: string; site: string }, item: { url: string | null; title: string }): string {
  const title = withoutSiteTag(cleanTitle(page.title), item.url);
  if (!title || !usableTitle(title, { url: item.url ?? "", site: page.site })) return "";
  return titleWins(item.title, title) ? title : item.title;
}

/**
 * The title of an item whose page was read and whose client sent none: the page's own title; for a page that
 * gave none, its formal title in the body (`heading`, core#33), held to the same rules as a page title; then
 * the first sentence of the text; then the title the item already has.
 */
function readTitle(page: { title: string; heading?: string; site: string; text: string }, item: { url: string | null; title: string }): string {
  const fromBody = page.heading ? pageTitle({ title: page.heading, site: page.site }, item) : "";
  return pageTitle(page, item) || fromBody || firstSentence(page.text) || item.title;
}

/**
 * Fetches the page of a link item and stores what was found. On failure the item is marked
 * "content could not be fetched". Called after the save was answered, and again by cron for
 * items whose first attempt never finished.
 */
export async function fetchItemContent(env: Env, item: Pick<ItemRow, "id" | "user_id" | "url" | "title" | "title_from" | "body">): Promise<void> {
  const got = item.url ? await fetchContent(env, item.url) : null;
  const page = got?.page ?? null;
  // A video that was not read (too long, not to be had) is part of how the item ended; one that is
  // being read is not: the item waits for it (below).
  const unread = got?.video && got.video.state !== "reading" ? got.video.state : null;
  if (page && got?.video?.state === "reading") {
    await waitForVideo(env, item, page, got.video.job);
    return;
  }
  if (page && got?.thin) {
    // Only a shell came back (navigation words, a verification wall). Its title is worth keeping;
    // its words are not content, and must not be analysed as if they were (QA #86).
    const keep = item.title_from === "client" && item.title;
    const offered = keep ? "" : pageTitle(page, item);
    await env.DB.prepare(
      `UPDATE items SET fetch_state = 'failed', title = ?, title_from = ?, site = COALESCE(NULLIF(?, ''), site),
         content_unavailable = CASE WHEN body IS NULL OR body = '' THEN 1 ELSE 0 END, video_state = ?
       WHERE id = ? AND user_id = ? AND fetch_state = 'pending'`,
    )
      .bind(keep ? item.title : offered || item.title, keep ? "client" : offered && offered !== item.title ? "fetch" : item.title_from, page.site, unread, item.id, item.user_id)
      .run();
    return;
  }
  if (!page) {
    // Text the client already sent is content; only a link with nothing at all is "unavailable".
    await env.DB.prepare(
      `UPDATE items SET fetch_state = 'failed', content_unavailable = CASE WHEN body IS NULL OR body = '' THEN 1 ELSE 0 END, video_state = ?
       WHERE id = ? AND user_id = ? AND fetch_state = 'pending'`,
    )
      .bind(unread, item.id, item.user_id)
      .run();
    return;
  }
  const keepTitle = item.title_from === "client" && item.title;
  const title = keepTitle ? item.title : readTitle(page, item);
  const body = item.body ? item.body : page.text;
  await env.DB.prepare(
    `UPDATE items SET fetch_state = 'done', title = ?, title_from = ?, site = COALESCE(NULLIF(?, ''), site), body = ?, opening = ?,
       content_unavailable = 0, video_state = ?
     WHERE id = ? AND user_id = ? AND fetch_state = 'pending'`,
  )
    .bind(title, keepTitle ? "client" : "fetch", page.site, body, truncate(body, OPENING_CHARS), unread, item.id, item.user_id)
    .run();
}

/**
 * The runner is reading the video of the post (202). The item keeps the author's own words as its
 * body and waits: `video_wait` is not `pending`, so the minute job does not read the page again, and
 * no assistant takes the item until the words are there or `video_wait_minutes` have passed. It is
 * not "content could not be fetched" while it waits, whatever the caption is.
 */
async function waitForVideo(env: Env, item: Pick<ItemRow, "id" | "user_id" | "url" | "title" | "title_from" | "body">, page: { title: string; heading?: string; site: string; text: string }, job: string): Promise<void> {
  const keepTitle = item.title_from === "client" && item.title;
  const title = keepTitle ? item.title : readTitle(page, item);
  const body = item.body ? item.body : page.text;
  const res = await env.DB.prepare(
    `UPDATE items SET fetch_state = 'video_wait', title = ?, title_from = ?, site = COALESCE(NULLIF(?, ''), site), body = ?, opening = ?,
       content_unavailable = 0, video_state = 'reading', fetch_job = ?, fetch_deadline = ?
     WHERE id = ? AND user_id = ? AND fetch_state = 'pending' AND archived_at IS NULL`,
  )
    .bind(title, keepTitle ? "client" : "fetch", page.site, body || null, truncate(body, OPENING_CHARS), job, now() + LIMITS.video_wait_minutes * MINUTE, item.id, item.user_id)
    .run();
  // The item is gone, archived, or another read of it got there first: nobody will ask about this job.
  if ((res.meta.changes ?? 0) === 0) await cancelJob(env, job);
}

/** The longest text the core stores for one item (fetched pages and text files alike). */
export function bodyMaxChars(env: Env): number {
  return num(env.BODY_MAX_CHARS, 100000);
}

/**
 * The type of the item's file. A text file's content is the item's body: it is read when the
 * item is saved; an item saved before the core did that gets it here, once (QA #20). `item` is
 * updated in place.
 */
export async function fileOfItem(env: Env, item: ItemRow): Promise<{ type: string | null }> {
  if (!item.asset_id) return { type: null };
  const asset = await env.DB.prepare("SELECT * FROM assets WHERE id = ? AND user_id = ? AND status = 'stored'").bind(item.asset_id, item.user_id).first<AssetRow>();
  if (!asset) return { type: null };
  if (!item.body && isTextType(asset.content_type)) {
    const text = await assetText(env, asset, bodyMaxChars(env));
    if (text) {
      item.body = text;
      item.opening = truncate(text, OPENING_CHARS);
      await env.DB.prepare("UPDATE items SET body = ?, opening = ? WHERE id = ? AND user_id = ? AND (body IS NULL OR body = '')")
        .bind(item.body, item.opening, item.id, item.user_id)
        .run();
    }
  }
  return { type: asset.content_type };
}

export function defaultSite(url: string | undefined | null): string | null {
  return url ? siteOf(url) : null;
}

export function maxExpiryDays(days: number): number {
  return Math.min(Math.max(1, Math.round(days)), LIMITS.item_expiry_max_days);
}
