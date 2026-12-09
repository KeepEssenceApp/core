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
    let effortRefused = false;
    if (!take()) return none("request budget spent");
    let response = await send(req.noEffort ? {} : { output_config: { effort } });
    if (response.status === 400 && !req.noEffort) {
      await response.body?.cancel().catch(() => {});
      over(false);
      if (!take()) return none("request budget spent");
      effortRefused = true;
      response = await send({});
    }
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
    return {
      reply: { text, model: used.model, inputTokens: used.inputTokens, outputTokens: used.outputTokens, ...(effortRefused ? { effortRefused } : {}) },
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
