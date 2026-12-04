// The R2 interface over a local directory: the simplest thing that keeps `env.FILES` working on Node.
// (M1 only. The storage interface proper, S3-compatible with a local driver, is M2.)
//
// One file per object, named by the percent-encoded key, so the key is unchanged and never becomes a path.
// The content type sits next to it in `<name>.meta`. An object appears only when its upload completed:
// bytes are written to a temporary file and renamed into place.
import { randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync } from "node:fs";
import { readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const META = ".meta";
const TMP = ".tmp-";

interface HttpMetadata {
  contentType?: string;
}

interface Listed {
  key: string;
  size: number;
  uploaded: Date;
}

export class LocalFiles {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  #path(key: string): string {
    // encodeURIComponent leaves no "/" and never yields "." or "..": the name stays inside the directory.
    return join(this.#dir, encodeURIComponent(key).replace(/\./g, "%2E"));
  }

  async put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null, options?: { httpMetadata?: HttpMetadata }): Promise<Listed> {
    const path = this.#path(key);
    const tmp = join(this.#dir, TMP + randomUUID());
    try {
      if (value instanceof ReadableStream) {
        await pipeline(Readable.fromWeb(value as unknown as import("node:stream/web").ReadableStream), createWriteStream(tmp));
      } else {
        const bytes =
          value === null ? new Uint8Array(0)
          : typeof value === "string" ? new TextEncoder().encode(value)
          : value instanceof Blob ? new Uint8Array(await value.arrayBuffer())
          : value instanceof ArrayBuffer ? new Uint8Array(value)
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        await writeFile(tmp, bytes);
      }
      await writeFile(path + META, JSON.stringify({ httpMetadata: options?.httpMetadata ?? {} }));
      await rename(tmp, path);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
    const s = await stat(path);
    return { key, size: s.size, uploaded: s.mtime };
  }

  async get(key: string) {
    const path = this.#path(key);
    let bytes: Buffer;
    let uploaded: Date;
    try {
      bytes = await readFile(path);
      uploaded = (await stat(path)).mtime;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
    let httpMetadata: HttpMetadata = {};
    try {
      httpMetadata = JSON.parse(await readFile(path + META, "utf8")).httpMetadata ?? {};
    } catch {}
    const copy = () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    return {
      key,
      size: bytes.byteLength,
      uploaded,
      httpMetadata,
      get body(): ReadableStream<Uint8Array> {
        return new Blob([copy()]).stream() as ReadableStream<Uint8Array>;
      },
      arrayBuffer: async () => copy(),
      text: async () => new TextDecoder().decode(bytes),
      json: async () => JSON.parse(new TextDecoder().decode(bytes)),
      blob: async () => new Blob([copy()], { type: httpMetadata.contentType ?? "" }),
    };
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      const path = this.#path(key);
      await rm(path, { force: true });
      await rm(path + META, { force: true });
    }
  }

  async list(options: { prefix?: string; limit?: number; cursor?: string } = {}): Promise<{ objects: Listed[]; truncated: boolean; cursor?: string; delimitedPrefixes: string[] }> {
    const limit = Math.min(Math.max(options.limit ?? 1000, 1), 1000);
    const keys = (await readdir(this.#dir))
      .filter((name) => !name.endsWith(META) && !name.startsWith(TMP))
      .map((name) => decodeURIComponent(name))
      .filter((key) => key.startsWith(options.prefix ?? "") && (options.cursor === undefined || key > options.cursor))
      .sort();
    const page = keys.slice(0, limit);
    const objects: Listed[] = [];
    for (const key of page) {
      try {
        const s = await stat(this.#path(key));
        objects.push({ key, size: s.size, uploaded: s.mtime });
      } catch {}
    }
    const truncated = keys.length > limit;
    return { objects, truncated, cursor: truncated ? page[page.length - 1] : undefined, delimitedPrefixes: [] };
  }

  /** Tests only: nothing stored. */
  async clear(): Promise<void> {
    for (const name of await readdir(this.#dir)) await rm(join(this.#dir, name), { force: true });
  }
}

export function openFiles(dir: string): R2Bucket {
  return new LocalFiles(dir) as unknown as R2Bucket;
}
