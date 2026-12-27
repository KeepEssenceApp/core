// Holds the files here that are copies of spec files against a checkout of the spec repository, byte for byte
// (core#252). Which files: the list in scripts/spec-copies-lib.mjs.
//
//   node scripts/spec-copies.mjs <directory of a spec checkout>
//
// Prints one line for each copy that differs from the file of that checkout, and one for each file that is not
// there (in spec, or here), then one line with the count. Under GitHub Actions each of those lines is an error
// annotation on the file, so the run's summary names it.
// Exit status: 0 every copy is the same; 1 at least one is not; 2 it was not given a directory that exists, and
// nothing was compared (never to be read as "a copy differs").
// CI runs it against spec main (.github/workflows/ci.yml, job `check`). By hand, against any checkout of spec:
//   git clone --depth 1 https://github.com/KeepEssenceApp/spec.git /tmp/spec && node scripts/spec-copies.mjs /tmp/spec
// It reads files and writes none; it needs no network and no credential.
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COPIES, differences } from "./spec-copies-lib.mjs";

const specDir = process.argv[2];
if (!specDir || process.argv.length > 3) {
  console.error("usage: node scripts/spec-copies.mjs <directory of a spec checkout>");
  process.exit(2);
}
if (!statSync(specDir, { throwIfNoEntry: false })?.isDirectory()) {
  console.error(`nothing was compared: ${specDir} is not a directory`);
  process.exit(2);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const found = differences(specDir, root);
const annotate = process.env.GITHUB_ACTIONS === "true";
for (const { file, line } of found) console.log(annotate ? `::error file=${file},title=A copy of a spec file is not spec's::${line}` : line);
const files = new Set(found.map((f) => f.file)).size;
console.log(`${COPIES.length} ${COPIES.length === 1 ? "copy" : "copies"} of spec files held against ${specDir}: ${files === 0 ? "all the same" : `${files} not the same`}`);
process.exit(found.length === 0 ? 0 : 1);
