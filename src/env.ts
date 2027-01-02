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
  /**
   * Questions about items one account may ask the built-in assistant a day (default: the contract's
   * ask_per_user_per_day). 0 turns the conversation off. Also a runtime setting (services/settings.ts).
   */
  ASK_PER_USER_PER_DAY?: string;
  /** Questions one device may ask in a minute (default 10). */
  ASK_RATE_PER_MINUTE?: string;
  /** How long the answer to one question may take, in milliseconds (default 45000). */
  ASK_TIMEOUT_MS?: string;
  /** How much of an item's text the built-in assistant is shown for a question, in characters (default 60000). */
  ASK_CONTENT_CHARS?: string;
  BODY_MAX_CHARS?: string;
  SAVE_RATE_PER_MINUTE?: string;
  /**
   * For how many seconds after an item is saved nothing of it leaves the core: its page is not asked for, and no
   * assistant, built in or connected, is handed it (default 10; 0 turns the wait off). An item deleted within them
   * was never sent anywhere (core#141). See saveHold() in services/items.ts.
   */
  SAVE_HOLD_SECONDS?: string;
  PUBLIC_RATE_PER_10_MIN?: string;
  DELETE_COPIES_ON_USER_DELETE?: string;
  ARCHIVE_RETENTION_DAYS?: string;
  PAGE_FETCH_TIMEOUT_MS?: string;
  /** "1": background work is driven by the jobs table (src/services/job-runner.ts). Anything else, or not set: off. */
  JOBS?: string;
  /** Optional: what GET /admin/overview reports as the version (defaults to the package version). */
  CORE_VERSION?: string;
  /**
   * The three switches of keys (the contract's `x-switches`, services/keys.ts). `1`, `true` or `on` turns one on;
   * anything else that is written, off. Not set: the default, which is one line of the contract.
   */
  KEY_COPY?: string;
  ANALYZER_KEY_DELETE?: string;
  KEY_DELETE_KEEPS_TITLE?: string;
  /**
   * Not a setting. On Node the server sets it at start to the version the web app's directory says it is (its
   * version.json), when it says; GET /admin/overview reports it. Never set on Workers, where the web app is
   * another Worker.
   */
  WEB_VERSION?: string;

  LLM_API_KEY?: string;
  /**
   * The master keys the copies of keys are encrypted under while KEY_COPY is on: `1:<32 bytes in base64url>`, several
   * separated by commas, the highest number encrypts (services/keys.ts). A secret: it is in the configuration of the
   * server, in no table and so in no backup of the database, and it is never written to a log.
   */
  KEY_MASTER_KEYS?: string;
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
   * The wait before the page of a link that was just saved is asked for (SAVE_HOLD_SECONDS). Not a setting: the
   * Node server gives one that a stop ends (rejected: the page is then left to the minute job), tests give their
   * own, and without one it is a timer.
   */
  WAIT?: (ms: number) => Promise<void>;
  /**
   * Called after a user's delete has been committed, of one item or of the whole account (core#141): asks that the
   * log beside the database file, which still holds the pages the rows were first written to, be emptied. Not a
   * setting: the Node server gives it (src/node/log.ts). It returns at once and the answer does not wait for the
   * work. Without one nothing is done: on Workers there is no log file of ours to empty.
   */
  EMPTY_LOG?: () => void;
}

export const LIMITS = CONTRACT.limits as {
  item_expiry_default_days: number;
  item_expiry_max_days: number;
  expiry_options_default: number[];
  claim_minutes: number;
  claim_max_items: number;
  device_code_minutes: number;
  device_code_shortcut_save_minutes: number;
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
  digest_short_hour: number;
  digest_short_minute: number;
  notify_wait_seconds: number;
  notify_max_wait_seconds: number;
  text_max_chars: number;
  clip_text_max_chars: number;
  attach_window_minutes: number;
  item_attachments_max: number;
  feedback_per_user_per_day: number;
  ask_per_user_per_day: number;
  ask_question_max_chars: number;
  thread_history_max_turns: number;
  connect_credentials_per_user_per_day: number;
  keys_created_per_user_per_day: number;
  keys_per_user_max: number;
  key_name_max_chars: number;
  key_copies_per_user_per_hour: number;
  key_activity_days: number;
  key_activity_clients_per_day: number;
  device_stale_days: number;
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
