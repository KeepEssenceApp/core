// Where a path really is, also when it is not there yet.
//
// "Is this directory that one, or inside it?" is asked of two paths before anything is written (import-files.ts,
// backup.ts). Comparing them as they were given misses a directory reached through a symbolic link: on macOS the
// default temporary directory is one (/var -> /private/var), and a deployment may link its data directory to another
// disk. `realpath` answers for a path that exists; a directory that is about to be made does not.
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** A chain of links longer than this is taken as it stands (the system gives up at about this many too). */
const MAX_LINKS = 40;

/**
 * The path with every symbolic link in it followed: the real path of the nearest part of it that exists, and the
 * parts after that as they are. A link that leads to nothing is followed to where it points, since that is where a
 * directory made through it would be. A path without links comes back as `resolve` gives it. Never throws: what
 * cannot be read (no permission, a file where a directory is expected, links in a circle) is left as it is, for
 * the caller's own next step to fail on as before.
 */
export function realPathOf(path: string): string {
  let head = resolve(path);
  const rest: string[] = [];
  for (let links = 0; ; ) {
    try {
      return join(realpathSync(head), ...rest);
    } catch {
      // Not there (or not readable): look at this very entry, then at the directory it is in.
    }
    let target: string | undefined;
    try {
      if (lstatSync(head).isSymbolicLink() && links++ < MAX_LINKS) target = readlinkSync(head);
    } catch {
      // No such entry.
    }
    if (target !== undefined) {
      // A relative target counts from the directory the link is really in, which is not the one in `head` when
      // that was itself reached through a link: l -> data/a/b and l/m -> ../later is data/a/later, not later.
      // (That directory is there, the link in it was just read, so this goes one level deep and no further.)
      head = resolve(realPathOf(dirname(head)), target);
      continue;
    }
    const parent = dirname(head);
    if (parent === head) return join(head, ...rest);
    rest.unshift(basename(head));
    head = parent;
  }
}
