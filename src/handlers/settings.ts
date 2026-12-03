// Settings, the assistant list, and the public calendar image.
import { DAY, now } from "../clock";
import { LIMITS, type Env } from "../env";
import { err } from "../errors";
import { addMonths, localDay, validTimezone } from "../time";
import { NO_CONTENT, ok, type AssistantRow, type Cx, type Handler, type Step, type UserRow } from "../types";
import { iso, newId, parseJson, randomToken, sha256Hex } from "../util";
import { getUser, hasConnectCredential, listAssistants, revokeAssistant } from "../services/accounts";
import { rateLimit } from "../services/guard";
import { calendarMonth, type CalendarMonth } from "./reading";

function settingsView(user: UserRow, origin: string, manage: boolean) {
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
  };
}

export const getSettings: Handler = async (cx) => ok(settingsView(cx.user!, cx.origin, cx.device!.tier === "manage"));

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
  return ok(settingsView(await getUser(cx.env, user.id), cx.origin, true));
};

/** A new address; the old one stops working at once. */
export const rotateCalendarImage: Handler = async (cx) => {
  await cx.env.DB.prepare("UPDATE users SET calendar_secret = ? WHERE id = ?").bind(randomToken(24), cx.user!.id).run();
  return ok(settingsView(await getUser(cx.env, cx.user!.id), cx.origin, true));
};

// ---------------------------------------------------------------- assistants

export function assistantView(a: AssistantRow) {
  return {
    id: a.id,
    name: a.name,
    kind: a.kind,
    steps: stepsOf(a),
    // An assistant the user made is theirs, not one of ours: it is told apart by its instructions.
    built_in: a.built_in !== null && a.built_in !== "made",
    connected_at: iso(a.connected_at),
    last_seen_at: iso(a.last_seen_at),
    runs_at: a.runs_at,
    fixed_credential: hasConnectCredential(a),
    instructions: a.built_in === "made" ? (a.instructions ?? "") : null,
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

const NAME_TAKEN = () => err("conflict", "已经有一只助手叫这个名字。", "Another assistant already has this name.");

/**
 * The user makes an assistant of their own that answers in the product with the core's model: a name and their
 * instructions for it. Nothing is connected: no credential, no steps, no work to fetch (so D9 and B8 do not come into it).
 */
export const createAssistant: Handler = async (cx) => {
  const user = cx.user!;
  const name = String(cx.body.name).trim();
  const instructions = String(cx.body.instructions).trim();
  if (!name) throw err("bad_request", "名字是空的。", "The name is empty.");
  if (!instructions) throw err("bad_request", "说明是空的。", "The instructions are empty.");
  const made = await cx.env.DB.prepare("SELECT COUNT(*) AS n FROM assistants WHERE user_id = ? AND built_in = 'made' AND revoked_at IS NULL").bind(user.id).first<{ n: number }>();
  if ((made?.n ?? 0) >= LIMITS.made_assistants_max) {
    throw err("conflict", `最多建 ${LIMITS.made_assistants_max} 只助手，先删掉一只。`, `At most ${LIMITS.made_assistants_max} assistants can be made. Remove one first.`);
  }
  const id = newId("ast");
  try {
    await cx.env.DB.prepare(
      "INSERT INTO assistants (id, user_id, name, kind, steps, built_in, instructions, connected_at) VALUES (?, ?, ?, 'chat', '[]', 'made', ?, ?)",
    ).bind(id, user.id, name, instructions, now()).run();
  } catch (e) {
    if (String(e).includes("UNIQUE")) throw NAME_TAKEN();
    throw e;
  }
  const row = await cx.env.DB.prepare("SELECT * FROM assistants WHERE id = ? AND user_id = ?").bind(id, user.id).first<AssistantRow>();
  return { status: 201, body: assistantView(row!) };
};

export const listAssistantsHandler: Handler = async (cx) => {
  const assistants = (await listAssistants(cx.env, cx.user!.id)).filter((a) => a.built_in !== "dispatch");
  return ok({ assistants: assistants.map(assistantView), connect_url: `${cx.origin}/mcp` });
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
  const statements: D1PreparedStatement[] = [];
  if (cx.body.steps !== undefined) {
    const steps = [...new Set<Step>(cx.body.steps)];
    if (a.built_in === "made") throw err("conflict", "自己建的助手只在产品里回答，没有可改的步骤。", "An assistant you made only answers in the product. It has no steps to change.");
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
  if (cx.body.name !== undefined && cx.body.name.trim() !== a.name) {
    a.name = cx.body.name.trim();
    statements.push(cx.env.DB.prepare("UPDATE assistants SET name = ? WHERE id = ? AND user_id = ?").bind(a.name, a.id, user.id));
  }
  if (cx.body.instructions !== undefined) {
    if (a.built_in !== "made") throw err("conflict", "只有自己建的助手有说明可改。", "Only an assistant you made has instructions to change.");
    const instructions = String(cx.body.instructions).trim();
    if (!instructions) throw err("bad_request", "说明是空的。", "The instructions are empty.");
    a.instructions = instructions;
    statements.push(cx.env.DB.prepare("UPDATE assistants SET instructions = ? WHERE id = ? AND user_id = ?").bind(instructions, a.id, user.id));
  }
  if (statements.length > 0) {
    try {
      await cx.env.DB.batch(statements);
    } catch (e) {
      if (String(e).includes("UNIQUE")) throw NAME_TAKEN();
      throw e;
    }
  }
  return ok(assistantView(a));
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
