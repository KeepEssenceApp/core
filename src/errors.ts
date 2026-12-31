// One error shape for the whole core: { "error": { "code", "message" } }.
// `code` is one of the contract's x-error-codes; `message` is written for the user in zh or en.
export type Lang = "zh" | "en";
export type Text = { zh: string; en: string };

export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "key_revoked"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "gone"
  | "too_large"
  | "unsupported_type"
  | "rate_limited"
  | "not_invited"
  | "last_manager"
  | "claim_lost"
  | "invalid_result"
  | "idempotency_key_required"
  | "server_error";

export const DEFAULT_TEXTS: Record<ErrorCode, Text> = {
  bad_request: { zh: "请求格式不对，或有字段超出范围。", en: "The request is malformed or a field is out of range." },
  unauthorized: { zh: "没有凭据，或凭据无效、已撤销、已过期。", en: "No credential, or it is unknown, revoked or expired." },
  // The one sentence a revoked key is told (core#250), word for word as the technical specification gives it
  // (chapter 12.7). Nothing is put after it, on the assistant endpoint either: whoever holds the key is connected
  // the right way and needs a new key. It is the one sentence here that names the product.
  key_revoked: { zh: "这把钥匙已经被它的主人在 KeepEssence 里撤掉了。请向对方要一把新的。", en: "This key was revoked by its owner in KeepEssence. Ask them for a new key." },
  forbidden: { zh: "这个凭据的权限不允许这样做。", en: "This credential's permission does not allow this." },
  not_found: { zh: "没有这个东西。", en: "There is no such thing." },
  conflict: { zh: "这个请求和当前状态冲突。", en: "The request conflicts with the current state." },
  gone: { zh: "它已经不在了。", en: "It is no longer available." },
  // Every `too_large` is one file over the contract's `asset_max_bytes`, and the sentence names that limit: when the
  // limit changes, the number here changes with it (test/refusal-sentences.test.ts holds the two together).
  too_large: { zh: "这个文件太大了，最大能存 3 MB。", en: "This file is too large. Files can be up to 3 MB." },
  unsupported_type: { zh: "文件头和允许的类型不符。", en: "The file header does not match an allowed type." },
  rate_limited: { zh: "请求太多，请稍后再试。", en: "Too many requests. Try again later." },
  not_invited: { zh: "这个邮箱不在邀请名单里。", en: "This email is not on the invitation list." },
  last_manager: {
    zh: "最后一台管理档的设备不能降档，也不能撤销。",
    en: "The last device with the manage tier cannot be lowered or revoked.",
  },
  claim_lost: { zh: "认领已过期，这份活已被别的助手认领。", en: "The claim expired and the work was claimed by someone else." },
  invalid_result: { zh: "交回的结果不符合要求的字段。", en: "A submitted result does not follow the required fields." },
  idempotency_key_required: { zh: "缺少 Idempotency-Key 请求头。", en: "The Idempotency-Key header is missing." },
  server_error: { zh: "核心出了问题。", en: "Something went wrong in the core." },
};

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  key_revoked: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  gone: 410,
  too_large: 413,
  unsupported_type: 415,
  rate_limited: 429,
  not_invited: 404,
  last_manager: 409,
  claim_lost: 409,
  invalid_result: 400,
  idempotency_key_required: 400,
  server_error: 500,
};

export class ApiError extends Error {
  readonly status: number;
  headers: Record<string, string> = {};
  constructor(
    readonly code: ErrorCode,
    readonly detail?: Text,
    status?: number,
  ) {
    super(detail?.en ?? DEFAULT_TEXTS[code].en);
    this.status = status ?? STATUS[code];
  }
  text(lang: Lang): string {
    return (this.detail ?? DEFAULT_TEXTS[this.code])[lang];
  }
  body(lang: Lang): { error: { code: string; message: string } } {
    return { error: { code: this.code, message: this.text(lang) } };
  }
}

export function err(code: ErrorCode, zh?: string, en?: string): ApiError {
  return new ApiError(code, zh !== undefined && en !== undefined ? { zh, en } : undefined);
}

/**
 * A weight of `Accept-Language` as the standard writes it (RFC 9110, section 12.4.2):
 *   weight = OWS ";" OWS "q=" qvalue
 *   qvalue = ( "0" [ "." 0*3DIGIT ] ) / ( "1" [ "." 0*3("0") ] )
 * `0`, `1`, `0.9`, `1.000`. The `q` is of either case, as every literal of that grammar is.
 */
const WEIGHT = /^q=(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/i;

/** Without the optional whitespace of the standard at its ends: spaces and tabs, and nothing else. */
const ows = (s: string) => s.replace(/^[ \t]+|[ \t]+$/g, "");

/**
 * What stands after a tag, each piece between two `;` without the whitespace at its ends. Nothing: 1. One weight
 * as the standard writes it: that weight. Anything else: `null`, and the tag counts as not written (core#229). That
 * is a `q` written any other way (`q=much`, `q=`, `q=2`, `q=-1`, `q=1.5`, `q=.5`, `q=0.1234`, `q=1e-1`, `q=0x1`,
 * `q = 0.1`, `q= 0.1`, `q=0.5x`), a second parameter (`q=0.5;q=1`), and a parameter that is no `q` (`foo=bar`).
 */
function weightOf(after: string[]): number | null {
  if (after.length === 0) return 1;
  const written = after.length === 1 ? WEIGHT.exec(after[0]!) : null;
  return written ? Number(written[1]) : null;
}

/**
 * The language of a request (core#226; the contract's one rule, `info.description`). `Accept-Language` names zh or
 * en: that one; when it names both, the one with the higher `q`, and of two with the same `q` the one listed first.
 * It names neither, or there is none: `fallback`, which is the language of the account once it is known whose the
 * request is, and English until then and for a request nobody is behind.
 * A tag without `q` has 1. `q=0` says the language is not wanted, so that tag names nothing. A tag followed by
 * anything that is not one weight as the standard writes it counts as not written (core#229): what is written
 * wrong does not outweigh what is written right, so `en;q=0.9, zh;q=much` is English, and `zh;q=much` alone names
 * nothing.
 * This is the one place where `Accept-Language` is read: every path picks its language here, the plain request
 * (`run` in `app.ts`), the assistant endpoint (`handleMcp` in `mcp.ts`) and the answers given before either.
 */
export function pickLang(header: string | null | undefined, fallback: Lang = "en"): Lang {
  if (!header) return fallback;
  let best: Lang | null = null;
  let bestQ = 0;
  for (const part of header.split(",")) {
    const [tag, ...after] = part.split(";");
    // How a tag is told to be zh or en is as it was.
    const named = tag!.trim().toLowerCase();
    const lang: Lang | null = named.startsWith("zh") ? "zh" : named.startsWith("en") ? "en" : null;
    if (!lang) continue;
    const q = weightOf(after.map(ows));
    // Not one weight as the standard writes it: the tag is passed over, as if it had not been written.
    if (q === null) continue;
    // Strictly higher only: of two with the same `q` the one listed first stays.
    if (q > bestQ) {
      best = lang;
      bestQ = q;
    }
  }
  return best ?? fallback;
}
