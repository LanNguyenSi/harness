import type { McpServer } from "../schema/index.js";
import { VERSION } from "../version.js";
import { startProbeChild, within, type ProbeChild, type ProbeChildExit } from "./probe-child.js";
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
       * One-line probe-environment remediation: names the variables the probe
       * withheld that the server's stderr or error answer mentions, or says
       * once that the probe runs with a reduced environment. Set on every
       * failure of a server that started; never on a spawn failure,
       * `healthy`, `disabled` or `missing-verb`.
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

/** The longest line a server may answer on; a health answer is far smaller. */
const MAX_LINE_CHARS = 8 * 1024 * 1024;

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

interface JsonRpcResponse {
  result?: unknown;
  error?: { message?: string; data?: unknown };
}

/** The text of a JSON-RPC error answer, searched for withheld names like stderr. */
function errorAnswerText(error: NonNullable<JsonRpcResponse["error"]>): string {
  return [error.message, error.data]
    .filter((part) => part !== undefined)
    .map((part) => (typeof part === "string" ? part : JSON.stringify(part)))
    .join("\n");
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

  const pending = new Map<number, (response: JsonRpcResponse) => void>();
  function onLine(raw: string): void {
    const line = raw.trim();
    if (!line) return;
    try {
      const msg = JSON.parse(line) as JsonRpcResponse & { id?: number };
      if (typeof msg.id === "number") {
        const resolve = pending.get(msg.id);
        if (resolve) {
          pending.delete(msg.id);
          resolve(msg);
        }
      }
    } catch {
      /* ignore non-JSON lines */
    }
  }

  // Start, output bounds, process group, signals and teardown are the shared
  // helper's (src/probes/probe-child.ts). A binary that cannot be resolved
  // (spawn ENOENT, or EACCES) does not throw here: it comes back through
  // `exited` as a `spawn-error` (harness/7f8fb4bc).
  let child: ProbeChild;
  try {
    child = startProbeChild({
      exe,
      args,
      env: probeEnv.env,
      cwd: opts.cwd,
      kind: "server",
      stdoutLimit: MAX_LINE_CHARS,
      onLine,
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

  function frame(message: Record<string, unknown>): void {
    child.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  /** Send a request; the answer, the exit of the child, or `undefined` after `timeoutMs`. */
  function request(
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<{ response: JsonRpcResponse } | { exit: ProbeChildExit } | undefined> {
    const answer = new Promise<{ response: JsonRpcResponse }>((resolve) => {
      pending.set(id, (response) => resolve({ response }));
      frame({ id, method, params });
    });
    return within(timeoutMs, Promise.race([answer, child.exited.then((exit) => ({ exit }))]));
  }

  // Remediation line for a failure that could be an unset variable: name the
  // withheld variables the server's stderr or its error answers mention, else
  // say once that the probe passes a reduced environment (probe-env.ts).
  const errorAnswers: string[] = [];
  function envHint(): string {
    return withheldVariableHint(
      [child.stderrText(), ...errorAnswers].join("\n"),
      probeEnv.withheldNames,
    );
  }

  /** The outcome of a request that got no answer. */
  async function unanswered(
    exit: ProbeChildExit | undefined,
    phase: "initialize" | "verb",
  ): Promise<McpProbeOutcome> {
    const latencyMs = Date.now() - start;
    const verb = server.health!.verb;
    // Ending the child also reads what is left of its stderr.
    await child.end();
    if (exit === undefined) {
      const waited = phase === "initialize" ? "initialize" : verb;
      return {
        kind: "error",
        latencyMs,
        message: `${waited} timed out after ${timeoutMs}ms`,
        envHint: envHint(),
      };
    }
    if (exit.kind === "spawn-error") return spawnErrorOutcome(exe, exit.error, latencyMs);
    if (child.overflowed()) {
      return {
        kind: "error",
        latencyMs,
        message: `server wrote a line longer than ${MAX_LINE_CHARS} characters`,
        envHint: envHint(),
      };
    }
    // Clean exit (code 0) before responding looks like a config issue
    // (missing env var, wrong CLI mode, etc.), not a real failure. Render as
    // a distinct outcome so the doctor line drops the "FAILED:" prefix.
    if (exit.code === 0) {
      return {
        kind: "no-response",
        latencyMs,
        phase,
        ...(phase === "verb" ? { verb } : {}),
        envHint: envHint(),
      };
    }
    const trimmed = child.stderrText().trim().split("\n").pop()?.trim() || "(no stderr)";
    const status =
      exit.code !== null ? `exit ${exit.code}` : exit.signal ? `signal ${exit.signal}` : "exited";
    return {
      kind: "error",
      latencyMs,
      message:
        phase === "initialize"
          ? `process ${status}: ${trimmed}`
          : `process exited during ${verb}: ${trimmed}`,
      envHint: envHint(),
    };
  }

  try {
    const init = await request(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "harness-doctor", version: VERSION },
    });
    if (init === undefined || "exit" in init) {
      return { name: server.name, outcome: await unanswered(init?.exit, "initialize") };
    }
    // An error answer to initialize does not end the probe (the verb decides),
    // but what it says counts for the hint.
    if (init.response.error) errorAnswers.push(errorAnswerText(init.response.error));

    frame({ method: "notifications/initialized" });

    const verb = await request(2, "tools/call", { name: server.health.verb, arguments: {} });
    if (verb === undefined || "exit" in verb) {
      return { name: server.name, outcome: await unanswered(verb?.exit, "verb") };
    }
    const { error } = verb.response;
    if (error) {
      errorAnswers.push(errorAnswerText(error));
      return {
        name: server.name,
        outcome: {
          kind: "error",
          latencyMs: Date.now() - start,
          message: error.message ?? "unknown MCP error",
          envHint: envHint(),
        },
      };
    }
    return {
      name: server.name,
      outcome: { kind: "healthy", latencyMs: Date.now() - start },
    };
  } finally {
    // Awaited, so "dead when the probe has returned" is the contract the
    // caller actually observes, not a best-effort side effect.
    await child.end();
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
