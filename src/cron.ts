// Scheduled work. Every minute: page fetch fallback, the core's triage defaults, the built-in
// assistants, notifications. Every hour: expiry and cleanup. Batches are small so that one run
// stays light.
import { forwardPending } from "./handlers/feedback";
import { DAY, MINUTE, now } from "./clock";
import { analyseForUser, digestForUser, dispatchForUser, modelConfigured } from "./builtin";
import { LIMITS, num, type Env } from "./env";
import { purgeItemStatements } from "./handlers/items";
import { cleanAssets, deleteIfUnreferenced, errorCode, ObjectNotDeleted, SuccessorUnknown } from "./services/assets";
import { keepHandledLines } from "./services/digests";
import { loadFetchSettings } from "./services/fetchers";
import { fetchItemContent, filesOfItem, saveHold, WAITING_STATES } from "./services/items";
import { leaveQueueStatements } from "./services/notes";
import { availability, closedSource } from "./services/sources";
import { failOverdueTurns } from "./services/thread";
import { writeRefusals } from "./services/key-refusals";
import { expiredKeyRecordStatements, reencryptKeyCopies, removeKeyCopiesWhenOff } from "./services/keys";
import { sendDueNotifications } from "./services/notify";
import { cancelArchivedJob, pollVideo, POLLS_PER_RUN, type WaitingItem } from "./services/video";
import { applyTriageDefaults } from "./services/work";
import type { ItemRow, UserRow } from "./types";

/** Accounts the operator suspended: the cron work passes them by, so they never take a slot of a run. */
const NOT_SUSPENDED = "NOT IN (SELECT id FROM users WHERE suspended_at IS NOT NULL)";

export const CRON_KEYS = { minute: "cron.minute_ran_at", hourly: "cron.hourly_ran_at" } as const;

/** Notes when a cron job last finished; GET /admin/overview reports it. */
async function recordRun(env: Env, key: string): Promise<void> {
  const t = now();
  await env.DB.prepare("INSERT INTO core_state (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT (key) DO UPDATE SET value = ?2, updated_at = ?3")
    .bind(key, String(t), t)
    .run();
}

async function step(name: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    console.error(`cron ${name} failed`, e);
  }
}

/**
 * Links whose content never arrived (the request that saved them ended early). A minute after the save, and never
 * within the hold: for that long nothing of an item leaves the core (core#141).
 */
export async function fetchFallback(env: Env): Promise<void> {
  const rows = await env.DB.prepare(
    `UPDATE items SET fetch_attempts = fetch_attempts + 1
     WHERE id IN (SELECT id FROM items WHERE fetch_state = 'pending' AND archived_at IS NULL AND created_at <= ?
       AND user_id ${NOT_SUSPENDED} ORDER BY created_at LIMIT 3)
     RETURNING id, user_id, url, title, title_from, body, fetch_attempts`,
  )
    .bind(now() - Math.max(MINUTE, saveHold(env)))
    .all<ItemRow>();
  for (const item of rows.results) {
    if (item.fetch_attempts > 2) {
      // Given up without a read. An item of a source in the list is judged as at the end of a read (core#167): with
      // a picture the phone added it has content, and without anything it says why.
      const had = availability(closedSource(item.url), "body IS NULL OR body = ''");
      await env.DB.prepare(`UPDATE items SET fetch_state = 'failed', ${had.sql} WHERE id = ? AND user_id = ? AND fetch_state = 'pending'`)
        .bind(...had.binds, item.id, item.user_id)
        .run();
    } else {
      await fetchItemContent(env, item);
    }
  }
}

/**
 * Items whose video is being read (#103): ask the runner about the oldest few. Bounded: at most
 * POLLS_PER_RUN items a run, asked together, each by one short request. An item archived or deleted
 * meanwhile is not asked about, and its job is cancelled (below).
 */
export async function pollVideos(env: Env): Promise<void> {
  const rows = await env.DB.prepare(
    `SELECT id, user_id, url, body, fetch_job, fetch_deadline FROM items
     WHERE fetch_state = 'video_wait' AND archived_at IS NULL AND user_id ${NOT_SUSPENDED} ORDER BY created_at LIMIT ?`,
  )
    .bind(POLLS_PER_RUN)
    .all<WaitingItem>();
  if (rows.results.length === 0) return;
  const s = await loadFetchSettings(env);
  await Promise.all(rows.results.map((item) => step("video", () => pollVideo(env, s, item))));
}

/** Items archived (expired, or deleted with the copy kept) while their video was being read: the runner is told to stop. */
export async function cancelVideos(env: Env): Promise<void> {
  const rows = await env.DB.prepare("SELECT id, user_id, fetch_job FROM items WHERE fetch_job IS NOT NULL AND archived_at IS NOT NULL LIMIT ?")
    .bind(POLLS_PER_RUN)
    .all<Pick<ItemRow, "id" | "user_id" | "fetch_job">>();
  if (rows.results.length === 0) return;
  const s = await loadFetchSettings(env);
  await Promise.all(rows.results.map((item) => step("video-cancel", () => cancelArchivedJob(env, s, item))));
}

/**
 * Items nobody triaged within 10 minutes get the defaults from the core. An item waiting for its
 * video is not triaged, and its 10 minutes count from the moment it stopped waiting, so the sorting
 * step still has its turn.
 */
export async function triageDefaults(env: Env): Promise<void> {
  const after = LIMITS.triage_default_after_minutes * MINUTE;
  const users = await env.DB.prepare(
    `SELECT u.* FROM users u WHERE u.suspended_at IS NULL AND u.id IN (
       SELECT DISTINCT user_id FROM items WHERE triaged_at IS NULL AND archived_at IS NULL AND fetch_state <> 'video_wait'
       AND COALESCE(video_done_at, created_at) <= ?
       AND user_id ${NOT_SUSPENDED} LIMIT 10)`,
  )
    .bind(now() - after)
    .all<UserRow>();
  for (const user of users.results) await applyTriageDefaults(env, user, after);
}

async function runBuiltIns(env: Env, origin: string): Promise<void> {
  if (!modelConfigured(env)) return; // no model key: the built-in assistants simply do nothing
  const t = now();
  const triage = await env.DB.prepare(
    `SELECT DISTINCT user_id FROM items WHERE triaged_at IS NULL AND archived_at IS NULL AND fetch_state NOT IN ${WAITING_STATES}
     AND (claim_id IS NULL OR claim_expires_at <= ?) AND user_id ${NOT_SUSPENDED} ORDER BY created_at LIMIT ?`,
  )
    .bind(t, num(env.TRIAGE_USERS_PER_RUN, 3))
    .all<{ user_id: string }>();
  for (const row of triage.results) await step("dispatch", () => dispatchForUser(env, row.user_id));

  const analysis = await env.DB.prepare(
    `SELECT DISTINCT i.user_id FROM items i JOIN assistants a ON a.id = i.dispatch_to AND a.user_id = i.user_id
     WHERE a.built_in = 'worker' AND i.triaged_at IS NOT NULL AND i.analysed_at IS NULL AND i.archived_at IS NULL AND i.fetch_state NOT IN ${WAITING_STATES}
     AND (i.claim_id IS NULL OR i.claim_expires_at <= ?1) AND (i.analysis_retry_at IS NULL OR i.analysis_retry_at <= ?1)
     AND i.user_id ${NOT_SUSPENDED} ORDER BY i.created_at LIMIT ?2`,
  )
    .bind(now(), num(env.ANALYSIS_USERS_PER_RUN, 2))
    .all<{ user_id: string }>();
  for (const row of analysis.results) await step("analysis", () => analyseForUser(env, row.user_id, origin));

  const digests = await env.DB.prepare(
    `SELECT u.* FROM users u JOIN assistants a ON a.id = u.role_digest AND a.user_id = u.id AND a.built_in = 'worker'
     WHERE u.suspended_at IS NULL
       AND u.id IN (SELECT DISTINCT user_id FROM items WHERE analysed_at IS NOT NULL AND digest_day IS NULL AND archived_at IS NULL) LIMIT 50`,
  ).all<UserRow>();
  let written = 0;
  for (const user of digests.results) {
    if (written >= 2) break;
    await step("digest", async () => {
      if (await digestForUser(env, user)) written++;
    });
  }
}

export async function runMinute(env: Env): Promise<void> {
  const origin = env.PUBLIC_ORIGIN || env.APP_ORIGIN || "";
  await step("fetch", () => fetchFallback(env));
  await step("video", () => pollVideos(env));
  await step("video-cancel", () => cancelVideos(env));
  await step("triage-defaults", () => triageDefaults(env));
  await runBuiltIns(env, origin);
  await step("notify", () => sendDueNotifications(env));
  await step("feedback", () => forwardPending(env));
  // A question nobody is answering any more (its process was stopped) does not stay "waiting".
  await step("thread", () => failOverdueTurns(env).run());
  await step("record", () => recordRun(env, CRON_KEYS.minute));
}

/** The items whose term has ended at ?1. Pinned items never expire; queued items wait, but not past their hard limit. */
const expiring = (i = "") => `${i}archived_at IS NULL AND ${i}pinned = 0 AND ((${i}expires_at <= ?1 AND ${i}queue_holds = 0) OR ${i}hard_expires_at <= ?1)`;

/** Expiry: an item past its term is archived. */
export async function expireItems(env: Env): Promise<number> {
  const t = now();
  const res = await env.DB.batch([
    keepHandledLines(env, expiring("i."), t),
    env.DB.prepare(`UPDATE items SET archived_at = ?1, claim_id = NULL, claim_expires_at = NULL, queue_holds = 0 WHERE ${expiring()}`).bind(t),
    env.DB.prepare("DELETE FROM deep_read_queue WHERE item_id IN (SELECT id FROM items WHERE archived_at IS NOT NULL)"),
    env.DB.prepare("DELETE FROM deep_dive_requests WHERE item_id IN (SELECT id FROM items WHERE archived_at IS NOT NULL)"),
    // A conversation about an item is part of the item: it goes when the item's term ends. Also the turns of an
    // item that is gone altogether: a process of the version before this table (the other one of an upgrade)
    // removes an item without them.
    env.DB.prepare("DELETE FROM item_thread_turns WHERE item_id NOT IN (SELECT id FROM items WHERE archived_at IS NULL)"),
  ]);
  return res[1].meta.changes ?? 0;
}

/**
 * ARCHIVE_RETENTION_DAYS as it is set: empty keeps archived items, a whole number N above zero removes them N days
 * after they were archived. Anything else (`abc`, `30d`, `0`, `-3`, `1.5`) removes nothing either, and `warning`
 * says so: removing cannot be undone, so a value that is not understood never turns it on. The Node server prints
 * the warning when it starts (node/server.ts).
 */
export function archiveRetention(value: string | undefined): { days: number; warning?: string } {
  const set = (value ?? "").trim();
  if (set === "") return { days: 0 };
  const days = /^\d+$/.test(set) ? Number(set) : 0;
  if (Number.isSafeInteger(days) && days > 0) return { days };
  return { days: 0, warning: `ARCHIVE_RETENTION_DAYS is ${JSON.stringify(set)}, which is not a whole number of days above zero: archived items are kept, the clean-up stays off` };
}

/** How many archived copies one hourly run removes at most. */
export const ARCHIVE_CLEAN_PER_RUN = 20;

/**
 * Archived copies whose days are over are removed, the oldest first, at most ARCHIVE_CLEAN_PER_RUN a run. The
 * copies of a suspended account are passed by and take no place in a run (its data stays as it is); once the
 * account is active again, the next run takes those that are due. The account is asked about twice: where the
 * copies are picked, and again in the batch that removes each one, so an account suspended while a run is under
 * way loses nothing from then on. One copy that cannot be removed does not stop the ones after it. Each run ends
 * with one line of counts; nothing of an item or its owner is printed but the id of an item that failed.
 */
export async function cleanArchive(env: Env): Promise<void> {
  const { days } = archiveRetention(env.ARCHIVE_RETENTION_DAYS);
  if (days <= 0) return;
  const due = `archived_at IS NOT NULL AND archived_at <= ? AND user_id ${NOT_SUSPENDED}`;
  const cutoff = now() - days * DAY;
  const rows = await env.DB.prepare(`SELECT id, user_id, asset_id FROM items WHERE ${due} ORDER BY archived_at, id LIMIT ${ARCHIVE_CLEAN_PER_RUN}`)
    .bind(cutoff)
    .all<{ id: string; user_id: string; asset_id: string | null }>();
  let removed = 0;
  let failed = 0;
  for (const item of rows.results) {
    // The item's own file and its pictures (r7.7), read before the item goes: each is asked about once it has.
    let files: string[] = [];
    try {
      // The rows above were read a moment ago. Since then another run, or the user's own delete, may have removed
      // the item, and an administrator may have suspended the account. So the batch asks again as it writes
      // (purgeItemStatements): the item's reference to its file comes off only when the batch still finds the item,
      // and nothing at all is written when the account is suspended by then.
      files = await filesOfItem(env, item);
      const done = await env.DB.batch(purgeItemStatements(env, item.user_id, item.id, { unlessSuspended: true }));
      if (!done[done.length - 1]?.meta.changes) continue;
      removed++;
    } catch (e) {
      failed++;
      console.error(`cron archive: item ${item.id} not removed: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    for (const file of files) {
      try {
        await deleteIfUnreferenced(env, item.user_id, file);
      } catch (e) {
        // The item is gone and its reference with it. What is left depends on where the file step stopped, and the
        // line says which; the error's code only, since the file store's message names a path with the account in it.
        if (e instanceof ObjectNotDeleted) {
          // The asset's row and its bytes in the quota went, the object did not: no row names it any more, so
          // cleanAssets will not find it. It stays on disk until the same bytes are uploaded again; this line is
          // the only trace of it.
          console.error(`cron archive: item ${item.id} removed, delete of its stored object failed (${e.code}): the object is left, no row names it`);
        } else if (e instanceof SuccessorUnknown) {
          // The asset's row and its bytes in the quota went; whether the same bytes were uploaded again since could
          // not be read, so the object was not deleted: it may be the new row's. If there is no new row, it is left
          // like the one above, with no row to find it by.
          console.error(`cron archive: item ${item.id} removed, its file's old row is removed, whether a new row has the same file could not be read (${e.code}): the stored object is kept, its delete was skipped`);
        } else {
          // The database step failed: the asset's row is still there with no reference, and cleanAssets takes it.
          console.error(`cron archive: item ${item.id} removed, removing its file's row failed (${errorCode(e)}): left for the clean-up of unreferenced files`);
        }
      }
    }
  }
  const left = await env.DB.prepare(`SELECT COUNT(*) AS n FROM items WHERE ${due}`).bind(cutoff).first<{ n: number }>();
  console.log(`cron archive: ${removed} removed, ${failed} failed, ${left?.n ?? 0} due and still there`);
}

/** Queue entries and deep-dive requests with no activity for 7 days go away quietly. */
export async function cleanQueue(env: Env): Promise<void> {
  const cutoff = now() - LIMITS.queue_idle_days * DAY;
  const idle = await env.DB.prepare(
    "SELECT item_id, user_id FROM deep_read_queue WHERE last_activity_at <= ? AND (claim_id IS NULL OR claim_expires_at <= ?) LIMIT 30",
  )
    .bind(cutoff, now())
    .all<{ item_id: string; user_id: string }>();
  const statements = idle.results.flatMap((q) => leaveQueueStatements(env, q.user_id, q.item_id));
  statements.push(env.DB.prepare("DELETE FROM deep_dive_requests WHERE last_activity_at <= ?").bind(cutoff));
  await env.DB.batch(statements);
}

async function cleanTables(env: Env): Promise<void> {
  const t = now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM login_codes WHERE expires_at <= ?").bind(t),
    // A code someone approved and the client has not collected yet stays 30 days, with the device made for it.
    // A code of the shortcut that was denied is never removed: the phone may come back any time later, and the
    // answer `denied` is what makes it drop the page it held back for this code instead of sending it (core#113).
    // Every other code, and a device without a credential that no approved code points at, goes after a day.
    env.DB.prepare(
      `DELETE FROM device_codes WHERE expires_at <= ? AND (status != 'approved' OR expires_at <= ?)
       AND NOT (status = 'denied' AND client = 'shortcut')`,
    ).bind(t - DAY, t - 30 * DAY),
    env.DB.prepare(
      `DELETE FROM devices WHERE credential_hash IS NULL AND revoked_at IS NULL AND created_at <= ?
       AND id NOT IN (SELECT device_id FROM device_codes WHERE status = 'approved' AND device_id IS NOT NULL)`,
    ).bind(t - DAY),
    env.DB.prepare("DELETE FROM oauth_requests WHERE expires_at <= ?").bind(t - DAY),
    env.DB.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?").bind(t - DAY),
    env.DB.prepare("DELETE FROM oauth_access WHERE expires_at <= ?").bind(t),
    env.DB.prepare("DELETE FROM oauth_refresh WHERE rotated_at IS NOT NULL AND rotated_at <= ?").bind(t - 30 * DAY),
    env.DB.prepare("DELETE FROM idempotency WHERE created_at <= ?").bind(t - 7 * DAY),
    env.DB.prepare("DELETE FROM rate_limits WHERE expires_at <= ?").bind(t),
    // Claims that ran out: the conditional claim already ignores them; this only tidies up.
    env.DB.prepare("UPDATE items SET claim_id = NULL, claim_expires_at = NULL WHERE claim_id IS NOT NULL AND claim_expires_at <= ?").bind(t),
    env.DB.prepare("UPDATE digests SET claim_id = NULL, claim_expires_at = NULL WHERE claim_id IS NOT NULL AND claim_expires_at <= ?").bind(t),
    env.DB.prepare("UPDATE deep_read_queue SET claim_id = NULL, claim_expires_at = NULL WHERE claim_id IS NOT NULL AND claim_expires_at <= ?").bind(t),
    env.DB.prepare("UPDATE claims SET status = 'expired' WHERE status = 'active' AND expires_at <= ?").bind(t),
    env.DB.prepare("DELETE FROM claims WHERE expires_at <= ?").bind(t - 30 * DAY),
    env.DB.prepare("DELETE FROM daily_caps WHERE day < ?").bind(new Date(t - 3 * DAY).toISOString().slice(0, 10)),
    // The record of a key's use: the lines whose thirty days are over, then the revoked keys nothing is left of.
    ...expiredKeyRecordStatements(env, t),
  ]);
}

/**
 * The encrypted copies of keys (core#186). While the switch is off there is to be none: what was made while it was
 * on is removed. While it is on, copies still under an older master key are encrypted again under the newest.
 */
async function keepKeyCopies(env: Env): Promise<void> {
  await removeKeyCopiesWhenOff(env);
  await reencryptKeyCopies(env);
}

export async function runHourly(env: Env): Promise<void> {
  await step("expire", () => expireItems(env));
  await step("archive", () => cleanArchive(env));
  await step("queue", () => cleanQueue(env));
  await step("assets", () => cleanAssets(env));
  // What was refused to keys and is counted in this process but not written yet (core#250): before the lines whose
  // thirty days are over go, so that a key is listed, or not, by what its record holds at this hour.
  await step("key refusals", () => writeRefusals(env));
  await step("tables", () => cleanTables(env));
  await step("key copies", () => keepKeyCopies(env));
  await step("record", () => recordRun(env, CRON_KEYS.hourly));
}
