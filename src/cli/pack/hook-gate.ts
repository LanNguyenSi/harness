// The parts every blocking pack hook shares: the block contract of each
// runtime, the refusal of a hook line that cannot be trusted, and the
// fail-closed read of the event on stdin. What a hook refuses, and the text it
// gives the agent, stays in the hook.

import { boundUtf8 } from "../../runtime/bounded-text.js";
import { escapeControlCharsForDisplay } from "../../io/display-text.js";
import { STDIO_DRAIN_TIMEOUT_MS, tolerateClosedStdio } from "../drain-stdio.js";
import { readStdinChecked } from "./hook-bootstrap.js";

/** The runtimes whose block contract the hooks speak. */
export const HOOK_RUNTIMES = ["claude-code", "codex"] as const;

const CODEX_EXIT_BLOCK = 2;

/** Cap on the listed unread arguments, so the sentences around the list are never cut. */
const UNREAD_ARGUMENTS_MAX_BYTES = 512;

export interface HookGateOptions {
  /** Defaults to process.stdin. */
  stdin?: NodeJS.ReadableStream;
  /** Defaults to process.stdout. */
  stdout?: NodeJS.WritableStream;
  /** Defaults to process.stderr. */
  stderr?: NodeJS.WritableStream;
  /** Block contract: `claude-code` (default) or `codex`. */
  runtime?: string;
  /** Command-line arguments no option took; any of them refuses with exit 2. */
  unreadArguments?: readonly string[];
}

export interface HookGateResult {
  exitCode: number;
  blocked: boolean;
  /** Diagnostic line emitted to stderr (always, even on allow). */
  diagnostic: string;
}

export type HookEventRead =
  | { kind: "event"; event: Record<string, unknown> }
  | { kind: "refused"; result: HookGateResult };

export interface HookGate {
  stderr: NodeJS.WritableStream;
  /** Let the tool call run. */
  allow: (diagnostic: string) => HookGateResult;
  /** Refuse the tool call in the runtime's block contract. */
  block: (detail: string, agentText: string) => Promise<HookGateResult>;
  /**
   * Refuse with exit 2, which both runtimes read as a block, when the hook
   * line has arguments the hook did not read, an unknown runtime, or an empty
   * value for one of `paths`.
   */
  refuseHookLine: (paths: Readonly<Record<string, string | undefined>>) => HookGateResult | undefined;
  /** The event on stdin; one that did not arrive whole or is no JSON object is refused. */
  readEvent: () => Promise<HookEventRead>;
}

type EnvelopeWrite = { delivered: true } | { delivered: false; why: string };

/**
 * Write `text` to `stream` and wait for the write to complete, for at most
 * `timeoutMs`. The write counts as failed when the stream is already closed,
 * when the completion callback carries an error, when the stream emits
 * 'error' during the wait, or when it has closed by the time the wait ends.
 * A wait that ends with the stream still open is a slow reader, not a failed
 * write: the entry point's drain gives the rest of the text its own bounded
 * wait.
 */
function writeAndAwait(stream: NodeJS.WritableStream, text: string, timeoutMs: number): Promise<EnvelopeWrite> {
  const closedReason = (): string | undefined => {
    const s = stream as { destroyed?: boolean; writable?: boolean };
    return s.destroyed === true || s.writable === false ? "stdout is closed" : undefined;
  };
  return new Promise<EnvelopeWrite>((resolve) => {
    const before = closedReason();
    if (before !== undefined) {
      resolve({ delivered: false, why: before });
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const onError = (err: Error): void => settle({ delivered: false, why: err.message });
    const settle = (result: EnvelopeWrite): void => {
      clearTimeout(timer);
      stream.removeListener("error", onError);
      resolve(result);
    };
    stream.on("error", onError);
    timer = setTimeout(() => {
      const why = closedReason();
      settle(why === undefined ? { delivered: true } : { delivered: false, why });
    }, timeoutMs);
    try {
      stream.write(text, (err?: Error | null) => {
        settle(err ? { delivered: false, why: err.message } : { delivered: true });
      });
    } catch (err) {
      settle({ delivered: false, why: err instanceof Error ? err.message : String(err) });
    }
  });
}

function claudeBlockEnvelope(reason: string): string {
  return JSON.stringify({
    decision: "block",
    reason,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });
}

/** The block contract of `harness pack hook <verb>`. */
export function openHookGate(verb: string, opts: HookGateOptions): HookGate {
  const runtime = opts.runtime ?? "claude-code";
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  // Before the first write of any kind: a reader that has gone makes a write
  // fail with EPIPE, and the error is emitted while the hook is still
  // awaiting something else, so a listener attached only at exit comes too
  // late. The exit code is the decision's, whatever happens to the pipe.
  tolerateClosedStdio([stdout, stderr]);
  const note = (msg: string): void => {
    stderr.write(`harness pack hook ${verb}: ${msg}\n`);
  };
  const refuseCall = (diagnostic: string): HookGateResult => {
    note(diagnostic);
    return { exitCode: CODEX_EXIT_BLOCK, blocked: true, diagnostic };
  };

  const refuseHookLine: HookGate["refuseHookLine"] = (paths) => {
    const unread = opts.unreadArguments ?? [];
    if (unread.length > 0) {
      // Any option may be among the unread arguments, `--runtime` too, so no
      // runtime's envelope can be chosen: exit 2 is what both read as a block.
      const list = boundUtf8(escapeControlCharsForDisplay(JSON.stringify(unread)), UNREAD_ARGUMENTS_MAX_BYTES);
      return refuseCall(
        `BLOCK: the hook did not read these arguments: ${list.replace("\n", " ")}. ` +
          `A "--" or a stray word in the hook line causes this, so no tool call is judged and every one is refused. ` +
          `Ask the operator to correct the hook line.`,
      );
    }
    if (!(HOOK_RUNTIMES as readonly string[]).includes(runtime)) {
      // The value comes from the command line, so the diagnostic is bounded like every other block detail.
      return refuseCall(
        boundUtf8(`BLOCK: unknown --runtime ${JSON.stringify(runtime)} (expected ${HOOK_RUNTIMES.join(" or ")}); refusing`),
      );
    }
    // An empty path (most often an unset shell variable) would fall back to a
    // default and judge by something the hook line did not ask for. Exit 2
    // under either runtime, never a usage error's 64, which a host reads as
    // allow.
    const emptyFlag = Object.keys(paths).find((flag) => paths[flag] === "");
    if (emptyFlag === undefined) return undefined;
    return refuseCall(
      `BLOCK: ${emptyFlag} got an empty value (most often an unset shell variable), so no tool call is judged ` +
        `and every one is refused. Ask the operator to correct the hook line.`,
    );
  };

  // Every block flows through here, so the detail and the agent text are cut
  // to a fixed size once, whatever they embed (a manifest parse error grows
  // with the manifest). The envelope is built from the cut text with
  // JSON.stringify, so the cut cannot break the JSON.
  const block: HookGate["block"] = async (detail, agentText) => {
    const diagnostic = boundUtf8(`BLOCK: ${detail}`);
    const bounded = boundUtf8(agentText);
    note(diagnostic);
    if (runtime === "codex") {
      stderr.write(`${bounded}\n`);
      return { exitCode: CODEX_EXIT_BLOCK, blocked: true, diagnostic };
    }
    const written = await writeAndAwait(stdout, `${claudeBlockEnvelope(bounded)}\n`, STDIO_DRAIN_TIMEOUT_MS);
    if (written.delivered) return { exitCode: 0, blocked: true, diagnostic };
    // Exit 0 without the envelope would be read as an allow, so the block
    // falls back to the exit code both runtimes read as one.
    try {
      stderr.write(
        `harness pack hook ${verb}: the block envelope could not be written to stdout (${written.why}); ` +
          `exiting ${CODEX_EXIT_BLOCK} so the refusal still counts as a block.\n${bounded}\n`,
      );
    } catch {
      // best effort: stderr may be gone as well; the exit code carries the decision
    }
    return { exitCode: CODEX_EXIT_BLOCK, blocked: true, diagnostic };
  };

  const readEvent: HookGate["readEvent"] = async () => {
    // A read that timed out never received the whole event, so nothing can be
    // judged: refuse (fail closed).
    const read = await readStdinChecked(opts.stdin ?? process.stdin);
    if (read.timedOut) {
      const reason =
        `stdin timeout: no complete event arrived and closed on stdin within ${read.idleTimeoutMs} ms, ` +
        `so ${verb} cannot judge the tool call and refuses it (fail closed). Retry the tool call.`;
      return { kind: "refused", result: await block(reason, reason) };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      parsed = undefined;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      const detail = "the event on stdin is not a JSON object";
      return {
        kind: "refused",
        result: await block(detail, `${verb}: refusing the tool call: ${detail}, so it cannot be judged.`),
      };
    }
    return { kind: "event", event: parsed as Record<string, unknown> };
  };

  return {
    stderr,
    allow: (diagnostic) => {
      note(diagnostic);
      return { exitCode: 0, blocked: false, diagnostic };
    },
    block,
    refuseHookLine,
    readEvent,
  };
}
