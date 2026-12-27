// Holds the files here that are copies of spec files against a checkout of the spec repository, byte for byte
// (core#252). Which files: the list in scripts/spec-copies-lib.mjs.
//
//   node scripts/spec-copies.mjs [--notice] <directory of a spec checkout>
//
// Prints one line for each copy that differs from the file of that checkout, and one for each file that is not
// there (in spec, or here), then one line with the count. Two ways of ending:
//   strict (no --notice): 0 every copy is the same; 1 at least one is not; 2 there was nothing to compare with
//     (no directory given, or it is not there), which is never to be read as "a copy differs".
//   --notice: the same lines, and it ends with 0 whatever it found, also when there was nothing to compare with
//     and when it failed in some other way. It says; it never fails the run it is in.
// Under GitHub Actions each line about a copy is an annotation on the file, so the run's summary names it: an
// error when strict, a warning with --notice.
// Who runs it (cto on core#252: only the nightly run is red): .github/workflows/spec-copies.yml every night on
// main, strict, against spec main; .github/workflows/ci.yml, job `check`, with --notice on every push and pull
// request. By hand, against any checkout of spec:
//   git clone --depth 1 https://github.com/KeepEssenceApp/spec.git /tmp/spec && node scripts/spec-copies.mjs /tmp/spec
// It reads files and writes none; it needs no network and no credential.
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COPIES, differences } from "./spec-copies-lib.mjs";

const USAGE = "usage: node scripts/spec-copies.mjs [--notice] <directory of a spec checkout>";
const given = process.argv.slice(2);
const notice = given.includes("--notice");
const rest = given.filter((a) => a !== "--notice");
const onCi = process.env.GITHUB_ACTIONS === "true";
const level = notice ? "warning" : "error";

/** There was nothing to compare with: said, and the end that belongs to the mode. */
function nothingCompared(why) {
  if (onCi) console.log(`::${level} title=The copies of spec files were not compared::${why}`);
  else if (notice) console.log(why);
  else console.error(why);
  process.exit(notice ? 0 : 2);
}

try {
  if (rest.length !== 1 || rest[0].startsWith("--")) nothingCompared(USAGE);
  const specDir = rest[0];
  if (!statSync(specDir, { throwIfNoEntry: false })?.isDirectory()) nothingCompared(`nothing was compared: ${specDir} is not a directory`);

  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const found = differences(specDir, root);
  for (const { file, line } of found) console.log(onCi ? `::${level} file=${file},title=A copy of a spec file is not spec's::${line}` : line);
  const files = new Set(found.map((f) => f.file)).size;
  const result = files === 0 ? "all the same" : `${files} not the same${notice ? " (a notice: this does not fail the run)" : ""}`;
  console.log(`${COPIES.length} ${COPIES.length === 1 ? "copy" : "copies"} of spec files held against ${specDir}: ${result}`);
  process.exit(found.length === 0 || notice ? 0 : 1);
} catch (e) {
  // With --notice nothing ends this with another status than 0; strict, what went wrong is not a difference either.
  nothingCompared(`nothing was compared: ${e instanceof Error ? e.message : String(e)}`);
}
