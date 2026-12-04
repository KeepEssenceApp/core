import type { FileStore } from "./files";
import { CONTRACT } from "./generated/contract";

export interface Env {
  DB: D1Database;
  FILES: FileStore;
  WEB?: Fetcher;

  APP_ORIGIN?: string;
  PUBLIC_ORIGIN?: string;
  ALLOWED_ORIGINS?: string;
  ALLOW_HTTP?: string;
  LLM_BASE_URL?: string;
  /** The model for every job, as before. Used only by a job whose own variable below is not set. */
  LLM_MODEL?: string;
  /** The model for the dispatch assistant's triage (default claude-haiku-5-5). */
  LLM_MODEL_TRIAGE?: string;
  /** The model for the built-in assistant's analysis and the daily digest (default claude-sonnet-5-5). */
  LLM_MODEL_WORKER?: string;
  /** low, medium or high (default low). */
  LLM_EFFORT_TRIAGE?: string;
  /** low, medium or high (default medium). */
  LLM_EFFORT_WORKER?: string;
  TRIAGE_BATCH?: string;
  TRIAGE_USERS_PER_RUN?: string;
  ANALYSIS_BATCH?: string;
  /** All the model requests for one item's analysis together, in milliseconds (default 40000). */
  ANALYSIS_BUDGET_MS?: string;
  ANALYSIS_USERS_PER_RUN?: string;
  ANALYSIS_PER_USER_PER_DAY?: string;
  DIGEST_PER_USER_PER_DAY?: string;
  BODY_MAX_CHARS?: string;
  SAVE_RATE_PER_MINUTE?: string;
  PUBLIC_RATE_PER_10_MIN?: string;
  DELETE_COPIES_ON_USER_DELETE?: string;
  ARCHIVE_RETENTION_DAYS?: string;
  PAGE_FETCH_TIMEOUT_MS?: string;
  /** Optional: what GET /admin/overview reports as the version (defaults to the package version). */
  CORE_VERSION?: string;

  LLM_API_KEY?: string;
  ADMIN_SECRET?: string;
  SIGNING_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_PUBLIC_KEY?: string;
  RESEND_API_KEY?: string;
  /** Optional: feedback is also filed as an issue in this GitHub repository ("owner/name"). */
  FEEDBACK_GITHUB_REPO?: string;
  /** A token that may create issues in FEEDBACK_GITHUB_REPO, and nothing more. */
  FEEDBACK_GITHUB_TOKEN?: string;
  EMAIL_FROM?: string;
  /** Optional: the platform's own mail sending (a `send_email` binding). Used only when RESEND_API_KEY is not set. */
  EMAIL?: { send(message: { to: string; from: string; subject: string; text: string; html?: string }): Promise<unknown> };

  /** Tests only: replaces every outbound request (pages, model, push, mail, client metadata). */
  OUTBOUND?: (input: string, init?: RequestInit) => Promise<Response>;
  /**
   * "off": nothing leaves this server. No model call, no sign-in mail, no push, no page or video read, no feedback
   * passed on, no client metadata document fetched. Work that needs one of them waits as it is and goes on when the
   * switch is on again; see `outboundOff`. Anything else, or not set: on. On Node this is the `OUTBOUND` variable
   * of the process (src/node/server.ts), which takes only "on" and "off".
   */
  OUTBOUND_SWITCH?: string;
}

export const LIMITS = CONTRACT.limits as {
  item_expiry_default_days: number;
  item_expiry_max_days: number;
  expiry_options_default: number[];
  claim_minutes: number;
  claim_max_items: number;
  device_code_minutes: number;
  login_code_minutes: number;
  login_code_max_attempts: number;
  device_idle_days: number;
  asset_max_bytes: number;
  storage_quota_bytes: number;
  triage_per_user_per_day: number;
  triage_default_after_minutes: number;
  page_fetch_timeout_seconds: number;
  video_max_minutes: number;
  video_wait_minutes: number;
  queue_idle_days: number;
  analysis_summary_max_chars: number;
  analysis_key_fact_max_chars: number;
  analysis_point_max_chars: number;
  analysis_points_max: number;
  notify_wait_seconds: number;
  notify_max_wait_seconds: number;
  text_max_chars: number;
  feedback_per_user_per_day: number;
  connect_credentials_per_user_per_day: number;
};

export function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * True when the operator has turned every outbound action off. Each way out asks this first and leaves its work
 * waiting, with no attempt counted and no state changed:
 *
 *   model            the built-in assistants do nothing, as without LLM_API_KEY: items stay unsorted and unanalysed
 *                    (the core's own triage defaults still apply after 10 minutes; they need no model)
 *   sign-in mail     the code is made and stored as always, and not mailed; the operator's
 *                    POST /admin/login-codes hands codes out as before
 *   push             batches of notifications stay in notify_batches and go out, once, when the switch is on again
 *   pages and video  a saved link stays `fetch_state = 'pending'` with its attempts untouched, a video being read
 *                    stays `video_wait`; neither the runner whose address is in the database nor the core's own
 *                    direct read is asked
 *   feedback         stored as always, not passed on; `forward_attempts` untouched, passed on later
 *   client metadata  an OAuth client known from an earlier fetch is used as stored, however old; an unknown one
 *                    is refused as if its document could not be fetched
 *
 * Behind them all, `outbound` below refuses to send: a way out that did not ask, or one added later, is stopped
 * there, whatever address or key the database or the environment holds.
 */
export function outboundOff(env: Env): boolean {
  return env.OUTBOUND_SWITCH === "off";
}

export function outbound(env: Env, input: string, init?: RequestInit): Promise<Response> {
  if (outboundOff(env)) {
    let host = "an address that could not be read";
    try {
      host = new URL(input).host;
    } catch {}
    // The host only: an address can carry a key or what a user saved.
    console.warn(`outbound off: a request to ${host} was not sent`);
    return Promise.reject(new Error("outbound requests are turned off (OUTBOUND=off)"));
  }
  return env.OUTBOUND ? env.OUTBOUND(input, init) : fetch(input, init);
}

export function signingKey(env: Env): string {
  if (!env.SIGNING_KEY) throw new Error("SIGNING_KEY is not set");
  return env.SIGNING_KEY;
}
