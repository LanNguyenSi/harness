import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { McpServer } from "../schema/index.js";
import { VERSION } from "../version.js";
import { buildProbeEnv, withheldVariableHint } from "./probe-env.js";

export type McpProbeOutcome =
  | { kind: "healthy"; latencyMs: number }
  | {
      kind: "error";
      latencyMs: number;
      message: string;
      /**
       * Set when the failure is a `spawn` `ENOENT` (the declared binary
       * could not be resolved at all, as opposed to the process starting
       * and then misbehaving). Doctor uses this to decide whether a
       * PATH-shadow remediation hint applies (harness/7f8fb4bc).
       */
      enoent?: boolean;
      /**
       * One-line PATH-shadow remediation, populated by the doctor layer
       * (which knows the resolved npm global bin dir) when an `enoent`
       * binary is found to actually exist there, just not on PATH.
       */
      pathHint?: string;
      /**
       * One-line probe-environment remediation: names a variable the probe
       * withheld whose name the server's own stderr mentions, or says once
       * that the probe runs with a reduced environment. Set on every
       * failure outcome that could be an unset variable; never on
       * `healthy` / `disabled` / `missing-verb`.
       */
      envHint?: string;
    }
  /**
   * Server exited with code 0 BEFORE the doctor received a JSON-RPC
   * response. Distinct from `error` because the process did not crash;
   * the most likely cause is a config issue (missing env var, wrong
   * stdio mode) rather than a broken server. Format renders this
   * without the "FAILED:" prefix that `error` carries.
   */
  | {
      kind: "no-response";
      latencyMs: number;
      phase: "initialize" | "verb";
      verb?: string;
      /** Probe-environment remediation line, see the `error` variant. */
      envHint?: string;
    }
  | { kind: "missing-verb" }
  | { kind: "disabled" };

export interface McpProbeResult {
  name: string;
  outcome: McpProbeOutcome;
}

/** How long a probe child gets to die from SIGTERM before the teardown escalates to SIGKILL. */
export const TERM_GRACE_MS = 2000;

export interface McpProbe {
  call(server: McpServer): Promise<McpProbeResult>;
}

export interface RealMcpProbeOptions {
  cwd?: string;
  /**
   * Injection point for the environment the probe PROJECTS its child
   * environment from; defaults to `process.env`. Documented (and used) for
   * tests: the projection under test is a function of this input, and no
   * production caller overrides it.
   */
  env?: NodeJS.ProcessEnv;
}

interface PendingResponse {
  id: number;
  resolve: (value: unknown) => void;
}

function expandHomePath(p: string): string {
  if (p === "~") return process.env.HOME ?? "";
  if (p.startsWith("~/")) return `${process.env.HOME ?? ""}/${p.slice(2)}`;
  return p;
}

function commandToArgs(server: McpServer): { exe: string; args: string[] } {
  const list = Array.isArray(server.command)
    ? server.command
    : server.command.trim().split(/\s+/);
  const exe = expandHomePath(list[0] ?? "");
  const args = list.slice(1).map(expandHomePath);
  return { exe, args };
}

/**
 * Build the `error` outcome for a spawn-time failure (as opposed to a
 * failure after the process started). `ENOENT` — the binary is not
 * resolvable at all — gets the "not found on PATH" wording the doctor
 * summary and PATH-shadow hint (added by the doctor layer) key off of;
 * any other errno (e.g. `EACCES`) still reports gracefully but without
 * implying a PATH problem.
 */
function spawnErrorOutcome(
  exe: string,
  err: NodeJS.ErrnoException | null,
  latencyMs: number,
): McpProbeOutcome {
  if (err?.code === "ENOENT") {
    return {
      kind: "error",
      latencyMs,
      message: `${exe} not found on PATH (spawn ENOENT)`,
      enoent: true,
    };
  }
  return {
    kind: "error",
    latencyMs,
    message: `spawn ${exe} failed: ${err?.message ?? "unknown spawn error"}`,
  };
}

async function runRealProbe(
  server: McpServer,
  opts: RealMcpProbeOptions,
): Promise<McpProbeResult> {
  if (server.enabled === false) {
    return { name: server.name, outcome: { kind: "disabled" } };
  }
  if (!server.health) {
    return { name: server.name, outcome: { kind: "missing-verb" } };
  }
  const { exe, args } = commandToArgs(server);
  const timeoutMs = server.health.timeout_ms ?? 5000;
  const start = Date.now();

  // The child environment: only the names PROBE_ENV_ALLOWLIST carries that
  // the parent sets, plus this server's declared `env` (which wins). The
  // same projection the version probe uses, see src/probes/probe-env.ts.
  const probeEnv = buildProbeEnv(server.env, {
    ...(opts.env !== undefined ? { parentEnv: opts.env } : {}),
  });

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(exe, args, {
      cwd: opts.cwd,
      env: probeEnv.env,
      stdio: ["pipe", "pipe", "pipe"],
      // POSIX: put the server in its own process group so the teardown
      // below can SIGKILL everything it forked (npx/uvx start
      // grandchildren that would otherwise hold the pipes open and outlive
      // the probe). Windows has no process groups; there the probe kills
      // the child it started, nothing else.
      detached: process.platform !== "win32",
    });
  } catch (err) {
    return {
      name: server.name,
      outcome: {
        kind: "error",
        latencyMs: Date.now() - start,
        message: `spawn failed: ${(err as Error).message}`,
      },
    };
  }

  const pending = new Map<number, PendingResponse>();
  let stderrBuf = "";
  let stdoutBuf = "";
  let processExited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  // A declared MCP whose binary cannot be resolved (spawn ENOENT, or any
  // other spawn-time failure such as EACCES) emits an 'error' event on
  // `child` ASYNCHRONOUSLY, not a synchronous throw from `spawn()` above.
  // Node's EventEmitter treats an 'error' event with zero listeners as an
  // unhandled exception that crashes the whole process — this is exactly
  // the "spawn grounding-mcp ENOENT ... emitted 'error' event on
  // ChildProcess" dogfood crash (harness/7f8fb4bc). Listening here turns
  // it into a normal, per-server doctor outcome instead.
  let spawnErr: NodeJS.ErrnoException | null = null;
  child.on("error", (err) => {
    spawnErr = err as NodeJS.ErrnoException;
  });

  child.stderr.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
  });
  child.stdin.on("error", () => {
    /* server closed stdin (EPIPE); the exit listener below handles the diagnostic */
  });

  child.on("exit", (code, signal) => {
    processExited = true;
    exitCode = code;
    exitSignal = signal;
  });

  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBuf += chunk.toString("utf8");
    let nl = stdoutBuf.indexOf("\n");
    while (nl !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line) {
        try {
          const msg = JSON.parse(line) as { id?: number };
          if (typeof msg.id === "number") {
            const handler = pending.get(msg.id);
            if (handler) {
              pending.delete(msg.id);
              handler.resolve(msg);
            }
          }
        } catch {
          /* ignore non-JSON lines */
        }
      }
      nl = stdoutBuf.indexOf("\n");
    }
  });

  function send(id: number, method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise<unknown>((resolve) => {
      pending.set(id, { id, resolve });
      try {
        if (!processExited && !child.stdin.destroyed && child.stdin.writable) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        }
      } catch {
        /* server already closed; the waitForExit branch will resolve the race */
      }
    });
  }

  function waitForExit(): Promise<"exit"> {
    return new Promise((resolve) => {
      if (processExited) resolve("exit");
      else child.once("exit", () => resolve("exit"));
    });
  }

  function waitForSpawnError(): Promise<"spawn-error"> {
    return new Promise((resolve) => {
      if (spawnErr) resolve("spawn-error");
      else child.once("error", () => resolve("spawn-error"));
    });
  }

  const timers = new Set<NodeJS.Timeout>();
  function timeoutPromise(): Promise<"timeout"> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        timers.delete(t);
        resolve("timeout");
      }, timeoutMs);
      t.unref();
      timers.add(t);
    });
  }
  function clearTimers(): void {
    for (const t of timers) clearTimeout(t);
    timers.clear();
  }

  // Remediation line for a failure that could be an unset variable: name
  // the withheld variable the server's own stderr mentions, else say once
  // that the probe passes a reduced environment (src/probes/probe-env.ts).
  function envHint(): string {
    return withheldVariableHint(stderrBuf, probeEnv.withheldNames);
  }

  /** Resolve `true` when the child exits, `false` when `ms` pass first. */
  function waitExit(ms: number): Promise<boolean> {
    if (processExited) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const onExit = (): void => {
        clearTimeout(t);
        timers.delete(t);
        resolve(true);
      };
      const t = setTimeout(() => {
        timers.delete(t);
        child.off("exit", onExit);
        resolve(false);
      }, ms);
      t.unref();
      timers.add(t);
      child.once("exit", onExit);
    });
  }

  // End what the probe started and leave nothing behind. The child leads
  // its own process group (POSIX, `detached`), so a signal aimed at the
  // group reaches everything it forked, not just the process the probe
  // started. stdin ends; SIGTERM to the group; up to TERM_GRACE_MS for a
  // clean exit; then SIGKILL to the group, sent whether or not the grace
  // ended the child, and even when the child had already exited, because a
  // launcher that dies on SIGTERM (or before the teardown) otherwise leaves
  // a SIGTERM-ignoring grandchild alive holding the pipes open. A pid of
  // 1 or below is never signalled; a child that never started (a spawn failure emits
  // no 'exit') is skipped entirely, so the probe answers at once.
  async function teardown(): Promise<void> {
    const pid = child.pid;
    const posix = process.platform !== "win32";
    if (spawnErr === null && pid !== undefined && pid > 1) {
      try {
        child.stdin.end();
      } catch {
        /* stdin already closed by the server */
      }
      if (!processExited) {
        try {
          if (posix) process.kill(-pid, "SIGTERM");
          else child.kill("SIGTERM");
        } catch {
          /* already gone */
        }
        await waitExit(TERM_GRACE_MS);
      }
      try {
        if (posix) process.kill(-pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* the group / child is already gone */
      }
      await waitExit(500);
    }
    child.stdout.destroy();
    child.stderr.destroy();
    if (!child.stdin.destroyed) child.stdin.destroy();
  }

  try {
    const initResult = await Promise.race([
      send(1, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "harness-doctor", version: VERSION },
      }),
      waitForExit(),
      timeoutPromise(),
      waitForSpawnError(),
    ]);
    if (initResult === "spawn-error") {
      return {
        name: server.name,
        outcome: spawnErrorOutcome(exe, spawnErr, Date.now() - start),
      };
    }
    if (initResult === "exit") {
      const latencyMs = Date.now() - start;
      // Clean exit (code 0) before responding looks like a config issue
      // (missing env var, wrong CLI mode, etc.), not a real failure.
      // Render as a distinct outcome so the doctor line drops the
      // "FAILED:" prefix.
      if (exitCode === 0) {
        return {
          name: server.name,
          outcome: {
            kind: "no-response",
            latencyMs,
            phase: "initialize",
            envHint: envHint(),
          },
        };
      }
      const trimmed = stderrBuf.trim().split("\n").pop()?.trim() || "(no stderr)";
      const status =
        exitCode !== null ? `exit ${exitCode}` : exitSignal ? `signal ${exitSignal}` : "exited";
      return {
        name: server.name,
        outcome: {
          kind: "error",
          latencyMs,
          message: `process ${status}: ${trimmed}`,
          envHint: envHint(),
        },
      };
    }
    if (initResult === "timeout") {
      return {
        name: server.name,
        outcome: {
          kind: "error",
          latencyMs: Date.now() - start,
          message: `initialize timed out after ${timeoutMs}ms`,
          envHint: envHint(),
        },
      };
    }

    try {
      if (!processExited && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        );
      }
    } catch {
      /* server already closed */
    }

    const verbResult = await Promise.race([
      send(2, "tools/call", {
        name: server.health.verb,
        arguments: {},
      }),
      waitForExit(),
      timeoutPromise(),
      waitForSpawnError(),
    ]);
    if (verbResult === "spawn-error") {
      return {
        name: server.name,
        outcome: spawnErrorOutcome(exe, spawnErr, Date.now() - start),
      };
    }
    if (verbResult === "exit") {
      const latencyMs = Date.now() - start;
      if (exitCode === 0) {
        return {
          name: server.name,
          outcome: {
            kind: "no-response",
            latencyMs,
            phase: "verb",
            verb: server.health.verb,
            envHint: envHint(),
          },
        };
      }
      const trimmed = stderrBuf.trim().split("\n").pop()?.trim() || "(no stderr)";
      return {
        name: server.name,
        outcome: {
          kind: "error",
          latencyMs,
          message: `process exited during ${server.health.verb}: ${trimmed}`,
          envHint: envHint(),
        },
      };
    }
    if (verbResult === "timeout") {
      return {
        name: server.name,
        outcome: {
          kind: "error",
          latencyMs: Date.now() - start,
          message: `${server.health.verb} timed out after ${timeoutMs}ms`,
          envHint: envHint(),
        },
      };
    }

    const response = verbResult as { result?: unknown; error?: { message?: string } };
    if (response.error) {
      return {
        name: server.name,
        outcome: {
          kind: "error",
          latencyMs: Date.now() - start,
          message: response.error.message ?? "unknown MCP error",
        },
      };
    }
    return {
      name: server.name,
      outcome: { kind: "healthy", latencyMs: Date.now() - start },
    };
  } finally {
    clearTimers();
    // Awaited, so "dead when the probe has returned" is the contract the
    // caller actually observes, not a best-effort side effect.
    await teardown();
  }
}

export class RealMcpProbe implements McpProbe {
  constructor(private readonly opts: RealMcpProbeOptions = {}) {}
  call(server: McpServer): Promise<McpProbeResult> {
    return runRealProbe(server, this.opts);
  }
}

export async function probeAll(
  servers: McpServer[],
  probe: McpProbe,
): Promise<McpProbeResult[]> {
  return Promise.all(servers.map((s) => probe.call(s)));
}
