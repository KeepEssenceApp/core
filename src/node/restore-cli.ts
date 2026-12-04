// `node dist/restore.mjs BACKUP --to DATA_DIR [--force]`: a data directory the service can start on, from a backup.
//
//   BACKUP          a backup directory, as dist/backup.mjs leaves it (the one with manifest.json in it)
//   --to DATA_DIR   where to: it gets core.sqlite and files/, so the service started with this DATA_DIR (and no
//                   DB_PATH or FILES_DIR) finds them
//   --force         DATA_DIR already holds something: replace its database and files. Without it nothing is touched.
//                   The service on that directory must be stopped; a database that is open is refused.
// Run it as the user the service runs as: what it writes belongs to whoever runs it. The copy is checked against the
// manifest, and each file against its name (the SHA-256 of its content), before the data directory is changed.
// A restore that dies half way leaves DATA_DIR/.restore-… behind: the service refuses to start on that directory
// until the same command (with --force) has been run again. See backup.ts.
import { parseArgs } from "node:util";
import { describe, restoreData } from "./backup";

process.umask(0o077);
try {
  const { values, positionals } = parseArgs({
    options: { to: { type: "string" }, force: { type: "boolean", default: false } },
    allowPositionals: true,
  });
  if (positionals.length !== 1 || !values.to) throw new Error("usage: node dist/restore.mjs BACKUP --to DATA_DIR [--force]");
  const { dataDir, manifest, replaced, files } = await restoreData({ from: positionals[0], dataDir: values.to, force: values.force });
  console.log(`restored to ${dataDir}${replaced ? " (the database and files that were there are replaced)" : ""}`);
  for (const line of describe(manifest)) console.log(line);
  console.log(
    `rows per table and the files match the manifest; ${files.checked} files hold what their name, the SHA-256 of the content, says` +
      (files.unnamed ? `; ${files.unnamed} are not named by a SHA-256 and were not checked this way` : ""),
  );
} catch (e) {
  console.error(`restore failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
