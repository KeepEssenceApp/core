// The numbers of the built-in assistants that the operator can change while the server runs.
//
// One row of `core_state` (key `assistants.settings`) holds the ones that were set: `{ "analysis_batch": 3 }`.
// A number is read in this order: the runtime setting, then the environment variable, then the default in the code.
// With nothing stored every number is what the environment and the code gave before this file existed, to the digit
// (the environment is still read with `num`, which takes any finite number). The numbers that came after it (the
// lanes of the jobs table) have no environment variable: the runtime setting, then the default in the code.
//
// Each process keeps what it read for 30 seconds of the application's clock, per database. The process that handles
// a save sees it at once; another process on the same database sees it within 30 seconds.
//
// A later change adds a number by adding one line to SETTINGS.
//
// TEXT_SETTINGS are the ones that are words, not numbers: which model each kind of job asks for and how hard it
// thinks. They live in the same row and the same 30 seconds. This file only stores and reads them; what the
// environment gives without them is src/services/model.ts (modelFor), and a save is tried against the gateway first
// (src/handlers/admin.ts).
import { now, SECOND } from "../clock";
import { LIMITS, num, type Env } from "../env";

export interface SettingDef {
  /**
   * The environment variable that gives the number when no runtime setting does. A number that never had one has
   * none: it is the runtime setting, or the default in the code.
   */
  env?: keyof Env & string;
  /** The default in the code, when neither is set. */
  fallback: number;
  /** A runtime setting is a whole number from `min` to `max`. The environment is not held to this range. */
  min: number;
  max: number;
}

export const SETTINGS = {
  // Items in one triage claim. A claim holds at most 10 (the contract's claim_max_items).
  triage_batch: { env: "TRIAGE_BATCH", fallback: 5, min: 1, max: 10 },
  // Items in one analysis claim. Same ceiling.
  analysis_batch: { env: "ANALYSIS_BATCH", fallback: 2, min: 1, max: 10 },
  // Every model request for one item's analysis, together. Under 8 s nothing but the first request fits; the
  // ceiling keeps one item under two minutes.
  analysis_budget_ms: { env: "ANALYSIS_BUDGET_MS", fallback: 40_000, min: 8_000, max: 120_000 },
  // Analyses per account per local day. 0 stops the built-in analysis.
  analysis_per_user_per_day: { env: "ANALYSIS_PER_USER_PER_DAY", fallback: 200, min: 0, max: 10_000 },
  // 0 stops the built-in digest; any other number lets it write, and a day never has more than one digest (its row
  // in `digests`), so nothing is counted against this (core#122).
  digest_per_user_per_day: { env: "DIGEST_PER_USER_PER_DAY", fallback: 1, min: 0, max: 10 },
  // Questions about items one account may ask a day (the conversation kept with an item, src/ask.ts). 0 is the
  // switch: the conversation is off, `can_chat` is false and a question is answered 409.
  ask_per_user_per_day: { env: "ASK_PER_USER_PER_DAY", fallback: LIMITS.ask_per_user_per_day, min: 0, max: 10_000 },
  // The lanes of the jobs table (services/job-runner.ts): jobs of a lane run at a time by one process, and jobs of
  // one account held at a time in the lane. `ingest`: pages read directly, the default triage.
  jobs_ingest_limit: { fallback: 16, min: 1, max: 64 },
  jobs_ingest_per_user: { fallback: 4, min: 1, max: 16 },
  // `reader`: what goes through the reader service. Never more than 6 at a time.
  jobs_reader_limit: { fallback: 2, min: 1, max: 6 },
  jobs_reader_per_user: { fallback: 1, min: 1, max: 6 },
  // `deliver`: forwarding feedback. Its jobs belong to no account.
  jobs_deliver_limit: { fallback: 8, min: 1, max: 32 },
} satisfies Record<string, SettingDef>;

export type SettingName = keyof typeof SETTINGS;
export const SETTING_NAMES = Object.keys(SETTINGS) as SettingName[];

export interface TextSettingDef {
  /** The kind of job (the model client's role) the setting belongs to. */
  role: "triage" | "worker";
  what: "model" | "effort";
}

/** The names are the environment variables' names in lower case, as with the numbers. */
export const TEXT_SETTINGS = {
  llm_model_triage: { role: "triage", what: "model" },
  llm_effort_triage: { role: "triage", what: "effort" },
  llm_model_worker: { role: "worker", what: "model" },
  llm_effort_worker: { role: "worker", what: "effort" },
} satisfies Record<string, TextSettingDef>;

export type TextSettingName = keyof typeof TEXT_SETTINGS;
export const TEXT_SETTING_NAMES = Object.keys(TEXT_SETTINGS) as TextSettingName[];
export const EFFORT_OPTIONS: readonly string[] = ["low", "medium", "high"];
export const MODEL_NAME_MAX = 200;

export type StoredSettings = Partial<Record<SettingName, number>> & Partial<Record<TextSettingName, string>>;

export const SETTINGS_KEY = "assistants.settings";
export const SETTINGS_CACHE_MS = 30 * SECOND;

/** Whether `value` may be stored for `name`: a whole number inside the range. */
export function validSetting(name: SettingName, value: unknown): value is number {
  const def: SettingDef = SETTINGS[name];
  return typeof value === "number" && Number.isInteger(value) && value >= def.min && value <= def.max;
}

/**
 * Whether `value` may be stored for `name`. An effort: low, medium or high. A model: 1 to 200 visible ASCII
 * characters with no space, written exactly (nothing is trimmed or lowered: what is stored is what is sent).
 */
export function validTextSetting(name: TextSettingName, value: unknown): value is string {
  if (typeof value !== "string") return false;
  const def: TextSettingDef = TEXT_SETTINGS[name];
  return def.what === "effort" ? EFFORT_OPTIONS.includes(value) : value.length <= MODEL_NAME_MAX && /^[\x21-\x7e]+$/.test(value);
}

// Keyed by the database object: one per process in the server, and two connections opened by one test are two
// "processes". Replaced as a whole by resetSettingsCache (a WeakMap cannot be emptied).
let cache = new WeakMap<object, { at: number; stored: StoredSettings }>();

/** Tests: forget what was read. test/setup.ts calls it before each test. */
export function resetSettingsCache(): void {
  cache = new WeakMap();
}

/** What a stored row holds: anything in it that is not a known name with a value in range is left out. */
function parseStored(value: string | null): StoredSettings {
  const stored: StoredSettings = {};
  if (value === null) return stored;
  try {
    const v = JSON.parse(value) as Record<string, unknown> | null;
    if (v && typeof v === "object") {
      for (const name of SETTING_NAMES) if (validSetting(name, v[name])) stored[name] = v[name];
      for (const name of TEXT_SETTING_NAMES) if (validTextSetting(name, v[name])) stored[name] = v[name];
    }
  } catch {
    // A row that is not JSON counts as nothing stored.
  }
  return stored;
}

/**
 * The stored row, read now, with its text as it is in the database (`null`: there is no row). A save names that
 * text as its condition (saveSettingsStatements), so it only goes through if nobody saved in between.
 */
export async function loadSettingsRow(env: Env): Promise<{ raw: string | null; stored: StoredSettings }> {
  const row = await env.DB.prepare("SELECT value FROM core_state WHERE key = ?").bind(SETTINGS_KEY).first<{ value: string | null }>();
  const raw = row ? row.value : null;
  return { raw, stored: parseStored(raw) };
}

/** The stored settings, read now. */
export async function loadStoredSettings(env: Env): Promise<StoredSettings> {
  return (await loadSettingsRow(env)).stored;
}

async function storedSettings(env: Env): Promise<StoredSettings> {
  const hit = cache.get(env.DB);
  const t = now();
  // `t < hit.at`: the clock was set back (tests); what was read "later" is not kept.
  if (hit && t >= hit.at && t - hit.at < SETTINGS_CACHE_MS) return hit.stored;
  const stored = await loadStoredSettings(env);
  // A save (or another read) put something newer here while this read was on its way: that stays.
  const since = cache.get(env.DB);
  if (since && since !== hit) return since.stored;
  cache.set(env.DB, { at: t, stored });
  return stored;
}

/** What the environment and the code give for `name`, without the runtime setting. */
export function settingWithoutRuntime(env: Env, name: SettingName): number {
  const def: SettingDef = SETTINGS[name];
  return def.env ? num(env[def.env] as string | undefined, def.fallback) : def.fallback;
}

/**
 * Where the number comes from when no runtime setting gives it: "env" only when the environment variable is what
 * `num` actually takes. A variable that is set to something that is not a number is not used, so it is "default".
 */
export function settingSourceWithoutRuntime(env: Env, name: SettingName): "env" | "default" {
  const def: SettingDef = SETTINGS[name];
  const value = def.env ? (env[def.env] as string | undefined) : undefined;
  return value !== undefined && value.trim() !== "" && Number.isFinite(Number(value)) ? "env" : "default";
}

/** The number in force. */
export async function setting(env: Env, name: SettingName): Promise<number> {
  const stored = await storedSettings(env);
  return stored[name] ?? settingWithoutRuntime(env, name);
}

/**
 * The stored words, all of them out of one read of the row (or of what this process remembers of it): undefined
 * for a name with none, and the caller then takes what the environment gives. Words that belong together (a model
 * and its effort) are taken from one answer of this, never from two calls: what the process remembers may run out
 * between two calls, and the second would then come from a newer row than the first.
 */
export async function textSettings(env: Env): Promise<Partial<Record<TextSettingName, string>>> {
  return storedSettings(env);
}

// True while the row's text is still `?N` (`raw` of loadSettingsRow; no row and `null` are the same).
const UNCHANGED = (n: number) => `(SELECT value FROM core_state WHERE key = '${SETTINGS_KEY}') IS ?${n}`;

/**
 * The statements of one save, for one batch (one transaction): the audit entry, then the row. Both carry the same
 * condition, that the row is still the text the caller read (`raw`), so that a save made in between is not
 * overwritten with numbers computed from the older row: then neither statement does anything. `settingsWereSaved`
 * reads from the batch's result which of the two happened. The row is always written whole.
 */
export function saveSettingsStatements(env: Env, raw: string | null, stored: StoredSettings, audit: { id: string; action: string; target: string; detail: string }): D1PreparedStatement[] {
  const t = now();
  return [
    env.DB.prepare(`INSERT INTO admin_audit (id, at, action, target, detail, source) SELECT ?1, ?2, ?3, ?4, ?5, 'core' WHERE ${UNCHANGED(6)}`)
      .bind(audit.id, t, audit.action, audit.target, audit.detail, raw),
    env.DB.prepare(`INSERT INTO core_state (key, value, updated_at) SELECT ?1, ?2, ?3 WHERE ${UNCHANGED(4)} ON CONFLICT (key) DO UPDATE SET value = ?2, updated_at = ?3`)
      .bind(SETTINGS_KEY, JSON.stringify(stored), t, raw),
  ];
}

/** Whether the batch of saveSettingsStatements stored the row (false: somebody else saved since the row was read). */
export function settingsWereSaved(results: D1Result[]): boolean {
  return (results[1]?.meta.changes ?? 0) > 0;
}

export function settingsSaved(env: Env, stored: StoredSettings): void {
  cache.set(env.DB, { at: now(), stored: { ...stored } });
}
