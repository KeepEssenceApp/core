// The one list of sources a reader cannot get into (core#167). Each row is a rule on the item's address and says
// three things of a post there: whether the cover picture the reading service gives for it is kept with the item,
// whether its video can be read, and what is said when nothing of it was had (`Item.unavailable_reason`). Nothing
// else in the core names these addresses: whoever needs to know asks here (`closedSource`). A closed source that is
// met later gets a row of its own.
//
// No model has a say in any of it: the row is found from the address alone, and how much the author wrote is
// counted here, by rules.
import type { ItemRow } from "../types";
import { THIN_CHARS } from "./pagerules";

/** Why the content of an item could not be had (`Item.unavailable_reason`). The contract's four values. */
export type UnavailableReason = "video_only" | "app_only" | "login" | "not_found";
export const UNAVAILABLE_REASONS: readonly UnavailableReason[] = ["video_only", "app_only", "login", "not_found"];

export interface ClosedSource {
  /** Which addresses the row is for. `host` is lower-case. */
  match(host: string, path: string): boolean;
  /** The cover picture the reading service gives for a post there is kept with the item, where the phone's pictures are. */
  cover: boolean;
  /** Whether the video of a post there can be read. */
  video: boolean;
  /** What is said when nothing of the post was had. */
  reason: UnavailableReason;
  /** What a read of such an address is counted under (`fetch_stats`): a short fixed word, never an address. */
  platform: "wechat";
  /** The author's own words in the text the reading service gives for a post there. */
  own(text: string): string;
}

/** The lines the reading service writes under a Channels caption: the author, the time, the public counts. */
const CHANNELS_LINE = /^(作者：|发布：|(点赞|转发|评论|收藏) )/;
/**
 * How the reading service's sentence on the video begins. It ended the text of every Channels post until the
 * service stopped writing it; the items read before that still have it, and a text cut inside it keeps its start.
 */
const CHANNELS_VIDEO_NOTE = "（微信视频号：视频本身读不到";
/** `#topic` runs: a caption writes them back to back (`标题#话题一#话题二`), each up to the next `#` or blank. */
const TOPICS = /#[^#\s]+/g;

/**
 * The author's own words in the reading service's text of a Channels post: the caption, without its topics. The
 * service writes the caption first and its own lines after it, so they are taken off from the end: empty lines, the
 * author's name, the time, the counts, the sentence on the video. A line of the caption itself is never looked at
 * unless everything after it was the service's.
 */
export function channelsCaption(text: string): string {
  const lines = text.split("\n");
  let end = lines.length;
  while (end > 0) {
    const line = lines[end - 1].trim();
    if (line !== "" && !CHANNELS_LINE.test(line) && !line.startsWith(CHANNELS_VIDEO_NOTE)) break;
    end--;
  }
  return lines.slice(0, end).join("\n").replace(TOPICS, " ");
}

const whole = (text: string): string => text;

// A Channels share link is on the bare domain, `weixin.qq.com/sph/<id>`, and leads to the preview page
// `channels.weixin.qq.com/finder-preview/…`: both are the same post, read through the interface that page calls.
// The file of its video needs a temporary credential and is encrypted, so the video is never read. Only the `/sph/`
// path of the bare domain is a Channels post; the rest of that domain is not in the list (internal-qa#104).
// `channels.weixin.qq.com/web/pages/…` is the page WeChat shows inside its own app: no cover is given for it.
const SOURCES: readonly ClosedSource[] = [
  { match: (host, path) => host === "weixin.qq.com" && path.startsWith("/sph/"), cover: true, video: false, reason: "video_only", platform: "wechat", own: channelsCaption },
  { match: (host, path) => host === "channels.weixin.qq.com" && path.startsWith("/finder-preview/"), cover: true, video: false, reason: "video_only", platform: "wechat", own: channelsCaption },
  { match: (host, path) => host === "channels.weixin.qq.com" && path.startsWith("/web/pages/"), cover: false, video: false, reason: "app_only", platform: "wechat", own: whole },
];

/** The row an address belongs to, or null: the address of most items is in no row. */
export function closedSource(url: string | null | undefined): ClosedSource | null {
  if (!url) return null;
  let host: string;
  let path: string;
  try {
    const u = new URL(url);
    host = u.hostname.toLowerCase();
    path = u.pathname;
  } catch {
    return null;
  }
  return SOURCES.find((s) => s.match(host, path)) ?? null;
}

/**
 * Did the author write enough for the post to count as read by its words alone? The floor every page has (60
 * characters, blanks aside, `THIN_CHARS`), held against the author's own words: not the lines the reading service
 * adds, and not the topics.
 */
export function saysEnough(source: ClosedSource, text: string | null | undefined): boolean {
  return source.own(text ?? "").replace(/\s+/g, "").length >= THIN_CHARS;
}

/**
 * The video of the item was not read: its source's never is (the list), or the reading service said so of this
 * one (not to be had, too long). Never when words were recognized from it; a video that had no speech was read.
 */
export function videoUnread(item: Pick<ItemRow, "url" | "video_state" | "recognized_text">): boolean {
  if ((item.recognized_text ?? "").trim()) return false;
  const source = closedSource(item.url);
  return (source !== null && !source.video) || item.video_state === "unavailable" || item.video_state === "too_long";
}

/** SQL, on a row of `items`: the item has no picture. */
const NO_PICTURE = "NOT EXISTS (SELECT 1 FROM item_attachments p WHERE p.item_id = items.id AND p.user_id = items.user_id)";

/**
 * The two columns that say whether the content of an item was had, as SQL for the SET of an UPDATE of `items`, with
 * its binds. `few` is SQL that is true when the item's words are not content (no text at all; for a post that was
 * read, too few words of the author's own and nothing found about it by the lookup either, which the caller knows).
 *
 * An item of a source in the list: nothing was had when its words are too few and it has no picture either (the
 * video is never read there). Then, and only then, it is "content could not be fetched", and the row's reason says
 * why. A picture is content: the cover the reading service gave, or one the phone added, is looked at by the
 * analysis. Any other item: as it always was, by its words alone, and no reason is known.
 */
export function availability(source: ClosedSource | null, few: string): { sql: string; binds: unknown[] } {
  if (!source) return { sql: `content_unavailable = CASE WHEN ${few} THEN 1 ELSE 0 END, unavailable_reason = NULL`, binds: [] };
  const nothing = `(${few}) AND ${NO_PICTURE}`;
  return { sql: `content_unavailable = CASE WHEN ${nothing} THEN 1 ELSE 0 END, unavailable_reason = CASE WHEN ${nothing} THEN ? ELSE NULL END`, binds: [source.reason] };
}
