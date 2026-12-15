// The model client of the built-in assistants: one request in the Anthropic Messages API
// format, with a hard time limit. Returns null on any failure; the caller then leaves the work
// for later (or for the core's defaults).
import { outbound, type Env } from "../env";
import { textSettings } from "./settings";

export interface ModelReply {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** The gateway answered 400 to the `effort` field and the request was sent again without it: do not ask for it again. */
  effortRefused?: boolean;
  /** Why the model stopped, in the API's own word (`end_turn`, `max_tokens` ...), when the answer says. Never content. */
  stopReason?: string;
  /** The request asked for an answer of a given form (`format`), the gateway answered 400 to that and the request was sent again without it: the text is JSON as the model wrote it, not as the API would have. */
  formatRefused?: boolean;
}

/**
 * What several requests for one piece of work may use together: until when (Date.now() milliseconds)
 * and how many HTTP requests. Each request takes from it, so a second ask does not get a fresh deadline.
 */
export interface ModelBudget {
  until: number;
  requests: number;
}

/**
 * One HTTP request that went out to the model, told when it is over. Every request that is sent is told once:
 * the one a gateway answers 400 for the `effort` field, and the one sent again without it, are two.
 */
export interface SentRequest {
  /** The model that was asked for. */
  model: string;
  /** From sending it to the end of its answer, or to the status, error or time limit that ended it. Real time, not the application's clock. */
  durationMs: number;
  /**
   * It came back as an answer that is accounted for: one that says what it used, or one whose text can be used
   * (the callers count exactly these as a call). False for a time limit, a network error, a status that is not
   * 2xx, a body that is not an answer, and an answer with no usage and nothing to use.
   */
  answered: boolean;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "url"; url: string } }
  | { type: "document"; source: { type: "url"; url: string } };

/**
 * Which job a request is for, which decides the model and how hard it thinks: `triage` is the dispatch assistant's
 * sort (title, site and the opening only: light), `worker` is the built-in assistant's analysis and the daily digest
 * (what the owner reads: worth a stronger model).
 */
export type ModelRole = "triage" | "worker";
export type Effort = "low" | "medium" | "high";

export interface ModelRequest {
  /** Which job this is for: the model and the effort come from it (see `modelFor`). */
  role: ModelRole;
  system: string;
  content: string | ContentBlock[];
  /** The turns of a conversation that came before `content`, oldest first (a question, its answer, ...). Only a question about an item has any. */
  turns?: { role: "user" | "assistant"; content: string | ContentBlock[] }[];
  maxTokens: number;
  timeoutMs: number;
  /** Shared with the other requests for the same piece of work: the time limit is the least of `timeoutMs` and what is left of it. */
  budget?: ModelBudget;
  /** Ask this model at this effort, whatever is in force: the trial of a setting before it is saved (tryModel). */
  use?: { model: string; effort: Effort };
  /** Do not send the `effort` field (an earlier request found that the gateway refuses it). */
  noEffort?: boolean;
  /**
   * The form the answer must have: a JSON Schema, sent as `output_config.format` (core#180). The API then writes the
   * JSON itself and the text of the answer is JSON of that form, whatever is in the words (a quotation mark, a
   * backslash, a line break), unless the answer stopped early (`stopReason` is `max_tokens`) or was refused. Only what
   * the API takes may be in it: every object lists its properties and has `additionalProperties: false`, and there are
   * no length limits (`maxLength`, `minimum`, `minItems` above 1 are answered with 400). A gateway that does not know
   * the field answers 400 and the request is sent again without it, as for the effort (`formatRefused`).
   */
  format?: Record<string, unknown>;
  /** Told why there is no reply (for the log). Never contains content or the key. */
  onFailure?: (reason: string) => void;
  /**
   * Told what a reply that came back with nothing to use (a refusal, no content, an empty text) cost, when
   * the provider reported it: such a reply is paid for all the same. Not called when the reply carries no
   * usage (nothing is made up), and not for a reply that is returned (its cost is in the reply).
   */
  onUnusedReply?: (cost: { inputTokens: number; outputTokens: number; model: string }) => void;
  /** Told of every HTTP request that was sent, when it is over. Not called for a request that was never sent (no credential, a budget that is spent). */
  onSent?: (sent: SentRequest) => void;
}

/** What each job asks for when nothing is configured (the table in internal-qa#99). */
export const ROLE_DEFAULTS: Record<ModelRole, { model: string; effort: Effort }> = {
  triage: { model: "claude-haiku-5-5", effort: "low" },
  worker: { model: "claude-sonnet-5-5", effort: "medium" },
};

const EFFORTS: readonly string[] = ["low", "medium", "high"];

/**
 * How long one request of each kind of job may take. The trial of a setting uses the same limit as the job.
 */
export const ROLE_TIMEOUT_MS: Record<ModelRole, number> = { triage: 10_000, worker: 25_000 };

/**
 * What the environment and the code give for a job, without the runtime settings (see modelInForce). The model: the job's own variable (`LLM_MODEL_TRIAGE`, `LLM_MODEL_WORKER`), else
 * `LLM_MODEL` (the one variable of before: one model for every job, so an existing set-up keeps what it asked for), else
 * the default above. The effort: `LLM_EFFORT_TRIAGE` / `LLM_EFFORT_WORKER` when it is low, medium or high, else the default.
 * An empty or unknown value counts as not set.
 */
export function modelFor(env: Env, role: ModelRole): { model: string; effort: Effort } {
  const own = role === "triage" ? env.LLM_MODEL_TRIAGE : env.LLM_MODEL_WORKER;
  const effort = (role === "triage" ? env.LLM_EFFORT_TRIAGE : env.LLM_EFFORT_WORKER)?.trim().toLowerCase();
  return {
    model: own?.trim() || env.LLM_MODEL?.trim() || ROLE_DEFAULTS[role].model,
    effort: effort && EFFORTS.includes(effort) ? (effort as Effort) : ROLE_DEFAULTS[role].effort,
  };
}

/**
 * Where each of the two comes from when no runtime setting gives it: "env" only when a variable is what modelFor
 * actually takes (a blank model or an unknown effort is not used, so that is "default").
 */
export function modelSourceFor(env: Env, role: ModelRole): { model: "env" | "default"; effort: "env" | "default" } {
  const own = role === "triage" ? env.LLM_MODEL_TRIAGE : env.LLM_MODEL_WORKER;
  const effort = (role === "triage" ? env.LLM_EFFORT_TRIAGE : env.LLM_EFFORT_WORKER)?.trim().toLowerCase();
  return { model: own?.trim() || env.LLM_MODEL?.trim() ? "env" : "default", effort: effort && EFFORTS.includes(effort) ? "env" : "default" };
}

/**
 * The model and the effort each job really uses: the runtime setting (src/services/settings.ts, changed through
 * PUT /admin/assistants/settings and kept by each process for 30 seconds), then what modelFor gives. With nothing
 * stored it is modelFor, to the letter. All four words come out of one read of the settings, so a model is never
 * paired with the effort of another save, nor one job's pair shown beside the other job's from a later row.
 */
export async function modelsInForce(env: Env): Promise<Record<ModelRole, { model: string; effort: Effort }>> {
  const stored = await textSettings(env);
  const triage = modelFor(env, "triage");
  const worker = modelFor(env, "worker");
  return {
    triage: { model: stored.llm_model_triage ?? triage.model, effort: (stored.llm_effort_triage as Effort | undefined) ?? triage.effort },
    worker: { model: stored.llm_model_worker ?? worker.model, effort: (stored.llm_effort_worker as Effort | undefined) ?? worker.effort },
  };
}

/** The model and the effort one job really uses (see modelsInForce): the two out of the same read. */
export async function modelInForce(env: Env, role: ModelRole): Promise<{ model: string; effort: Effort }> {
  return (await modelsInForce(env))[role];
}

export function modelConfigured(env: Env): boolean {
  return Boolean(env.LLM_API_KEY);
}

/** What a call to the model cost, as the model said it. Only ever what the model said: nothing is made up for a call that got no answer. */
export interface ModelCost {
  model: string;
  inputTokens: number;
  outputTokens: number;
}

/**
 * The two things a call can come to, kept apart: `reply`, whether the answer can be used (it has text and is not a refusal),
 * and `cost`, whether the model answered at all and so was paid. An answer that carries its usage but no usable text (an empty
 * one, a refusal) has a cost and no reply. A call that got no answer (no credential, an error status, a timeout, a body that is
 * not an answer) has neither: `failure` says why.
 */
export interface ModelAnswer {
  reply: ModelReply | null;
  cost: ModelCost | null;
  failure?: string;
}

/** The tokens an answer says it used, or null when it says none (an error body, a gateway's own message). Cached parts count as input. */
function usageOf(data: any, model: string): ModelCost | null {
  const u = data?.usage;
  if (!u || typeof u !== "object") return null;
  // As before: a gateway may write a count as a string. Absent, or not a count, is "says nothing".
  const n = (v: unknown) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) || Number(v) < 0 ? null : Number(v));
  const parts = [n(u.input_tokens), n(u.output_tokens), n(u.cache_creation_input_tokens), n(u.cache_read_input_tokens)];
  if (parts.every((p) => p === null)) return null;
  return {
    model: typeof data.model === "string" ? data.model : model,
    inputTokens: (parts[0] ?? 0) + (parts[2] ?? 0) + (parts[3] ?? 0),
    outputTokens: parts[1] ?? 0,
  };
}

export async function askModel(env: Env, req: ModelRequest): Promise<ModelAnswer> {
  const none = (failure: string): ModelAnswer => ({ reply: null, cost: null, failure });
  if (!env.LLM_API_KEY) return none("no credential");
  const base = (env.LLM_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, "");
  const { model, effort } = req.use ?? (await modelInForce(env, req.role));
  const timeoutMs = req.budget ? Math.min(req.timeoutMs, req.budget.until - Date.now()) : req.timeoutMs;
  if (timeoutMs <= 0) return none("time budget spent");
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  /** One HTTP request's worth of the budget. */
  const take = () => {
    if (!req.budget) return true;
    if (req.budget.requests <= 0) return false;
    req.budget.requests--;
    return true;
  };
  /** When the request now in flight was sent; null when none is. */
  let sentAt: number | null = null;
  /** The request in flight is over. */
  const over = (answered: boolean) => {
    if (sentAt === null) return;
    const durationMs = Math.max(0, Date.now() - sentAt);
    sentAt = null;
    req.onSent?.({ model, durationMs, answered });
  };
  const send = (extra: Record<string, unknown>) => {
    sentAt = Date.now();
    return outbound(env, `${base}/v1/messages`, {
      method: "POST",
      signal: abort.signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": env.LLM_API_KEY!,
        authorization: `Bearer ${env.LLM_API_KEY}`,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages: [...(req.turns ?? []), { role: "user", content: req.content }],
        ...extra,
      }),
    });
  };
  try {
    // Ask for the job's effort (low for the sort, medium for what the owner reads). A gateway that does
    // not know the field answers 400; then ask once more without it.
    //
    // A request that asks for an answer of a given form (`format`, core#180) has two such fields, and a 400 does not
    // say which one it was for. So it is sent with less each time, and what is given up first is the form: with both,
    // with the effort alone, with the form alone, with neither. The first that is not answered 400 is the request; a
    // gateway that knows both gets one request, as before. Without `format` this is the one resend there always was.
    const tries: { effort: boolean; format: boolean }[] = [
      { effort: true, format: true },
      { effort: true, format: false },
      { effort: false, format: true },
      { effort: false, format: false },
    ].filter((t) => (!t.effort || !req.noEffort) && (!t.format || req.format !== undefined));
    let sentWith = tries[0];
    let response: Response;
    for (let i = 0; ; i++) {
      sentWith = tries[i];
      if (!take()) return none("request budget spent");
      const config = { ...(sentWith.effort ? { effort } : {}), ...(sentWith.format ? { format: { type: "json_schema", schema: req.format } } : {}) };
      response = await send(sentWith.effort || sentWith.format ? { output_config: config } : {});
      if (response.status !== 400 || i === tries.length - 1) break;
      await response.body?.cancel().catch(() => {});
      over(false);
    }
    const effortRefused = !req.noEffort && !sentWith.effort;
    const formatRefused = req.format !== undefined && !sentWith.format;
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      over(false);
      const what = response.status === 401 || response.status === 403 ? "credential refused" : "model answered";
      return none(`${what} ${response.status}`);
    }
    const data = (await response.json()) as any;
    // The model answered: what it says it used is on record whatever came of the text.
    const cost = usageOf(data, model);
    /** An answer with nothing to use: accounted for when it says what it used. */
    const unused = (failure: string): ModelAnswer => {
      over(cost !== null);
      return { reply: null, cost, failure };
    };
    if (data?.stop_reason === "refusal") return unused("model refused");
    if (!Array.isArray(data?.content)) return unused("reply has no content");
    const text = data.content
      .filter((b: any) => b?.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("");
    if (!text.trim()) return unused("reply is empty");
    over(true);
    const used = cost ?? { model: typeof data.model === "string" ? data.model : model, inputTokens: 0, outputTokens: 0 };
    // The API's word for why the answer ended, and only when it is such a word: a gateway's own text is not passed on.
    const stopReason = typeof data.stop_reason === "string" && /^[a-z_]{1,32}$/.test(data.stop_reason) ? data.stop_reason : undefined;
    return {
      reply: {
        text,
        model: used.model,
        inputTokens: used.inputTokens,
        outputTokens: used.outputTokens,
        ...(effortRefused ? { effortRefused } : {}),
        ...(stopReason ? { stopReason } : {}),
        ...(formatRefused ? { formatRefused } : {}),
      },
      cost: used,
    };
  } catch (e) {
    over(false);
    return none(abort.signal.aborted ? `no reply within ${timeoutMs} ms` : `request failed: ${e instanceof Error ? e.name : "error"}`);
  } finally {
    clearTimeout(timer);
  }
}

export interface ModelTrial {
  ok: boolean;
  /** Why not, in the model client's own words (a status, a timeout): never content or the key. */
  failure?: string;
  /** The gateway refused the `effort` field and answered without it: that passes, as it does for a job. */
  effortRefused: boolean;
}

/**
 * One request with made-up content, to see whether `use` gets a usable answer for this kind of job before it is
 * saved as a setting. Through askModel, so with the same gateway, credential, headers, effort field and resend
 * without it as a job, and the job's own time limit. Nothing is written: no usage row (there is no account to put
 * it on, and it is the operator who asked), so it is not in any count either.
 *
 * The limit on requests in flight at once (the pool of M3's PR 5) goes into askModel: this call then takes a place
 * in it like any other. Until then there is no pool to take from.
 */
export async function tryModel(env: Env, role: ModelRole, use: { model: string; effort: Effort }): Promise<ModelTrial> {
  const answer = await askModel(env, {
    role,
    use,
    timeoutMs: ROLE_TIMEOUT_MS[role],
    maxTokens: 200,
    system: 'This is a test of the connection, with made-up content. Answer with JSON only: {"ok": true}',
    content: JSON.stringify({ item: { kind: "text", title: "A made-up note about tides", opening: "The sea rises twice a day." } }),
  });
  return answer.reply ? { ok: true, effortRefused: Boolean(answer.reply.effortRefused) } : { ok: false, failure: answer.failure ?? "no reply", effortRefused: false };
}

/** The usable reply, or null (the caller then leaves the work for later). For the jobs that do not account for an answer they cannot use. */
export async function callModel(env: Env, req: ModelRequest): Promise<ModelReply | null> {
  const answer = await askModel(env, req);
  if (!answer.reply) {
    req.onFailure?.(answer.failure ?? "no reply");
    // A reply with nothing to use still cost what the provider says it cost; one that reports nothing is not made up.
    if (answer.cost) req.onUnusedReply?.(answer.cost);
  }
  return answer.reply;
}

/** Finds the JSON value in a model reply: tolerates code fences and words around it. */
export function extractJson(text: string): unknown {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch {}
  const starts = [cleaned.indexOf("{"), cleaned.indexOf("[")].filter((i) => i >= 0).sort((a, b) => a - b);
  for (const start of starts) {
    const close = cleaned[start] === "{" ? "}" : "]";
    for (let end = cleaned.lastIndexOf(close); end > start; end = cleaned.lastIndexOf(close, end - 1)) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {}
    }
  }
  return null;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** What it took to put the strings of a reply's JSON right (core#180). Counts, and the text they were made on: the counts may be logged, the text never. */
export interface Mended {
  /** The reply from its first brace to where that object closes, with its strings put right. */
  text: string;
  /** Quotation marks inside a string that were not escaped. */
  quotes: number;
  /** Backslashes that begin no escape JSON knows. */
  escapes: number;
  /** Line breaks, tabs and other control characters written as they are. */
  controls: number;
  /**
   * There is something other than white space after the place where the object closes. An answer's own object ends
   * where the answer does, so the object was closed early: a quotation mark in the words, with a brace after it, was
   * taken for the end of the last string (`"question": "why {"a": "b"} and not ..."}`).
   */
  trailing: boolean;
  /**
   * A property is named twice in one object. A model does not write that; it is what is left when a quotation mark in
   * the words, with a comma and something like a property after it, was taken for the end of a string
   * (`"summary": "read "one", "question": "two" ...", ... "question": "..."`): the words after it became a property.
   */
  repeated: boolean;
}

/**
 * What follows the quotation mark that ends a string, by what the string is: a property's name is followed by a colon;
 * a property's value by the end of its object, or by a comma and the next name with its colon; an entry of a list by
 * the end of the list, or by a comma and the next entry. (A comma and then the end counts too: a comma too many is a
 * fault of its own, not a quotation mark in the words.) A quotation mark followed by anything else is part of the words.
 */
const ENDS: Record<"name" | "value" | "entry", RegExp> = {
  name: /\s*:/y,
  value: /\s*(?:\}|$|,\s*(?:\}|"(?:[^"\\\n]|\\.){1,64}"\s*:))/y,
  entry: /\s*(?:\]|$|,\s*["{[\]\-\dtfn])/y,
};

/**
 * The JSON object a model wrote by hand, with the three faults such writing has inside a string put right (core#180):
 * a quotation mark that was not escaped (a title quoted in a sentence: `"summary": "… the "long view" essay …"`), a
 * backslash that begins no escape (`C:\dir`, `\alpha`), and a line break or tab written as it is. Nothing else is
 * touched: not the structure, and no word is added or left out. Whether a quotation mark ends its string is told by what
 * follows it (`ENDS`). Null when the text has no brace. The result is still only text: the caller parses it, and a text
 * that breaks off, or is words and no JSON, parses no better than before.
 *
 * What follows a quotation mark is a guess, and a wrong one does not always leave a text that cannot be parsed: words
 * that look like the end of a string, or like the next property, give an object that parses and says half a sentence.
 * The two signs of that which the text itself shows are told (`trailing`, `repeated`); such a text is not used
 * (`readObject`, which knows a third sign when it is told the form that was asked for).
 */
export function mendJson(text: string): Mended | null {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const from = cleaned.indexOf("{");
  if (from < 0) return null;
  const s = cleaned.slice(from);
  let out = "";
  let quotes = 0;
  let escapes = 0;
  let controls = 0;
  /** The objects and lists that are open, innermost last. */
  const open: string[] = [];
  /** The last character outside a string that is not white space. */
  let last = "";
  /** What the string being read is; null outside a string. */
  let role: "name" | "value" | "entry" | null = null;
  /** The names of the properties of each object that is open, beside `open` (a list has none). */
  const names: Set<string>[] = [];
  /** Where in `out` the string being read begins, after its quotation mark. */
  let begun = 0;
  /** Where in the text the object closes; -1 when it does not. */
  let closed = -1;
  let repeated = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (role === null) {
      out += c;
      if (c === '"') {
        role = open[open.length - 1] === "[" ? "entry" : last === ":" ? "value" : "name";
        begun = out.length;
      } else if (c === "{" || c === "[") {
        open.push(c);
        names.push(new Set());
      } else if (c === "}" || c === "]") {
        open.pop();
        names.pop();
        if (open.length === 0) {
          closed = i; // the object is closed: what follows it is not part of it
          break;
        }
      }
      if (c.trim()) last = c;
    } else if (c === "\\") {
      const next = s[i + 1];
      if (next !== undefined && '"\\/bfnrt'.includes(next)) {
        out += c + next;
        i++;
      } else if (next === "u" && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
        out += s.slice(i, i + 6);
        i += 5;
      } else {
        // `\'` is an apostrophe; any other backslash stands for itself.
        if (next === "'") i++;
        out += next === "'" ? "'" : "\\\\";
        escapes++;
      }
    } else if (c === '"') {
      const ends = ENDS[role];
      ends.lastIndex = i + 1;
      if (ends.test(s)) {
        if (role === "name") {
          const name = out.slice(begun);
          const known = names[names.length - 1];
          if (known?.has(name)) repeated = true;
          known?.add(name);
        }
        out += c;
        role = null;
        last = c;
      } else {
        out += '\\"';
        quotes++;
      }
    } else if (c < " ") {
      out += c === "\n" ? "\\n" : c === "\r" ? "\\r" : c === "\t" ? "\\t" : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
      controls++;
    } else {
      out += c;
    }
  }
  return { text: out, quotes, escapes, controls, trailing: closed >= 0 && s.slice(closed + 1).trim() !== "", repeated };
}

/**
 * The JSON object in a model reply, read in two steps (core#180), or null when it has none. First as it was written
 * (`extractJson`): a reply that is JSON as written is read exactly as before, and `mended` is null. When that gives no
 * object, the object is read again with its strings put right (`mendJson`), and `mended` says what that took.
 *
 * "No object" is nothing at all, and also a piece of the answer taken for the whole: when the object around it does
 * not parse, `extractJson` goes on to the first list in the text, and a list that parses on its own (`"worth": []`) is
 * what it returns. That is not the answer, so it is not returned here: an answer whose object cannot be read either
 * way is null, whether it broke off before its list or after it.
 *
 * A text put right is used only when nothing shows that a quotation mark in the words was taken for the end of a
 * string (core#182, the review's F1). Three things show it (`against`): something other than white space after the
 * object closes; a property named twice in one object; and, when the caller gives the form it asked for (`form`, what
 * went out as `ModelRequest.format`), a property that form does not have. Each means the object says less than the
 * answer did (a sentence cut short, a line under another item's id), and half a sentence stored is worse than an
 * answer not used: it is null, like any text that cannot be read. This is only for a text that was put right: an
 * answer that is JSON as written is read as it always was, whatever its properties.
 *
 * And no text put right is used when the answer was cut short (core#184): `stopReason`, the API's word for why the
 * model stopped, is `max_tokens`. The text shows none of the three signs then: an answer that breaks off just after a
 * quotation mark and a brace in its words (`"question": "why {"a": "b"}`) closes there once put right, parses, and
 * says half a sentence, with nothing after it. An answer that was cut is not whole whatever it parses as, so it is
 * null and the next answer is waited for. This too is only for a text that was put right: an answer that is JSON as
 * written is read whatever its stop.
 */
export function readObject(text: string, form?: Record<string, unknown>, stopReason?: string): { value: Record<string, unknown> | null; mended: Mended | null } {
  const written = extractJson(text);
  if (isObject(written)) return { value: written, mended: null };
  const mended = mendJson(text);
  if (mended && mended.quotes + mended.escapes + mended.controls > 0 && against(mended, form, stopReason).length === 0) {
    try {
      const value: unknown = JSON.parse(mended.text);
      if (isObject(value)) return { value, mended };
    } catch {}
  }
  return { value: null, mended: null };
}

/** Whether every object in a value has only the properties its form lists (a JSON Schema, as `ModelRequest.format`), all the way down. */
function onlyNamed(value: unknown, form: unknown): boolean {
  if (Array.isArray(value)) return value.every((entry) => onlyNamed(entry, isObject(form) ? form.items : undefined));
  if (!isObject(value)) return true;
  const named = isObject(form) && isObject(form.properties) ? form.properties : null;
  return named !== null && Object.entries(value).every(([name, inner]) => Object.hasOwn(named, name) && onlyNamed(inner, named[name]));
}

/**
 * What speaks against using a text that was put right, in words for the log (they say nothing of the text); empty when
 * nothing does. See `readObject`. The first is not a sign in the text: the answer was cut short, so no text made of it
 * is the answer (core#184). Of the three signs, the third is asked only of a text that parses, and only when the form
 * is known.
 */
function against(mended: Mended, form?: Record<string, unknown>, stopReason?: string): string[] {
  const why: string[] = [];
  if (stopReason === "max_tokens") why.push("the answer stopped at max_tokens");
  if (mended.trailing) why.push("there is text after the object's end");
  if (mended.repeated) why.push("a property is named twice");
  if (form) {
    try {
      if (!onlyNamed(JSON.parse(mended.text), form)) why.push("it has a property the form does not have");
    } catch {}
  }
  return why;
}

/** What kind of character this is, in a word: the kind is said in the log, the character never. */
function kindOf(c: string | undefined): string {
  if (c === undefined) return "nothing";
  if (c === "{" || c === "}") return "a brace";
  if (c === "[" || c === "]") return "a bracket";
  if (c === '"') return "a quotation mark";
  if (c === "`") return "a backtick";
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(c)) return "a CJK character";
  if (/\p{L}/u.test(c)) return "a letter";
  if (/\p{N}/u.test(c)) return "a digit";
  if (/[\p{P}\p{S}]/u.test(c)) return "punctuation";
  return "something else";
}

/**
 * What can be said about a reply's text without a word of it (core#180), for the log line of an answer that was not
 * JSON: how long it is, what kind of character it begins and ends with, whether it has a code fence, why the model
 * stopped, how far into the text reading it as JSON gets, and how many of the three faults `mendJson` knows are in its
 * strings; and, when putting those right gives a text that is not used, what speaks against it (`against`: the
 * answer stopped at `max_tokens`, words after the object's end, a property named twice, a property the form does not
 * have; `form` is the form the request asked for, when it asked for one). Sizes, kinds and counts only: no character
 * of the text is in it, and neither is the parser's own message (which quotes the text); only the place that message
 * names is taken from it.
 */
export function replyShape(text: string, stopReason?: string, form?: Record<string, unknown>): string {
  const letters = [...text.trim()];
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const from = cleaned.indexOf("{");
  let reading = "no brace in it";
  try {
    // All of it is one JSON value, and not the object that was asked for: a list, or a bare string, number or word.
    const value: unknown = JSON.parse(cleaned);
    reading = `it is JSON as written, ${isObject(value) ? "an object" : Array.isArray(value) ? "a list" : value === null ? "null" : `a bare ${typeof value}`}`;
  } catch {
    if (from >= 0) {
      try {
        JSON.parse(cleaned.slice(from));
        reading = "it reads as JSON from its first brace";
      } catch (e) {
        const message = e instanceof Error ? e.message : "";
        const at = / at position (\d+)/.exec(message);
        const place = at ? from + Number(at[1]) : /^Unexpected end/.test(message) ? cleaned.length : null;
        reading = place === null ? "reading it as JSON stops, the parser does not say where" : `reading it as JSON stops at ${Math.round((100 * place) / cleaned.length)}%`;
      }
    }
  }
  const mended = mendJson(text);
  // Only of a text that had something to put right: of any other, nothing was tried.
  const why = mended && mended.quotes + mended.escapes + mended.controls > 0 ? against(mended, form, stopReason) : [];
  return [
    `${text.length} characters`,
    `begins with ${kindOf(letters[0])}, ends with ${kindOf(letters[letters.length - 1])}`,
    `${text.includes("```") ? "a" : "no"} code fence`,
    `stop_reason ${stopReason ?? "not given"}`,
    reading,
    ...(mended ? [`in its strings ${mended.quotes} bare quotation marks, ${mended.escapes} stray backslashes, ${mended.controls} raw control characters`] : []),
    ...(why.length > 0 ? [`put right it is not used: ${why.join(" and ")}`] : []),
  ].join("; ");
}
