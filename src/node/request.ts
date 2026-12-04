// The request as the application sees it on Workers, made from the one the Node server received.
//
// On Workers the platform puts the caller's address in `cf-connecting-ip` and nobody else can. On Node that header
// is whatever the sender wrote, so it is rebuilt here from what is actually known:
//
//   not behind a proxy (the default)   the address is the peer of the connection. Every forwarding header the
//                                      client sent is dropped.
//   behind a trusted proxy             the address is `cf-connecting-ip`, the one header taken from the proxy; when
//                                      it is missing, the peer of the connection. `x-forwarded-proto` is kept: it
//                                      says whether the outside connection was HTTPS, not who the caller is.
//
// `x-forwarded-for` and `x-real-ip` are never passed on: the application falls back to `x-forwarded-for` for the
// caller's address (services/guard.ts), and a client can write anything there, proxy or no proxy.

/** Headers that only a proxy may speak for. `cf-connecting-ip` is set again below from what is known. */
const FORWARDING_HEADERS = ["cf-connecting-ip", "x-forwarded-for", "x-real-ip", "forwarded", "true-client-ip"];

export interface Origin {
  /** The address of the other end of the connection, when the server knows it. */
  peer: string | undefined;
  /** True when the only way in is a reverse proxy that sets `cf-connecting-ip` itself (TRUSTED_PROXY=1). */
  trustedProxy: boolean;
}

/**
 * A plain Request (the server's own is a lightweight stand-in that cannot be copied with `new Request(request)`)
 * with the caller's address in `cf-connecting-ip` and, behind a trusted proxy, the outside scheme in the URL.
 */
export function incoming(request: Request, origin: Origin): Request {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  const named = origin.trustedProxy ? headers.get("cf-connecting-ip")?.trim() : undefined;
  for (const name of FORWARDING_HEADERS) headers.delete(name);
  const address = named || origin.peer;
  if (address) headers.set("cf-connecting-ip", address);
  if (origin.trustedProxy) {
    if (headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https") url.protocol = "https:";
  } else {
    headers.delete("x-forwarded-proto");
  }
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  return new Request(url, {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    redirect: "manual",
    signal: request.signal,
    // Node asks for this when the body is a stream.
    ...(hasBody ? { duplex: "half" } : {}),
  } as RequestInit);
}

/**
 * The OUTBOUND variable of the process: "off" or "on", on when it is not set. Anything else is an error, so that
 * a misspelt "off" stops the server instead of leaving it on.
 */
export function outboundSwitch(value: string | undefined): "on" | "off" {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "" || v === "on") return "on";
  if (v === "off") return "off";
  throw new Error(`OUTBOUND must be "on" or "off", not ${JSON.stringify(value)}`);
}
