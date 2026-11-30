import { askAboutItem, readable, type AskResult, type Turn } from "../ask";
import { now } from "../clock";
import { LIMITS, num } from "../env";
import { ApiError, err } from "../errors";
import { builtinActor } from "../services/accounts";
import { displayTitle, fileOfItem, liveItem } from "../services/items";
import { modelConfigured } from "../services/model";
import { createNote } from "../services/notes";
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

const TIMEOUT = 24_000; // Leave room for D1 work within the Worker's post-response waitUntil window.
const LEASE = 40_000;
const OWNER = "user_id = ?1 AND item_id = ?2";
const LIVE = `EXISTS (SELECT 1 FROM items WHERE user_id = ?1 AND id = ?2 AND archived_at IS NULL)`;
const LATEST = `(SELECT id FROM item_thread_turns WHERE ${OWNER} ORDER BY seq DESC LIMIT 1)`;
const NO_REPLY = { zh: "这次没有收到回复，可以重试。", en: "No reply arrived. You can retry." };

function sql(cx: Cx, query: string, ...params: unknown[]) {
  return cx.env.DB.prepare(query).bind(cx.user!.id, cx.path.id, ...params);
}

async function ownedItem(cx: Cx) {
  const item = await liveItem(cx.env, cx.user!.id, cx.path.id);
  if (!item) throw err("not_found");
  return item;
}

async function unavailable(cx: Cx) {
  const analysis = await cx.env.DB.prepare(
    "SELECT 1 FROM analyses WHERE user_id = ?1 AND item_id = ?2 AND unavailable = 0 AND TRIM(summary) <> ''",
  ).bind(cx.user!.id, cx.path.id).first();
  if (!analysis) return "analysis" as const;
  if (!modelConfigured(cx.env) || !(await builtinActor(cx.env, cx.user!.id, "worker"))) return "assistant" as const;
  return null;
}

async function expire(cx: Cx) {
  await sql(cx, `UPDATE item_thread_turns SET status = 'failed', failure = ?3
    WHERE ${OWNER} AND status = 'pending' AND deadline <= ?4`, JSON.stringify(NO_REPLY), now()).run();
}

async function view(cx: Cx, item: ItemRow) {
  const [reason, turns, file] = await Promise.all([
    unavailable(cx),
    sql(cx, `SELECT * FROM item_thread_turns WHERE ${OWNER} ORDER BY seq`).all<ThreadTurn>(),
    fileOfItem(cx.env, item),
  ]);
  return ok({
    title: displayTitle(item, cx.lang), site: item.site, url: item.url,
    unavailable: reason,
    original_available: readable(item, cx.origin) && !!(item.body?.trim() || item.recognized_text?.trim() || file.type?.startsWith("image/") || file.type === "application/pdf"),
    turns: turns.results.map(({ seq: _seq, answer, failure, ...turn }) => ({
      ...turn,
      answer: answer ? JSON.parse(answer) as AskResult : null,
      failure: failure ? JSON.parse(failure)[cx.lang] : null,
    })),
  });
}

async function requireAvailable(cx: Cx) {
  const reason = await unavailable(cx);
  if (reason === "analysis") throw err("conflict", "这一条还没有可用的解读。", "This item has no usable analysis yet.");
  if (reason === "assistant") throw err("conflict", "内置助手现在无法回答，请稍后再试。", "The built-in assistant is unavailable. Try again later.");
}

async function generate(cx: Cx, turn: ThreadTurn) {
  const active = () => sql(cx, `SELECT 1 FROM item_thread_turns
    WHERE ${OWNER} AND id = ?3 AND attempt = ?4 AND status = 'pending' AND deadline > ?5 AND ${LIVE}`, turn.id, turn.attempt, now()).first().then(Boolean);
  try {
    const earlier = await sql(cx, `SELECT question, answer FROM item_thread_turns
      WHERE ${OWNER} AND status = 'answered' AND seq < ?3 ORDER BY seq DESC LIMIT ?4`,
      turn.seq, Math.floor(LIMITS.ask_history_max_messages / 2),
    ).all<{ question: string; answer: string }>();
    const history: Turn[] = earlier.results.reverse().flatMap(({ question, answer }) => [
      { role: "user", text: question }, { role: "assistant", text: (JSON.parse(answer) as AskResult).answer },
    ]);
    await askAboutItem(cx.env, cx.user!, cx.device!, cx.path.id, turn.question, history, cx.origin, {
      timeoutMs: Math.min(TIMEOUT, num(cx.env.ASK_TIMEOUT_MS, TIMEOUT)), active,
      save: (answer) => sql(cx, `UPDATE item_thread_turns SET status = 'answered', answer = ?5
        WHERE ${OWNER} AND id = ?3 AND attempt = ?4 AND status = 'pending' AND deadline > ?6 AND ${LIVE}`,
        turn.id, turn.attempt, JSON.stringify(answer), now()),
    });
  } catch (e) {
    const failure = e instanceof ApiError ? { zh: e.text("zh"), en: e.text("en") } : NO_REPLY;
    await sql(cx, `UPDATE item_thread_turns SET status = 'failed', failure = ?5
      WHERE ${OWNER} AND id = ?3 AND attempt = ?4 AND status = 'pending'`,
      turn.id, turn.attempt, JSON.stringify(failure),
    ).run();
  }
}

async function start(cx: Cx, turn: ThreadTurn | null) {
  if (!turn) return;
  const work = generate(cx, turn).catch(() => console.error("Could not finish item thread turn", turn.id));
  if (cx.exec) cx.exec.waitUntil(work);
  else await work;
}

export const getItemThread: Handler = async (cx) => {
  const item = await ownedItem(cx);
  await expire(cx);
  return view(cx, item);
};

export const sendItemThreadQuestion: Handler = async (cx) => {
  const item = await ownedItem(cx);
  const { turn_id, after, question } = cx.body as { turn_id: string; after: string | null; question: string };
  const ask = question.trim();
  if (!ask) throw err("bad_request", "问题是空的。", "The question is empty.");
  await expire(cx);
  const existing = await sql(cx, `SELECT question FROM item_thread_turns WHERE ${OWNER} AND id = ?3`, turn_id).first<{ question: string }>();
  if (existing?.question === ask) return view(cx, item);
  if (existing) throw err("conflict");
  await requireAvailable(cx);

  // A compare-and-set against the last seen question prevents stale tabs from forking the thread.
  const turn = await sql(cx, `INSERT OR IGNORE INTO item_thread_turns (user_id, item_id, id, question, deadline, status)
    SELECT ?1, ?2, ?3, ?4, ?5, 'pending' WHERE ${LIVE} AND ${LATEST} IS ?6 RETURNING *`,
    turn_id, ask, now() + LEASE, after,
  ).first<ThreadTurn>();
  if (!turn) {
    const duplicate = await sql(cx, `SELECT question FROM item_thread_turns WHERE ${OWNER} AND id = ?3`, turn_id).first<{ question: string }>();
    if (duplicate?.question !== ask) {
      throw err("conflict", "会话刚刚有更新，请看最新消息后再发送。", "The conversation has changed. Check the latest messages before sending again.");
    }
  }
  await start(cx, turn);
  return view(cx, item);
};

export const updateItemThreadTurn: Handler = async (cx) => {
  const item = await ownedItem(cx);
  await expire(cx);
  const id = cx.path.turn_id;
  const { action, attempt } = cx.body;
  const row = await sql(cx, `SELECT * FROM item_thread_turns WHERE ${OWNER} AND id = ?3`, id).first<ThreadTurn>();
  if (!row) throw err("not_found");
  if (row.attempt !== attempt) return view(cx, item);

  if (action === "stop") {
    await sql(cx, `UPDATE item_thread_turns SET status = 'stopped'
      WHERE ${OWNER} AND id = ?3 AND attempt = ?4 AND status = 'pending'`, id, attempt).run();
  } else if (action === "retry" && (row.status === "failed" || row.status === "stopped")) {
    await requireAvailable(cx);
    const turn = await sql(cx, `UPDATE item_thread_turns
      SET status = 'pending', attempt = attempt + 1, deadline = ?5, failure = NULL
      WHERE ${OWNER} AND id = ?3 AND attempt = ?4 AND status IN ('failed', 'stopped')
        AND ${LATEST} = ?3 AND ${LIVE} RETURNING *`, id, attempt, now() + LEASE,
    ).first<ThreadTurn>();
    await start(cx, turn);
  } else if (action === "keep" && row.answer && !row.note_id) {
    const { answer, assistant } = JSON.parse(row.answer) as AskResult;
    const question = row.question.replace(/\s*\n\s*/g, " ");
    const label = cx.lang === "zh" ? "问：" : "Question: ";
    try {
      await createNote(cx.env, cx.user!, {
        title: truncate(displayTitle(item, cx.lang), 200),
        body: `> ${label}${question}\n\n${answer}`, itemId: item.id,
        assistantId: assistant.id, assistantName: assistant.name, submittedBy: "user",
      }, {
        id: `note_${await sha256Hex(JSON.stringify([cx.user!.id, item.id, id]))}`,
        link: (note) => sql(cx, `UPDATE item_thread_turns SET note_id = ?4 WHERE ${OWNER} AND id = ?3`, id, note.id),
      });
    } catch (e) {
      const kept = await sql(cx, `SELECT note_id FROM item_thread_turns WHERE ${OWNER} AND id = ?3`, id).first<{ note_id: string | null }>();
      if (!kept?.note_id) throw e;
    }
  }
  return view(cx, item);
};
