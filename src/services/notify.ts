// Notifications: one sentence when a built-in assistant finished an analysis or a deep read.
// Events are batched per user: wait 30 seconds after the last one, at most 10 minutes after the first.
import { now, SECOND } from "../clock";
import { LIMITS, type Env } from "../env";
import type { UserRow } from "../types";
import { parseJson } from "../util";
import { sharedText } from "./items";
import { onlySiteName } from "./pagerules";
import { PUSH_MESSAGE_MAX_BYTES, sendPush } from "./push";

export type NotifyStep = "analysis" | "deep_read";

/** Statement that adds one event to the user's pending batch. */
export function notifyEventStatement(env: Env, userId: string, itemId: string, step: NotifyStep): D1PreparedStatement {
  const t = now();
  return env.DB.prepare(
    `INSERT INTO notify_batches (user_id, first_at, last_at, events)
     VALUES (?1, ?2, ?2, json_array(json_object('item_id', ?3, 'step', ?4)))
     ON CONFLICT (user_id) DO UPDATE SET last_at = ?2, events = json_insert(events, '$[#]', json_object('item_id', ?3, 'step', ?4))`,
  ).bind(userId, t, itemId, step);
}

interface Batch {
  user_id: string;
  first_at: number;
  last_at: number;
  events: string;
}

export interface Notification {
  body: string;
  count: number;
  item_id: string | null;
  kind: "analysis" | "deep_read" | "mixed";
  /** The heading line of the notification, when the core has one to say. Absent: the device shows the app's name. */
  title?: string;
}

const fits = (note: Notification) => new TextEncoder().encode(JSON.stringify(note)).length <= PUSH_MESSAGE_MAX_BYTES;

/**
 * An item's title as a notification shows it: no blank at either end, a line break or a run of blanks is one space.
 * Empty: it has none. A title with nothing in it that shows (only blanks, control characters, and format characters
 * such as a zero-width space or a byte-order mark) has none either: the same question `wordsOf` asks of a page's title.
 * The test only asks whether there is a title, it never changes one: such a character among words or at an end stays.
 * Not looked for: the few other characters that show nothing but are not in those categories (U+3164, U+2800,
 * a variation selector on its own). A title of only those is still sent as it is.
 */
const shown = (title: string | null) => {
  const words = (title ?? "").trim().replace(/\s+/g, " ");
  return /[^\s\p{Cc}\p{Cf}]/u.test(words) ? words : "";
};

/**
 * `make(title)` with as much of the title as one push message takes: whole when it fits, otherwise
 * cut by whole characters and ending in "…". Only the title is cut, never the words around it.
 */
function withTitleThatFits(title: string, make: (title: string) => Notification): Notification {
  const whole = make(title);
  if (fits(whole)) return whole;
  const chars = [...title]; // by character, so that none is cut in half
  let keep = 0;
  for (let low = 1, high = chars.length - 1; low <= high; ) {
    const mid = (low + high) >> 1;
    if (fits(make(chars.slice(0, mid).join("") + "…"))) (keep = mid), (low = mid + 1);
    else high = mid - 1;
  }
  return make(chars.slice(0, keep).join("") + "…");
}

/** What a file name of an image ends in. An image saved from the web app is titled by its file's name. */
const IMAGE_FILE_NAME = /\.(?:png|jpe?g|hei[cf]|gif|webp|bmp|tiff?|avif)$/i;

/**
 * The title a notification puts in its body, or "" when the item has none of its own. None of its
 * own: nothing is left once the blanks are off its ends; an image whose title is a file's name
 * ("IMG_1234.PNG"); a link whose title is only the site's name (`onlySiteName`). Only what the
 * notification says: `items.title` stays as it is.
 */
function ownTitle(item: { title: string | null; kind: string; url: string | null; site: string | null }): string {
  const title = shown(item.title);
  if (item.kind === "image" && IMAGE_FILE_NAME.test(title)) return "";
  if (item.kind === "link" && onlySiteName(title, item)) return "";
  return title;
}

interface One {
  id: string;
  /** As `ownTitle` gives it; empty when the item has no title of its own. */
  title: string;
  /** `items.kind`. */
  kind: string;
  step: NotifyStep;
}

type Lines = Pick<Notification, "body" | "title">;

/**
 * The one layout user experience may still move (2026-12-07): several items that could not be read.
 * It is decided here and nowhere else: what the heading line and the body say. Counts, `item_id`
 * and `kind` are not decided here.
 */
const UNSETTLED = {
  /** Nothing readable is left and several could not be read: no heading line, one sentence with their number. */
  unreadableMany: (lang: UserRow["lang"], n: number): Lines => ({ body: sharedText("notifications.many_unreadable", lang).replace("{n}", String(n)) }),
};

/** The kinds an item without a title is named by; any other value is "an item". */
const NAMED_KINDS = ["link", "text", "image", "file"];

/**
 * The notification about one item: the heading line says how it came out (`title_analysis`,
 * `title_deep_read`, or `title_unreadable` for an analysis that could not read the content), the
 * body says which item. With a title of its own, the body is the title and nothing else. Without
 * one (`ownTitle`), the body names the item by its kind ("A page you saved").
 */
function aboutOne(lang: UserRow["lang"], one: One, outcome: NotifyStep | "unreadable" = one.step): Notification {
  const rest = { count: 1, item_id: one.id, kind: one.step };
  const title = sharedText(`notifications.title_${outcome}`, lang);
  if (!one.title) return { body: sharedText(`notifications.one_untitled_${NAMED_KINDS.includes(one.kind) ? one.kind : "other"}`, lang), ...rest, title };
  return withTitleThatFits(one.title, (body) => ({ body, ...rest, title }));
}

/**
 * What is left of a batch once everything the user already dealt with is dropped. Null: send nothing.
 *
 * An analysis that says the content could not be read (`analyses.unavailable`: nothing was fetched,
 * or the model failed on it three times) is not "ready": it is set aside before anything is counted.
 * While something readable is left, the sentence is about that alone. Only when nothing else is left
 * does the notification say that one item, or n items, could not be read: one looks like one that is
 * ready, with the heading line saying it could not be read.
 */
export async function composeNotification(env: Env, user: UserRow, events: { item_id: string; step: NotifyStep }[]): Promise<Notification | null> {
  const steps = new Map<string, Set<NotifyStep>>();
  for (const e of events) {
    if (!steps.has(e.item_id)) steps.set(e.item_id, new Set());
    steps.get(e.item_id)!.add(e.step);
  }
  const ids = [...steps.keys()].slice(0, 80);
  if (ids.length === 0) return null;
  const rows = await env.DB.prepare(
    `SELECT i.id, i.title, i.kind, i.url, i.site, i.signal, i.viewed_at, i.analysed_at,
            q.status AS q_status, a.unavailable AS a_unavailable
     FROM items i LEFT JOIN deep_read_queue q ON q.item_id = i.id AND q.user_id = i.user_id
     LEFT JOIN analyses a ON a.item_id = i.id AND a.user_id = i.user_id
     WHERE i.user_id = ? AND i.archived_at IS NULL AND i.id IN (${ids.map(() => "?").join(",")})`,
  )
    .bind(user.id, ...ids)
    .all<{ id: string; title: string; kind: string; url: string | null; site: string | null; signal: string | null; viewed_at: number | null; analysed_at: number | null; q_status: string | null; a_unavailable: number | null }>();
  const left: One[] = [];
  const unreadable: One[] = [];
  for (const row of rows.results) {
    const has = steps.get(row.id)!;
    // A deep read still counts while the item is in the queue with its report; an analysis counts
    // until the user opened it, marked it, or put it in the queue.
    const deepRead = has.has("deep_read") && row.q_status === "ready";
    const analysis = has.has("analysis") && row.analysed_at !== null && row.signal === null && row.viewed_at === null && row.q_status === null;
    if (deepRead) left.push({ id: row.id, title: ownTitle(row), kind: row.kind, step: "deep_read" });
    else if (analysis) (row.a_unavailable ? unreadable : left).push({ id: row.id, title: ownTitle(row), kind: row.kind, step: "analysis" });
  }
  if (left.length === 1) return aboutOne(user.lang, left[0]);
  if (left.length > 1) {
    const kinds = new Set(left.map((l) => l.step));
    const kind = kinds.size > 1 ? "mixed" : left[0].step;
    const key = kind === "mixed" ? "notifications.many_mixed" : kind === "analysis" ? "notifications.many_analysis" : "notifications.many_deep_read";
    return { body: sharedText(key, user.lang).replace("{n}", String(left.length)), count: left.length, item_id: null, kind };
  }
  if (unreadable.length === 0) return null;
  if (unreadable.length === 1) return aboutOne(user.lang, unreadable[0], "unreadable");
  return { ...UNSETTLED.unreadableMany(user.lang, unreadable.length), count: unreadable.length, item_id: null, kind: "analysis" };
}

/** Sends every batch whose wait is over. Returns how many notifications went out. */
export async function sendDueNotifications(env: Env): Promise<number> {
  const t = now();
  const due = await env.DB.prepare(`SELECT * FROM notify_batches WHERE (last_at <= ? OR first_at <= ?)
     AND user_id NOT IN (SELECT id FROM users WHERE suspended_at IS NOT NULL) LIMIT 10`)
    .bind(t - LIMITS.notify_wait_seconds * SECOND, t - LIMITS.notify_max_wait_seconds * SECOND)
    .all<Batch>();
  let sent = 0;
  for (const batch of due.results) {
    // Delete first: a batch is sent at most once, and a failure is not repeated to the user.
    await env.DB.prepare("DELETE FROM notify_batches WHERE user_id = ? AND last_at = ?").bind(batch.user_id, batch.last_at).run();
    const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(batch.user_id).first<UserRow>();
    if (!user || !user.notify) continue;
    const note = await composeNotification(env, user, parseJson(batch.events, []));
    if (!note) {
      console.log("notify: nothing left to say for this batch (already handled, or gone)");
      continue;
    }
    const targets = await env.DB.prepare(
      `SELECT p.device_id, p.endpoint, p.p256dh, p.auth FROM push_targets p
       JOIN devices d ON d.id = p.device_id AND d.user_id = p.user_id
       WHERE p.user_id = ? AND d.revoked_at IS NULL AND d.tier IN ('read', 'manage')`,
    )
      .bind(user.id)
      .all<{ device_id: string; endpoint: string; p256dh: string; auth: string }>();
    for (const target of targets.results) {
      let outcome = await sendPush(env, target, note);
      if (outcome === "failed") outcome = await sendPush(env, target, note); // one retry
      if (outcome === "gone") {
        await env.DB.prepare("DELETE FROM push_targets WHERE device_id = ? AND user_id = ?").bind(target.device_id, user.id).run();
      }
      if (outcome === "sent") sent++;
      console.log(`notify: ${note.kind} x${note.count} to one device: ${outcome}`);
    }
    if (targets.results.length === 0) console.log("notify: no device of this user receives notifications");
  }
  return sent;
}
