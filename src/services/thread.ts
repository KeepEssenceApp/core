// The conversation a user has about one item with one assistant that answers in the product: who may answer,
// and reading a conversation back. Every query is bound to the user: nothing of another user is ever read.
import type { Env } from "../env";
import type { AssistantRow } from "../types";
import { answererOf } from "./accounts";
import { liveItem } from "./items";

/** One finished exchange of a conversation, as two messages. */
export interface ConversationTurn {
  role: "user" | "assistant";
  text: string;
}

export interface Conversation {
  /** Who answered: the built-in assistant, or an assistant the user made. Its instructions are not part of this. */
  assistant: { id: string; name: string };
  /** Answered questions only, oldest first: a question, its answer, the next question … */
  turns: ConversationTurn[];
}

/** The assistant this user asked last about this item, when it can still answer; else their built-in assistant. */
export async function lastAsked(env: Env, userId: string, itemId: string): Promise<AssistantRow | null> {
  const last = await env.DB.prepare(
    `SELECT a.* FROM item_thread_turns t JOIN assistants a ON a.id = t.assistant_id AND a.user_id = t.user_id
     WHERE t.user_id = ? AND t.item_id = ? AND a.revoked_at IS NULL AND a.built_in IN ('worker', 'made')
     ORDER BY t.seq DESC LIMIT 1`,
  ).bind(userId, itemId).first<AssistantRow>();
  return last ?? answererOf(env, userId);
}

/**
 * A conversation read back for another job of the core (making a document of it): the answered turns of the
 * conversation this user has about this item with this assistant, or, with no assistant named, with the one
 * they asked last. Null when the item is not this user's (or is gone), when the assistant is not one of theirs
 * that answers in the product, or when nothing was answered yet. With `last`, only the latest that many answered
 * questions are read (still oldest first): a document is written from the latest twenty (project#4).
 */
export async function conversationOf(env: Env, userId: string, itemId: string, assistantId?: string, last?: number): Promise<Conversation | null> {
  if (!(await liveItem(env, userId, itemId))) return null;
  const assistant = assistantId ? await answererOf(env, userId, assistantId) : await lastAsked(env, userId, itemId);
  if (!assistant) return null;
  const rows = await env.DB.prepare(
    `SELECT question, answer FROM (
       SELECT seq, question, answer FROM item_thread_turns WHERE user_id = ? AND item_id = ? AND assistant_id = ? AND status = 'answered'
       ORDER BY seq DESC LIMIT ?
     ) ORDER BY seq`,
  ).bind(userId, itemId, assistant.id, last && last > 0 ? Math.floor(last) : -1).all<{ question: string; answer: string }>();
  if (rows.results.length === 0) return null;
  return {
    assistant: { id: assistant.id, name: assistant.name },
    turns: rows.results.flatMap(({ question, answer }): ConversationTurn[] => [
      { role: "user", text: question },
      { role: "assistant", text: (JSON.parse(answer) as { answer: string }).answer },
    ]),
  };
}
