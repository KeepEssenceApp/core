// The conversation a user has about one item with one assistant that answers in the product: the contract's
// getItemThread, sendItemThreadQuestion, clearItemThread and updateItemThreadTurn.
//
// One conversation per user, item and assistant, one row per question (item_thread_turns). A question is recorded
// first and answered next, in the same request: the request waits for the answer, and the work is also handed to
// the runtime (waitUntil), so that a client that left still finds the answer in the conversation. A turn that got
// no answer by its deadline is `failed` and can be asked again. The reading for an answer is done by ask.ts.
import { askAboutItem, questionsLeft, readable, type AskResult, type Turn } from "../ask";
import { MINUTE, now } from "../clock";
import { LIMITS, num } from "../env";
import { ApiError, err } from "../errors";
import { rateLimit } from "../services/guard";
import { displayTitle, fileOfItem, liveItem } from "../services/items";
import { modelConfigured } from "../services/model";
import { createNote } from "../services/notes";
import { answererOf, madeOf } from "../services/accounts";
import { lastAsked } from "../services/thread";
import { type AssistantRow, type Cx, type Handler, type ItemRow, ok } from "../types";
import { sha256Hex, truncate } from "../util";

type Status = "pending" | "answered" | "failed" | "stopped";

interface ThreadTurn {
  seq: number;
  assistant_id: string;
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
const OWNER = "user_id = ?1 AND item_id = ?2 AND assistant_id = ?3";
const LIVE = "EXISTS (SELECT 1 FROM items WHERE user_id = ?1 AND id = ?2 AND archived_at IS NULL)";
const LATEST = `(SELECT id FROM item_thread_turns WHERE ${OWNER} ORDER BY seq DESC LIMIT 1)`;
const NO_REPLY = { zh: "这次没有收到回复，可以重试。", en: "No reply arrived. You can retry." };

const waitMs = (cx: Cx) => num(cx.env.ASK_TIMEOUT_MS, 45_000);

/** A statement about one conversation: ?1 the user, ?2 the item, ?3 the assistant, then the rest. */
function sql(cx: Cx, assistant: AssistantRow, query: string, ...params: unknown[]) {
  return cx.env.DB.prepare(query).bind(cx.user!.id, cx.path.id, assistant.id, ...params);
}

async function ownedItem(cx: Cx): Promise<ItemRow> {
  const item = await liveItem(cx.env, cx.user!.id, cx.path.id);
  if (!item) throw err("not_found");
  return item;
}

/** The assistant a request names: one of this user's that answers in the product. Named and not found is 404. */
async function named(cx: Cx, id: string | undefined): Promise<AssistantRow> {
  const assistant = await answererOf(cx.env, cx.user!.id, id);
  if (!assistant) throw err("not_found");
  return assistant;
}

async function usableAnalysis(cx: Cx): Promise<boolean> {
  return !!(await cx.env.DB.prepare("SELECT 1 FROM analyses WHERE user_id = ?1 AND item_id = ?2 AND unavailable = 0 AND TRIM(summary) <> ''").bind(cx.user!.id, cx.path.id).first());
}

/** Why no question can be asked now, or null. */
async function unavailable(cx: Cx, item: ItemRow): Promise<"analysis" | "assistant" | null> {
  if (!readable(item, cx.origin) && !(await usableAnalysis(cx))) return "analysis";
  return modelConfigured(cx.env) ? null : "assistant";
}

/** A turn whose answer did not come by its deadline is `failed`: the work was cut off, or the client left for too long. */
async function expire(cx: Cx, assistant: AssistantRow) {
  await sql(cx, assistant, `UPDATE item_thread_turns SET status = 'failed', failure = ?4 WHERE ${OWNER} AND status = 'pending' AND deadline <= ?5`, JSON.stringify(NO_REPLY), now()).run();
}

async function view(cx: Cx, item: ItemRow, assistant: AssistantRow) {
  const [reason, turns, file] = await Promise.all([
    unavailable(cx, item),
    sql(cx, assistant, `SELECT * FROM item_thread_turns WHERE ${OWNER} ORDER BY seq`).all<ThreadTurn>(),
    fileOfItem(cx.env, item),
  ]);
  return ok({
    title: displayTitle(item, cx.lang),
    site: item.site,
    url: item.url,
    assistant: { id: assistant.id, name: assistant.name },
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

/** What must hold before a question is recorded: something to go on, somebody to ask, and room in the minute and the day. */
async function mayAsk(cx: Cx, item: ItemRow) {
  const reason = await unavailable(cx, item);
  if (reason === "analysis") throw err("conflict", "这一条还没有可用的解读，也没有可读的内容。", "This item has no usable analysis yet, and nothing to read.");
  if (reason === "assistant") throw err("conflict", "现在没有助手可以回答，请稍后再试。", "No assistant can answer right now. Try again later.");
  await rateLimit(cx.env, `ask:${cx.device!.id}`, num(cx.env.ASK_RATE_PER_MINUTE, 10), MINUTE);
  await questionsLeft(cx.env, cx.user!);
}

/** Answers a recorded turn. Whatever happens, the turn does not stay `pending` because of an error here. */
async function generate(cx: Cx, assistant: AssistantRow, turn: ThreadTurn) {
  const active = () =>
    sql(cx, assistant, `SELECT 1 FROM item_thread_turns WHERE ${OWNER} AND id = ?4 AND attempt = ?5 AND status = 'pending' AND deadline > ?6 AND ${LIVE}`, turn.id, turn.attempt, now())
      .first()
      .then(Boolean);
  try {
    const earlier = await sql(
      cx, assistant,
      `SELECT question, answer FROM item_thread_turns WHERE ${OWNER} AND status = 'answered' AND seq < ?4 ORDER BY seq DESC LIMIT ?5`,
      turn.seq, LIMITS.thread_history_max_turns,
    ).all<{ question: string; answer: string }>();
    const history: Turn[] = earlier.results.reverse().flatMap(({ question, answer }): Turn[] => [
      { role: "user", text: question },
      { role: "assistant", text: (JSON.parse(answer) as AskResult).answer },
    ]);
    await askAboutItem(cx.env, cx.user!, cx.device!, cx.path.id, turn.question, history, cx.origin, {
      made: madeOf(assistant),
      thread: {
        timeoutMs: waitMs(cx),
        active,
        // Only the attempt that is still waiting takes the answer: a stopped turn, one asked again, or one of a
        // conversation that was started anew meanwhile leaves a late answer out.
        save: (answer) =>
          sql(cx, assistant, `UPDATE item_thread_turns SET status = 'answered', answer = ?6, failure = NULL WHERE ${OWNER} AND id = ?4 AND attempt = ?5 AND status = 'pending' AND deadline > ?7 AND ${LIVE}`,
            turn.id, turn.attempt, JSON.stringify(answer), now()),
      },
    });
  } catch (e) {
    const failure = e instanceof ApiError ? { zh: e.text("zh"), en: e.text("en") } : NO_REPLY;
    if (!(e instanceof ApiError)) console.error(`thread turn ${turn.id}: ${String(e)}`);
    await sql(cx, assistant, `UPDATE item_thread_turns SET status = 'failed', failure = ?6 WHERE ${OWNER} AND id = ?4 AND attempt = ?5 AND status = 'pending'`, turn.id, turn.attempt, JSON.stringify(failure)).run();
  }
}

/** The request waits for the answer; the runtime is told as well, so that the work goes on when the client leaves. */
async function answer(cx: Cx, assistant: AssistantRow, turn: ThreadTurn | null) {
  if (!turn) return;
  const work = generate(cx, assistant, turn).catch((e) => console.error(`thread turn ${turn.id} was not finished: ${String(e)}`));
  cx.exec?.waitUntil(work);
  await work;
}

export const getItemThread: Handler = async (cx) => {
  const item = await ownedItem(cx);
  const assistant = cx.query.assistant ? await named(cx, cx.query.assistant) : await lastAsked(cx.env, cx.user!.id, item.id);
  if (!assistant) throw err("not_found");
  await expire(cx, assistant);
  return view(cx, item, assistant);
};

export const sendItemThreadQuestion: Handler = async (cx) => {
  const item = await ownedItem(cx);
  const { turn_id, after, question } = cx.body as { turn_id: string; after: string | null; question: string };
  const assistant = await named(cx, cx.body.assistant);
  const asked = question.trim();
  if (!asked) throw err("bad_request", "问题是空的。", "The question is empty.");
  await expire(cx, assistant);
  // The same question under the same id again is the same question: nothing new is recorded, nobody is asked again.
  const same = () => cx.env.DB.prepare("SELECT question, assistant_id FROM item_thread_turns WHERE user_id = ? AND item_id = ? AND id = ?").bind(cx.user!.id, item.id, turn_id).first<{ question: string; assistant_id: string }>();
  const existing = await same();
  if (existing) {
    if (existing.question === asked && existing.assistant_id === assistant.id) return view(cx, item, assistant);
    throw err("conflict");
  }
  await mayAsk(cx, item);

  // Recorded only when the conversation still ends where the client last saw it: a page left open elsewhere cannot fork it.
  const deadline = now() + waitMs(cx) + LEASE_MARGIN;
  const turn = await sql(
    cx, assistant,
    `INSERT OR IGNORE INTO item_thread_turns (user_id, item_id, assistant_id, id, question, deadline, status, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7 WHERE ${LIVE} AND ${LATEST} IS ?8 RETURNING *`,
    turn_id, asked, deadline, now(), after,
  ).first<ThreadTurn>();
  if (!turn) {
    const again = await same();
    if (again?.question !== asked || again.assistant_id !== assistant.id) {
      throw err("conflict", "这段对话刚刚有了新的内容，看过最新的再问。", "The conversation has moved on. Look at the latest before asking again.");
    }
  }
  // A question that was stopped or got no answer is not part of the conversation: it stayed only so that it could be
  // asked again, and goes now that the user asked the next one.
  if (turn) await sql(cx, assistant, `DELETE FROM item_thread_turns WHERE ${OWNER} AND status IN ('failed', 'stopped') AND seq < ?4`, turn.seq).run();
  await answer(cx, assistant, turn);
  return view(cx, item, assistant);
};

export const clearItemThread: Handler = async (cx) => {
  const item = await ownedItem(cx);
  const assistant = await named(cx, cx.query.assistant);
  // A turn still being answered goes too: its answer finds no turn to be stored with.
  await sql(cx, assistant, `DELETE FROM item_thread_turns WHERE ${OWNER}`).run();
  return view(cx, item, assistant);
};

export const updateItemThreadTurn: Handler = async (cx) => {
  const item = await ownedItem(cx);
  const id = cx.path.turn_id;
  const { action, attempt } = cx.body as { action: "retry" | "stop" | "keep"; attempt: number };
  const found = await cx.env.DB.prepare("SELECT assistant_id FROM item_thread_turns WHERE user_id = ? AND item_id = ? AND id = ?").bind(cx.user!.id, item.id, id).first<{ assistant_id: string }>();
  if (!found) throw err("not_found");
  const assistant = await named(cx, found.assistant_id);
  await expire(cx, assistant);
  const row = await sql(cx, assistant, `SELECT * FROM item_thread_turns WHERE ${OWNER} AND id = ?4`, id).first<ThreadTurn>();
  if (!row) throw err("not_found");
  // An action for an attempt that is no longer the current one changes nothing.
  if (row.attempt !== attempt) return view(cx, item, assistant);

  if (action === "stop") {
    await sql(cx, assistant, `UPDATE item_thread_turns SET status = 'stopped' WHERE ${OWNER} AND id = ?4 AND attempt = ?5 AND status = 'pending'`, id, attempt).run();
  } else if (action === "retry" && (row.status === "failed" || row.status === "stopped")) {
    await mayAsk(cx, item);
    const turn = await sql(
      cx, assistant,
      `UPDATE item_thread_turns SET status = 'pending', attempt = attempt + 1, deadline = ?6, failure = NULL
       WHERE ${OWNER} AND id = ?4 AND attempt = ?5 AND status IN ('failed', 'stopped') AND ${LATEST} = ?4 AND ${LIVE} RETURNING *`,
      id, attempt, now() + waitMs(cx) + LEASE_MARGIN,
    ).first<ThreadTurn>();
    await answer(cx, assistant, turn);
  } else if (action === "keep" && row.answer && !row.note_id) {
    const { answer: text, assistant: signed } = JSON.parse(row.answer) as AskResult;
    const question = row.question.replace(/\s*\n\s*/g, " ");
    const label = cx.lang === "zh" ? "问：" : "Question: ";
    try {
      // The note's id follows from the turn, so keeping the same answer twice (two taps, two devices) is one note.
      await createNote(
        cx.env, cx.user!,
        { title: truncate(displayTitle(item, cx.lang), 200), body: `> ${label}${question}\n\n${text}`, itemId: item.id, assistantId: signed.id, assistantName: signed.name, submittedBy: "user" },
        { id: `note_${await sha256Hex(JSON.stringify([cx.user!.id, item.id, id]))}`, link: (note) => sql(cx, assistant, `UPDATE item_thread_turns SET note_id = ?5 WHERE ${OWNER} AND id = ?4`, id, note.id) },
      );
    } catch (e) {
      const kept = await sql(cx, assistant, `SELECT note_id FROM item_thread_turns WHERE ${OWNER} AND id = ?4`, id).first<{ note_id: string | null }>();
      if (!kept?.note_id) throw e;
    }
  }
  return view(cx, item, assistant);
};
