import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Document, parseDocument } from "yaml";

export interface AtomicWriteOptions {
  mode?: number;
  /** The read of a live file the content was computed from; see {@link assertUnchanged}. */
  baseline?: ReadBaseline;
  /** For a file that must be new: a taken name is not overwritten, and this is the error then. */
  exclusive?: () => Error;
}

/** The file a write put at `path`, for {@link removeOwnFile}. */
export interface WrittenFile {
  path: string;
  dev: bigint;
  ino: bigint;
}

/**
 * Give `from` the name `to` only while that name is free: a hard link, which
 * refuses a taken name. Where there are no hard links, a look and a rename.
 * False when the name is taken; `from` then stays as it is.
 */
export function renameToFreeName(from: string, to: string): boolean {
  try {
    fs.linkSync(from, to);
  } catch (err) {
    // A dangling link at `to` is taken too, though nothing "exists" through it.
    if ((err as NodeJS.ErrnoException).code === "EEXIST" || fs.existsSync(to)) return false;
    fs.renameSync(from, to);
    return true;
  }
  fs.unlinkSync(from);
  return true;
}

/** Remove a written file only while its name still leads to it: another run may have taken the name since. */
export function removeOwnFile(file: WrittenFile): void {
  const now = fs.lstatSync(file.path, { bigint: true, throwIfNoEntry: false });
  if (now !== undefined && now.dev === file.dev && now.ino === file.ino) fs.unlinkSync(file.path);
}

/** What a read of a file found: its bytes, no file at the path, or something that cannot be read. */
export type FileState = Buffer | "absent" | "unreadable";

export function readFileState(filePath: string): FileState {
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "absent" : "unreadable";
  }
}

export interface ReadBaseline {
  state: FileState;
  /** The error to throw when the file is no longer in that state. */
  changed: () => Error;
}

/**
 * The one comparison between a live file and the read its next content was
 * computed from: bytes, not decoded text, and an absent file is not an empty
 * one. It is no lock: a write that lands after it is not seen.
 */
export function assertUnchanged(filePath: string, baseline: ReadBaseline): void {
  const now = readFileState(filePath);
  const { state } = baseline;
  const same = typeof now === "string" || typeof state === "string" ? now === state : now.equals(state);
  if (!same) throw baseline.changed();
}

/**
 * Open flags for the temp file. The temp file is created by this call or the
 * write fails:
 *
 * - `O_EXCL` (with `O_CREAT`) makes the open fail with `EEXIST` on anything
 *   already at the name: a regular file, a FIFO (which a plain `O_WRONLY`
 *   open would block on until a reader shows up), or a symlink (which a
 *   plain open follows, writing through the link). It never follows a
 *   symlink on create and never blocks, so a file planted in the target's
 *   directory (an agent-writable reports directory, for one) can neither
 *   hang the writer nor redirect the write.
 * - `O_NOFOLLOW` repeats the symlink refusal for the final path component on
 *   its own (defence in depth: `O_EXCL | O_CREAT` already refuses a symlink).
 *   On a platform that does not define it (Windows), the constant is absent
 *   and the flag is dropped; `O_EXCL | O_CREAT` alone then carries the
 *   refusal.
 */
export const ATOMIC_WRITE_TEMP_FLAGS: number =
  fs.constants.O_WRONLY |
  fs.constants.O_CREAT |
  fs.constants.O_EXCL |
  (fs.constants.O_NOFOLLOW ?? 0);

/** The random bytes {@link randomTempSuffix} puts into a temp name: 64 bits, so the name cannot be predicted and pre-planted. */
const TEMP_SUFFIX_BYTES = 8;

/** 64 random bits as lowercase hex, so the temp name cannot be predicted and pre-planted. */
export function randomTempSuffix(): string {
  return crypto.randomBytes(TEMP_SUFFIX_BYTES).toString("hex");
}

/**
 * The name {@link atomicWriteFile} writes its temp file under, in the target's
 * own directory: the target's name, the writer's pid and its random suffix,
 * dotted, hidden, ending in `.tmp`. One spelling, so a later run that looks
 * for what a killed write left can recognise exactly what this one leaves.
 */
export function tempFileName(base: string, pid: number, suffix: string): string {
  return `.${base}.${pid}.${suffix}.tmp`;
}

/** The one recogniser of that form: the name of the file it was written for, the writer's pid and its suffix. */
const TEMP_NAME_RE = new RegExp(`^\\.(.+)\\.(\\d+)\\.([0-9a-f]{${TEMP_SUFFIX_BYTES * 2}})\\.tmp$`);

export interface TempName {
  /** The file the temp file was written for, as it is named in that directory. */
  base: string;
  pid: number;
  suffix: string;
}

/** The parts of a name of that form, or null for any other name: the caller then knows it is no temp file of a harness write. A name whose pid is not a plain process id is no such name either. */
export function parseTempFileName(name: string): TempName | null {
  const m = TEMP_NAME_RE.exec(name);
  if (m === null) return null;
  const base = m[1];
  const pidText = m[2];
  const suffix = m[3];
  if (base === undefined || pidText === undefined || suffix === undefined) return null;
  const pid = Number(pidText);
  return Number.isSafeInteger(pid) ? { base, pid, suffix } : null;
}

/**
 * Write `content` to `filePath` through a temp file renamed into place.
 * Successful writes are byte-identical to a plain write and get the
 * requested mode, subject to the umask. The default is 0o600: the manifest,
 * the generated files and the settings files can hold the env values of MCP
 * servers. The rename replaces the target, so a rewrite also tightens a file
 * that was wider before.
 *
 * The temp file sits next to the target and is opened with
 * {@link ATOMIC_WRITE_TEMP_FLAGS} under {@link tempFileName}, which carries
 * the writer's pid. A file already at that name makes the call throw
 * (`EEXIST`) at once, without
 * touching it: the caller sees an ordinary write failure and keeps its own
 * failure posture. Once the temp file is open, any later failure (write,
 * fsync, close, rename) removes it again; the paths never removed are the
 * one this call did not create and the one a signal left behind when it
 * ended the process mid-write, which a later run of `apply` or of a `gate`
 * verb sweeps (`sweepStaleTempFiles`, `../cli/retention.ts`).
 *
 * With `options.baseline` the target is compared with it directly before the
 * rename ({@link assertUnchanged}); when it differs the call throws, the temp
 * file is removed and the target is not written. A write by another process
 * between that comparison and the rename is still overwritten.
 *
 * With `options.exclusive` the temp file is linked into place instead
 * ({@link renameToFreeName}), so a file already at `filePath` stays.
 *
 * Returns which file it put at `filePath`.
 *
 * `suffix` is a seam for tests that plant a file at a chosen candidate name;
 * production callers never pass it.
 */
export function atomicWriteFile(
  filePath: string,
  content: string | Buffer,
  options: AtomicWriteOptions = {},
  suffix: () => string = randomTempSuffix,
): WrittenFile {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, tempFileName(base, process.pid, suffix()));
  const fd = fs.openSync(tmpPath, ATOMIC_WRITE_TEMP_FLAGS, options.mode ?? 0o600);
  try {
    let written: WrittenFile;
    try {
      // Type only: no single `writeSync` overload takes the union.
      fs.writeSync(fd, content as string);
      fs.fsyncSync(fd);
      const { dev, ino } = fs.fstatSync(fd, { bigint: true });
      written = { path: filePath, dev, ino };
    } finally {
      fs.closeSync(fd);
    }
    if (options.baseline !== undefined) assertUnchanged(filePath, options.baseline);
    if (options.exclusive === undefined) fs.renameSync(tmpPath, filePath);
    else if (!renameToFreeName(tmpPath, filePath)) throw options.exclusive();
    return written;
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best effort: the original failure is the one worth reporting.
    }
    throw err;
  }
}

export function withDocument(
  yamlString: string,
  mutate: (doc: Document.Parsed) => void,
): string {
  const doc = parseDocument(yamlString);
  mutate(doc);
  // flowCollectionPadding:false matches our manifest style ([a, b], not [ a, b ]).
  // lineWidth:0 disables 80-col folding so long flow-sequences (e.g. an
  // mcp[].command path > 80 chars) are not silently rewritten to block style.
  // Together these make a no-op round-trip on a manifest authored in our
  // convention byte-equivalent.
  return doc.toString({ flowCollectionPadding: false, lineWidth: 0 });
}

export { parseDocument };
export type { Document };
