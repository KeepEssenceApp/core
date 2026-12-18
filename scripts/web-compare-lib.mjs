// How scripts/web-compare.mjs judges one pair of answers: the platform's asset server ("workers") and this
// server ("node") asked the same thing. Kept apart from the script so that test-node/web-compare.test.ts can
// hand it answers that are wrong and see them reported.
//
// An answer is { status, headers, body }: headers as node:http gives them (lower-case names), body a Buffer.

/** What is compared of an answer, as one line. */
export function shown(r, withType = true) {
  const etag = r.headers.etag;
  return JSON.stringify({
    status: r.status,
    location: r.headers.location,
    "content-type": withType ? r.headers["content-type"] : undefined,
    "cache-control": r.headers["cache-control"],
    etag: etag === undefined ? undefined : /^"[0-9a-f]{32}"$/.test(etag) ? '"<32 hex>"' : etag,
    body: `${r.body.length} bytes ${r.body.subarray(0, 24).toString("base64")}`,
  });
}

/** Under it, a path that names no file is 404 on node (HASHED_FILES in src/node/web.ts). */
const HASHED_FILES = "/assets/";

/** Whether the path asked for, as written, is under /assets/ once decoded. The query is not part of it. */
export function underAssets(path) {
  const pathname = path.split("?")[0];
  try {
    return decodeURIComponent(pathname).startsWith(HASHED_FILES);
  } catch {
    return false;
  }
}

/**
 * Whether a part of the path asked for starts with a dot, read as the server reads it: "." and ".." are taken out
 * first, as a URL has them taken out, and each part is decoded. /.name, /.folder/file, /a/.b, /.well-known/x.
 */
export function hasDotPart(path) {
  try {
    return new URL(path, "http://x").pathname.split("/").some((part) => decodeURIComponent(part).startsWith("."));
  } catch {
    return false;
  }
}

/** Where node has no page: there a path that names no file is 404. Under /assets/, and a path with a dot part. */
export function noPageThere(path) {
  return underAssets(path) || hasDotPart(path);
}

/** The whole of what node is to answer there for a path that names no file: nothing but these. */
export const MISSING = '{"status":404,"cache-control":"no-store","body":"0 bytes "}';

/**
 * One pair of answers.
 *   same        nothing compared differs
 *   meant-type  differs as meant: a file whose name has no known type has no Content-Type on workers and
 *               "application/octet-stream" on node (contentTypeOf in src/node/web.ts says why)
 *   meant-404   differs as meant: the path is under /assets/ or has a part that starts with a dot, and names no
 *               file, which workers shows by answering the page, and node answers 404 with no body and
 *               `Cache-Control: no-store`, nothing else
 *   different   anything else, with what was expected when that rule applied
 *
 * `page` is what workers answers to "/" asked with the same method and headers: what its answer to a path that
 * names no file looks like. It is only read when the path is one of those (noPageThere), and may be left out
 * otherwise. Which rule applies is decided by the request and by what workers answers, never by what node
 * answers: there, a node that answers the page as workers does is reported, although the two are then the same.
 */
export function judge({ path, workers, here, page }) {
  const [x, y] = [shown(workers), shown(here)];
  if (noPageThere(path) && page && workers.status === 200 && x === shown(page)) {
    if (y === MISSING) return { verdict: "meant-404" };
    return { verdict: "different", expected: `under /assets/ or with a dot part, and no file: the page from workers, and from node ${MISSING}` };
  }
  if (x === y) return { verdict: "same" };
  if (workers.headers["content-type"] === undefined && here.headers["content-type"] === "application/octet-stream" && x === shown(here, false)) {
    return { verdict: "meant-type" };
  }
  return { verdict: "different" };
}

// The sides whose answer has no ETag to ask again with (an answer that is not the file: a 404, say). The script
// names them and counts a difference, instead of sending a header with nothing in it.
export function sidesWithoutEtag(workers, here) {
  const has = (r) => typeof r.headers.etag === "string" && r.headers.etag !== "";
  return [...(has(workers) ? [] : ["workers"]), ...(has(here) ? [] : ["node"])];
}
