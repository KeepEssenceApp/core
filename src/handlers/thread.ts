// The conversation a user has about one item with the built-in assistant: the contract's getItemThread,
// sendItemThreadQuestion, clearItemThread and updateItemThreadTurn (project#8).
//
// One conversation per user and item, one row per question (item_thread_turns). A question is recorded first and
// answered next, in the same request: the request waits for the answer, and the work is also handed to the runtime
// (waitUntil), so that a client that left still finds the answer in the conversation. A turn that got no answer by
// its deadline is `failed` and can be asked again. The reading for an answer is done by ask.ts.
import { askAboutItem, questionsADay, questionsLeft, readable, type AskResult, type Turn } from "../ask";
import { MINUTE, now } from "../clock";
import { LIMITS, num } from "../env";
import { ApiError, err } from "../errors";
import { builtinActor } from "../services/accounts";
import { rateLimit } from "../services/guard";
import { displayTitle, fileOfItem, liveItem } from "../services/items";
import { modelConfigured } from "../services/model";
import { createNote } from "../services/notes";
import { failOverdueTurns, NO_REPLY } from "../services/thread";
import { type Cx, type Handler, type ItemRow, ok } from "../types";
import { sha256Hex, truncate } from "../util";

type Status = "pending" | "answered" | "failed" | "stopped";

interface ThreadTurn {
  seq: number;
  id: string;
  question: string;
  status: Status;
  attempt: number;
  answer: string | null;
  failure: string | null;
  note_id: string | null;
}

/** How long past the model's own wait a turn may stay `pending` before it counts as unanswered. */
const LEASE_MARGIN = 15_000;
const OWNER = "user_id = ?1 AND item_id = ?2";
const LIVE = "EXISTS (SELECT 1 FROM items WHERE user_id = ?1 AND id = ?2 AND archived_at IS NULL)";
const LATEST = `(SELECT id FROM item_thread_turns WHERE ${OWNER} ORDER BY seq DESC LIMIT 1)`;
/**
 * The answer as it is stored (?5 is its JSON): without the notes it lists that are no longer there. The notes were
 * read before the wait for the model, and the user may have deleted one of them during it. The delete takes a note out
 * of the answers stored by then (`deleteNoteStatements`); this one is stored only now, so it looks itself. The entries
 * that stay keep their order, and the id of an entry is read from the answer by the entry's path, as the delete does.
 */
const STORED_ANSWER = `json_set(?5, '$.read.notes', json((
  SELECT json_group_array(json(kept.value)) FROM (
    SELECT e.value FROM json_each(?5, '$.read.notes') e
    WHERE EXISTS (SELECT 1 FROM notes WHERE user_id = ?1 AND id = json_extract(?5, e.fullkey || '.id'))
    ORDER BY e.key) kept)))`;

const waitMs = (cx: Cx) => num(cx.env.ASK_TIMEOUT_MS, 45_000);

/** A statement about one conversation: ?1 the user, ?2 the item, then the rest. */
function sql(cx: Cx, query: string, ...params: unknown[]) {
  return cx.env.DB.prepare(query).bind(cx.user!.id, cx.path.id, ...params);
}

async function ownedItem(cx: Cx): Promise<ItemRow> {
  const item = await liveItem(cx.env, cx.user!.id, cx.path.id);
  if (!item) throw err("not_found");
  return item;
}

async function usableAnalysis(cx: Cx): Promise<boolean> {
  return !!(await cx.env.DB.prepare("SELECT 1 FROM analyses WHERE user_id = ?1 AND item_id = ?2 AND unavailable = 0 AND TRIM(summary) <> ''").bind(cx.user!.id, cx.path.id).first());
}

/**
 * Why no question can be asked now, or null. `off` first: with the questions a day at 0 nothing else is looked at.
 * Then the item (neither a usable analysis nor anything to read), then whether there is anybody to ask (a model,
 * and the account's built-in assistant).
 */
async function unavailable(cx: Cx, item: ItemRow): Promise<"off" | "analysis" | "assistant" | null> {
  if ((await questionsADay(cx.env)) <= 0) return "off";
  if (!readable(item, cx.origin) && !(await usableAnalysis(cx))) return "analysis";
  return modelConfigured(cx.env) && (await builtinActor(cx.env, cx.user!.id, "worker")) ? null : "assistant";
}

/** A turn of this conversation left waiting past its deadline is `failed` before the conversation is read or changed. */
async function expire(cx: Cx) {
  await failOverdueTurns(cx.env, { userId: cx.user!.id, itemId: cx.path.id }).run();
}

async function view(cx: Cx, item: ItemRow) {
  const [reason, turns, file] = await Promise.all([unavailable(cx, item), sql(cx, `SELECT * FROM item_thread_turns WHERE ${OWNER} ORDER BY seq`).all<ThreadTurn>(), fileOfItem(cx.env, item)]);
  return ok({
    title: displayTitle(item, cx.lang),
    site: item.site,
    url: item.url,
    unavailable: reason,
    original_available: readable(item, cx.origin) && !!(item.body?.trim() || item.recognized_text?.trim() || file.type?.startsWith("image/") || file.type === "application/pdf"),
    // Only what the contract names: not the row's own bookkeeping.
    turns: turns.results.map((turn) => ({
      id: turn.id,
      question: turn.question,
      attempt: turn.attempt,
      status: turn.status,
      answer: turn.answer ? (JSON.parse(turn.answer) as AskResult) : null,
      failure: turn.failure ? (JSON.parse(turn.failure) as Record<string, string>)[cx.lang] : null,
      note_id: turn.note_id,
    })),
  });
}

/** What must hold before a question is recorded: the conversation is on, something to go on, somebody to ask, and room in the minute and the day. */
async function mayAsk(cx: Cx, item: ItemRow) {
  const reason = await unavailable(cx, item);
  if (reason === "off") throw err("conflict", "现在不能提问。", "Questions cannot be asked right now.");
  if (reason === "analysis") throw err("conflict", "这一条还没有可用的解读，也没有可读的内容。", "This item has no usable analysis yet, and nothing to read.");
  if (reason === "assistant") throw err("conflict", "现在没有助手可以回答，请稍后再试。", "No assistant can answer right now. Try again later.");
  await rateLimit(cx.env, `ask:${cx.device!.id}`, num(cx.env.ASK_RATE_PER_MINUTE, 10), MINUTE);
  await questionsLeft(cx.env, cx.user!);
}

/** Answers a recorded turn. Whatever happens, the turn does not stay `pending` because of an error here. */
async function generate(cx: Cx, turn: ThreadTurn) {
  const active = () =>
    sql(cx, `SELECT 1 FROM item_thread_turns WHERE ${OWNER} AND id = ?3 AND attempt = ?4 AND status = 'pending' AND deadline > ?5 AND ${LIVE}`, turn.id, turn.attempt, now())
      .first()
      .then(Boolean);
  try {
    const earlier = await sql(
      cx,
      `SELECT question, answer FROM item_thread_turns WHERE ${OWNER} AND status = 'answered' AND seq < ?3 ORDER BY seq DESC LIMIT ?4`,
      turn.seq, LIMITS.thread_history_max_turns,
    ).all<{ question: string; answer: string }>();
    const history: Turn[] = earlier.results.reverse().flatMap(({ question, answer }): Turn[] => [
      { role: "user", text: question },
      { role: "assistant", text: (JSON.parse(answer) as AskResult).answer },
    ]);
    await askAboutItem(cx.env, cx.user!, cx.path.id, turn.question, history, cx.origin, cx.lang, {
      timeoutMs: waitMs(cx),
      active,
      // Only the attempt that is still waiting takes the answer, and only while its item is there: a stopped turn,
      // one asked again, one of a conversation that was started anew or of an item that was deleted meanwhile leaves
      // a late answer out. A note the answer read that was deleted meanwhile is left out of what it lists.
      save: (answer) =>
        sql(cx, `UPDATE item_thread_turns SET status = 'answered', answer = ${STORED_ANSWER}, failure = NULL WHERE ${OWNER} AND id = ?3 AND attempt = ?4 AND status = 'pending' AND deadline > ?6 AND ${LIVE}`,
          turn.id, turn.attempt, JSON.stringify(answer), now()),
    });
  } catch (e) {
    const failure = e instanceof ApiError ? { zh: e.text("zh"), en: e.text("en") } : NO_REPLY;
    if (!(e instanceof ApiError)) console.error(`thread turn ${turn.id}: ${String(e)}`);
    await sql(cx, `UPDATE item_thread_turns SET status = 'failed', failure = ?5 WHERE ${OWNER} AND id = ?3 AND attempt = ?4 AND status = 'pending'`, turn.id, turn.attempt, JSON.stringify(failure)).run();
  }
}

/**
 * The request waits for the answer; the runtime is told as well, so that the work goes on when the client leaves.
 * The wait can be long, and the item may be gone at its end (deleted, or its term ended): what was read of it before
 * the wait is not answered with. The caller reads the item again, and an item that is not there is 404.
 */
async function answer(cx: Cx, turn: ThreadTurn | null) {
  if (!turn) return;
  const work = generate(cx, turn).catch((e) => console.error(`thread turn ${turn.id} was not finished: ${String(e)}`));
  cx.exec?.waitUntil(work);
  await work;
}

export const getItemThread: Handler = async (cx) => {
  const item = await ownedItem(cx);
  await expire(cx);
  return view(cx, item);
};

export const sendItemThreadQuestion: Handler = async (cx) => {
  const item = await ownedItem(cx);
  const { turn_id, after, question } = cx.body as { turn_id: string; after: string | null; question: string };
  const asked = question.trim();
  if (!asked) throw err("bad_request", "问题是空的。", "The question is empty.");
  await expire(cx);
  // The same question under the same id again is the same question: nothing new is recorded, nobody is asked again.
  const same = () => sql(cx, `SELECT question FROM item_thread_turns WHERE ${OWNER} AND id = ?3`, turn_id).first<{ question: string }>();
  const existing = await same();
  if (existing) {
    if (existing.question === asked) return view(cx, item);
    throw err("conflict");
  }
  await mayAsk(cx, item);

  // Recorded only when the conversation still ends where the client last saw it: a page left open elsewhere cannot fork it.
  const deadline = now() + waitMs(cx) + LEASE_MARGIN;
  const turn = await sql(
    cx,
    `INSERT OR IGNORE INTO item_thread_turns (user_id, item_id, id, question, deadline, status, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, 'pending', ?6 WHERE ${LIVE} AND ${LATEST} IS ?7 RETURNING *`,
    turn_id, asked, deadline, now(), after,
  ).first<ThreadTurn>();
  if (!turn) {
    if ((await same())?.question !== asked) {
      throw err("conflict", "这段对话刚刚有了新的内容，看过最新的再问。", "The conversation has moved on. Look at the latest before asking again.");
    }
  }
  // A question that was stopped or got no answer is not part of the conversation: it stayed only so that it could be
  // asked again, and goes now that the user asked the next one.
  if (turn) await sql(cx, `DELETE FROM item_thread_turns WHERE ${OWNER} AND status IN ('failed', 'stopped') AND seq < ?3`, turn.seq).run();
  await answer(cx, turn);
  return view(cx, await ownedItem(cx));
};

export const clearItemThread: Handler = async (cx) => {
  const item = await ownedItem(cx);
  // A turn still being answered goes too: its answer finds no turn to be stored with.
  await sql(cx, `DELETE FROM item_thread_turns WHERE ${OWNER}`).run();
  return view(cx, item);
};

export const updateItemThreadTurn: Handler = async (cx) => {
  let item = await ownedItem(cx);
  const id = cx.path.turn_id;
  const { action, attempt } = cx.body as { action: "retry" | "stop" | "keep"; attempt: number };
  await expire(cx);
  const row = await sql(cx, `SELECT * FROM item_thread_turns WHERE ${OWNER} AND id = ?3`, id).first<ThreadTurn>();
  if (!row) throw err("not_found");
  // An action for an attempt that is no longer the current one changes nothing.
  if (row.attempt !== attempt) return view(cx, item);

  if (action === "stop") {
    await sql(cx, `UPDATE item_thread_turns SET status = 'stopped' WHERE ${OWNER} AND id = ?3 AND attempt = ?4 AND status = 'pending'`, id, attempt).run();
  } else if (action === "retry" && (row.status === "failed" || row.status === "stopped")) {
    await mayAsk(cx, item);
    const turn = await sql(
      cx,
      `UPDATE item_thread_turns SET status = 'pending', attempt = attempt + 1, deadline = ?5, failure = NULL
       WHERE ${OWNER} AND id = ?3 AND attempt = ?4 AND status IN ('failed', 'stopped') AND ${LATEST} = ?3 AND ${LIVE} RETURNING *`,
      id, attempt, now() + waitMs(cx) + LEASE_MARGIN,
    ).first<ThreadTurn>();
    await answer(cx, turn);
    item = await ownedItem(cx);
  } else if (action === "keep" && row.answer && !row.note_id) {
    const { answer: text, assistant: signed } = JSON.parse(row.answer) as AskResult;
    const question = row.question.replace(/\s*\n\s*/g, " ");
    // A note is stored for the user to read later, so what the core itself words in it is in the language of the
    // account, whatever language the request that keeps it names (core#236): the word before the question, and the
    // title where the item has none of its own. The title the note remembers of its item is so too (createNote),
    // and one note is in one language. The answer to this request is the conversation, in the request's language.
    const stored = cx.user!.lang;
    const label = stored === "zh" ? "问：" : "Question: ";
    try {
      // The note records the question on its own too (`question`), the very words of the body's first line without
      // the label: a list tells the notes kept from one item apart by it, and no reader has to know how the body is written.
      // The note's id follows from the turn, so keeping the same answer twice (two taps, two devices) is one note:
      // the second finds the id taken, writes nothing, and the turn already names the note.
      await createNote(
        cx.env, cx.user!,
        { title: truncate(displayTitle(item, stored), 200), body: `> ${label}${question}\n\n${text}`, question, itemId: item.id, assistantId: signed.id, assistantName: signed.name, submittedBy: "user" },
        (note) => sql(cx, `UPDATE item_thread_turns SET note_id = ?4 WHERE ${OWNER} AND id = ?3`, id, note.id),
        `note_${await sha256Hex(JSON.stringify([cx.user!.id, item.id, id]))}`,
      );
    } catch (e) {
      const kept = await sql(cx, `SELECT note_id FROM item_thread_turns WHERE ${OWNER} AND id = ?3`, id).first<{ note_id: string | null }>();
      if (!kept?.note_id) throw e;
    }
  }
  return view(cx, item);
};
