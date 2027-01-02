import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RealMcpProbe } from "../../src/probes/mcp.js";
import type { McpServer } from "../../src/schema/index.js";

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function makeScript(contents: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-mcp-probe-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "server.sh");
  fs.writeFileSync(file, contents, "utf8");
  fs.chmodSync(file, 0o755);
  return file;
}

describe("RealMcpProbe", () => {
  it("returns disabled outcome for an enabled:false server without spawning", async () => {
    const probe = new RealMcpProbe();
    const server: McpServer = {
      name: "x",
      command: ["/nonexistent/binary"],
      enabled: false,
    };
    const result = await probe.call(server);
    expect(result.outcome.kind).toBe("disabled");
  });

  it("returns missing-verb when health is absent", async () => {
    const probe = new RealMcpProbe();
    const server: McpServer = {
      name: "x",
      command: ["/usr/bin/true"],
      enabled: true,
    };
    const result = await probe.call(server);
    expect(result.outcome.kind).toBe("missing-verb");
  });

  it("returns error with stderr message when the server exits immediately", async () => {
    const script = makeScript(
      "#!/bin/sh\necho 'Cannot find module sqlite-vec' >&2\nexit 1\n",
    );
    const probe = new RealMcpProbe();
    const server: McpServer = {
      name: "broken-oracle",
      command: [script],
      health: { verb: "ping", timeout_ms: 8000 },
      enabled: true,
    };
    const result = await probe.call(server);
    expect(result.outcome.kind).toBe("error");
    if (result.outcome.kind === "error") {
      expect(result.outcome.message).toContain("Cannot find module sqlite-vec");
      expect(result.outcome.message).toMatch(/exit 1/);
    }
  });

  it("returns no-response (not error) when the server exits cleanly without responding", async () => {
    // Surfaced during v0.1.0 dogfood: agent-tasks exits 0 from the doctor
    // probe because it is launched without a token and shuts down quietly.
    // Reporting that as "FAILED" misleads; surface it as a distinct outcome.
    //
    // timeout_ms raised 2000->8000 (task 2026-07-18 subprocess-test-deflake,
    // T-002): this outcome depends on the child's `exit` event winning a
    // `Promise.race` against the init timeout (src/probes/mcp.ts ~228-238).
    // The script exits immediately, so on an idle machine `exit` always
    // wins; under full-suite CPU contention the event loop can be slow to
    // observe/process that `exit` event before the timer fires, flipping
    // the outcome to "error"/timed-out instead — exactly the flake the
    // reviewer's re-validation caught here. Raising the budget only gives
    // the (already-fast) exit event more headroom to win the race; it does
    // not make this an intentional-timeout test, so the assertions below
    // (outcome.kind, outcome.phase) are unchanged.
    const script = makeScript("#!/bin/sh\nexit 0\n");
    const probe = new RealMcpProbe();
    const server: McpServer = {
      name: "agent-tasks",
      command: [script],
      health: { verb: "ping", timeout_ms: 8000 },
      enabled: true,
    };
    const result = await probe.call(server);
    expect(result.outcome.kind).toBe("no-response");
    if (result.outcome.kind === "no-response") {
      expect(result.outcome.phase).toBe("initialize");
    }
  });

  it("returns error with timeout message when the server hangs and never responds", async () => {
    const script = makeScript("#!/bin/sh\nsleep 10\n");
    const probe = new RealMcpProbe();
    const server: McpServer = {
      name: "hung",
      command: [script],
      health: { verb: "ping", timeout_ms: 250 },
      enabled: true,
    };
    const result = await probe.call(server);
    expect(result.outcome.kind).toBe("error");
    if (result.outcome.kind === "error") {
      expect(result.outcome.message).toMatch(/timed out/);
    }
  });

  it("returns healthy when the server completes the init + tools/call handshake", async () => {
    const script = makeScript(`#!/usr/bin/env node
let buf = "";
process.stdin.on("data", (d) => {
  buf += d.toString();
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    try {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05" } }) + "\\n");
      } else if (msg.method === "tools/call") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n");
      }
    } catch {}
    nl = buf.indexOf("\\n");
  }
});
`);
    const probe = new RealMcpProbe();
    const server: McpServer = {
      name: "fake-mcp",
      command: ["node", script],
      health: { verb: "ping", timeout_ms: 8000 },
      enabled: true,
    };
    const result = await probe.call(server);
    expect(result.outcome.kind).toBe("healthy");
  });

  /**
   * Verb-phase coverage block: server passes initialize but the verb
   * call goes wrong in three different ways. These exercise probe code
   * paths that PR #11 (v0.1.0) shipped but did not have direct
   * test coverage for.
   */

  it("surfaces a verb-call timeout (server hangs after initialize)", async () => {
    // The probe arms the SAME timeout_ms=250 for the initialize phase at
    // spawn time (src/probes/mcp.ts, the init Promise.race), so anything
    // that slows the child from spawn to its init answer races that timer
    // and yields "initialize timed out after 250ms" instead of the asserted
    // verb-phase message (the exact full-suite baseline failure). The cause
    // reproduced everywhere is node interpreter startup (100-135 ms) inside
    // that shared window, so the server is a POSIX sh script (init answered
    // in ~5 ms). The first exec of a freshly written script can also be slow
    // (measured 52-277 ms in some environments, e.g. under a sandbox or heavy
    // parallel load, and not reproduced in others), so the script is exec'd
    // once on the exact path before the timed call: spawn it, close stdin,
    // let the read-EOF end it. The 250 ms budget then only has to cover the
    // verb-phase timeout of a server that hangs after initialize.
    const script = makeScript(`#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05"}}\\n'
      ;;
  esac
done
# tools/call: deliberately do not respond; probe must time out.
`);
    const warm = spawn(script, { stdio: ["pipe", "ignore", "ignore"] });
    warm.stdin.end();
    await new Promise<void>((resolve, reject) => {
      warm.once("exit", () => resolve());
      warm.once("error", reject);
    });
    const probe = new RealMcpProbe();
    const server: McpServer = {
      name: "lazy-mcp",
      command: [script],
      health: { verb: "ping", timeout_ms: 250 },
      enabled: true,
    };
    const result = await probe.call(server);
    expect(result.outcome.kind).toBe("error");
    if (result.outcome.kind === "error") {
      expect(result.outcome.message).toMatch(/ping timed out after 250ms/);
    }
  });

  it("surfaces a verb-call JSON-RPC error response distinct from a process exit", async () => {
    const script = makeScript(`#!/usr/bin/env node
let buf = "";
process.stdin.on("data", (d) => {
  buf += d.toString();
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    try {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05" } }) + "\\n");
      } else if (msg.method === "tools/call") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
      }
    } catch {}
    nl = buf.indexOf("\\n");
  }
});
`);
    const probe = new RealMcpProbe();
    const server: McpServer = {
      name: "verb-error",
      command: ["node", script],
      health: { verb: "ping", timeout_ms: 8000 },
      enabled: true,
    };
    const result = await probe.call(server);
    expect(result.outcome.kind).toBe("error");
    if (result.outcome.kind === "error") {
      expect(result.outcome.message).toBe("Method not found");
    }
  });

  it("renders a non-zero verb-phase exit as error with the stderr tail", async () => {
    const script = makeScript(`#!/usr/bin/env node
let buf = "";
process.stdin.on("data", (d) => {
  buf += d.toString();
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    try {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05" } }) + "\\n");
      } else if (msg.method === "tools/call") {
        process.stderr.write("backend down\\n");
        process.exit(2);
      }
    } catch {}
    nl = buf.indexOf("\\n");
  }
});
`);
    const probe = new RealMcpProbe();
    const server: McpServer = {
      name: "verb-crash",
      command: ["node", script],
      health: { verb: "ping", timeout_ms: 8000 },
      enabled: true,
    };
    const result = await probe.call(server);
    expect(result.outcome.kind).toBe("error");
    if (result.outcome.kind === "error") {
      expect(result.outcome.message).toMatch(/process exited during ping/);
      expect(result.outcome.message).toContain("backend down");
    }
  });

  it("returns a graceful error (never an unhandled exception) when the binary is unresolvable (spawn ENOENT)", async () => {
    // Dogfood regression (harness/7f8fb4bc): a declared MCP whose binary is
    // not on PATH used to crash the whole `harness doctor` run with an
    // unhandled 'error' event on the ChildProcess. If the fix regresses,
    // this test process itself crashes (the exception is unhandled at the
    // Node level), not just this one `it` block.
    const probe = new RealMcpProbe();
    const server: McpServer = {
      name: "ghost-mcp",
      command: ["definitely-not-a-real-binary-harness-7f8fb4bc"],
      health: { verb: "ping", timeout_ms: 2000 },
      enabled: true,
    };
    const result = await probe.call(server);
    expect(result.outcome.kind).toBe("error");
    if (result.outcome.kind === "error") {
      expect(result.outcome.message).toMatch(/not found on PATH/);
      expect(result.outcome.enoent).toBe(true);
    }
  });

  it("renders a clean verb-phase exit as no-response with phase=verb and the verb name", async () => {
    const script = makeScript(`#!/usr/bin/env node
let buf = "";
process.stdin.on("data", (d) => {
  buf += d.toString();
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    try {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05" } }) + "\\n");
      } else if (msg.method === "tools/call") {
        process.exit(0);
      }
    } catch {}
    nl = buf.indexOf("\\n");
  }
});
`);
    const probe = new RealMcpProbe();
    const server: McpServer = {
      name: "verb-clean-exit",
      command: ["node", script],
      health: { verb: "ping", timeout_ms: 8000 },
      enabled: true,
    };
    const result = await probe.call(server);
    expect(result.outcome.kind).toBe("no-response");
    if (result.outcome.kind === "no-response") {
      expect(result.outcome.phase).toBe("verb");
      expect(result.outcome.verb).toBe("ping");
    }
  });

  /**
   * Probe-environment block: the child of a health probe
   * gets the PROBE_ENV_ALLOWLIST projection of the parent plus the
   * server's declared `env` (which wins), nothing else; a failed probe
   * says so, naming a withheld variable only when the server's own stderr
   * mentions one; and the child is dead, group and all, by the time the
   * call returns.
   */

  const ALLOWED_PARENT = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

  function envDumpDir(): { dir: string; dump: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-mcp-probe-env-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return { dir, dump: path.join(dir, "env-dump.txt") };
  }

  /** Run one probe whose child writes its own environment to a file, then read it back. */
  async function probeChildEnv(input: {
    parentEnv: Record<string, string>;
    declaredEnv?: Record<string, string>;
  }): Promise<Map<string, string>> {
    const { dump } = envDumpDir();
    const script = makeScript(`#!/bin/sh\n/usr/bin/env > '${dump}'\nexit 3\n`);
    const probe = new RealMcpProbe({ env: input.parentEnv });
    const result = await probe.call({
      name: "env-dump",
      command: [script],
      health: { verb: "ping", timeout_ms: 8000 },
      enabled: true,
      ...(input.declaredEnv !== undefined ? { env: input.declaredEnv } : {}),
    } as McpServer);
    // The exit (not a timeout) must win: the probe answered, and the child
    // had written the dump before it exited.
    expect(result.outcome.kind).toBe("error");
    const entries = fs
      .readFileSync(dump, "utf8")
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)] as const);
    return new Map(entries);
  }

  const envCases: Array<{
    it: string;
    parentEnv: Record<string, string>;
    declaredEnv?: Record<string, string>;
    expectHas: Record<string, string>;
    expectLacks: string[];
  }> = [
    {
      it: "passes an allowlisted parent name",
      parentEnv: { ...ALLOWED_PARENT, TZ: "Europe/Berlin" },
      declaredEnv: undefined,
      expectHas: { PATH: process.env.PATH ?? "/usr/bin:/bin", TZ: "Europe/Berlin" },
      expectLacks: [] as string[],
    },
    {
      it: "drops an allowlisted parent name the parent does not set (absent, not empty)",
      parentEnv: { ...ALLOWED_PARENT },
      declaredEnv: undefined,
      expectHas: {},
      expectLacks: ["TZ"],
    },
    {
      it: "withholds a parent name outside the list, name and value",
      parentEnv: { ...ALLOWED_PARENT, HARNESS_PROBE_SECRET: "leaked-value" },
      declaredEnv: undefined,
      expectHas: {},
      expectLacks: ["HARNESS_PROBE_SECRET", "leaked-value"],
    },
    {
      it: "withholds NODE_TLS_REJECT_UNAUTHORIZED even when the parent sets it",
      parentEnv: { ...ALLOWED_PARENT, NODE_TLS_REJECT_UNAUTHORIZED: "1" },
      declaredEnv: undefined,
      expectHas: {},
      expectLacks: ["NODE_TLS_REJECT_UNAUTHORIZED"],
    },
    {
      it: "passes an LC_* locale name (prefix, not a fixed name)",
      parentEnv: { ...ALLOWED_PARENT, LC_ALL: "C.UTF-8" },
      declaredEnv: undefined,
      expectHas: { LC_ALL: "C.UTF-8" },
      expectLacks: [],
    },
    {
      it: "the declared env wins over the same allowlisted parent name",
      parentEnv: { ...ALLOWED_PARENT, PATH: "/parent/bin" },
      declaredEnv: { PATH: "/declared/bin" },
      expectHas: { PATH: "/declared/bin" },
      expectLacks: ["/parent/bin"],
    },
    {
      it: "a declared name outside the list reaches the child on its own",
      parentEnv: { ...ALLOWED_PARENT },
      declaredEnv: { HARNESS_SERVER_URL: "https://example.invalid" },
      expectHas: { HARNESS_SERVER_URL: "https://example.invalid" },
      expectLacks: [],
    },
    {
      it: "a declared empty value reaches the child (declared beats absent)",
      parentEnv: { ...ALLOWED_PARENT },
      declaredEnv: { HARNESS_EMPTY_FLAG: "" },
      expectHas: { HARNESS_EMPTY_FLAG: "" },
      expectLacks: [],
    },
  ];

  it.each(envCases)("the probe child environment: $it", async (c) => {
    const env = await probeChildEnv({
      parentEnv: c.parentEnv,
      ...(c.declaredEnv !== undefined ? { declaredEnv: c.declaredEnv } : {}),
    });
    for (const [name, value] of Object.entries(c.expectHas)) {
      expect(env.get(name)).toBe(value);
    }
    for (const absent of c.expectLacks) {
      const leaked =
        [...env.keys()].some((k) => k === absent) ||
        [...env.values()].some((v) => v === absent);
      expect(leaked, `expected ${absent} not to reach the child`).toBe(false);
    }
  });

  // Poll until the pid is gone (ESRCH). A process killed by the group
  // SIGKILL can be a not-yet-reaped zombie for a moment after it dies,
  // during which signal 0 still succeeds; only an ESRCH proves it is gone.
  async function expectDead(pid: number): Promise<void> {
    const deadline = Date.now() + 2000;
    for (;;) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
        throw err;
      }
      if (Date.now() >= deadline) {
        throw new Error(`pid ${pid} is still alive after the probe returned`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  // The teardown ends the WHOLE process group, not just the direct child,
  // and does so no matter when the direct child stopped: outliving the
  // SIGTERM grace, dying on SIGTERM, or exiting on its own before the
  // teardown. The grandchild ignores SIGTERM throughout, so only the group
  // SIGKILL reaches it. If that kill is dropped or skipped whenever the
  // direct child is no longer around, the grandchild survives and the pid
  // check below fails.
  it.each([
    {
      mode: "stubborn",
      it: "outlives the SIGTERM grace, then the group SIGKILL ends the launcher and its grandchild",
      expectKind: "error",
      minElapsed: 2000,
      maxElapsed: 6000,
    },
    {
      mode: "term-exits",
      it: "the launcher dies on SIGTERM, and the grandchild that ignores it is killed by the group SIGKILL",
      expectKind: "error",
      minElapsed: 0,
      maxElapsed: 2000,
    },
    {
      mode: "exits-now",
      it: "a launcher that already exited still has its SIGTERM-ignoring grandchild killed by the group SIGKILL",
      expectKind: "no-response",
      minElapsed: 0,
      maxElapsed: 2000,
    },
  ])("teardown ends the whole group: $it", async (c) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-mcp-teardown-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const stubborn = path.join(dir, "stubborn.js");
    fs.writeFileSync(
      stubborn,
      'process.on("SIGTERM", () => {});\nsetTimeout(() => process.exit(0), 60000);\n',
      "utf8",
    );
    const launcher = path.join(dir, "launcher.js");
    fs.writeFileSync(
      launcher,
      `const cp = require("child_process");
const fs = require("fs");
const [dir, stub, mode] = process.argv.slice(2);
const g = cp.spawn(process.execPath, [stub]);
fs.writeFileSync(dir + "/grand", String(g.pid));
fs.writeFileSync(dir + "/pid", String(process.pid));
if (mode === "stubborn") { process.on("SIGTERM", () => {}); setInterval(() => {}, 1e6); }
else if (mode === "exits-now") { process.exit(0); }
else { setInterval(() => {}, 1e6); }
`,
      "utf8",
    );
    const probe = new RealMcpProbe();
    const start = Date.now();
    const result = await probe.call({
      name: "group",
      command: [process.execPath, launcher, dir, stubborn, c.mode],
      health: { verb: "ping", timeout_ms: 250 },
      enabled: true,
    } as McpServer);
    const elapsed = Date.now() - start;
    expect(result.outcome.kind).toBe(c.expectKind);
    expect(elapsed).toBeGreaterThanOrEqual(c.minElapsed);
    expect(elapsed).toBeLessThan(c.maxElapsed);
    await expectDead(Number(fs.readFileSync(path.join(dir, "grand"), "utf8").trim()));
    await expectDead(Number(fs.readFileSync(path.join(dir, "pid"), "utf8").trim()));
  }, 15_000);

  it("answers at once for a binary that cannot be started (no teardown wait)", async () => {
    const probe = new RealMcpProbe();
    const start = Date.now();
    const result = await probe.call({
      name: "ghost-mcp-fast",
      command: ["definitely-not-a-real-binary"],
      health: { verb: "ping", timeout_ms: 8000 },
      enabled: true,
    } as McpServer);
    const elapsed = Date.now() - start;
    expect(result.outcome.kind).toBe("error");
    // A failed spawn emits no 'exit': the probe must not sit through the
    // SIGTERM grace (nor the verb timeout) waiting for one.
    expect(elapsed).toBeLessThan(1500);
    // Nothing started, so the reduced environment is not the story.
    if (result.outcome.kind === "error") expect(result.outcome.envHint).toBeUndefined();
  });

  /**
   * A stdio server that behaves as `plan` says: `stderr` at start, then per
   * request an error answer, a result, an exit, a flood or silence.
   */
  function fakeServer(plan: {
    stderr?: string;
    initialize?: FakeStep;
    verb?: FakeStep;
  }): string[] {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-mcp-fake-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "server.js");
    fs.writeFileSync(
      file,
      `const plan = ${JSON.stringify(plan)};
if (plan.stderr) process.stderr.write(plan.stderr);
let buf = "";
const reply = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
function step(id, s) {
  if (s === undefined) return reply({ jsonrpc: "2.0", id, result: {} });
  // Exit only once stderr is flushed: a write to a pipe is asynchronous.
  if (s.exit !== undefined) return process.stderr.write("", () => process.exit(s.exit));
  if (s.error) return reply({ jsonrpc: "2.0", id, error: s.error });
  if (s.resultBytes) return reply({ jsonrpc: "2.0", id, result: "x".repeat(s.resultBytes) });
  if (s.unterminatedBytes) process.stdout.write("x".repeat(s.unterminatedBytes));
}
process.stdin.on("data", (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const msg = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (msg.id === 1) step(1, plan.initialize);
    if (msg.id === 2) step(2, plan.verb);
  }
});
`,
      "utf8",
    );
    return [process.execPath, file];
  }

  type FakeStep =
    | { exit: number }
    | { error: { code: number; message: string; data?: unknown } }
    | { resultBytes: number }
    | { unterminatedBytes: number }
    | { silent: true };

  const MIB = 1024 * 1024;
  const LINE_LIMIT = 8 * MIB;
  // The length of an answer to request 2 around its result string.
  const FRAME = JSON.stringify({ jsonrpc: "2.0", id: 2, result: "" }).length;
  const NAMING = "Error: HARNESS_MISSING_ONE is not set\n";

  const failureCases: Array<{
    it: string;
    stderr?: string;
    initialize?: FakeStep;
    verb?: FakeStep;
    declaredEnv?: Record<string, string>;
    timeoutMs?: number;
    kind: "error" | "no-response";
    message?: RegExp;
    named: boolean;
  }> = [
    {
      it: "initialize exit 1, stderr names it",
      stderr: NAMING,
      initialize: { exit: 1 },
      kind: "error",
      message: /^process exit 1: Error: HARNESS_MISSING_ONE is not set$/,
      named: true,
    },
    {
      it: "stderr names nothing withheld",
      stderr: "database connection refused\n",
      initialize: { exit: 1 },
      kind: "error",
      named: false,
    },
    {
      it: "a variable the server declares itself is not withheld",
      stderr: NAMING,
      initialize: { exit: 1 },
      declaredEnv: { HARNESS_MISSING_ONE: "declared-value" },
      kind: "error",
      named: false,
    },
    {
      it: "initialize clean exit",
      stderr: NAMING,
      initialize: { exit: 0 },
      kind: "no-response",
      named: true,
    },
    {
      it: "initialize timeout",
      stderr: NAMING,
      initialize: { silent: true },
      timeoutMs: 3000,
      kind: "error",
      message: /^initialize timed out after 3000ms$/,
      named: true,
    },
    {
      it: "verb clean exit",
      stderr: NAMING,
      verb: { exit: 0 },
      kind: "no-response",
      named: true,
    },
    {
      it: "verb exit 3",
      stderr: NAMING,
      verb: { exit: 3 },
      kind: "error",
      message: /^process exited during ping: Error: HARNESS_MISSING_ONE is not set$/,
      named: true,
    },
    {
      it: "verb timeout",
      stderr: NAMING,
      verb: { silent: true },
      timeoutMs: 3000,
      kind: "error",
      message: /^ping timed out after 3000ms$/,
      named: true,
    },
    {
      it: "verb error answer, the message names it",
      verb: { error: { code: -32000, message: "HARNESS_MISSING_ONE is not set" } },
      kind: "error",
      message: /^HARNESS_MISSING_ONE is not set$/,
      named: true,
    },
    {
      it: "verb error answer, only the data names it",
      verb: { error: { code: -32000, message: "setup", data: { need: "HARNESS_MISSING_ONE" } } },
      kind: "error",
      message: /^setup$/,
      named: true,
    },
    {
      it: "only the initialize error answer names it",
      initialize: { error: { code: -32000, message: "HARNESS_MISSING_ONE is not set" } },
      verb: { error: { code: -32002, message: "server not initialized" } },
      kind: "error",
      message: /^server not initialized$/,
      named: true,
    },
    {
      it: "a line over the limit, never ended",
      stderr: NAMING,
      verb: { unterminatedBytes: 9 * MIB },
      kind: "error",
      message: /^server wrote a line longer than 8388608 characters$/,
      named: true,
    },
    {
      it: "a line over the limit, ended",
      verb: { resultBytes: LINE_LIMIT + 1 - FRAME },
      kind: "error",
      message: /^server wrote a line longer than 8388608 characters$/,
      named: false,
    },
    {
      it: "a large stderr keeps its last line",
      stderr: `${"noise\n".repeat(200_000)}${NAMING}`,
      initialize: { exit: 1 },
      kind: "error",
      message: /^process exit 1: Error: HARNESS_MISSING_ONE is not set$/,
      named: true,
    },
    {
      it: "a large stderr drops its start",
      stderr: `${NAMING}${"noise\n".repeat(200_000)}`,
      initialize: { exit: 1 },
      kind: "error",
      message: /^process exit 1: noise$/,
      named: false,
    },
  ];

  it.each(failureCases)("a failed probe line: $it", async (c) => {
    const plan = {
      ...(c.stderr !== undefined ? { stderr: c.stderr } : {}),
      ...(c.initialize !== undefined ? { initialize: c.initialize } : {}),
      ...(c.verb !== undefined ? { verb: c.verb } : {}),
    };
    const probe = new RealMcpProbe({
      env: { ...ALLOWED_PARENT, HARNESS_MISSING_ONE: "secret-value" },
    });
    const result = await probe.call({
      name: "failing",
      command: fakeServer(plan),
      health: { verb: "ping", timeout_ms: c.timeoutMs ?? 15_000 },
      enabled: true,
      ...(c.declaredEnv !== undefined ? { env: c.declaredEnv } : {}),
    } as McpServer);
    const outcome = result.outcome;
    expect(outcome.kind).toBe(c.kind);
    if (outcome.kind !== "error" && outcome.kind !== "no-response") return;
    if (c.message && outcome.kind === "error") expect(outcome.message).toMatch(c.message);
    if (c.named) {
      expect(outcome.envHint).toContain("`HARNESS_MISSING_ONE`");
      // Name only: never the value.
      expect(outcome.envHint).not.toContain("secret-value");
    } else {
      expect(outcome.envHint).toMatch(/^the probe passes a reduced environment/);
    }
  }, 30_000);

  it("an answer of exactly the line limit is healthy", async () => {
    const result = await new RealMcpProbe().call({
      name: "large",
      command: fakeServer({ verb: { resultBytes: LINE_LIMIT - FRAME } }),
      health: { verb: "ping", timeout_ms: 15_000 },
      enabled: true,
    } as McpServer);
    expect(result.outcome.kind).toBe("healthy");
  }, 30_000);

  // POSIX only: signals a server can observe, and process groups.
  const posixIt = it.skipIf(process.platform === "win32");

  posixIt("ends a server with the end of stdin and SIGTERM, which it can act on", async () => {
    const { dir } = envDumpDir();
    const log = path.join(dir, "log");
    const server = path.join(dir, "server.js");
    fs.writeFileSync(
      server,
      `const fs = require("fs");
const log = (s) => fs.appendFileSync(${JSON.stringify(log)}, s + "\\n");
process.on("SIGTERM", () => { log("sigterm"); setTimeout(() => process.exit(0), 300); });
process.stdin.on("end", () => log("stdin-end"));
process.stdin.on("data", (d) => {
  if (String(d).includes('"id":1')) process.stdout.write('{"jsonrpc":"2.0","id":1,"result":{}}\\n');
  if (String(d).includes('"id":2')) process.stdout.write('{"jsonrpc":"2.0","id":2,"result":{}}\\n');
});
setInterval(() => {}, 1e6);
`,
      "utf8",
    );
    const result = await new RealMcpProbe().call({
      name: "observer",
      command: [process.execPath, server],
      health: { verb: "ping", timeout_ms: 15_000 },
      enabled: true,
    } as McpServer);
    expect(result.outcome).toMatchObject({ kind: "healthy" });
    expect(fs.readFileSync(log, "utf8").trim().split("\n").sort()).toEqual([
      "sigterm",
      "stdin-end",
    ]);
  }, 30_000);

  posixIt("reads the stderr that arrives just after the server exited", async () => {
    const { dir } = envDumpDir();
    const server = path.join(dir, "server.js");
    fs.writeFileSync(
      server,
      `require("child_process").spawn("/bin/sh", ["-c", "sleep 0.1; echo late line >&2"], { detached: true, stdio: "inherit" }).unref();
process.exit(1);
`,
      "utf8",
    );
    const result = await new RealMcpProbe().call({
      name: "late",
      command: [process.execPath, server],
      health: { verb: "ping", timeout_ms: 15_000 },
      enabled: true,
    } as McpServer);
    expect(result.outcome).toMatchObject({ message: "process exit 1: late line" });
  }, 20_000);

  posixIt("survives writing to a server that stopped reading", async () => {
    // It closes stdin before it answers initialize: what the probe sends next
    // hits a closed pipe.
    const script = makeScript(
      `#!/bin/sh\nread line\nexec 0<&-\necho '{"jsonrpc":"2.0","id":1,"result":{}}'\nexec sleep 600\n`,
    );
    const result = await new RealMcpProbe().call({
      name: "deaf",
      command: [script],
      health: { verb: "ping", timeout_ms: 3000 },
      enabled: true,
    } as McpServer);
    expect(result.outcome).toMatchObject({ message: "ping timed out after 3000ms" });
  }, 15_000);

  posixIt("has seen the exit of a server that closed its output and ignores SIGTERM", async () => {
    const { dir } = envDumpDir();
    const script = makeScript(
      `#!/bin/sh\ntrap '' TERM\necho $$ > '${dir}/pid'\nexec 1>&- 2>&-\nsleep 600\n`,
    );
    await new RealMcpProbe().call({
      name: "closed",
      command: [script],
      health: { verb: "ping", timeout_ms: 500 },
      enabled: true,
    } as McpServer);
    // No polling: dead when the probe has returned.
    const pid = Number(fs.readFileSync(path.join(dir, "pid"), "utf8").trim());
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  }, 15_000);

  posixIt("returns although a grandchild in its own session holds the pipes", async () => {
    const { dir } = envDumpDir();
    const launcher = path.join(dir, "launcher.js");
    fs.writeFileSync(
      launcher,
      `const cp = require("child_process");
const g = cp.spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "inherit" });
require("fs").writeFileSync(${JSON.stringify(path.join(dir, "grand"))}, String(g.pid));
process.exit(1);
`,
      "utf8",
    );
    cleanups.unshift(() => {
      process.kill(Number(fs.readFileSync(path.join(dir, "grand"), "utf8")), "SIGKILL");
    });
    const start = Date.now();
    const result = await new RealMcpProbe().call({
      name: "escaped",
      command: [process.execPath, launcher],
      health: { verb: "ping", timeout_ms: 15_000 },
      enabled: true,
    } as McpServer);
    expect(result.outcome.kind).toBe("error");
    expect(Date.now() - start).toBeLessThan(5000);
  }, 20_000);

  it("leaves no signal listener behind, also not after a failed start", async () => {
    const count = () =>
      (["SIGINT", "SIGQUIT", "SIGTERM", "SIGHUP"] as const).map((s) => process.listenerCount(s));
    const before = count();
    const probe = new RealMcpProbe();
    const call = (command: string[], timeoutMs = 300) =>
      probe.call({
        name: "s",
        command,
        health: { verb: "ping", timeout_ms: timeoutMs },
        enabled: true,
      } as McpServer);
    const idle = [process.execPath, "-e", "setTimeout(() => {}, 60000)"];
    const first = call(idle, 300);
    const second = call(idle, 3000);
    // One listener per signal, however many children live.
    expect(count()).toEqual(before.map((n) => n + 1));
    await first;
    // Still one while the other child lives.
    expect(count()).toEqual(before.map((n) => n + 1));
    await second;
    expect(count()).toEqual(before);
    await call(["definitely-not-a-real-binary"]);
    expect(count()).toEqual(before);
    await call(["\0"]);
    expect(count()).toEqual(before);
  });
});
