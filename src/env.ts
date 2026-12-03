import { CONTRACT } from "./generated/contract";

export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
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
  /** Questions about an item one account may ask the built-in assistant a day (default: the contract's ask_per_user_per_day). */
  ASK_PER_USER_PER_DAY?: string;
  /** Questions one device may ask in a minute (default 10). */
  ASK_RATE_PER_MINUTE?: string;
  /** How long the answer to one question may take, in milliseconds (default 45000). */
  ASK_TIMEOUT_MS?: string;
  /** How long writing one document from a conversation may take, in milliseconds (default 60000). */
  DOCUMENT_TIMEOUT_MS?: string;
  /** How much of an item's text the built-in assistant is shown for a question, in characters (default 60000). */
  ASK_CONTENT_CHARS?: string;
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
  /** Optional: the platform's own mail sending (a `send_email` binding). Used before RESEND_API_KEY. */
  EMAIL?: { send(message: { to: string; from: string; subject: string; text: string; html?: string }): Promise<unknown> };

  /** Tests only: replaces every outbound request (pages, model, push, mail, client metadata). */
  OUTBOUND?: (input: string, init?: RequestInit) => Promise<Response>;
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
  ask_per_user_per_day: number;
  ask_question_max_chars: number;
  ask_history_max_messages: number;
  ask_history_message_max_chars: number;
  made_assistants_max: number;
  assistant_instructions_max_chars: number;
  document_max_messages: number;
};

export function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function outbound(env: Env, input: string, init?: RequestInit): Promise<Response> {
  return env.OUTBOUND ? env.OUTBOUND(input, init) : fetch(input, init);
}

export function signingKey(env: Env): string {
  if (!env.SIGNING_KEY) throw new Error("SIGNING_KEY is not set");
  return env.SIGNING_KEY;
}
