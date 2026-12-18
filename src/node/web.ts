// The web app on Node: what the `WEB` binding is on Workers.
//
// On Workers, `WEB` is the service `keepessence-web`: a Worker with no code of its own, only static assets
// (`[assets] directory = "./dist"`, `not_found_handling = "single-page-application"`, everything else left at the
// platform's defaults, no `_headers`, no `_redirects`). src/index.ts hands it every request that is not the
// core's own. Here the same requests are answered from a directory, with the rules of the platform's asset
// server (workers-sdk, packages/workers-shared/asset-worker/src/handler.ts; the names below are its names):
//
//   html_handling "auto-trailing-slash"   /index.html and /index go to / (307); /foo.html goes to /foo; a folder
//                                         with an index.html is served at /foo/ and /foo goes there
//   not_found_handling "single-page-..."  a path that names no file is answered with /index.html, status 200
//                                         (not under /assets/: see below)
//   paths                                 decoded, runs of "/" made one, then encoded again; when that differs
//                                         from what was asked, a 307 to the encoded form (query kept)
//   methods                               GET and HEAD; anything else 405 with no body
//   headers                               ETag, Content-Type, and `Cache-Control: public, max-age=0,
//                                         must-revalidate` unless the request has Authorization or Range
//   If-None-Match                         304 when it is exactly the ETag or its weak form; lists and * are not read
//   Range                                 not honoured: the whole file, status 200
//
// The directory is read once, when the server starts, and kept in memory: like a deploy of the Worker, what is
// served is one version of the app as a whole. Files changed on disk afterwards are not seen until a restart.
//
// Two things are not the same as on Workers, on purpose:
//   /assets/…        a path under /assets/ that names no file is answered 404, with no body and `Cache-Control:
//                    no-store`, not with /index.html. Every file there has the hash of its content in its name, so
//                    such a path is a file of another version of the app, never a page: an answer of 200 and
//                    text/html made a missing file look served to whoever checked a release. The web app's own
//                    page treats both answers alike (it asks for the page again, once). no-store, because a cache
//                    in front may otherwise keep a 404 for a file name that the next version does have.
//   /.name           a path with a part that starts with a dot (/.name, /.folder/file, /a/.b) is answered the same
//                    404, not with /index.html and not with a file: no page of the app has such an address, and
//                    a file of that kind is not for reading. One folder is read as before, /.well-known/: a file
//                    that is there is served; a path there that names no file is the same 404, since whoever
//                    asks there asks for a file, never for a page.
//
// Three things are not the same as on Workers, by necessity:
//   ETag             the platform's is its own hash of the file (BLAKE3 of the content and the extension, 32 hex
//                    digits). Here: the first 32 hex digits of the SHA-256 of the same two. Same form, another
//                    value; a browser checks each file again once after the move.
//   CF-Cache-Status  set by the platform's cache. Not set here.
//   Content-Type     of a name with no known type: none on the platform, "application/octet-stream" here (see
//                    contentTypeOf).
// Compression is not done here either, as it is not done by the asset server: Cloudflare's edge does it, in front
// of both.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { extname, join, sep } from "node:path";
import mime from "mime";

const CACHE_CONTROL = "public, max-age=0, must-revalidate";

/** Under it, a path that names no file is 404: the files there are named after their content. */
const HASHED_FILES = "/assets/";

/** The one folder with a dot at the start of its name whose files are served. */
const WELL_KNOWN = "/.well-known/";

/** Whether a part of the path, decoded, starts with a dot. */
function hasDotPart(pathname: string): boolean {
  return pathname.split("/").some((part) => part.startsWith("."));
}

/** What a version in version.json may look like: 1.12.15, 1.13.0-beta.2, 0.0.0-development. */
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;

/**
 * Files that configure the asset server on Workers and are never served. This server implements none of them, so
 * a directory that has one is refused: the app would behave differently from what the file says.
 */
const CONFIG_FILES = ["_headers", "_redirects", ".assetsignore", "_worker.js"];

interface Asset {
  /** Of the content and the extension together: two files with one ETag have one type as well. */
  eTag: string;
  contentType: string;
  content: Uint8Array<ArrayBuffer>;
}

type Intent = { asset: { eTag: string }; redirect: null; fallback?: true } | { asset: null; redirect: string } | null;

/** What a file is sent as when the table has no type for its name: a browser stores it, it does not show it. */
const NO_KNOWN_TYPE = "application/octet-stream";

/**
 * wrangler's rule at upload: the type by file name, `charset=utf-8` added to every text type. One thing is not
 * wrangler's: a name the table does not know (LICENSE, a.shortcut, a.plist) is sent as NO_KNOWN_TYPE.
 *
 * The platform sends no Content-Type at all for such a file: wrangler uploads it as "application/null", which the
 * upload API reads as "send none" (Cloudflare's documentation, Workers > Static Assets > Direct upload and
 * > Headers; workers-sdk, deploy-helpers/src/deploy/helpers/assets.ts), and a browser is left to guess from the
 * content. Sending none is not possible here: the HTTP adapter (@hono/node-server) gives a body without a type
 * "text/plain; charset=UTF-8", and a browser then shows a file that is meant to be downloaded as a page of text.
 */
export function contentTypeOf(name: string): string {
  const type = mime.getType(name);
  if (!type) return NO_KNOWN_TYPE;
  return type.startsWith("text/") && !type.includes("charset") ? `${type}; charset=utf-8` : type;
}

function decodePath(pathname: string): string {
  return pathname
    .split("/")
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    })
    .join("/")
    .replace(/\/+/g, "/");
}

function encodePath(pathname: string): string {
  return pathname
    .split("/")
    .map((part) => {
      try {
        return encodeURIComponent(part);
      } catch {
        return part;
      }
    })
    .join("/");
}

export class WebApp {
  /** By path as the asset server knows it: "/" and the file's path under the directory, not encoded. */
  private readonly assets = new Map<string, Asset>();
  private readonly byETag = new Map<string, Asset>();
  readonly bytes: number;
  /**
   * The version the build says it is: `version` of /version.json, which the web repository's release writes into
   * the dist. Undefined when there is no such file (a build from before that, or made by hand), or when it does
   * not say: the app is served all the same.
   */
  readonly version: string | undefined;

  constructor(dir: string) {
    const root = realpathSync(dir);
    for (const name of CONFIG_FILES) {
      if (statSync(join(root, name), { throwIfNoEntry: false })) {
        throw new Error(`WEB_DIR: ${join(root, name)} is a setting of the Workers asset server that this server does not apply`);
      }
    }
    let bytes = 0;
    // Regular files only, and no symbolic link is followed (wrangler's upload does follow them; the web app's
    // build has none): nothing outside the directory is ever served.
    const walk = (folder: string): void => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const file = join(folder, entry.name);
        if (entry.isDirectory()) walk(file);
        if (!entry.isFile()) continue;
        const content = new Uint8Array(readFileSync(file));
        const asset: Asset = {
          eTag: createHash("sha256").update(content).update("\0").update(extname(entry.name)).digest("hex").slice(0, 32),
          contentType: contentTypeOf(entry.name),
          content,
        };
        this.assets.set(`/${file.slice(root.length + 1).split(sep).join("/")}`, asset);
        this.byETag.set(asset.eTag, asset);
        bytes += content.byteLength;
      }
    };
    walk(root);
    this.bytes = bytes;
    if (!this.assets.has("/index.html")) throw new Error(`WEB_DIR: ${root} has no index.html`);
    this.version = versionOf(this.assets.get("/version.json")?.content);
  }

  get count(): number {
    return this.assets.size;
  }

  private exists(pathname: string): string | null {
    return this.assets.get(pathname)?.eTag ?? null;
  }

  /** `htmlHandlingAutoTrailingSlash` of the asset server, branch for branch. */
  private intent(pathname: string, skipRedirects = false): Intent {
    const serve = (eTag: string): Intent => ({ asset: { eTag }, redirect: null });
    // A redirect to `destination` only when nothing is served there already and it would serve this same file.
    const redirect = (file: string, destination: string): Intent => {
      if (skipRedirects || this.exists(destination)) return null;
      const there = this.intent(destination, true);
      return there?.asset && there.asset.eTag === this.exists(file) ? { asset: null, redirect: destination } : null;
    };
    const cut = (suffix: string) => pathname.slice(0, -suffix.length);
    const exact = this.exists(pathname);
    let found: Intent;
    let eTag: string | null;
    if (pathname.endsWith("/index")) {
      if (exact) return serve(exact);
      if ((found = redirect(`${pathname}.html`, cut("index")))) return found;
      if ((found = redirect(`${cut("/index")}.html`, cut("/index")))) return found;
    } else if (pathname.endsWith("/index.html")) {
      if ((found = redirect(pathname, cut("index.html")))) return found;
      if ((found = redirect(`${cut("/index.html")}.html`, cut("/index.html")))) return found;
    } else if (pathname.endsWith("/")) {
      if ((eTag = this.exists(`${pathname}index.html`))) return serve(eTag);
      if ((found = redirect(`${cut("/")}.html`, cut("/")))) return found;
    } else if (pathname.endsWith(".html")) {
      if ((found = redirect(pathname, cut(".html")))) return found;
      if ((found = redirect(`${cut(".html")}/index.html`, `${cut(".html")}/`))) return found;
    }
    if (exact) return serve(exact);
    if ((eTag = this.exists(`${pathname}.html`))) return serve(eTag);
    if ((found = redirect(`${pathname}/index.html`, `${pathname}/`))) return found;
    // not_found_handling "single-page-application". The constructor made sure there is an /index.html.
    return { asset: { eTag: this.exists("/index.html")! }, redirect: null, fallback: true };
  }

  fetch(request: Request): Response {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const decoded = decodePath(pathname);
    const intent = this.intent(decoded)!;
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") return new Response(null, { status: 405 });
    const destination = encodePath(intent.redirect ?? decoded);
    if (intent.redirect || destination !== pathname) {
      return new Response(null, { status: 307, headers: { location: destination + url.search } });
    }
    const noFile = intent.asset && intent.fallback;
    const notRead = hasDotPart(decoded) && (noFile || !decoded.startsWith(WELL_KNOWN));
    if ((noFile && decoded.startsWith(HASHED_FILES)) || notRead) {
      return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
    }
    const asset = this.byETag.get(intent.asset!.eTag)!;
    const strong = `"${asset.eTag}"`;
    const headers = new Headers({ etag: strong, "content-type": asset.contentType });
    if (!request.headers.has("authorization") && !request.headers.has("range")) headers.set("cache-control", CACHE_CONTROL);
    const ifNoneMatch = request.headers.get("if-none-match") || "";
    if (ifNoneMatch === strong || ifNoneMatch === `W/${strong}`) return new Response(null, { status: 304, headers });
    return new Response(method === "HEAD" ? null : asset.content, { status: 200, headers });
  }
}

function versionOf(content: Uint8Array | undefined): string | undefined {
  if (!content) return undefined;
  try {
    const version = (JSON.parse(new TextDecoder().decode(content)) as { version?: unknown } | null)?.version;
    return typeof version === "string" && VERSION.test(version) ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The web app of `dir` as the binding the core forwards to: only `fetch` is ever called (src/index.ts). `version`
 * is what the build says it is, for the operator's overview (WebApp.version).
 */
export function openWeb(dir: string): Fetcher & { readonly version: string | undefined } {
  const app = new WebApp(dir);
  const version = app.version === undefined ? "" : `version ${app.version}, `;
  console.log(`web app: ${app.count} files, ${app.bytes} bytes, ${version}read from ${realpathSync(dir)}`);
  return { fetch: (input: Request) => Promise.resolve(app.fetch(input)), version: app.version } as unknown as Fetcher & { version: string | undefined };
}
