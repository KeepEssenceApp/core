// The files of this repository that are copies of a file of the spec repository, and the comparison that holds
// them to it, byte for byte (core#252). scripts/spec-copies.mjs is the command; test-node/spec-copies.test.ts tries
// the comparison on made-up directories.
import { readFileSync } from "node:fs";
import { join } from "node:path";

// THE list, and the only one: the step of CI (.github/workflows/ci.yml, job `check`) and a run by hand both read
// it from here. A file that becomes a copy of a spec file gets one line here and nowhere else.
// Each line: [the file in spec, the file here], both written from the root of their repository.
export const COPIES = [["contract/openapi.yaml", "contract/openapi.yaml"]];

/** The bytes of a file, or null when no file is there. */
function bytesOf(path) {
  try {
    return readFileSync(path);
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR" || e.code === "EISDIR") return null;
    throw e;
  }
}

/** Where two different runs of bytes first part, counted from 0; the shorter one's length when it starts the longer. */
function firstDifference(a, b) {
  const shorter = Math.min(a.length, b.length);
  for (let i = 0; i < shorter; i++) if (a[i] !== b[i]) return i;
  return shorter;
}

/**
 * One line for each copy that is not, byte for byte, the file of the spec checkout at `specDir`, and one for each
 * file that is not there, on either side. No line: every copy is the same. `hereDir` is the root of this repository.
 */
export function differences(specDir, hereDir, pairs = COPIES) {
  const lines = [];
  for (const [inSpec, here] of pairs) {
    const theirs = bytesOf(join(specDir, inSpec));
    const ours = bytesOf(join(hereDir, here));
    if (theirs === null) lines.push({ file: here, line: `missing in spec: ${inSpec} (its copy here is ${here})` });
    if (ours === null) lines.push({ file: here, line: `missing here: ${here} (the copy of spec's ${inSpec})` });
    if (theirs !== null && ours !== null && !theirs.equals(ours)) {
      const at = firstDifference(ours, theirs);
      lines.push({
        file: here,
        line: `differs from spec: ${here} (spec's ${inSpec}; first different byte at ${at}, counted from 0; size here ${ours.length}, in spec ${theirs.length})`,
      });
    }
  }
  return lines;
}
