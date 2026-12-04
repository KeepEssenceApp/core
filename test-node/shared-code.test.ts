// Kept only for the transition: when the Workers tests (`npm test`) are retired, this file and tsconfig.src.json
// are deleted together and the tsconfig files become one.
//
// The code outside src/node/ still runs on Workers, where there is no `process`, no `Buffer` and no `node:` module.
// The type check cannot say so for the two globals: @cloudflare/workers-types declares both as `any`
// (`declare var process: any`), so they type-check everywhere. tsconfig.src.json catches a `node:` import; this
// catches the rest by reading the source.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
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

describe("code shared with Workers", () => {
  it("uses nothing that only Node has", () => {
    expect(nodeOnlyUses(SRC, join(SRC, "node") + "/")).toEqual([]);
  });

  it("the check itself finds such uses (it does in src/node/)", () => {
    const inNode = nodeOnlyUses(join(SRC, "node"), "\0");
    expect(inNode.some((l) => /\bprocess\.env\b/.test(l))).toBe(true);
    expect(inNode.some((l) => /["']node:/.test(l))).toBe(true);
  });
});
