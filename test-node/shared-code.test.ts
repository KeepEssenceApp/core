// Kept only for the transition: when the Workers tests (`npm test`) are retired, this file and tsconfig.src.json
// are deleted together and the tsconfig files become one.
//
// The code outside src/node/ still runs on Workers, where there is no `process`, no `Buffer` and no `node:` module.
// The type check cannot say so for the two globals: @cloudflare/workers-types declares both as `any`
// (`declare var process: any`), so they type-check everywhere. tsconfig.src.json catches a `node:` import; this
// catches the rest by reading the source.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(import.meta.dirname, "../src");
const NODE_ONLY = /\bprocess\s*(\.|\[|\?\.)|\bBuffer\b|["']node:|\brequire\s*\(|\b__dirname\b|\b__filename\b/;

export function nodeOnlyUses(dir: string, skip: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || !/\.[cm]?tsx?$/.test(entry.name) || path.startsWith(skip)) continue;
    readFileSync(path, "utf8").split("\n").forEach((line, i) => {
      if (NODE_ONLY.test(line)) found.push(`${relative(dir, path)}:${i + 1}: ${line.trim()}`);
    });
  }
  return found;
}

const IMPORTED = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'`])([^"'`\n]+)\1/g;

/** The lines of one source file, at `path`, that import something of `nodeDir`. */
export function importsOf(nodeDir: string, path: string, source: string): string[] {
  const found: string[] = [];
  source.split("\n").forEach((line, i) => {
    for (const match of line.matchAll(IMPORTED)) {
      const target = match[2]!;
      if (!target.startsWith(".")) continue;
      const to = resolve(dirname(path), target);
      if (to === nodeDir || to.startsWith(nodeDir + sep)) found.push(`${relative(dirname(nodeDir), path)}:${i + 1}: ${line.trim()}`);
    }
  });
  return found;
}

/** Every import of something of src/node/ in a file of src/ that is not itself in src/node/. */
export function importsOfNodeCode(): string[] {
  const nodeDir = join(SRC, "node");
  const found: string[] = [];
  for (const entry of readdirSync(SRC, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name) || path.startsWith(nodeDir + sep)) continue;
    found.push(...importsOf(nodeDir, path, readFileSync(path, "utf8")));
  }
  return found;
}

describe("code shared with Workers", () => {
  it("uses nothing that only Node has", () => {
    expect(nodeOnlyUses(SRC, join(SRC, "node") + "/")).toEqual([]);
  });

  it("the check itself finds such uses (it does in src/node/)", () => {
    const inNode = nodeOnlyUses(join(SRC, "node"), "\0");
    expect(inNode.some((l) => /\bprocess\.env\b/.test(l))).toBe(true);
    expect(inNode.some((l) => /["']node:/.test(l))).toBe(true);
  });

  // src/node/ is what only runs on Node (SQLite, files, Valkey and its client library ...). A file outside it that
  // imports from it still type-checks and still passes the check above, and then fails on Workers, or only in
  // whichever test happens to load it.
  it("imports nothing of src/node/", () => {
    expect(importsOfNodeCode()).toEqual([]);
  });

  it("the import check itself finds such imports, however they are written", () => {
    const nodeDir = join(SRC, "node");
    const at = (file: string, line: string) => importsOf(nodeDir, join(SRC, file), line).length;
    expect(at("util.ts", 'import { valkeyName } from "./node/valkey";')).toBe(1);
    expect(at("util.ts", "import type { Valkey } from './node/valkey';")).toBe(1);
    expect(at("util.ts", 'export { valkeyName } from "./node/valkey";')).toBe(1);
    expect(at("util.ts", 'import "./node/valkey";')).toBe(1);
    expect(at("util.ts", 'const v = await import("./node/valkey");')).toBe(1);
    expect(at("util.ts", 'import * as node from "./node";')).toBe(1);
    expect(at("services/settings.ts", 'import { openValkey } from "../node/valkey";')).toBe(1);
    expect(at("handlers/items.ts", 'import { x } from "../services/../node/d1";')).toBe(1);
    // Not of src/node/: a file whose name only starts the same way, a package, and src/node/ importing itself.
    expect(at("util.ts", 'import { x } from "./node-things";')).toBe(0);
    expect(at("util.ts", 'import { x } from "node/valkey";')).toBe(0);
    expect(at("services/settings.ts", 'import { x } from "./node/valkey";')).toBe(0);
  });
});
