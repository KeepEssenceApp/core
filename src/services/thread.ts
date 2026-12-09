// The conversation a user has about one item with the built-in assistant (item_thread_turns): what the rest of the
// core needs of it. The requests themselves are handlers/thread.ts; the reading for an answer is ask.ts.
//
// The table has no foreign key, as everywhere else in this schema. The rows go with their item in the statements
// that remove or archive an item (handlers/items.ts, cron.ts), and with their account (every table with a `user_id`).
import { now } from "../clock";
import type { Env } from "../env";

/**
 * What a turn says when it got no answer: none came by its deadline, or the model gave none. The one place this
 * sentence is written; the page shows it as it is and has its own button for asking again.
 */
export const NO_REPLY = { zh: "这次没答上来。", en: "No answer came this time." };

/**
 * A turn whose answer did not come by its deadline is `failed`, and can be asked again: the model took too long,
 * the client left for too long, or the process that was answering it was stopped (an upgrade) or died. Whatever
 * happened, no turn stays `pending` past its deadline: a read of the conversation does this for that conversation
 * first, and the minute's scheduled work does it for all of them.
 */
export function failOverdueTurns(env: Env, of?: { userId: string; itemId: string }): D1PreparedStatement {
  const failure = JSON.stringify(NO_REPLY);
  return of
    ? env.DB.prepare("UPDATE item_thread_turns SET status = 'failed', failure = ?1 WHERE status = 'pending' AND deadline <= ?2 AND user_id = ?3 AND item_id = ?4").bind(failure, now(), of.userId, of.itemId)
    : env.DB.prepare("UPDATE item_thread_turns SET status = 'failed', failure = ?1 WHERE status = 'pending' AND deadline <= ?2").bind(failure, now());
}
