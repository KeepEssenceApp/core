// The numbers of the built-in assistants that the operator can change while the server runs.
//
// One row of `core_state` (key `assistants.settings`) holds the ones that were set: `{ "analysis_batch": 3 }`.
// A number is read in this order: the runtime setting, then the environment variable, then the default in the code.
// With nothing stored every number is what the environment and the code gave before this file existed, to the digit
// (the environment is still read with `num`, which takes any finite number).
//
// Each process keeps what it read for 30 seconds of the application's clock, per database. The process that handles
// a save sees it at once; another process on the same database sees it within 30 seconds.
//
// A later change adds a number by adding one line to SETTINGS.
import { now, SECOND } from "../clock";
import { num, type Env } from "../env";

export interface SettingDef {
  /** The environment variable that gives the number when no runtime setting does. */
  env: keyof Env & string;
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
  // Daily digests per account per local day. 0 stops the built-in digest.
  digest_per_user_per_day: { env: "DIGEST_PER_USER_PER_DAY", fallback: 1, min: 0, max: 10 },
} satisfies Record<string, SettingDef>;

export type SettingName = keyof typeof SETTINGS;
export const SETTING_NAMES = Object.keys(SETTINGS) as SettingName[];
export type StoredSettings = Partial<Record<SettingName, number>>;

export const SETTINGS_KEY = "assistants.settings";
export const SETTINGS_CACHE_MS = 30 * SECOND;

/** Whether `value` may be stored for `name`: a whole number inside the range. */
export function validSetting(name: SettingName, value: unknown): value is number {
  const def: SettingDef = SETTINGS[name];
  return typeof value === "number" && Number.isInteger(value) && value >= def.min && value <= def.max;
}

// Keyed by the database object: one per process in the server, and two connections opened by one test are two
// "processes". Replaced as a whole by resetSettingsCache (a WeakMap cannot be emptied).
let cache = new WeakMap<object, { at: number; stored: StoredSettings }>();

/** Tests: forget what was read. test/setup.ts calls it before each test. */
export function resetSettingsCache(): void {
  cache = new WeakMap();
}

/** The stored row, read now. Anything in it that is not a known name with a value in range is left out. */
export async function loadStoredSettings(env: Env): Promise<StoredSettings> {
  const row = await env.DB.prepare("SELECT value FROM core_state WHERE key = ?").bind(SETTINGS_KEY).first<{ value: string }>();
  const stored: StoredSettings = {};
  if (!row) return stored;
  try {
    const v = JSON.parse(row.value) as Record<string, unknown> | null;
    if (v && typeof v === "object") for (const name of SETTING_NAMES) if (validSetting(name, v[name])) stored[name] = v[name];
  } catch {
    // A row that is not JSON counts as nothing stored.
  }
  return stored;
}

async function storedSettings(env: Env): Promise<StoredSettings> {
  const hit = cache.get(env.DB);
  const t = now();
  // `t < hit.at`: the clock was set back (tests); what was read "later" is not kept.
  if (hit && t >= hit.at && t - hit.at < SETTINGS_CACHE_MS) return hit.stored;
  const stored = await loadStoredSettings(env);
  cache.set(env.DB, { at: t, stored });
  return stored;
}

/** What the environment and the code give for `name`, without the runtime setting. */
export function settingWithoutRuntime(env: Env, name: SettingName): number {
  const def: SettingDef = SETTINGS[name];
  return num(env[def.env] as string | undefined, def.fallback);
}

/** The number in force. */
export async function setting(env: Env, name: SettingName): Promise<number> {
  const stored = await storedSettings(env);
  return stored[name] ?? settingWithoutRuntime(env, name);
}

/**
 * The statement that stores `stored` as the whole row, for the caller's batch. Call `settingsSaved` after the batch
 * committed, so that this process uses the new values at once.
 */
export function saveSettingsStatement(env: Env, stored: StoredSettings): D1PreparedStatement {
  return env.DB.prepare("INSERT INTO core_state (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT (key) DO UPDATE SET value = ?2, updated_at = ?3")
    .bind(SETTINGS_KEY, JSON.stringify(stored), now());
}

export function settingsSaved(env: Env, stored: StoredSettings): void {
  cache.set(env.DB, { at: now(), stored: { ...stored } });
}
