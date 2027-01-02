// Pre-overwrite backup of the `harness apply --target` settings file, also
// used by `harness init` for the manifest it is about to overwrite.
//
// `apply --target` writes an operator-owned file (today `settings.json`).
// With `--merge` only the keys harness owns are replaced, but a
// hand-maintained hook group is still lost by the rewrite, and `--force`
// discards everything the file held. So whenever the target exists and
// this apply is about to change it, apply copies the current bytes to
// `<target>.bak.<timestamp>` first, beside the requested path, naming the
// copy the same way `harness gate disable` names its settings backup
// (`backupPath`, `src/cli/gate/snapshot.ts`).
//
// `apply` has no content-based skip (`init`, which has no drift baseline to
// lean on, passes the content it is about to write and gets no copy when the
// file already holds exactly those bytes). The `target` sha in `harness.lock` is a
// drift baseline, not a record of what apply wrote: a plain `harness
// apply` without `--target` re-hashes the on-disk target into the lock
// (the carry path in `appendTargetEntry`, `apply.ts`, and the no-changes
// drift refresh), so after such a run a hand edit matches the record and
// a "the lock already hashes these bytes" skip would let the next
// `apply --target --merge` overwrite it without a copy. Every overwrite
// that changes an existing target therefore leaves a copy, whatever the
// lock says. A target that does not exist is created, and with nothing to
// protect, no backup is written; a target that already holds exactly the
// bytes apply would write is not rewritten at all and needs no backup.
//
// The copy is mode 0600 whatever the target's mode is: a settings file or a
// manifest can hold the env values of MCP servers.
//
// The copy is byte-for-byte and never follows a symlink into the backup
// name: the destination is opened `O_WRONLY | O_CREAT | O_EXCL` (plus
// `O_NOFOLLOW` where the platform has it, the one flag set
// `atomicWriteFile` opens its temp files with), so whatever already sits
// at the backup name - a file, a directory, a planted symlink - makes
// the write fail instead of being overwritten or followed. A symlinked
// target is read through (its current bytes are what the overwrite
// replaces) but the copy sits beside the link, never beside the file it
// leads to, the way the Codex installer backs a symlinked config up
// beside the link (`linkPath`, `src/cli/apply/install-codex-config.ts`):
// a settings file can hold secrets and its target directory is typically
// a dotfiles work tree an untracked copy would sit in.
//
// A backup that cannot be written aborts the apply before anything is
// written: the error names the backup path, and the caller runs this
// before `harness.generated/` or the target is touched, so no partial
// apply state is left. If the destination was created but the copy then
// fails (a write or fsync error), the partial backup is removed before
// the error is thrown: like `atomicWriteFile`, a failed write never
// leaves a file the call created sitting around.
//
// Retention: once the copy is written, only the newest few `<target>.bak.*`
// files of that target stay (`RETENTION_KEEP`, `src/cli/retention.ts`); a
// backup a live gate snapshot names is never removed. A prune that fails
// never fails the apply.

import * as fs from "node:fs";
import { ATOMIC_WRITE_TEMP_FLAGS } from "../../io/atomic-write.js";
import { backupPath } from "../gate/snapshot.js";
import { pruneDatedBackups } from "../retention.js";
import { EX_FAIL, HarnessExitError } from "../exit-codes.js";
import { escapeControlCharsForDisplay } from "../../io/display-text.js";

export interface OverwriteBackupOptions {
  /** The command the errors name. Default `harness apply`. */
  command?: string;
  /** What the errors call the file. Default `target`. */
  subject?: string;
  /** The content about to be written: a file that already holds exactly it gets no copy. */
  nextContent?: string;
}

/**
 * Create `dest` holding `bytes`, mode 0600, never over or through anything
 * already at that name (`ATOMIC_WRITE_TEMP_FLAGS`). A write or fsync that
 * fails after the create removes the partial file. Throws the fs error; the
 * caller words it. Also the manifest copy of `harness uninstall`.
 */
export function createPrivateCopy(dest: string, bytes: Buffer): void {
  // O_EXCL means a returning openSync just created `dest`; from here on the
  // file is ours to remove if the copy fails.
  const fd = fs.openSync(dest, ATOMIC_WRITE_TEMP_FLAGS, 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    try {
      fs.unlinkSync(dest);
    } catch {
      // Best effort: the caller's abort error is what the operator sees.
    }
    throw err;
  }
}

/**
 * Copy the current target file aside before the apply overwrites it, and
 * return the backup path (`<target>.bak.<ISO>` beside `targetPath`, the
 * gate's `backupPath` format, stamped with the apply's injectable clock).
 * Returns `undefined` when nothing is on disk to protect (absent path or
 * dangling link: the write creates the file) or the file already holds
 * `nextContent`. A backup write
 * that fails throws naming the backup path - the caller must run this
 * before touching anything, so a throw leaves the apply unwritten.
 * `warn` is the caller's sink for the retention problems the prune reports
 * (see `../retention.ts`): the apply pushes them into its own `warnings`.
 */
export function backupTargetBeforeOverwrite(
  targetPath: string,
  now: Date,
  warn: (message: string) => void,
  opts: OverwriteBackupOptions = {},
): string | undefined {
  const { command = "harness apply", subject = "target", nextContent } = opts;
  let current: Buffer;
  try {
    current = fs.readFileSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new HarnessExitError(`${command}: cannot read ${escapeControlCharsForDisplay(targetPath)} to back it up before overwriting it (${escapeControlCharsForDisplay((err as Error).message)}); the ${subject} was not written`, EX_FAIL);
  }
  if (nextContent !== undefined && current.equals(Buffer.from(nextContent, "utf8"))) return undefined;
  const dest = backupPath(targetPath, now);
  try {
    createPrivateCopy(dest, current);
  } catch (err) {
    throw new HarnessExitError(`${command}: cannot write the ${subject} backup ${escapeControlCharsForDisplay(dest)} (${escapeControlCharsForDisplay((err as Error).message)}); ${escapeControlCharsForDisplay(targetPath)} was not written`, EX_FAIL);
  }
  // The copy is on disk: keep the newest few backups of this target and
  // remove the older ones (`../retention.ts`). Best effort, never throws;
  // what it reports goes to the caller's `warn` sink, never to the process.
  pruneDatedBackups(targetPath, "bak", { exclude: [dest], warn });
  return dest;
}
