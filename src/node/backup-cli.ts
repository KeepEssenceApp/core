// `node dist/backup.mjs --to DIR`: one backup of the data of a core on Node, taken while the service runs.
//
// Where the data is comes from the same settings the service reads: DATA_DIR (default ./data), and DB_PATH and
// FILES_DIR when they say otherwise. Run it with the environment of the service, as the user of the service.
//   --to DIR   the directory that holds the backups (or BACKUP_DIR). The backup is a new directory in it, named by
//              the UTC time, 0700. This command only writes there; sending backups elsewhere is not its job.
// It prints where the backup is and counts; exit status 0 only when the backup is complete and its database passes
// the integrity check. While a `.restore-…` is in the data directory (a restore running, or stopped half way) it
// takes no backup: one line, exit status 1, nothing written. See backup.ts.
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { backupData, describe } from "./backup";

process.umask(0o077);
try {
  const { values } = parseArgs({ options: { to: { type: "string" } } });
  const into = values.to || process.env.BACKUP_DIR;
  if (!into) throw new Error("usage: node dist/backup.mjs --to DIR   (or set BACKUP_DIR)");
  const dataDir = resolve(process.env.DATA_DIR || "data");
  const { dir, manifest } = await backupData({
    database: process.env.DB_PATH || join(dataDir, "core.sqlite"),
    files: process.env.FILES_DIR || join(dataDir, "files"),
    into,
  });
  console.log(`backup written to ${dir}`);
  for (const line of describe(manifest)) console.log(line);
} catch (e) {
  console.error(`backup failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
