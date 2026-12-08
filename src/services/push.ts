// Web Push with WebCrypto only: VAPID (ES256 JWT, RFC 8292) and payload encryption
// (aes128gcm, RFC 8291 / RFC 8188).
import { MINUTE, now } from "../clock";
import { outbound, type Env } from "../env";
import { b64url, fromB64url } from "../util";

const enc = new TextEncoder();

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bits: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bits));
}

/** Encrypts `payload` for one subscription. Returns the request body. */
export async function encryptPayload(payload: Uint8Array, p256dh: string, auth: string): Promise<Uint8Array> {
  const uaPublic = fromB64url(p256dh);
  const authSecret = fromB64url(auth);
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const local = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", local.publicKey)) as ArrayBuffer);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey } as any, local.privateKey, 256));
  const ikm = await hkdf(authSecret, secret, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 128);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 96);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(payload, new Uint8Array([2]))));
  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, cipher);
}

/**
 * How long one signed JWT is used for a push service before another is signed. Apple: "Don't refresh your JWT
 * more frequently than once per hour." Its `exp` is 12 hours after the signing, so it is far from over at 50 minutes.
 */
export const VAPID_REUSE_MS = 50 * MINUTE;

// One header per push service (its origin) and server key, in this process's memory only: never stored, and a
// process that starts signs anew.
const signedHeaders = new Map<string, { header: string; signedAt: number }>();

/** The VAPID header for this endpoint's push service: the one signed less than 50 minutes ago, or a new one. */
export async function vapidHeader(env: Env, endpoint: string): Promise<string> {
  const origin = new URL(endpoint).origin;
  const sub = env.APP_ORIGIN?.startsWith("https://") ? env.APP_ORIGIN : "mailto:admin@localhost.invalid";
  const cacheKey = `${origin}|${env.VAPID_PUBLIC_KEY}|${sub}`;
  const t = now();
  const kept = signedHeaders.get(cacheKey);
  if (kept && t >= kept.signedAt && t - kept.signedAt < VAPID_REUSE_MS) return kept.header;
  const header = await signVapidHeader(env, origin, sub);
  for (const [k, v] of signedHeaders) if (t < v.signedAt || t - v.signedAt >= VAPID_REUSE_MS) signedHeaders.delete(k);
  signedHeaders.set(cacheKey, { header, signedAt: t });
  return header;
}

async function signVapidHeader(env: Env, origin: string, sub: string): Promise<string> {
  const publicKey = env.VAPID_PUBLIC_KEY!;
  const point = fromB64url(publicKey);
  const jwk = {
    kty: "EC",
    crv: "P-256",
    d: env.VAPID_PRIVATE_KEY!,
    x: b64url(point.slice(1, 33)),
    y: b64url(point.slice(33, 65)),
  };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(
    enc.encode(JSON.stringify({ aud: origin, exp: Math.floor(now() / 1000) + 12 * 3600, sub })),
  );
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${head}.${claims}`));
  return `vapid t=${head}.${claims}.${b64url(signature)}, k=${publicKey}`;
}

/**
 * The most bytes of JSON one push message can carry. A push service has to take 4096 bytes of
 * request body (RFC 8030) and some take no more; of those, 86 are the header of the encrypted
 * content (salt, record size, key) and 17 the padding delimiter and the tag of its one record.
 */
export const PUSH_MESSAGE_MAX_BYTES = 4096 - 86 - 17;

/**
 * `refused`: the push service answered that it does not take this registration or our key, and will not until
 * something is changed: a 4xx other than 404 / 410 (`gone`), 413 and 429. `failed`: this one did not go out and
 * nothing says the registration is at fault: no answer was had, or the answer was a 5xx (the push service's own
 * trouble), 429 (sent too fast, RFC 8030) or 413 (this message is too large).
 */
export type PushOutcome = "sent" | "gone" | "refused" | "failed" | "off";

export async function sendPush(
  env: Env,
  target: { endpoint: string; p256dh: string; auth: string },
  message: unknown,
): Promise<PushOutcome> {
  if (!env.VAPID_PRIVATE_KEY || !env.VAPID_PUBLIC_KEY) return "off";
  try {
    const body = await encryptPayload(enc.encode(JSON.stringify(message)), target.p256dh, target.auth);
    const response = await outbound(env, target.endpoint, {
      method: "POST",
      headers: {
        authorization: await vapidHeader(env, target.endpoint),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: "86400",
        urgency: "normal",
      },
      body,
    });
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel().catch(() => {});
      return "gone";
    }
    if (response.ok) {
      await response.body?.cancel().catch(() => {});
      return "sent";
    }
    // Say why in the log (the push service's own words, never the message): a refused push is
    // otherwise invisible.
    const reason = (await response.text().catch(() => "")).slice(0, 300);
    console.warn(`push refused: ${response.status} by ${new URL(target.endpoint).host}: ${reason}`);
    const status = response.status;
    return status >= 400 && status < 500 && status !== 413 && status !== 429 ? "refused" : "failed";
  } catch (e) {
    console.warn("push failed before it was answered", e instanceof Error ? e.message : e);
    return "failed";
  }
}
