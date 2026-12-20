// Settings, the assistant list, and the public calendar image.
import { DAY, now } from "../clock";
import { LIMITS, type Env } from "../env";
import { err } from "../errors";
import { addMonths, localDay, validTimezone } from "../time";
import { NO_CONTENT, ok, type AssistantRow, type Cx, type Handler, type Step, type UserRow } from "../types";
import { iso, newId, parseJson, randomToken, sha256Hex } from "../util";
import { getUser, givenName, hasConnectCredential, listAssistants, revokeAssistant } from "../services/accounts";
import { storageOf } from "../services/assets";
import { rateLimit } from "../services/guard";
import type { KeyRow } from "../services/keys";
import { renameMadeKey } from "./keys";
import { calendarMonth, type CalendarMonth } from "./reading";

/**
 * `storage` is how much of the quota is in use, for both tiers: the bytes the quota check counts (storageOf), read
 * as the answer is made, and the quota. Not capped: what is used can be more than the quota. Read-only, and not in
 * the export.
 */
async function settingsView(env: Env, user: UserRow, origin: string, manage: boolean) {
  const { used } = await storageOf(env, user.id);
  return {
    rules: user.rules,
    preference: user.preference,
    expiry_options: parseJson<number[]>(user.expiry_options, LIMITS.expiry_options_default),
    notify: user.notify === 1,
    timezone: user.timezone,
    lang: user.lang,
    always_my_language: user.always_my_language === 1,
    // The account's email, for the manage tier only: the web asks for it before deleting the account.
    ...(manage ? { email: user.email } : {}),
    roles: { analysis: user.role_analysis, digest: user.role_digest, deep_read: user.role_deep_read, deep_dive: user.role_deep_dive },
    calendar_image: {
      enabled: user.calendar_enabled === 1,
      // The address is only shown to the manage tier.
      url: manage && user.calendar_enabled === 1 && user.calendar_secret ? `${origin}/c/${user.calendar_secret}.svg` : null,
    },
    storage: { used_bytes: used, quota_bytes: LIMITS.storage_quota_bytes },
  };
}

export const getSettings: Handler = async (cx) => ok(await settingsView(cx.env, cx.user!, cx.origin, cx.device!.tier === "manage"));

function stepsOf(a: AssistantRow): Step[] {
  return parseJson<Step[]>(a.steps, []);
}

/** Who may be the default for a step: analysis, digest and deep read need a scheduled assistant with that step. */
function roleProblem(role: string, a: AssistantRow | undefined): boolean {
  if (!a || a.built_in === "dispatch" || !stepsOf(a).includes(role as Step)) return true;
  return role !== "deep_dive" && a.kind !== "scheduled";
}

export const updateSettings: Handler = async (cx) => {
  const user = cx.user!;
  const b = cx.body;
  const sets: string[] = [];
  const values: unknown[] = [];
  const set = (column: string, value: unknown) => {
    sets.push(`${column} = ?`);
    values.push(value);
  };
  if (b.rules !== undefined) set("rules", b.rules);
  if (b.expiry_options !== undefined) set("expiry_options", JSON.stringify([...new Set<number>(b.expiry_options)].sort((x, y) => x - y)));
  if (b.notify !== undefined) set("notify", b.notify ? 1 : 0);
  if (b.lang !== undefined) set("lang", b.lang);
  if (b.always_my_language !== undefined) set("always_my_language", b.always_my_language ? 1 : 0);
  if (b.timezone !== undefined) {
    if (!validTimezone(b.timezone)) throw err("bad_request", "不认识这个时区。", "Unknown time zone.");
    set("timezone", b.timezone);
  }
  if (b.roles !== undefined) {
    const assistants = await listAssistants(cx.env, user.id);
    for (const role of ["analysis", "digest", "deep_read", "deep_dive"] as const) {
      const id = b.roles[role];
      if (id === undefined) continue;
      if (id !== null && roleProblem(role, assistants.find((a) => a.id === id))) {
        throw err("bad_request", `这只助手不能做这一步：${role}。`, `This assistant cannot be the one for ${role}.`);
      }
      set(`role_${role}`, id);
    }
  }
  if (b.calendar_image_enabled !== undefined) {
    set("calendar_enabled", b.calendar_image_enabled ? 1 : 0);
    if (b.calendar_image_enabled && !user.calendar_secret) set("calendar_secret", randomToken(24));
  }
  if (sets.length > 0) {
    const statements = [cx.env.DB.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).bind(...values, user.id)];
    // Turning notifications off also drops what was waiting to be sent.
    if (b.notify === false) statements.push(cx.env.DB.prepare("DELETE FROM notify_batches WHERE user_id = ?").bind(user.id));
    await cx.env.DB.batch(statements);
  }
  return ok(await settingsView(cx.env, await getUser(cx.env, user.id), cx.origin, true));
};

/** A new address; the old one stops working at once. */
export const rotateCalendarImage: Handler = async (cx) => {
  await cx.env.DB.prepare("UPDATE users SET calendar_secret = ? WHERE id = ?").bind(randomToken(24), cx.user!.id).run();
  return ok(await settingsView(cx.env, await getUser(cx.env, cx.user!.id), cx.origin, true));
};

// ---------------------------------------------------------------- assistants

/** What else a list says of an assistant, beside its own row (core#186). */
export interface AssistantExtra {
  /** The `analyzer` key it stands for. */
  key?: Pick<KeyRow, "id" | "name" | "last_used_at"> | null;
  clientName?: string | null;
  status?: "in_use" | "renewal_only" | "ended";
}

export function assistantView(a: AssistantRow, extra: AssistantExtra = {}) {
  const key = extra.key ?? null;
  return {
    id: a.id,
    // The assistant of a key is listed under the key's name.
    name: key?.name ?? a.name,
    kind: a.kind,
    steps: stepsOf(a),
    built_in: a.built_in !== null,
    connected_at: iso(a.connected_at),
    last_seen_at: iso(key ? key.last_used_at : a.last_seen_at),
    runs_at: a.runs_at,
    // Whether it stands for a key is what the table of keys says. A key's assistant looks like one with a connect
    // credential by its own row (not built in, no client), and is none.
    fixed_credential: key === null && hasConnectCredential(a),
    key_id: key?.id ?? null,
    client_name: extra.clientName ?? null,
    status: extra.status ?? "in_use",
  };
}

/** The key an assistant stands for, when it stands for one that works. */
async function keyOf(env: Env, a: Pick<AssistantRow, "id" | "user_id">): Promise<KeyRow | null> {
  return env.DB.prepare("SELECT * FROM keys WHERE assistant_id = ? AND user_id = ? AND revoked_at IS NULL").bind(a.id, a.user_id).first<KeyRow>();
}

/** One assistant with what a list says of it: its key, the name its own side gave, whether it can still come. */
async function assistantExtra(env: Env, a: AssistantRow): Promise<AssistantExtra> {
  const key = await keyOf(env, a);
  if (key || a.built_in !== null) return { key, clientName: null, status: "in_use" };
  const [client, access, refresh] = await env.DB.batch<any>([
    env.DB.prepare("SELECT client_name FROM oauth_clients WHERE client_id = ?").bind(a.client_id),
    env.DB.prepare("SELECT 1 AS yes FROM oauth_access WHERE assistant_id = ? AND user_id = ? AND expires_at > ? LIMIT 1").bind(a.id, a.user_id, now()),
    // One that was exchanged already is kept for a while and opens nothing more: it is not one the assistant holds.
    env.DB.prepare("SELECT 1 AS yes FROM oauth_refresh WHERE assistant_id = ? AND user_id = ? AND rotated_at IS NULL LIMIT 1").bind(a.id, a.user_id),
  ]);
  return {
    key: null,
    clientName: (client.results[0]?.client_name as string | null | undefined) ?? null,
    status: access.results.length > 0 ? "in_use" : refresh.results.length > 0 ? "renewal_only" : "ended",
  };
}

/** Lets a leak scanner recognise a connect credential: the prefix, then 32 random bytes in base64url (43 characters). */
export const CONNECT_CREDENTIAL_PREFIX = "ke_";

/**
 * "Until revoked." A connect credential is not renewed and has no expiry, but it is stored where the
 * hourly access credentials are, whose rows carry one: this instant (the end of the year 9999) is
 * later than any clock, so neither `authAssistant` nor the hourly clean-up ever takes it for expired.
 */
export const CONNECT_CREDENTIAL_EXPIRES_AT = Date.UTC(9999, 11, 31, 23, 59, 59);

/**
 * The fallback way to connect: an assistant the user runs themselves that can only be given a fixed
 * request header. Creates the assistant and its one connect credential together. The credential is
 * in this response only: the core keeps its hash, and nothing here logs it or puts it in an error.
 */
export const createConnectCredential: Handler = async (cx) => {
  const user = cx.user!;
  const name = String(cx.body.name ?? "").trim();
  if (!name) throw err("bad_request", "要给助手起个名字。", "A name for the assistant is required.");
  const kind: "scheduled" | "chat" = cx.body.kind;
  // The rules of the allow page: no triage, a chat assistant only deep dives, at least one step.
  const steps = [...new Set<Step>(cx.body.steps)];
  if (steps.includes("triage")) throw err("bad_request", "初筛由内置的分派助手做。", "Triage is done by the built-in dispatch assistant.");
  if (kind === "chat" && steps.some((s) => s !== "deep_dive")) throw err("bad_request", "对话型助手只能深挖。", "A chat assistant can only deep dive.");
  if (steps.length === 0) throw err("bad_request", "至少要允许一步。", "At least one step must be allowed.");
  const taken = err("conflict", "已经有一只助手叫这个名字。", "Another assistant already has this name.");
  // The day's limit counts the attempts that get as far as the issuing below. Asked first, so that a name already
  // in use when asked is refused without counting, like a request that breaks the rules above. What is counted is
  // not given back: the later of two requests that arrive at once with the same new name (409 from the unique
  // index), a batch that fails to write, and a later revocation each keep their place until the next UTC day.
  const same = await cx.env.DB.prepare("SELECT 1 FROM assistants WHERE user_id = ? AND name = ? AND revoked_at IS NULL").bind(user.id, name).first();
  if (same) throw taken;
  await rateLimit(cx.env, `connect-credential:${user.id}`, LIMITS.connect_credentials_per_user_per_day, DAY);
  const t = now();
  const row: AssistantRow = {
    id: newId("ast"),
    user_id: user.id,
    name,
    kind,
    steps: JSON.stringify(steps),
    built_in: null,
    client_id: null,
    runs_at: null,
    connected_at: t,
    last_seen_at: null,
    revoked_at: null,
  };
  const credential = CONNECT_CREDENTIAL_PREFIX + randomToken(32);
  try {
    // One batch: there is never an assistant of this kind without its credential, nor the reverse.
    await cx.env.DB.batch([
      cx.env.DB.prepare("INSERT INTO assistants (id, user_id, name, kind, steps, client_id, runs_at, connected_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)").bind(
        row.id,
        user.id,
        name,
        kind,
        row.steps,
        t,
      ),
      cx.env.DB.prepare("INSERT INTO oauth_access (credential_hash, user_id, assistant_id, expires_at) VALUES (?, ?, ?, ?)").bind(
        await sha256Hex(credential),
        user.id,
        row.id,
        CONNECT_CREDENTIAL_EXPIRES_AT,
      ),
    ]);
  } catch (e) {
    // Two requests with the same name at once: the unique index on the name decides.
    if (String(e).includes("UNIQUE")) throw taken;
    throw e;
  }
  return { status: 201, body: { credential, assistant: assistantView(row) }, headers: { "cache-control": "no-store" } };
};

export const listAssistantsHandler: Handler = async (cx) => {
  const assistants = (await listAssistants(cx.env, cx.user!.id)).filter((a) => a.built_in !== "dispatch");
  const views = [];
  for (const a of assistants) views.push(assistantView(a, await assistantExtra(cx.env, a)));
  return ok({ assistants: views, connect_url: `${cx.origin}/mcp` });
};

async function ownAssistant(cx: Cx): Promise<AssistantRow> {
  const a = await cx.env.DB.prepare("SELECT * FROM assistants WHERE id = ? AND user_id = ? AND revoked_at IS NULL AND (built_in IS NULL OR built_in <> 'dispatch')")
    .bind(cx.path.id, cx.user!.id)
    .first<AssistantRow>();
  if (!a) throw err("not_found");
  return a;
}

export const updateAssistant: Handler = async (cx) => {
  const a = await ownAssistant(cx);
  const user = cx.user!;
  const key = await keyOf(cx.env, a);
  if (key) {
    // The assistant of an `analyzer` key. What such a key may do is what the contract marks for its kind, for
    // every key of the kind alike: it cannot be taken away step by step. Its name is the key's name.
    if (cx.body.steps !== undefined) {
      const steps = new Set<Step>(cx.body.steps);
      const has = stepsOf(a);
      if (steps.size !== has.length || has.some((s) => !steps.has(s))) {
        throw err("bad_request", "解读钥匙能做什么是固定的，不能逐步改。", "What an analyzer key may do is fixed; its steps cannot be changed.");
      }
    }
    if (cx.body.name !== undefined && cx.body.name.trim() !== key.name) await renameMadeKey(cx.env, user, key, cx.body.name);
    return ok(assistantView(a, { key, status: "in_use" }));
  }
  // The built-in assistant comes with the product and keeps the name it is stored under (core#212). That name given
  // again, its ends trimmed, is not a rename. Any other one is refused here, before anything else in the request is
  // looked at, so nothing of the request is made. A name with nothing left in it is not another name: it goes on to
  // the rule every name is held to, below.
  if (a.built_in && cx.body.name !== undefined) {
    const asked = cx.body.name.trim();
    if (asked && asked !== a.name) {
      throw err("bad_request", "这是 KeepEssence 自带的助手，名字改不了。", "This assistant comes with KeepEssence. Its name can’t be changed.");
    }
  }
  const statements: D1PreparedStatement[] = [];
  if (cx.body.steps !== undefined) {
    const steps = [...new Set<Step>(cx.body.steps)];
    if (a.built_in) throw err("conflict", "内置助手干哪几步不能改。", "The steps of the built-in assistant cannot be changed.");
    if (steps.length === 0) throw err("conflict", "至少留一步；不想用它就断开。", "Keep at least one step; disconnect the assistant if it should do nothing.");
    if (a.kind === "chat" && steps.some((s) => s !== "deep_dive")) throw err("conflict", "对话型助手只能深挖。", "A chat assistant can only deep dive.");
    if (steps.includes("triage")) throw err("conflict", "初筛由内置的分派助手做。", "Triage is done by the built-in dispatch assistant.");
    a.steps = JSON.stringify(steps);
    statements.push(cx.env.DB.prepare("UPDATE assistants SET steps = ? WHERE id = ? AND user_id = ?").bind(a.steps, a.id, user.id));
    // Steps it lost can no longer default to it.
    for (const role of ["analysis", "digest", "deep_read", "deep_dive"] as const) {
      if (!steps.includes(role)) {
        statements.push(cx.env.DB.prepare(`UPDATE users SET role_${role} = NULL WHERE id = ? AND role_${role} = ?`).bind(user.id, a.id));
      }
    }
  }
  const next = cx.body.name === undefined ? a.name : givenName(cx.body.name);
  if (next !== a.name) {
    a.name = next;
    statements.push(cx.env.DB.prepare("UPDATE assistants SET name = ? WHERE id = ? AND user_id = ?").bind(a.name, a.id, user.id));
  }
  if (statements.length > 0) {
    try {
      await cx.env.DB.batch(statements);
    } catch (e) {
      if (String(e).includes("UNIQUE")) throw err("conflict", "已经有一只助手叫这个名字。", "Another assistant already has this name.");
      throw e;
    }
  }
  return ok(assistantView(a, await assistantExtra(cx.env, a)));
};

export const revokeAssistantHandler: Handler = async (cx) => {
  await revokeAssistant(cx.env, cx.user!, await ownAssistant(cx));
  return NO_CONTENT;
};

// ---------------------------------------------------------------- public calendar image (SVG only)

const THEMES = {
  light: { bg: "#ffffff", ink: "#111111", grey: "#b5b5b5", gold: "#b8892b", text: "#555555" },
  dark: { bg: "#111111", ink: "#f2f2f2", grey: "#5c5c5c", gold: "#d4a63a", text: "#a8a8a8" },
  clear: { bg: "none", ink: "#111111", grey: "#b5b5b5", gold: "#b8892b", text: "#555555" },
};

function monthSvg(cal: CalendarMonth, x0: number, y0: number, cell: number, c: (typeof THEMES)["light"]): string {
  let out = "";
  cal.days.forEach((d, i) => {
    const cx = x0 + (i % 7) * cell + cell / 2;
    const cy = y0 + Math.floor(i / 7) * cell + cell / 2;
    const r = cell * 0.26;
    if (d.mark === "future") {
      // A day to come: a small neutral grey dot, fainter than "nothing saved", with no mark of any kind (A15). Every day of the month has its dot.
      out += `<circle cx="${cx}" cy="${cy}" r="${(r * 0.25).toFixed(1)}" fill="${c.grey}" fill-opacity="0.45"/>`;
      return;
    }
    if (d.mark === "empty") out += `<circle cx="${cx}" cy="${cy}" r="${(r * 0.25).toFixed(1)}" fill="${c.grey}"/>`;
    else if (d.mark === "saved") out += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${c.grey}" stroke-width="1.5"/>`;
    else if (d.mark === "digest_unread") out += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${c.ink}" stroke-width="1.5"/>`;
    else if (d.mark === "digest_read") out += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${c.ink}"/>`;
    else out += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${c.gold}"/>`;
    if (d.day === cal.today) {
      const h = cell * 0.42;
      out += `<rect x="${cx - h}" y="${cy - h}" width="${h * 2}" height="${h * 2}" fill="none" stroke="${c.ink}" stroke-width="0.75"/>`;
    }
  });
  return out;
}

/** GET /c/{secret}.svg — dots and numbers only: no titles, no text, no identity. Off unless the user turned it on. */
export async function calendarImage(env: Env, secret: string, params: URLSearchParams): Promise<Response> {
  const notFound = new Response(null, { status: 404 });
  if (!/^[A-Za-z0-9_-]{16,}$/.test(secret)) return notFound;
  const user = await env.DB.prepare("SELECT * FROM users WHERE calendar_secret = ? AND calendar_enabled = 1 AND suspended_at IS NULL").bind(secret).first<UserRow>();
  if (!user) return notFound;
  const theme = THEMES[(params.get("theme") ?? "light") as keyof typeof THEMES] ?? THEMES.light;
  const year = params.get("range") === "year";
  const counts = params.get("counts") !== "0";
  const current = localDay(now(), user.timezone).slice(0, 7);
  const months = year ? Array.from({ length: 12 }, (_, i) => addMonths(current, i - 11)) : [current];
  const cals: CalendarMonth[] = [];
  for (const m of months) cals.push(await calendarMonth(env, user, m));
  const cell = year ? 12 : 32;
  const pad = year ? 10 : 16;
  const gap = year ? 10 : 0;
  const monthW = cell * 7;
  const gridH = cell * 6;
  const width = pad * 2 + monthW * cals.length + gap * (cals.length - 1);
  const height = pad * 2 + gridH + (counts ? 22 : 0);
  let body = theme.bg === "none" ? "" : `<rect width="${width}" height="${height}" fill="${theme.bg}"/>`;
  cals.forEach((cal, i) => {
    body += monthSvg(cal, pad + i * (monthW + gap), pad, cell, theme);
  });
  if (counts) {
    const total = cals.reduce((t, c) => ({ saved: t.saved + c.counts.saved, digests: t.digests + c.counts.digests, read: t.read + c.counts.read, notes: t.notes + c.counts.notes }), {
      saved: 0,
      digests: 0,
      read: 0,
      notes: 0,
    });
    // Numbers only, each next to the kind of dot it counts.
    const y = pad + gridH + 14;
    const parts: [string, number][] = [
      [`<circle cx="0" cy="-4" r="4" fill="none" stroke="${theme.grey}" stroke-width="1.5"/>`, total.saved],
      [`<circle cx="0" cy="-4" r="4" fill="none" stroke="${theme.ink}" stroke-width="1.5"/>`, total.digests],
      [`<circle cx="0" cy="-4" r="4" fill="${theme.ink}"/>`, total.read],
      [`<circle cx="0" cy="-4" r="4" fill="${theme.gold}"/>`, total.notes],
    ];
    parts.forEach(([dot, n], i) => {
      body += `<g transform="translate(${pad + 6 + i * 52},${y})">${dot}<text x="10" y="0" font-family="ui-monospace,Menlo,monospace" font-size="11" fill="${theme.text}">${n}</text></g>`;
    });
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`;
  return new Response(svg, {
    headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=300", "x-content-type-options": "nosniff", "access-control-allow-origin": "*" },
  });
}
