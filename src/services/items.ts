// Items: saving helpers, the views the reading clients get, counts, and the page fetch result.
import { CONTRACT } from "../generated/contract";
import { DAY, MINUTE, now, SECOND } from "../clock";
import { LIMITS, num, type Env } from "../env";
import type { Lang } from "../errors";
import { localDay } from "../time";
import type { AssistantRow, ItemRow, UserRow } from "../types";
import { firstSentence, iso, looksLikeUrl, parseJson, shorten, truncate } from "../util";
import { assetText, isTextType, type AssetRow } from "./assets";
import { cancelJob, fetchContent } from "./fetchers";
import { lookupColumn } from "./lookup";
import { titleWins, usableTitle, withoutSiteTag } from "./pagerules";
import { keepCover } from "./pictures";
import { siteOf } from "./fetchpage";
import { availability, closedSource, saysEnough, UNAVAILABLE_REASONS, type UnavailableReason } from "./sources";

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

/**
 * The `user:password@` part of an http or https address, as text: from the first character after the scheme, its
 * colon and the slashes of either kind that follow it, up to the last `@` that stands before the path, the query
 * string or the `#` begins. It is looked for where the reading of an address finds it (`new URL`: it makes the key
 * above, names the site, and says whether a page may be asked for). That reading skips blanks and control
 * characters in front of the scheme, passes over tabs and line breaks wherever they stand, and takes any run of
 * slashes after the colon, none included, for the two that are written there.
 */
const USER_INFO = /^([\u0000-\u0020]*h[\t\n\r]*t[\t\n\r]*t[\t\n\r]*p[\t\n\r]*(?:s[\t\n\r]*)?:(?:[\t\n\r]*[\\/])*)[^\\/?#]*@/i;

/** Whether a text is read as an address (`new URL`). Asked of an address as it came, before anything is taken out of it. */
export function canBeRead(address: string): boolean {
  try {
    new URL(address);
    return true;
  } catch {
    return false;
  }
}

/**
 * An address without its `user:password@` part (core#251). A name alone, a word alone and an `@` with nothing
 * before it are such a part too. Only the part is taken out of the text: everything else is the text that came,
 * character for character (the letters of the scheme and the host as they were written, a slash at the end, the
 * query string, what follows `#`, what is written with `%`). The address is not written again from its reading,
 * which would write it another way. An address with no such part comes back as it came, and so does one that is
 * not an http or https address.
 *
 * The address is read first, as it came, and the part is taken out of one that can be read, once. One that cannot
 * be read comes back as it came: in such a text no part can be told from the rest, and with a piece taken out of
 * it what is left may be read, as another address. This is the one place the part is removed.
 */
export function withoutUserInfo(address: string): string {
  return canBeRead(address) ? address.replace(USER_INFO, "$1") : address;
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
  only?: { sql: string; binds: unknown[] },
): D1PreparedStatement {
  if (only) {
    // Counted only when `only` holds as this statement runs: for a batch whose first statement may write nothing.
    return env.DB.prepare(
      `INSERT INTO daily_counts (user_id, day, source, ${column}) SELECT ?, ?, ?, 1 WHERE ${only.sql}
       ON CONFLICT (user_id, day, source) DO UPDATE SET ${column} = ${column} + 1`,
    ).bind(user.id, localDay(at, user.timezone), source, ...only.binds);
  }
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
  /** The item's pictures as a JSON list of file ids, in their order (`PICTURES`). */
  attachment_ids?: string | null;
}

/**
 * `fetch_state` while the content of an item is still to come: its page is being read (`pending`),
 * or the words of its video are (`video_wait`). Such an item is neither triaged nor analysed yet.
 */
export const WAITING_STATES = "('pending', 'video_wait')";

// No `recognized_text` here: lists, digests and notifications never carry it. The detail view and
// the export add it themselves.
export const ITEM_SELECT = `
  i.id, i.user_id, i.kind, i.url, i.title, i.site, i.opening, i.asset_id, i.source, i.content_unavailable, i.unavailable_reason,
  i.fetch_state, i.video_state, i.pinned, i.expiry_days, i.expires_at, i.hard_expires_at, i.queue_holds, i.dispatch_to,
  i.triaged_at, i.analysed_at, i.digest_day, i.signal, i.created_at, i.claim_id, i.claim_expires_at,
  a.unavailable AS a_unavailable, a.summary AS a_summary, a.key_fact AS a_key_fact, a.points AS a_points,
  a.verdict AS a_verdict, a.related_hint AS a_related_hint, a.assistant_id AS a_assistant_id, a.created_at AS a_created_at,
  q.item_id AS q_item_id,
  (SELECT json_group_array(p.asset_id) FROM (SELECT asset_id FROM item_attachments WHERE item_id = i.id AND user_id = i.user_id ORDER BY seq) p) AS attachment_ids`;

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
 * The language an item with no title of its own is given its title in, by who reads those words (core#232). Handed
 * back on the spot to whoever sent the request: the language of that request, which the caller passes. Stored for
 * the user to read later, or made where there is no request at all (the built-in assistant's rounds in the minute
 * job): the language of the account, and the caller passes none.
 * The summary the core gives an item whose content could not be had and whose analysis has none goes by the same
 * rule and is never stored, so wherever it is handed to an assistant it is in this language too (core#237).
 */
export function titleLang(user: Pick<UserRow, "lang">, request: Lang | undefined): Lang {
  return request ?? user.lang;
}

export function displayTitle(row: { title: string; content_unavailable: number; kind: string }, lang: Lang): string {
  if (row.title) return row.title;
  if (row.content_unavailable) return sharedText("content_unavailable", lang);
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
    return { unavailable: true, summary: row.a_summary || sharedText("content_unavailable", lang), ...base };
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

/**
 * Whether a row is held under a claim at this moment: it names one, and that one has not run out. The one judgement
 * for an item (`Item.working`) and for an entry of the deep-read queue (`deep_read: "reading"`). A claim that ran out
 * stays written on the row until the next sweep, so the name alone does not say it.
 */
export function claimHeld(row: { claim_id: string | null; claim_expires_at: number | null }, t = now()): boolean {
  return !!row.claim_id && (row.claim_expires_at ?? 0) > t;
}

/**
 * Why the content of the item could not be had, as a client is told it (`Item.unavailable_reason`, core#167): one of
 * the contract's words, and only for an item whose content was not had. Nothing otherwise, and then the key is not
 * written at all: an item whose content was had has no reason, whatever became of its video.
 */
export function unavailableReason(row: Pick<ItemRow, "content_unavailable" | "unavailable_reason">): UnavailableReason | undefined {
  if (row.content_unavailable !== 1) return undefined;
  return UNAVAILABLE_REASONS.find((r) => r === row.unavailable_reason);
}

export function itemView(row: ItemJoined, names: Names, lang: Lang, tz?: string) {
  const reason = unavailableReason(row);
  return {
    id: row.id,
    kind: row.kind,
    title: displayTitle(row, lang),
    site: row.site,
    url: row.url,
    created_at: iso(row.created_at),
    stage: row.analysed_at ? "analysed" : row.triaged_at ? "triaged" : "saved",
    content_unavailable: row.content_unavailable === 1,
    // Only when the content was not had and the core knows why; no key otherwise.
    ...(reason ? { unavailable_reason: reason } : {}),
    video_state: row.video_state ?? null,
    dispatch_to: row.dispatch_to ? { id: row.dispatch_to, name: names.get(row.dispatch_to) ?? "" } : null,
    days_left: daysLeft(row, now(), tz),
    pinned: row.pinned === 1,
    signal: row.signal,
    in_queue: row.q_item_id !== null,
    // An assistant holds the item now, for sorting or for analysis (core#129). Never once the analysis is in.
    working: !row.analysed_at && claimHeld(row),
    analysis: analysisView(row, names, lang),
    // The pictures saved with the item and those added after it (r7.7), not the item's own file.
    attachment_ids: parseJson<string[]>(row.attachment_ids, []),
  };
}

/** The pictures of an item, as file ids: those saved with it in the order of the request, then those added, the first added first. */
export async function picturesOf(env: Env, userId: string, itemId: string): Promise<string[]> {
  const rows = await env.DB.prepare("SELECT asset_id FROM item_attachments WHERE user_id = ? AND item_id = ? ORDER BY seq").bind(userId, itemId).all<{ asset_id: string }>();
  return rows.results.map((r) => r.asset_id);
}

/** Every file an item refers to, its own and its pictures: read before the item is removed, asked about after. */
export async function filesOfItem(env: Env, item: { id: string; user_id: string; asset_id: string | null }): Promise<string[]> {
  return [...(item.asset_id ? [item.asset_id] : []), ...(await picturesOf(env, item.user_id, item.id))];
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
 * How long after an item is saved nothing of it leaves the core, in milliseconds (core#141). What was saved may be
 * a password that was on the clipboard, and the person takes it back with "undo" in the seconds after: until this
 * time is over the item's page is not asked for (no fetcher, no reader service, no runner is given the address:
 * the save's own fetch waits, and the minute job takes an item no sooner), and no assistant is handed the item
 * (claimWork, which the built-in assistants and the connected ones both go through, passes it by). An item deleted
 * within this time was therefore never anywhere but here. After it the item goes on as it always did; deleting it
 * later removes it just the same, but its address or its words may have been sent out by then.
 *
 * Not held: what the person does with the item themselves in those seconds (asks a question about it, opens it on
 * another device), and an assistant the person connected reading their list.
 */
export function saveHold(env: Env): number {
  return Math.max(0, num(env.SAVE_HOLD_SECONDS, 10)) * SECOND;
}

/**
 * The page of a link that was just saved, asked for once the hold is over. After the wait the row is read again:
 * an item that is gone (deleted, the "undo" of the save) or no longer waiting for its page is not fetched, and its
 * address goes nowhere. A process that stops during the wait leaves the item `pending`, and the minute job takes it:
 * the server's own wait (env.WAIT) is ended by a stop and rejects, which ends this without a fetch.
 */
export async function fetchAfterHold(env: Env, item: Pick<ItemRow, "id" | "user_id" | "url" | "title" | "title_from" | "body">, savedAt: number): Promise<void> {
  const wait = savedAt + saveHold(env) - now();
  if (wait > 0) {
    await (env.WAIT ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms))))(wait);
    const still = await env.DB.prepare("SELECT 1 AS there FROM items WHERE id = ? AND user_id = ? AND fetch_state = 'pending' AND archived_at IS NULL")
      .bind(item.id, item.user_id)
      .first<{ there: number }>();
    if (!still) return;
  }
  await fetchItemContent(env, item);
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
  // What was looked up about the post (core#142) is stored in its own column, whatever became of the page: it is
  // not the body, it never makes a page that was not read count as read, and NULL when nothing was found.
  const lookup = lookupColumn(got?.lookup);
  // The row of the item's address in the list of sources a reader cannot get into (core#167), or none. For such an
  // item, whether its content was had is judged by more than whether there is text (`availability`), and the cover
  // picture the reading service gave is kept with it. The cover goes in first, so that the statement below, which
  // says whether anything was had, sees it; whatever became of the page, the picture is the item's.
  const source = closedSource(item.url);
  if (source?.cover && got?.cover) await keepCover(env, item, got.cover);
  if (page && got?.video?.state === "reading") {
    await waitForVideo(env, item, page, got.video.job, lookup);
    return;
  }
  /** No text at all: what "not fetched" always went by. Text the client already sent is content. */
  const noText = availability(source, "body IS NULL OR body = ''");
  if (page && got?.thin) {
    // Only a shell came back (navigation words, a verification wall). Its title is worth keeping;
    // its words are not content, and must not be analysed as if they were (QA #86).
    const keep = item.title_from === "client" && item.title;
    const offered = keep ? "" : pageTitle(page, item);
    await env.DB.prepare(
      `UPDATE items SET fetch_state = 'failed', title = ?, title_from = ?, site = COALESCE(NULLIF(?, ''), site),
         ${noText.sql}, video_state = ?, auto_lookup = ?
       WHERE id = ? AND user_id = ? AND fetch_state = 'pending'`,
    )
      .bind(keep ? item.title : offered || item.title, keep ? "client" : offered && offered !== item.title ? "fetch" : item.title_from, page.site, ...noText.binds, unread, lookup, item.id, item.user_id)
      .run();
    return;
  }
  if (!page) {
    // Text the client already sent is content; only a link with nothing at all is "unavailable".
    await env.DB.prepare(
      `UPDATE items SET fetch_state = 'failed', ${noText.sql}, video_state = ?, auto_lookup = ?
       WHERE id = ? AND user_id = ? AND fetch_state = 'pending'`,
    )
      .bind(...noText.binds, unread, lookup, item.id, item.user_id)
      .run();
    return;
  }
  const keepTitle = item.title_from === "client" && item.title;
  const title = keepTitle ? item.title : readTitle(page, item);
  const body = item.body ? item.body : page.text;
  // The page was read. For a source in the list that is not yet "the content was had": the reading service's text
  // of such a post always has its own lines in it (the author, the time, the counts), so what counts is how much
  // the author wrote, and with too little of that the item has content only if it has a picture (core#167). Text
  // the client sent is content, as everywhere.
  //
  // One more thing keeps such a post from being "nothing was had": something the lookup found about it (core#142).
  // A post that is only a title, with no cover and no picture of the screen, was analysed before the list existed,
  // from its few words and what was found, and it still is: what was found is real information about the post, and
  // an item that gets an analysis today must not be left without one. Only when nothing was found either is nothing
  // had. This is the one place where the lookup has a say: where the page was not read at all, or came back as a
  // shell whose words are not kept, there is nothing to analyse, with or without it (as it was).
  const read = availability(source, source && !item.body && !saysEnough(source, page.text) && !lookup ? "1 = 1" : "1 = 0");
  await env.DB.prepare(
    `UPDATE items SET fetch_state = 'done', title = ?, title_from = ?, site = COALESCE(NULLIF(?, ''), site), body = ?, opening = ?,
       ${read.sql}, video_state = ?, auto_lookup = ?
     WHERE id = ? AND user_id = ? AND fetch_state = 'pending'`,
  )
    .bind(title, keepTitle ? "client" : "fetch", page.site, body, truncate(body, OPENING_CHARS), ...read.binds, unread, lookup, item.id, item.user_id)
    .run();
}

/**
 * The runner is reading the video of the post (202). The item keeps the author's own words as its
 * body and waits: `video_wait` is not `pending`, so the minute job does not read the page again, and
 * no assistant takes the item until the words are there or `video_wait_minutes` have passed. It is
 * not "content could not be fetched" while it waits, whatever the caption is.
 */
async function waitForVideo(env: Env, item: Pick<ItemRow, "id" | "user_id" | "url" | "title" | "title_from" | "body">, page: { title: string; heading?: string; site: string; text: string }, job: string, lookup: string | null): Promise<void> {
  const keepTitle = item.title_from === "client" && item.title;
  const title = keepTitle ? item.title : readTitle(page, item);
  const body = item.body ? item.body : page.text;
  const res = await env.DB.prepare(
    `UPDATE items SET fetch_state = 'video_wait', title = ?, title_from = ?, site = COALESCE(NULLIF(?, ''), site), body = ?, opening = ?,
       content_unavailable = 0, video_state = 'reading', fetch_job = ?, fetch_deadline = ?, auto_lookup = ?
     WHERE id = ? AND user_id = ? AND fetch_state = 'pending' AND archived_at IS NULL`,
  )
    .bind(title, keepTitle ? "client" : "fetch", page.site, body || null, truncate(body, OPENING_CHARS), job, now() + LIMITS.video_wait_minutes * MINUTE, lookup, item.id, item.user_id)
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
