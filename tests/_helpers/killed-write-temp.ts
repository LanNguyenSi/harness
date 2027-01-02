// The temp file of a write that a signal ended, as a test fixture
// (`sweepStaleTempFiles` in `src/cli/retention.ts` removes what a later run of
// `apply` or of a `gate` verb finds of it).
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * A process id that no process can carry: a child the calling test started and
 * reaped. `spawnSync` waits, so the child is gone when it returns, and the
 * ESRCH check proves the pid is free before a test writes it into a file name:
 * the sweep removes only a temp file whose pid names no process.
 */
export function reapedPid(): number {
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  if (typeof pid !== "number") throw new Error("no child pid");
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return pid;
    throw err;
  }
  throw new Error(`pid ${pid} still names a process after its child was reaped`);
}

/** How long a stale temp file is made to be older than, in milliseconds. */
const STALE_MS = 2 * 60 * 60 * 1000;

/**
 * The temp file `atomicWriteFile` would have written for `filePath`, of a pid
 * that is gone and older than the sweep's age limit, and its path.
 */
export function plantStaleTempFile(filePath: string, pid: number = reapedPid()): string {
  const full = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${pid}.0123456789abcdef.tmp`);
  fs.writeFileSync(full, "what the killed write carried");
  const old = new Date(Date.now() - STALE_MS);
  fs.utimesSync(full, old, old);
  return full;
}
