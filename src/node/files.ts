// `env.FILES` on Node: the FileStore interface (src/files.ts) over a local directory.
//
// A key is a relative path under the root, unchanged: `u/{user id}/{sha256}` is `{root}/u/{user id}/{sha256}`.
// Keys are held to a strict pattern with no dot in it, so `.`, `..` and `.tmp` can never be a key and no key
// leaves the root. A key that does not match is an error in every method, before the disk is touched.
//
// An object appears at its path only complete: the bytes go to `{root}/.tmp/{random}`, are synced, and the file is
// renamed into place. The content type is not kept (downloads take it from `assets.content_type`).
// Directories are 0700 and files 0600.
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, rmdir, stat, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { FileStore } from "../files";

const KEY = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/;
/** A list prefix: the characters of a key and "/", not starting with "/" and without "//". May be empty. */
const PREFIX = /^(?!\/)(?!.*\/\/)[A-Za-z0-9_/-]*$/;
/** One path segment of a key. Anything else on disk (`.tmp`, a stray file) is not an object. */
const SEGMENT = /^[A-Za-z0-9_-]+$/;
const KEY_MAX = 512;
const LIST_MAX = 1000;
const TMP = ".tmp";
const CHUNK = 64 * 1024;
const HOUR_MS = 60 * 60 * 1000;
const PLACE_ATTEMPTS = 5;

const code = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;
// The directory a write was about to be placed in went away under it (a delete left it empty and removed it).
// Linux says ENOENT of that, to mkdir and to rename alike. macOS was seen once to answer the rename EINVAL in the
// same race (a test run there, 2026-12-05; not reproduced, and not seen on Linux), so that one is taken for it too.
const dirWentAway = (e: unknown) =>
  code(e) === "ENOENT" || (code(e) === "EINVAL" && (e as NodeJS.ErrnoException | null)?.syscall === "rename");
const show = (s: unknown) => JSON.stringify(typeof s === "string" ? s.slice(0, 80) : String(s));

async function syncDir(dir: string): Promise<void> {
  const handle = await open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The file as a stream. Nothing is opened until the first read; the handle closes at the end, on error and on cancel. */
function fileStream(path: string): ReadableStream<Uint8Array> {
  let file: FileHandle | undefined;
  let over = false;
  const close = async () => {
    const f = file;
    file = undefined;
    await f?.close();
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          file ??= await open(path, "r");
          // Cancelled while the file was being opened: nobody is left to close it.
          if (over) return await close();
          const { bytesRead, buffer } = await file.read(new Uint8Array(CHUNK), 0, CHUNK, null);
          if (over) return;
          if (bytesRead === 0) {
            over = true;
            await close();
            controller.close();
          } else {
            controller.enqueue(buffer.subarray(0, bytesRead));
          }
        } catch (e) {
          over = true;
          await close().catch(() => {});
          throw e;
        }
      },
      async cancel() {
        over = true;
        await close();
      },
    },
    // Without this the stream reads ahead as soon as it exists, and an object nobody reads would hold a file open.
    { highWaterMark: 0 },
  );
}

export class LocalFiles implements FileStore {
  readonly #root: string;
  readonly #tmp: string;

  constructor(dir: string) {
    this.#root = resolve(dir);
    this.#tmp = join(this.#root, TMP);
    for (const d of [this.#root, this.#tmp]) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
      chmodSync(d, 0o700);
    }
  }

  #path(key: string): string {
    if (typeof key !== "string" || key.length > KEY_MAX || !KEY.test(key)) throw new Error(`not a valid file key: ${show(key)}`);
    return join(this.#root, key);
  }

  async get(key: string): Promise<{ body: ReadableStream<Uint8Array>; arrayBuffer(): Promise<ArrayBuffer> } | null> {
    const path = this.#path(key);
    try {
      if (!(await stat(path)).isFile()) return null;
    } catch (e) {
      if (code(e) === "ENOENT" || code(e) === "ENOTDIR") return null;
      throw e;
    }
    return {
      body: fileStream(path),
      async arrayBuffer() {
        const bytes = await readFile(path);
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      },
    };
  }

  async put(key: string, body: ReadableStream<Uint8Array>, _options?: { httpMetadata: { contentType: string } }): Promise<void> {
    const path = this.#path(key);
    const tmp = join(this.#tmp, randomUUID());
    try {
      const file = await open(tmp, "wx", 0o600);
      try {
        const reader = body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            for (let at = 0; at < value.byteLength; ) at += (await file.write(value, at, value.byteLength - at)).bytesWritten;
          }
        } catch (e) {
          reader.cancel(e).catch(() => {});
          throw e;
        }
        await file.sync();
      } finally {
        await file.close();
      }

      const dir = dirname(path);
      // A delete running at the same time removes the directory when it leaves it empty, between the two steps or
      // in the middle of the first. Each further attempt fails only if yet another delete does the same.
      let made: string | undefined;
      for (let attempt = 1; ; attempt++) {
        try {
          const first = await mkdir(dir, { recursive: true, mode: 0o700 });
          if (first !== undefined && (made === undefined || first.length < made.length)) made = first;
          await rename(tmp, path);
          break;
        } catch (e) {
          if (!dirWentAway(e) || attempt === PLACE_ATTEMPTS) throw e;
        }
      }
      // The new name is durable once its directory is synced; a directory made here, once its parent is too.
      const top = made === undefined ? dir : dirname(made);
      try {
        for (let d = dir; ; d = dirname(d)) {
          await syncDir(d);
          if (d === top || d === this.#root) break;
        }
      } catch (e) {
        // The directory is gone: the object was complete at its path and has been deleted since. Not a failed write.
        if (code(e) !== "ENOENT") throw e;
      }
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }

  async delete(keys: string | string[]): Promise<void> {
    // Every key is checked before anything is removed.
    const paths = (Array.isArray(keys) ? keys : [keys]).map((key) => this.#path(key));
    for (const path of paths) {
      try {
        await unlink(path);
      } catch (e) {
        // No such object, which is not an error. (A directory at that path is not an object either.)
        if (code(e) === "ENOENT" || code(e) === "ENOTDIR" || code(e) === "EISDIR") continue;
        if (code(e) === "EPERM" && (await stat(path).then((s) => s.isDirectory(), () => false))) continue;
        throw e;
      }
      // Directories this left empty go too, up to but not including the root. rmdir refuses one that is not empty.
      for (let d = dirname(path); d !== this.#root && d.startsWith(this.#root); d = dirname(d)) {
        try {
          await rmdir(d);
        } catch {
          break;
        }
      }
    }
  }

  /** Keys that start with `prefix`, in byte order, at most `limit` (1,000 at most and by default). No cursor. */
  async list(options: { prefix?: string; limit?: number } = {}): Promise<{ objects: { key: string }[]; truncated: boolean }> {
    const prefix = options.prefix ?? "";
    if (typeof prefix !== "string" || prefix.length > KEY_MAX || !PREFIX.test(prefix)) throw new Error(`not a valid file key prefix: ${show(prefix)}`);
    const asked = options.limit ?? LIST_MAX;
    if (!Number.isInteger(asked) || asked < 1) throw new Error(`not a valid list limit: ${show(asked)}`);
    const limit = Math.min(asked, LIST_MAX);
    // Only the directory the prefix points into is read, and what lies below it.
    const cut = prefix.lastIndexOf("/") + 1;
    const keys: string[] = [];
    await this.#walk(prefix.slice(0, cut), prefix.slice(cut), limit + 1, keys);
    return { objects: keys.slice(0, limit).map((key) => ({ key })), truncated: keys.length > limit };
  }

  /** Appends to `out`, in key order, the keys in directory `base` ("" or ending in "/") whose next segment starts with `start`; stops at `max`. */
  async #walk(base: string, start: string, max: number, out: string[]): Promise<void> {
    let entries;
    try {
      entries = await readdir(join(this.#root, base), { withFileTypes: true });
    } catch (e) {
      if (code(e) === "ENOENT" || code(e) === "ENOTDIR") return;
      throw e;
    }
    // A directory sorts as "name/", where all its keys begin. The characters are ASCII: this is byte order.
    const found = entries
      .filter((e) => SEGMENT.test(e.name) && e.name.startsWith(start) && (e.isFile() || e.isDirectory()))
      .map((e) => (e.isDirectory() ? base + e.name + "/" : base + e.name))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const key of found) {
      if (out.length >= max) return;
      if (key.endsWith("/")) await this.#walk(key, "", max, out);
      else if (key.length <= KEY_MAX) out.push(key);
    }
  }

  /** Removes the temporary files of writes that never finished: those not written to for `olderThanMs`. */
  async sweep(olderThanMs = HOUR_MS): Promise<void> {
    const before = Date.now() - olderThanMs;
    for (const name of await readdir(this.#tmp)) {
      const path = join(this.#tmp, name);
      try {
        if ((await stat(path)).mtimeMs < before) await rm(path, { force: true });
      } catch (e) {
        if (code(e) !== "ENOENT") throw e;
      }
    }
  }
}

/** The file store of a running server: old temporary files are cleared now and every hour from now. */
export function openFiles(dir: string): FileStore {
  const files = new LocalFiles(dir);
  const sweep = () => void files.sweep().catch((e) => console.error("clearing old temporary files failed", e));
  sweep();
  setInterval(sweep, HOUR_MS).unref();
  return files;
}
