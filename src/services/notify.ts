// Notifications: one sentence when a built-in assistant finished an analysis or a deep read.
// A batch gives at most two, each sent on its own: one for the analyses, one for the deep reads.
// Nothing is kept about what was sent: a number in a sentence is counted when it is sent.
// Events are batched per user: wait 30 seconds after the last one, at most 10 minutes after the first.
import { now, SECOND } from "../clock";
import { LIMITS, type Env } from "../env";
import type { UserRow } from "../types";
import { parseJson } from "../util";
import { sharedText, titleShows, untitledName } from "./items";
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
  /** One notification is of one kind. `unreadable`: analyses that could not read the content. */
  kind: NotifyKind;
  /** The heading line of the notification, when the core has one to say. Absent: the device shows the app's name. */
  title?: string;
  /**
   * With a notification about one item, when its whole group holds two or more: the sentence about
   * the group. A device that still shows an earlier notification of this kind shows it instead.
   */
  all?: { body: string; count: number };
}

export type NotifyKind = "analysis" | "unreadable" | "deep_read";

const fits = (note: Notification) => new TextEncoder().encode(JSON.stringify(note)).length <= PUSH_MESSAGE_MAX_BYTES;

/**
 * An item's title as a notification shows it: no blank at either end, a line break or a run of blanks is one space.
 * A byte-order mark (U+FEFF) is a blank here: off at either end, one space among words. Empty: the item has no
 * title (`titleShows`, the question the pages ask too). Any other format character (a zero-width space, a joiner,
 * a direction mark) stays where it is, among words or at an end.
 */
const shown = (title: string | null) => (titleShows(title) ? (title ?? "").trim().replace(/\s+/g, " ") : "");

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
}

/**
 * The notification about one item: the heading line says how it came out (`title_analysis`,
 * `title_deep_read`, or `title_unreadable` for an analysis that could not read the content), the
 * body says which item. With a title of its own, the body is the title and nothing else. Without
 * one (`ownTitle`), the body names the item by its kind ("A page you saved").
 */
function aboutOne(lang: UserRow["lang"], one: One, kind: NotifyKind, all?: Notification["all"]): Notification {
  const rest = { count: 1, item_id: one.id, kind, ...(all ? { all } : {}) };
  const title = sharedText(`notifications.title_${kind}`, lang);
  if (!one.title) return { body: untitledName(one.kind, lang), ...rest, title };
  return withTitleThatFits(one.title, (body) => ({ body, ...rest, title }));
}

/** The sentence that says a number of items of one kind: `many_analysis`, `many_unreadable`, `many_deep_read`. */
const many = (lang: UserRow["lang"], kind: NotifyKind, n: number) => ({ body: sharedText(`notifications.many_${kind}`, lang).replace("{n}", String(n)), count: n });

/**
 * Today's list is what `GET /v1/items?state=today` gives (handlers/items.ts `listItems`): not
 * archived, no daily digest has taken it. In it, the items that have an analysis, no signal and
 * are not in the deep-read queue are sorted in two: the analysed group (the analysis read the
 * content) and the unread section (`analyses.unavailable`). `viewed_at` is not looked at.
 * This is the contract's definition (`push_payload`), written here once: the same words decide
 * whether a result of a batch still counts and what number a sentence says.
 * Needs `items i` with `analyses a` and `deep_read_queue q` joined to it (`JOINED`).
 */
const SORTED = "i.archived_at IS NULL AND i.digest_day IS NULL AND a.item_id IS NOT NULL AND i.signal IS NULL AND q.item_id IS NULL";
const UNREAD = "COALESCE(a.unavailable, 0) != 0";
const JOINED = `items i LEFT JOIN deep_read_queue q ON q.item_id = i.id AND q.user_id = i.user_id
     LEFT JOIN analyses a ON a.item_id = i.id AND a.user_id = i.user_id`;

/**
 * The notifications a batch gives, once everything the user already dealt with is dropped: none,
 * one, or two (the analyses' first, then the deep reads').
 *
 * The analyses' one. An analysis of the batch counts while its item is still in the analysed
 * group or the unread section and the user has not opened it. While one that was read counts,
 * the notification is about those alone (`analysis`); only when none does is it about those that
 * could not be read (`unreadable`). Exactly one counts: the notification about that item, and
 * with it `all`, the sentence about the whole group, when the group holds two or more. Two or
 * more count: the sentence about the whole group. The group's number is counted now, in the
 * same read as the batch's items: N for the analysed group, M for the unread section. Nothing
 * is kept about what was sent before.
 *
 * The deep reads' one is as it was: a deep read counts while the item is in the queue with its
 * report; one is announced as that item, several by their number in this batch.
 */
export async function composeNotifications(env: Env, user: UserRow, events: { item_id: string; step: NotifyStep }[]): Promise<Notification[]> {
  const steps = new Map<string, Set<NotifyStep>>();
  for (const e of events) {
    if (!steps.has(e.item_id)) steps.set(e.item_id, new Set());
    steps.get(e.item_id)!.add(e.step);
  }
  const ids = [...steps.keys()].slice(0, 80);
  if (ids.length === 0) return [];
  const count = (unread: boolean) =>
    env.DB.prepare(`SELECT COUNT(*) AS n FROM ${JOINED} WHERE i.user_id = ? AND ${SORTED} AND ${unread ? "" : "NOT "}(${UNREAD})`).bind(user.id);
  const [rows, n, m] = await env.DB.batch<any>([
    env.DB.prepare(
      `SELECT i.id, i.title, i.kind, i.url, i.site, i.viewed_at, q.status AS q_status,
              (${SORTED}) AS sorted, (${UNREAD}) AS unread
       FROM ${JOINED}
       WHERE i.user_id = ? AND i.archived_at IS NULL AND i.id IN (${ids.map(() => "?").join(",")})`,
    ).bind(user.id, ...ids),
    count(false),
    count(true),
  ]);
  const ready: One[] = [];
  const unreadable: One[] = [];
  const deepRead: One[] = [];
  for (const row of rows.results as { id: string; title: string; kind: string; url: string | null; site: string | null; viewed_at: number | null; q_status: string | null; sorted: number; unread: number }[]) {
    const has = steps.get(row.id)!;
    const one = { id: row.id, title: ownTitle(row), kind: row.kind };
    if (has.has("deep_read") && row.q_status === "ready") deepRead.push(one);
    if (has.has("analysis") && row.sorted && row.viewed_at === null) (row.unread ? unreadable : ready).push(one);
  }
  const notes: Notification[] = [];
  const group = (kind: NotifyKind, counted: One[], total: number): Notification => {
    const all = many(user.lang, kind, total);
    if (counted.length > 1) return { ...all, item_id: null, kind };
    return aboutOne(user.lang, counted[0], kind, total >= 2 ? all : undefined);
  };
  if (ready.length > 0) notes.push(group("analysis", ready, n.results[0].n));
  else if (unreadable.length > 0) notes.push(group("unreadable", unreadable, m.results[0].n));
  if (deepRead.length === 1) notes.push(aboutOne(user.lang, deepRead[0], "deep_read"));
  else if (deepRead.length > 1) notes.push({ ...many(user.lang, "deep_read", deepRead.length), item_id: null, kind: "deep_read" });
  return notes;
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
    const notes = await composeNotifications(env, user, parseJson(batch.events, []));
    if (notes.length === 0) {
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
      // Each notification is a message of its own. A device the push service says is gone gets no second one.
      for (const note of notes) {
        let outcome = await sendPush(env, target, note);
        if (outcome === "failed") outcome = await sendPush(env, target, note); // one retry
        if (outcome === "gone") {
          await env.DB.prepare("DELETE FROM push_targets WHERE device_id = ? AND user_id = ?").bind(target.device_id, user.id).run();
        }
        if (outcome === "sent") sent++;
        console.log(`notify: ${note.kind} x${note.all?.count ?? note.count} to one device: ${outcome}`);
        if (outcome === "gone") break;
      }
    }
    if (targets.results.length === 0) console.log("notify: no device of this user receives notifications");
  }
  return sent;
}
