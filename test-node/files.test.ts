// The local file driver behind `env.FILES` on Node (src/node/files.ts).
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FileStore } from "../src/files";
import { LocalFiles } from "../src/node/files";

// The R2 binding is a FileStore as it is: the Workers side needs no wrapper.
const r2: FileStore = null as unknown as R2Bucket;
void r2;

// What a delete running at the same time does to a write, made to happen at a chosen moment: while a test has set
// one of the two, the driver's mkdir and rename go through here. (The driver imports them by name from a built-in
// module; syncBuiltinESMExports is what makes a replacement visible to such an import.)
const meanwhile = { mkdirFails: 0, beforeRename: undefined as ((to: string) => void) | undefined };
const real = { mkdir: fsPromises.mkdir, rename: fsPromises.rename };
fsPromises.mkdir = (async (...args: Parameters<typeof real.mkdir>) => {
  if (meanwhile.mkdirFails > 0) {
    meanwhile.mkdirFails--;
    // What Node reports when the directory was there as mkdir began and gone when it looked again.
    throw Object.assign(new Error(`ENOENT: no such file or directory, mkdir '${String(args[0])}'`), { code: "ENOENT", syscall: "mkdir" });
  }
  return real.mkdir(...args);
}) as typeof real.mkdir;
fsPromises.rename = (async (from, to) => {
  const hook = meanwhile.beforeRename;
  meanwhile.beforeRename = undefined;
  hook?.(String(to));
  return real.rename(from, to);
}) as typeof real.rename;
syncBuiltinESMExports();
afterAll(() => {
  Object.assign(fsPromises, real);
  syncBuiltinESMExports();
});

const OPTIONS = { httpMetadata: { contentType: "text/plain" } };
const bytes = (text: string) => new TextEncoder().encode(text);
const stream = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(bytes(chunk));
      controller.close();
    },
  });
const text = (buffer: ArrayBuffer) => new TextDecoder().decode(buffer);

/** Everything under `dir`, as sorted relative paths; directories end in "/". */
function tree(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1) + (e.isDirectory() ? "/" : ""))
    .sort();
}
const openDescriptors = () => readdirSync("/proc/self/fd").length;

let box: string;
let root: string;
let files: LocalFiles;
const put = (key: string, content = "x") => files.put(key, stream(content), OPTIONS);
const keys = async (options?: { prefix?: string; limit?: number }) => (await files.list(options)).objects.map((o) => o.key);

beforeEach(() => {
  box = mkdtempSync(join(tmpdir(), "ke-files-test-"));
  root = join(box, "files");
  files = new LocalFiles(root);
});
afterEach(() => {
  meanwhile.mkdirFails = 0;
  meanwhile.beforeRename = undefined;
  rmSync(box, { recursive: true, force: true });
});

describe("local file driver: write and read", () => {
  it("what was written is read back, as a stream and as a buffer", async () => {
    await files.put("u/usr_A/abc123", stream("hello ", "wor", "ld"), OPTIONS);
    const object = await files.get("u/usr_A/abc123");
    expect(text(await object!.arrayBuffer())).toBe("hello world");
    expect(await new Response(object!.body).text()).toBe("hello world");
    expect(text(await new Response((await files.get("u/usr_A/abc123"))!.body).arrayBuffer())).toBe("hello world");
  });

  it("a large object comes back whole, in more than one chunk", async () => {
    const big = new Uint8Array(300_000).map((_, i) => i % 251);
    await files.put("u/usr_A/big", new Blob([big]).stream() as ReadableStream<Uint8Array>, OPTIONS);
    const reader = (await files.get("u/usr_A/big"))!.body.getReader();
    const chunks: Uint8Array[] = [];
    for (let r = await reader.read(); !r.done; r = await reader.read()) chunks.push(r.value);
    expect(chunks.length).toBeGreaterThan(1);
    expect(Buffer.concat(chunks).equals(Buffer.from(big))).toBe(true);
    expect(new Uint8Array(await (await files.get("u/usr_A/big"))!.arrayBuffer())).toEqual(big);
  });

  it("the key is the path under the root: no encoding, no side file, 0700 directories and 0600 files", async () => {
    await put("u/usr_A/abc123", "hello");
    expect(tree(root)).toEqual([".tmp/", "u/", "u/usr_A/", "u/usr_A/abc123"]);
    expect(readFileSync(join(root, "u/usr_A/abc123"), "utf8")).toBe("hello");
    expect(statSync(join(root, "u/usr_A/abc123")).mode & 0o777).toBe(0o600);
    for (const dir of ["", ".tmp", "u", "u/usr_A"]) expect(statSync(join(root, dir)).mode & 0o777).toBe(0o700);
  });

  it("writing a key again replaces what was there", async () => {
    await put("u/usr_A/k", "first, and longer");
    await put("u/usr_A/k", "second");
    expect(text(await (await files.get("u/usr_A/k"))!.arrayBuffer())).toBe("second");
    expect(tree(root)).toEqual([".tmp/", "u/", "u/usr_A/", "u/usr_A/k"]);
  });

  it("a key nothing was written to reads as null, and so does a directory", async () => {
    await put("u/usr_A/k");
    expect(await files.get("u/usr_A/other")).toBeNull();
    expect(await files.get("u/usr_B/k")).toBeNull();
    expect(await files.get("u/usr_A")).toBeNull();
    expect(await files.get("u/usr_A/k/below")).toBeNull();
  });

  it("a stream that fails midway leaves nothing: not at the key, not among the temporary files", async () => {
    let sent = false;
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(new Error("the upload broke off"));
        sent = true;
        controller.enqueue(bytes("half of it"));
      },
    });
    await expect(files.put("u/usr_A/abc123", failing, OPTIONS)).rejects.toThrow("the upload broke off");
    expect(await files.get("u/usr_A/abc123")).toBeNull();
    expect(tree(root)).toEqual([".tmp/"]);
  });

  it("a failed write over an existing object leaves the old bytes", async () => {
    await put("u/usr_A/k", "old");
    const failing = new ReadableStream<Uint8Array>({ start: (controller) => controller.error(new Error("broken")) });
    await expect(files.put("u/usr_A/k", failing, OPTIONS)).rejects.toThrow("broken");
    expect(text(await (await files.get("u/usr_A/k"))!.arrayBuffer())).toBe("old");
    expect(tree(root)).toEqual([".tmp/", "u/", "u/usr_A/", "u/usr_A/k"]);
  });

  it.runIf(process.platform === "linux")("no file stays open, whichever of body and arrayBuffer() is used, or neither", async () => {
    await put("u/usr_A/k", "y".repeat(200_000));
    const before = openDescriptors();
    for (let i = 0; i < 20; i++) {
      await files.get("u/usr_A/k"); // neither
      await (await files.get("u/usr_A/k"))!.arrayBuffer();
      await new Response((await files.get("u/usr_A/k"))!.body).arrayBuffer();
      const reader = (await files.get("u/usr_A/k"))!.body.getReader(); // read in part, then given up
      await reader.read();
      await reader.cancel();
      await (await files.get("u/usr_A/k"))!.body.cancel(); // given up before any read
    }
    expect(openDescriptors()).toBe(before);
  });

  it("a write still lands when its directory is removed between making it and renaming into it", async () => {
    meanwhile.beforeRename = (to) => {
      rmdirSync(dirname(to));
      rmdirSync(dirname(dirname(to)));
    };
    await put("u/usr_A/k", "landed");
    expect(meanwhile.beforeRename).toBeUndefined();
    expect(text(await (await files.get("u/usr_A/k"))!.arrayBuffer())).toBe("landed");
    expect(tree(root)).toEqual([".tmp/", "u/", "u/usr_A/", "u/usr_A/k"]);
  });

  it("a write still lands when its directory goes while it is being made; one that never gets it fails clean", async () => {
    meanwhile.mkdirFails = 3;
    await put("u/usr_A/k", "landed");
    expect(meanwhile.mkdirFails).toBe(0);
    expect(text(await (await files.get("u/usr_A/k"))!.arrayBuffer())).toBe("landed");

    meanwhile.mkdirFails = 100;
    await expect(put("u/usr_B/k")).rejects.toThrow("ENOENT");
    expect(meanwhile.mkdirFails).toBe(95);
    expect(tree(root)).toEqual([".tmp/", "u/", "u/usr_A/", "u/usr_A/k"]);
  });

  it("writes and deletes in one directory at the same time do not lose a write", async () => {
    // Each delete empties the account's directory and removes it while the next write is on its way in.
    await put("u/usr_A/k0");
    for (let i = 1; i <= 200; i++) await Promise.all([put(`u/usr_A/k${i}`, `v${i}`), files.delete(`u/usr_A/k${i - 1}`)]);
    expect(await keys()).toEqual(["u/usr_A/k200"]);
    expect(text(await (await files.get("u/usr_A/k200"))!.arrayBuffer())).toBe("v200");
    expect(tree(root)).toEqual([".tmp/", "u/", "u/usr_A/", "u/usr_A/k200"]);
  });
});

describe("local file driver: keys", () => {
  const BAD = ["../x", "/x", "u//x", "u/./x", "u/../x", "a.b", "", "u\\x", "u/\0x", "u/x\0", "u/x/", ".", "..", ".tmp/x", "u/x y", "u/é", "a/".repeat(256) + "a"];

  it("a key that is not plain segments is refused by every method, and nothing is written anywhere", async () => {
    await put("u/usr_A/k");
    for (const key of BAD) {
      await expect(files.get(key), key).rejects.toThrow("not a valid file key");
      await expect(files.put(key, stream("x"), OPTIONS), key).rejects.toThrow("not a valid file key");
      await expect(files.delete(key), key).rejects.toThrow("not a valid file key");
      await expect(files.delete(["u/usr_A/k", key]), key).rejects.toThrow("not a valid file key");
      // A prefix differs in two ways: the empty one means every key, and one may end in "/".
      if (key !== "" && key !== "u/x/") await expect(files.list({ prefix: key }), key).rejects.toThrow("not a valid file key prefix");
    }
    for (const prefix of ["/", "/u", "u//", "u/./", "../", "u/.."]) await expect(files.list({ prefix }), prefix).rejects.toThrow("not a valid file key prefix");
    // Nothing outside the root, nothing new inside it, and the good key of the refused batches is still there.
    expect(tree(box)).toEqual(["files/", "files/.tmp/", "files/u/", "files/u/usr_A/", "files/u/usr_A/k"]);
  });

  it("the longest key is 512 characters", async () => {
    const longest = "a/".repeat(255) + "bb";
    expect(longest).toHaveLength(512);
    await put(longest, "deep");
    expect(text(await (await files.get(longest))!.arrayBuffer())).toBe("deep");
    expect(await keys()).toEqual([longest]);
    await expect(put(longest + "b")).rejects.toThrow("not a valid file key");
    await files.delete(longest);
    expect(tree(root)).toEqual([".tmp/"]);
  });

  it("a key below an object, or at a directory, fails and leaves nothing behind", async () => {
    // On disk a name is a file or a directory, not both. The keys in use (u/{user}/{sha256}) never ask for both.
    await put("u/usr_A/k");
    await expect(put("u/usr_A/k/below")).rejects.toThrow();
    await expect(put("u/usr_A")).rejects.toThrow();
    expect(tree(root)).toEqual([".tmp/", "u/", "u/usr_A/", "u/usr_A/k"]);
  });

  it("a limit that is not a whole number above zero is refused", async () => {
    for (const limit of [0, -1, 1.5, Number.NaN]) await expect(files.list({ limit })).rejects.toThrow("not a valid list limit");
  });
});

describe("local file driver: delete", () => {
  it("deleting a key that is not there is not an error", async () => {
    await files.delete("u/usr_A/nothing");
    await files.delete(["u/usr_A/nothing", "u/usr_B/nothing"]);
    await put("u/usr_A/k");
    await files.delete("u/usr_A/k/below");
    await files.delete("u/usr_A");
    expect(tree(root)).toEqual([".tmp/", "u/", "u/usr_A/", "u/usr_A/k"]);
  });

  it("several keys go at once; an account's directory goes with its last file, its neighbour's stays", async () => {
    await Promise.all(["u/usr_A/1", "u/usr_A/2", "u/usr_A/3", "u/usr_Ax/1", "u/usr_B/1"].map((key) => put(key)));
    await files.delete(["u/usr_A/1", "u/usr_A/2", "u/usr_A/missing"]);
    expect(tree(root)).toEqual([".tmp/", "u/", "u/usr_A/", "u/usr_A/3", "u/usr_Ax/", "u/usr_Ax/1", "u/usr_B/", "u/usr_B/1"]);
    await files.delete("u/usr_A/3");
    expect(tree(root)).toEqual([".tmp/", "u/", "u/usr_Ax/", "u/usr_Ax/1", "u/usr_B/", "u/usr_B/1"]);
    expect(text(await (await files.get("u/usr_Ax/1"))!.arrayBuffer())).toBe("x");
  });

  it("the root and the temporary directory stay when the last object goes", async () => {
    await put("u/usr_A/1");
    await put("top");
    await files.delete(["u/usr_A/1", "top"]);
    expect(tree(root)).toEqual([".tmp/"]);
    await put("u/usr_A/1");
    expect(await keys()).toEqual(["u/usr_A/1"]);
  });
});

describe("local file driver: list", () => {
  it("a prefix ending in / takes that directory only: u/A/ does not bring u/Ax/", async () => {
    await Promise.all(["u/usr_A/1", "u/usr_A/2", "u/usr_Ax/1", "u/usr_B/1"].map((key) => put(key)));
    expect(await keys({ prefix: "u/usr_A/" })).toEqual(["u/usr_A/1", "u/usr_A/2"]);
    expect(await keys({ prefix: "u/usr_Ax/" })).toEqual(["u/usr_Ax/1"]);
    // Without the slash it is a prefix of the name, as in R2.
    expect(await keys({ prefix: "u/usr_A" })).toEqual(["u/usr_A/1", "u/usr_A/2", "u/usr_Ax/1"]);
    expect(await keys({ prefix: "u/usr_A/2" })).toEqual(["u/usr_A/2"]);
    expect(await keys({ prefix: "u/usr_C/" })).toEqual([]);
    expect(await keys({ prefix: "u/usr_A/1/" })).toEqual([]);
    expect(await keys({ prefix: "v" })).toEqual([]);
  });

  it("keys come in byte order, across directories", async () => {
    // "-" sorts before "/" and "/" before "0": a directory is not simply before or after the files next to it.
    const all = ["a-c", "a/b", "a/b-", "a/d/c", "a0", "B/z", "_", "a/Z"];
    for (const key of all) await put(key);
    const expected = [...all].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)));
    expect(expected).toEqual(["B/z", "_", "a-c", "a/Z", "a/b", "a/b-", "a/d/c", "a0"]);
    expect(await keys()).toEqual(expected);
    expect(await keys({ prefix: "a" })).toEqual(["a-c", "a/Z", "a/b", "a/b-", "a/d/c", "a0"]);
    for (let limit = 1; limit <= all.length; limit++) expect(await keys({ limit })).toEqual(expected.slice(0, limit));
  });

  it("limit cuts the page, and truncated says whether more is left", async () => {
    await Promise.all(Array.from({ length: 5 }, (_, i) => put(`u/usr_A/${i}`)));
    await put("u/usr_B/0");
    expect(await files.list({ prefix: "u/usr_A/", limit: 2 })).toEqual({ objects: [{ key: "u/usr_A/0" }, { key: "u/usr_A/1" }], truncated: true });
    expect((await files.list({ prefix: "u/usr_A/", limit: 4 })).truncated).toBe(true);
    expect(await files.list({ prefix: "u/usr_A/", limit: 5 })).toEqual({ objects: [0, 1, 2, 3, 4].map((i) => ({ key: `u/usr_A/${i}` })), truncated: false });
    expect((await files.list({ prefix: "u/usr_A/", limit: 6 })).truncated).toBe(false);
    expect(await files.list({ limit: 5 })).toMatchObject({ truncated: true });
    expect(await files.list()).toMatchObject({ truncated: false });
  });

  it("a page is 1,000 keys at most, by default and whatever limit says", async () => {
    for (let i = 0; i < 1001; i += 143) await Promise.all(Array.from({ length: 143 }, (_, j) => put(`u/usr_A/${String(i + j).padStart(4, "0")}`)));
    for (const options of [undefined, { prefix: "u/usr_A/" }, { limit: 5000 }]) {
      const page = await files.list(options);
      expect(page.objects).toHaveLength(1000);
      expect(page.truncated).toBe(true);
      expect(page.objects[999]).toEqual({ key: "u/usr_A/0999" });
    }
    // The one caller: list a page, delete it, list again.
    await files.delete((await files.list({ prefix: "u/usr_A/" })).objects.map((o) => o.key));
    expect(await files.list({ prefix: "u/usr_A/" })).toEqual({ objects: [{ key: "u/usr_A/1000" }], truncated: false });
  });

  it("temporary files and names that cannot be keys are not listed", async () => {
    await put("u/usr_A/1");
    writeFileSync(join(root, ".tmp", "half-written"), "x");
    writeFileSync(join(root, "u/usr_A/1.meta"), "x");
    writeFileSync(join(root, "u/usr_A/.hidden"), "x");
    writeFileSync(join(root, "u%2Fusr_A%2F1"), "x");
    expect(await keys()).toEqual(["u/usr_A/1"]);
    expect(await keys({ prefix: "u/usr_A/" })).toEqual(["u/usr_A/1"]);
  });
});

describe("local file driver: temporary files", () => {
  it("clearing removes those not written to for an hour and leaves the rest", async () => {
    const tmp = join(root, ".tmp");
    writeFileSync(join(tmp, "abandoned"), "x");
    writeFileSync(join(tmp, "in-progress"), "x");
    writeFileSync(join(tmp, "just-under"), "x");
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    utimesSync(join(tmp, "abandoned"), ago(61), ago(61));
    utimesSync(join(tmp, "just-under"), ago(59), ago(59));
    await put("u/usr_A/old");
    utimesSync(join(root, "u/usr_A/old"), ago(600), ago(600));
    await files.sweep();
    expect(tree(root)).toEqual([".tmp/", ".tmp/in-progress", ".tmp/just-under", "u/", "u/usr_A/", "u/usr_A/old"]);
  });

  it("opening the store again keeps what is in it", async () => {
    await put("u/usr_A/1", "kept");
    const again = new LocalFiles(root);
    expect(text(await (await again.get("u/usr_A/1"))!.arrayBuffer())).toBe("kept");
    expect(existsSync(join(root, ".tmp"))).toBe(true);
  });
});
