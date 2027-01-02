// The one child-process helper of the two `harness doctor` probe kinds (the
// MCP health probe in `src/probes/mcp.ts` and the version probe in
// `src/cli/index.ts`): start, bounded output, teardown, and what happens to
// the children when harness itself is signalled.
//
// On POSIX every child leads its own process group, so the teardown reaches
// what it forked (npx/uvx start grandchildren that hold the pipes open) and
// not just the process the probe started. A grandchild that starts a session
// of its own leaves the group and is not reached. win32 has no process
// groups: there the child harness started is the only process signalled.
//
// A detached child does not get the terminal's Ctrl-C, so while a child lives
// SIGINT, SIGQUIT, SIGTERM and SIGHUP are forwarded as a SIGKILL of the live groups.
// The listeners stay for two event-loop turns after the last child is released.

import { spawn, type ChildProcess } from "node:child_process";
import { finished } from "node:stream/promises";
import { setImmediate as nextTurn } from "node:timers/promises";

/** How long a server has to exit after SIGTERM before its group gets SIGKILL. */
const TERM_GRACE_MS = 2000;
/** How long the teardown waits for the exit of a child it sent SIGKILL. */
const KILL_WAIT_MS = 500;
/** How long the teardown reads what is left in the pipes before it closes them. */
const DRAIN_MS = 500;
/** How much of the end of a server's stderr is kept. */
const STDERR_TAIL_CHARS = 64 * 1024;

export type ProbeChildExit =
  | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }
  | { kind: "spawn-error"; error: NodeJS.ErrnoException };

export interface ProbeChildSpec {
  exe: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd?: string | undefined;
  /**
   * `server`: stdin and stderr are pipes, stdout is handed on line by line,
   * and `end()` gives the child the end of stdin, SIGTERM and a grace before
   * SIGKILL. `command`: no stdin, stderr dropped, stdout collected, SIGKILL
   * at once.
   */
  kind: "server" | "command";
  /**
   * `server`: the longest line, in characters; `command`: the whole output,
   * in bytes. A child that writes more is killed with its group.
   */
  stdoutLimit: number;
  onLine?: (line: string) => void;
}

export interface ProbeChild {
  /** Resolves when the child has exited, or could not be started. Never rejects. */
  readonly exited: Promise<ProbeChildExit>;
  /** True once the output went over `stdoutLimit`. */
  overflowed(): boolean;
  /** The collected output of a `command`. */
  stdoutText(): string;
  /** The end of a server's stderr. */
  stderrText(): string;
  write(text: string): void;
  /** End the child and what is left in its group, then close the pipes. */
  end(): Promise<void>;
}

/** The value of `done`, or `undefined` when `ms` pass first. */
export async function within<T>(ms: number, done: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, ms, undefined);
  });
  try {
    return await Promise.race([done, limit]);
  } finally {
    clearTimeout(timer);
  }
}

const live = new Set<ChildProcess>();
/** Releases that have not yet waited out their two event-loop turns. */
let pendingReleases = 0;
const END_SIGNALS = ["SIGINT", "SIGQUIT", "SIGTERM", "SIGHUP"] as const;

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  // Never 1 or below: `kill(-1)` and `kill(0)` reach far more than a child.
  if (pid === undefined || pid <= 1) return;
  try {
    if (process.platform !== "win32") process.kill(-pid, signal);
    else child.kill(signal);
  } catch {
    /* the group is already empty (ESRCH) */
  }
}

function onEndSignal(signal: NodeJS.Signals): void {
  for (const child of live) signalGroup(child, "SIGKILL");
  unlisten();
  // Alone, harness ends by the signal it received, as it would without a
  // handler. Another listener keeps its say over what the signal does. This
  // one is prepended, so a listener that removes itself when called (`once`,
  // and the exit hooks that re-raise when they are the last one) is still
  // counted here and still sees one listener fewer than before.
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}

function listen(): void {
  for (const signal of END_SIGNALS) {
    if (!process.listeners(signal).includes(onEndSignal)) {
      process.prependListener(signal, onEndSignal);
    }
  }
}

function unlisten(): void {
  for (const signal of END_SIGNALS) process.off(signal, onEndSignal);
}

/** Remove the listeners, unless a child is live or a release is pending. */
function unlistenWhenIdle(): void {
  if (live.size === 0 && pendingReleases === 0) unlisten();
}

async function release(child: ChildProcess): Promise<void> {
  live.delete(child);
  // A signal that has arrived is handed out in the event loop's next poll, and
  // removing the last listener before that drops it: the process lives on. Two
  // turns, because after one the loop may not have polled yet (a release in a
  // poll callback). A signal that arrives between that poll and the removal is
  // still dropped. Each release waits its own two turns: an earlier one must
  // not remove the listeners right after a later child was released.
  pendingReleases += 1;
  await nextTurn();
  await nextTurn();
  pendingReleases -= 1;
  unlistenWhenIdle();
}

/** Start a probe child. Throws when `spawn` itself throws. */
export function startProbeChild(spec: ProbeChildSpec): ProbeChild {
  // Listening before the start: a signal that arrives from here on is
  // delivered through the event loop, after the child is in `live`.
  listen();
  let child: ChildProcess;
  try {
    child = spawn(spec.exe, [...spec.args], {
      cwd: spec.cwd,
      env: spec.env,
      stdio: spec.kind === "server" ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "ignore"],
      detached: process.platform !== "win32",
    });
  } catch (err) {
    unlistenWhenIdle();
    throw err;
  }
  live.add(child);

  // A command that cannot be started reports it here, asynchronously, and
  // emits no 'exit'. The listener also keeps any other 'error' from crashing.
  const exited = new Promise<ProbeChildExit>((resolve) => {
    child.once("exit", (code, signal) => resolve({ kind: "exit", code, signal }));
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (child.pid === undefined) resolve({ kind: "spawn-error", error });
    });
  });

  let overflowed = false;
  let stdout = "";
  let stdoutBytes = 0;
  let stderr = "";

  function overflow(): void {
    overflowed = true;
    stdout = "";
    signalGroup(child, "SIGKILL");
    child.stdout?.destroy();
  }

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (spec.kind === "command") {
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes > spec.stdoutLimit) overflow();
      else stdout += chunk;
      return;
    }
    const lines = chunk.split("\n");
    lines[0] = stdout + lines[0];
    stdout = lines.pop()!;
    for (const line of lines) {
      if (line.length > spec.stdoutLimit) return overflow();
      spec.onLine?.(line);
    }
    if (stdout.length > spec.stdoutLimit) overflow();
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS);
  });
  // A closed pipe (EPIPE) is diagnosed by the exit, not by a stream error.
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.on("error", () => {});

  const running = (): boolean => child.exitCode === null && child.signalCode === null;

  async function end(): Promise<void> {
    // A child that never started has nothing to signal and emits no 'exit'.
    if (child.pid !== undefined) {
      child.stdin?.end();
      if (spec.kind === "server" && running()) {
        signalGroup(child, "SIGTERM");
        await within(TERM_GRACE_MS, exited);
      }
      // Also after the child is gone: what it forked stays in its group.
      signalGroup(child, "SIGKILL");
      await within(KILL_WAIT_MS, exited);
      // 'exit' can come before the last output is read. A grandchild outside
      // the group can hold a pipe for good, so the wait is bounded.
      const read = [child.stdout, child.stderr].map((s) => (s ? finished(s).catch(() => {}) : null));
      await within(DRAIN_MS, Promise.all(read));
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
    await release(child);
  }

  let ending: Promise<void> | undefined;
  return {
    exited,
    overflowed: () => overflowed,
    stdoutText: () => stdout,
    stderrText: () => stderr,
    write: (text) => void child.stdin?.write(text),
    end: () => (ending ??= end()),
  };
}
