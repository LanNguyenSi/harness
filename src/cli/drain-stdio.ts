import { fstatSync, writeSync } from "node:fs";
import type { Writable } from "node:stream";

/**
 * How long the process waits for stdout and stderr to accept what is queued
 * before it exits anyway, in ms. A hook runs under a host budget and a hook
 * killed at its budget counts as an allow, so the wait is short and fixed; a
 * reader that is slower than this loses the tail, which is the lesser harm.
 */
export const STDIO_DRAIN_TIMEOUT_MS = 500;

type FlushableStream = Pick<NodeJS.WriteStream, "write" | "destroyed" | "writable"> &
  Partial<Pick<NodeJS.WriteStream, "on">>;

function flushed(stream: FlushableStream): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      // A write to a pipe whose reader has gone fails with EPIPE, and the
      // stream emits that as an 'error' event. With no listener the event is
      // an uncaught exception: the process exits 1, which a hook host reads
      // as allow. The listener goes on before the empty write below, and it
      // also catches an earlier write's error that is emitted after run() has
      // settled. An error emitted while run() is still awaiting I/O (before
      // drainStdio is called) is covered only for a stream that
      // tolerateClosedStdio already gave a listener. A failed stream has
      // nothing left to wait for, so the error also settles the flush,
      // whether or not the stream calls the write callback. The flush decides
      // no exit code.
      stream.on?.("error", () => resolve());
      if (stream.destroyed || !stream.writable) {
        resolve();
        return;
      }
      // An empty write completes after every earlier write has, or with an
      // error when the reader has gone; either way nothing is left to wait for.
      stream.write("", () => resolve());
    } catch {
      resolve();
    }
  });
}

const tolerated = new WeakSet<object>();
/** Streams a caller of tolerateClosedStdio holds: a write error there never changes the exit code. */
const exitCodeStands = new WeakSet<object>();

/**
 * Put a no-op 'error' listener on each stream, once. A write to a pipe whose
 * reader has gone fails with EPIPE, and a stream with no listener turns that
 * event into an uncaught exception: the process exits 1, which a hook host
 * reads as allow. The branch-protection hook calls this at its own entry for
 * the streams it was given, so an error emitted while it is still awaiting git
 * cannot change the exit code; the listener drainStdio attaches can come too
 * late for that. Calling this says that the exit code is a decision, which no
 * write error on these streams changes: watchStdio reports none for a stdout
 * passed here.
 */
export function tolerateClosedStdio(
  streams: readonly { on?(event: "error", listener: () => void): unknown }[],
): void {
  for (const stream of streams) {
    exitCodeStands.add(stream);
    if (typeof stream.on !== "function" || tolerated.has(stream)) continue;
    tolerated.add(stream);
    stream.on("error", () => undefined);
  }
}

/**
 * Node writes a stdout that is a file through a stream that calls writeSync
 * once and ignores the count, so a write that only fitted in part (a full disk,
 * a file size limit) looks complete. Write on until every byte is out or the
 * system names the error. Pipes and terminals are left as they are.
 */
function writeWholeToFile(stream: Writable, fd: number): void {
  if (!fstatSync(fd).isFile()) return;
  stream._write = (chunk: Buffer, _encoding, callback) => {
    try {
      let offset = 0;
      // At least one call, also for an empty chunk, as Node does it.
      do {
        const written = writeSync(fd, chunk, offset);
        offset += written;
        if (written === 0 && offset < chunk.length) {
          throw new Error(`no progress, ${chunk.length - offset} bytes not written`);
        }
      } while (offset < chunk.length);
    } catch (err) {
      callback(err as Error);
      return;
    }
    callback();
  };
}

/**
 * For the binary's entry point, before run(): listen for write errors on
 * stdout and stderr, so none of them is an uncaught exception, however early
 * it is emitted. The returned function gives the first error that means output
 * on stdout was not written, or undefined. A reader that has gone (EPIPE) is
 * not such an error, an error of stderr is never reported, and nothing is
 * reported for a stdout that a caller of tolerateClosedStdio holds. A stdout
 * that is a file also gets every byte or an error (writeWholeToFile).
 */
export function watchStdio(): () => Error | undefined {
  const { stdout, stderr } = process;
  let failure: Error | undefined;
  writeWholeToFile(stdout, stdout.fd);
  stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") failure ??= err;
  });
  stderr.on("error", () => undefined);
  return () => (exitCodeStands.has(stdout) ? undefined : failure);
}

/**
 * Resolve once everything written to stdout and stderr so far has been handed
 * to the OS, or after `timeoutMs`. `process.exit` drops writes still queued
 * for a pipe whose reader is behind (macOS cuts at the 64 KiB pipe buffer),
 * so the entry point awaits this before it exits. A stream whose reader has
 * gone (EPIPE) counts as flushed and its error is swallowed, so the exit code
 * is the one the caller passed.
 */
export async function drainStdio(
  timeoutMs: number = STDIO_DRAIN_TIMEOUT_MS,
  streams: readonly FlushableStream[] = [process.stdout, process.stderr],
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([Promise.all(streams.map(flushed)), limit]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
