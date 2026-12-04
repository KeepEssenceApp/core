// The data directory and the database file belong to the user the server runs as, and to nobody else: the
// directory is 0700 and the database 0600, whatever umask the process was started with. The database holds every
// user's content, sign-in codes and the page reader's credentials; a backup of it is written the same way (backup.ts),
// and so is the file directory (files.ts).
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Before the database is opened. The file is made here when it is not there, so that it never exists with the
 * umask's mode; SQLite gives the `-wal` and `-shm` it makes beside it the mode of the database file.
 *
 * A database outside the data directory (DB_PATH) is closed off the same way; its directory is the deployment's
 * own and is left as it is.
 */
export function closeToOthers(dataDir: string, database: string): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  if (database === ":memory:") return;
  if (!existsSync(database)) closeSync(openSync(database, "a", 0o600));
  for (const file of [database, `${database}-wal`, `${database}-shm`]) {
    if (existsSync(file)) chmodSync(file, 0o600);
  }
}

/**
 * The name a restore gives the directory it works in, inside the data directory it restores to (backup.ts): it is
 * there while the restore runs, and stays when the restore dies before its last step.
 */
export const RESTORE_STAGE = ".restore-";

/**
 * The `.restore-…` entries in these directories, as paths, in order. A directory that is not there has none.
 * While one is there the directory is neither one to serve from (unfinishedRestore) nor one to back up (backup.ts).
 */
export function restoreStages(dirs: string[]): string[] {
  const found: string[] = [];
  for (const dir of new Set(dirs.map((dir) => resolve(dir)))) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; // not made yet: nothing was restored into it
      throw e;
    }
    found.push(...names.filter((name) => name.startsWith(RESTORE_STAGE)).sort().map((name) => join(dir, name)));
  }
  return found;
}

/**
 * Before anything else at start: whether a restore is at work in the data directory, or stopped half way in it.
 * Returns what to say, or undefined when the server may start.
 *
 * While a `.restore-…` is there the directory is not one to serve from. The database may be the old one with the
 * new files, or the new one with the old files, or, in a directory that was empty, not there yet: the server would
 * make an empty one and the restore, run again, would be asked to replace it. And a restore that is still running
 * is about to rename a new database over the one the server would have open. The restore itself refuses a database
 * that is open; this is the other half, for a server started after the restore began.
 *
 * A database outside the data directory (DB_PATH) has its own directory looked at too: a restore `--to` that
 * directory puts `core.sqlite` there.
 */
export function unfinishedRestore(dataDir: string, database: string): string | undefined {
  const dirs = [dataDir];
  if (database !== ":memory:") dirs.push(dirname(resolve(database)));
  for (const dir of new Set(dirs.map((dir) => resolve(dir)))) {
    const left = restoreStages([dir]);
    if (left.length === 0) continue;
    return (
      `not starting: ${left.join(", ")} is there. A restore into ${dir} is still running, or stopped half way. ` +
      `If none is running, run the same restore command again (with --force): it finishes the job and removes what it left. ` +
      `Starting the service on a directory in this state can serve a database without its files`
    );
  }
  return undefined;
}
