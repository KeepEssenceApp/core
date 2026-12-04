// The data directory and the database file belong to the user the server runs as, and to nobody else: the
// directory is 0700 and the database 0600, whatever umask the process was started with. The database holds every
// user's content, sign-in codes and the page reader's credentials; a backup of it is written the same way (backup.ts),
// and so is the file directory (files.ts).
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";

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
