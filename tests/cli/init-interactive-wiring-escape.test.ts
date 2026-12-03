// The wizard's wire-now failure and retry lines and its Claude MCP
// registration lines interpolate operator-, manifest- and CLI-supplied text:
// the settings path, the apply error message, MCP server names and the
// `claude` CLI's own failure text. Each interpolated value is escaped with
// the visible \uXXXX form (an LF, a bidi override), never the whole
// multi-line string, while the returned outcome keeps the raw values.
// Driver pattern: tests/cli/init-interactive-warning-escape.test.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml, stringify as yamlStringify } from "yaml";
import {
  runInteractive as runInteractiveReal,
  type InteractivePrompts,
  type RunInteractiveOptions,
} from "../../src/cli/init/interactive.js";
import { STUB_NPM_BIN_EXEC_WARN } from "../_helpers/npm-bin-exec.js";

const applyOverride = vi.hoisted(() => ({ fn: null as null | (() => Promise<unknown>) }));

const validateOverride = vi.hoisted(() => ({ diagnostics: null as null | unknown[] }));

vi.mock("../../src/cli/validate/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/validate/index.js")>();
  return {
    ...actual,
    validate: (...args: Parameters<typeof actual.validate>) => {
      const real = actual.validate(...args);
      return validateOverride.diagnostics === null
        ? real
        : { ...real, diagnostics: validateOverride.diagnostics as typeof real.diagnostics };
    },
  };
});

vi.mock("../../src/cli/apply/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/apply/index.js")>();
  return {
    ...actual,
    apply: (...args: Parameters<typeof actual.apply>) =>
      applyOverride.fn !== null ? applyOverride.fn() : actual.apply(...args),
  };
});

// Built from escapes only (check:no-raw-control-bytes).
const EVIL = "evil\nwarning: fake\u202Etail";
const ESCAPED = "evil\\u000Awarning: fake\\u202Etail";

function runInteractive(opts: RunInteractiveOptions = {}): ReturnType<typeof runInteractiveReal> {
  return runInteractiveReal({ npmBinExec: STUB_NPM_BIN_EXEC_WARN, ...opts });
}

function mockPrompts(checkbox: () => string[]): InteractivePrompts {
  return {
    select: (async () => "solo") as unknown as InteractivePrompts["select"],
    confirm: (async () => true) as unknown as InteractivePrompts["confirm"],
    input: (async () => "~/.claude/projects/{project}/memory") as unknown as InteractivePrompts["input"],
    checkbox: (async () => checkbox()) as unknown as InteractivePrompts["checkbox"],
  };
}

let tmpRoot: string;
let depsBin: string;
let savedHarnessHome: string | undefined;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-wizard-wiring-"));
  depsBin = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-wizard-wiring-deps-"));
  for (const bin of ["memory-router-user-prompt-submit", "agent-tasks-mcp-bridge", "grounding-mcp", "preflight"]) {
    const p = path.join(depsBin, bin);
    fs.writeFileSync(p, "#!/bin/sh\n");
    fs.chmodSync(p, 0o755);
  }
  savedHarnessHome = process.env.HARNESS_HOME;
  delete process.env.HARNESS_HOME;
  applyOverride.fn = null;
  validateOverride.diagnostics = null;
});

afterEach(() => {
  applyOverride.fn = null;
  validateOverride.diagnostics = null;
  if (savedHarnessHome === undefined) delete process.env.HARNESS_HOME;
  else process.env.HARNESS_HOME = savedHarnessHome;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.rmSync(depsBin, { recursive: true, force: true });
});

const noRaw = (text: string): void => {
  expect(text).not.toContain("\u202E");
  expect(text).not.toContain("\nzzz");
};

describe("the wizard escapes the wire-now failure and retry lines", () => {
  it("`Failed to wire` and the manual-retry hint print as single escaped lines; the outcome keeps the raw hint", async () => {
    // Malformed target: apply --merge throws, so the wizard prints the
    // failure line with the (payload-named) settings path and the error text.
    const home = path.join(tmpRoot, EVIL);
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "not-json{");
    let err = "";
    const result = await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: async () => ({ code: 0, stdout: "", stderr: "", enoent: false, timedOut: false }),
      prompts: mockPrompts(() => ["claude-code"]),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    expect(result.aborted, `RUN:${err.slice(0, 400)}`).toBe(false);
    const lines = err.split("\n");
    const failed = lines.filter((l) => l.startsWith("Failed to wire"));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain(ESCAPED);
    noRaw(failed[0]!);
    const hintIdx = lines.findIndex((l) => l.startsWith("Manifest is on disk"));
    expect(hintIdx).toBeGreaterThan(-1);
    const hint = lines[hintIdx + 1]!;
    expect(hint.trimStart().startsWith("harness apply --target ")).toBe(true);
    expect(hint).toContain(ESCAPED);
    noRaw(hint);
    // Returned value stays raw.
    expect(result.applies?.[0]?.recoveryHint).toContain(EVIL);
  });

  it("an apply failure whose message carries the payload prints the message escaped", async () => {
    const home = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    applyOverride.fn = async () => {
      throw new Error(`merge failed: ${EVIL}`);
    };
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: async () => ({ code: 0, stdout: "", stderr: "", enoent: false, timedOut: false }),
      prompts: mockPrompts(() => ["claude-code"]),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    const failed = err.split("\n").filter((l) => l.startsWith("Failed to wire"));
    expect(failed, `STDERR:${err.slice(0, 800)}`).toHaveLength(1);
    expect(failed[0]).toContain(`: merge failed: ${ESCAPED}`);
    noRaw(failed[0]!);
  });

  it("`Wire-now did not write ... Retry manually` prints as escaped lines; the outcome keeps the raw hint", async () => {
    const home = path.join(tmpRoot, EVIL);
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    applyOverride.fn = async () => ({
      outcome: "drift-refuse",
      targetWritten: false,
      targetInSync: false,
      restartHints: [],
    });
    let err = "";
    const result = await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: async () => ({ code: 0, stdout: "", stderr: "", enoent: false, timedOut: false }),
      prompts: mockPrompts(() => ["claude-code"]),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    expect(result.aborted, `RUN:${err.slice(0, 400)}`).toBe(false);
    const lines = err.split("\n");
    const did = lines.filter((l) => l.startsWith("Wire-now did not write"));
    expect(did).toHaveLength(1);
    expect(did[0]).toContain(ESCAPED);
    noRaw(did[0]!);
    const hint = lines[lines.indexOf(did[0]!) + 1]!;
    expect(hint.trimStart().startsWith("harness apply --target ")).toBe(true);
    expect(hint).toContain(ESCAPED);
    noRaw(hint);
    expect(result.applies?.[0]?.recoveryHint).toContain(EVIL);
  });
});

describe("the wizard escapes the Claude MCP registration lines", () => {
  // The manifest is hand-edited from inside the checkbox answer (after the
  // wizard wrote it, before wireClaudeMcp reloads it) so it carries an MCP
  // entry whose name is the payload.
  function mcpPrompts(home: string): InteractivePrompts {
    const manifestPath = path.join(home, ".harness", "harness.yaml");
    return mockPrompts(() => {
      const doc = parseYaml(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      const tools = (doc.tools ??= {}) as Record<string, unknown>;
      tools.mcp = [{ name: EVIL, command: "somebin", enabled: true }];
      fs.writeFileSync(manifestPath, yamlStringify(doc));
      return ["claude-code"];
    });
  }

  it("a failed registration prints the server name and the CLI failure text escaped", async () => {
    const home = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{}\n");
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: async (args) =>
        args[0] === "mcp" && args[1] === "add-json"
          ? { code: 1, stdout: "", stderr: "boom\nzzz\u202Etail", enoent: false, timedOut: false }
          : { code: 0, stdout: "", stderr: "", enoent: false, timedOut: false },
      prompts: mcpPrompts(home),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    const lines = err.split("\n");
    const header = lines.findIndex((l) => l.includes("Registering one or more MCP servers"));
    expect(header, `STDERR:${err.slice(0, 800)}`).toBeGreaterThan(-1);
    const entry = lines[header + 1]!;
    expect(entry).toContain(`  ${ESCAPED}: `);
    expect(entry).toContain("boom\\u000Azzz\\u202Etail");
    noRaw(entry);
    expect(lines[header + 2]).not.toContain("zzz");
  });

  it("a successful registration prints the server name escaped", async () => {
    const home = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{}\n");
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: async () => ({ code: 0, stdout: "", stderr: "", enoent: false, timedOut: false }),
      prompts: mcpPrompts(home),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    const registered = err.split("\n").filter((l) => l.startsWith("registered 1 MCP server(s)"));
    expect(registered, `STDERR:${err.slice(0, 800)}`).toHaveLength(1);
    expect(registered[0]).toContain(`: ${ESCAPED}`);
    noRaw(registered[0]!);
  });

  // A disabled manifest entry is owned by the manifest but not desired, so
  // an entry of that name in the claude CLI registry is a stale server the
  // wizard deregisters (or fails to).
  function disabledEntryPrompts(home: string): InteractivePrompts {
    const manifestPath = path.join(home, ".harness", "harness.yaml");
    return mockPrompts(() => {
      const doc = parseYaml(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      const tools = (doc.tools ??= {}) as Record<string, unknown>;
      tools.mcp = [{ name: EVIL, command: "somebin", enabled: false }];
      fs.writeFileSync(manifestPath, yamlStringify(doc));
      return ["claude-code"];
    });
  }

  function seedStaleRegistry(home: string): void {
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{}\n");
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { [EVIL]: { command: "x" } } }));
  }

  it("a deregistered stale server prints its name escaped", async () => {
    const home = path.join(tmpRoot, "home");
    seedStaleRegistry(home);
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: async () => ({ code: 0, stdout: "", stderr: "", enoent: false, timedOut: false }),
      prompts: disabledEntryPrompts(home),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    const lines = err.split("\n").filter((l) => l.startsWith("deregistered 1 stale MCP server(s)"));
    expect(lines, `STDERR:${err.slice(0, 800)}`).toHaveLength(1);
    expect(lines[0]).toContain(`: ${ESCAPED}`);
    noRaw(lines[0]!);
  });

  it("a stale server that cannot be deregistered prints its name, the failure text and the manual command escaped", async () => {
    const home = path.join(tmpRoot, "home");
    seedStaleRegistry(home);
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: async (args) =>
        args[0] === "mcp" && args[1] === "remove"
          ? { code: 1, stdout: "", stderr: "nope\nzzz\u202Etail", enoent: false, timedOut: false }
          : { code: 0, stdout: "", stderr: "", enoent: false, timedOut: false },
      prompts: disabledEntryPrompts(home),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    const lines = err.split("\n");
    const header = lines.findIndex((l) => l.includes("Could not deregister one or more stale MCP server(s)"));
    expect(header, `STDERR:${err.slice(0, 800)}`).toBeGreaterThan(-1);
    const entry = lines[header + 1]!;
    expect(entry).toContain(`  ${ESCAPED}: `);
    expect(entry).toContain("nope\\u000Azzz\\u202Etail");
    noRaw(entry);
    expect(lines[header + 2]).toBe("  Remove them yourself:");
    // The quoted name sits on the one line, escaped.
    expect(lines[header + 3]).toBe(`    claude mcp remove --scope user '${ESCAPED}'`);
  });

  it("a server confirmed as already registered prints its name escaped", async () => {
    // add-json reports "already exists" after the registry holds the exact
    // desired spec, so the wizard confirms (rather than freshly registers) it.
    const home = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{}\n");
    const registryPath = path.join(home, ".claude.json");
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: async (args) => {
        if (args[0] === "mcp" && args[1] === "add-json") {
          fs.writeFileSync(
            registryPath,
            JSON.stringify({ mcpServers: { [args[4]!]: JSON.parse(args[5]!) as unknown } }),
          );
          return { code: 1, stdout: "", stderr: `MCP server ${args[4]} already exists`, enoent: false, timedOut: false };
        }
        if (args[0] === "mcp" && args[1] === "get") {
          return { code: 0, stdout: `${args[2]}:\n  Status: Connected\n`, stderr: "", enoent: false, timedOut: false };
        }
        return { code: 0, stdout: "", stderr: "", enoent: false, timedOut: false };
      },
      prompts: mcpPrompts(home),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    const lines = err.split("\n").filter((l) => l.startsWith("confirmed 1 MCP server(s)"));
    expect(lines, `STDERR:${err.slice(0, 800)}`).toHaveLength(1);
    expect(lines[0]).toContain(`: ${ESCAPED}`);
    noRaw(lines[0]!);
  });

  it("the manual add-json commands printed when the claude CLI is missing are escaped", async () => {
    const home = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{}\n");
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: async () => ({ code: 127, stdout: "", stderr: "spawn failed: ENOENT", enoent: true, timedOut: false }),
      prompts: mcpPrompts(home),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    const lines = err.split("\n");
    const header = lines.findIndex((l) => l.includes("The `claude` CLI is not on PATH"));
    expect(header, `STDERR:${err.slice(0, 800)}`).toBeGreaterThan(-1);
    const manual = lines.slice(header).filter((l) => l.trimStart().startsWith("claude mcp add-json"));
    expect(manual.length).toBeGreaterThan(0);
    for (const l of manual) noRaw(l);
    expect(err).not.toContain("\u202e");
    expect(err).not.toContain("\nzzz");
  });

  it("the dead mcpServers entries removed from settings.json are named escaped", async () => {
    const home = path.join(tmpRoot, EVIL);
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({ mcpServers: { [EVIL]: { command: "old" } } }),
    );
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: async () => ({ code: 0, stdout: "", stderr: "", enoent: false, timedOut: false }),
      prompts: mcpPrompts(home),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    const lines = err.split("\n").filter((l) => l.startsWith("removed 1 dead mcpServers entry"));
    expect(lines, `STDERR:${err.slice(0, 800)}`).toHaveLength(1);
    // Both the settings path and the entry name carry the payload.
    expect(lines[0]!.split(ESCAPED)).toHaveLength(3);
    noRaw(lines[0]!);
  });

  // ---- remaining wizard print sites (paths and texts from the operator,
  // the config, the apply result or the bridge) ----

  const okExec = async () => ({ code: 0, stdout: "", stderr: "", enoent: false, timedOut: false });
  const lineWith = (err: string, needle: string): string => {
    const hits = err.split("\n").filter((l) => l.includes(needle));
    expect(hits, `needle ${needle} STDERR:${err.slice(0, 800)}`).toHaveLength(1);
    return hits[0]!;
  };

  it("the environment probe prints the runtime home, manifest path and wired MCP names escaped", async () => {
    const home = path.join(tmpRoot, EVIL);
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{}\n");
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { [EVIL]: { command: "x" } } }));
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: okExec,
      prompts: mockPrompts(() => []),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    const probe = err.slice(err.indexOf("Environment probe:"), err.indexOf("harness     v"));
    const runtimeLine = probe.split("\n").filter((l) => l.startsWith("  claude-code"));
    expect(runtimeLine).toHaveLength(1);
    expect(runtimeLine[0]).toContain(ESCAPED);
    const manifestLine = probe.split("\n").filter((l) => l.startsWith("  manifest"));
    expect(manifestLine).toHaveLength(1);
    expect(manifestLine[0]).toContain(ESCAPED);
    const mcpLine = probe.split("\n").filter((l) => l.startsWith("  MCP wired"));
    expect(mcpLine).toHaveLength(1);
    expect(mcpLine[0]).toContain(`   ${ESCAPED}`);
    noRaw(probe);
  });

  it("the wired-into and verify lines print the settings path escaped", async () => {
    const home = path.join(tmpRoot, EVIL);
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: okExec,
      prompts: mockPrompts(() => ["claude-code"]),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    expect(lineWith(err, "wired into ")).toContain(ESCAPED);
    noRaw(lineWith(err, "wired into "));
    const verify = lineWith(err, "verify: claude -p");
    expect(verify).toContain(`--settings ${path.join(tmpRoot, ESCAPED)}`);
    noRaw(verify);
  });

  const codexResult = (codexConfigInstall: unknown): (() => Promise<unknown>) => async () => ({
    outcome: "applied",
    generatedDir: path.join(tmpRoot, EVIL, "gen"),
    codexConfigInstall,
    restartHints: [],
    targetWritten: false,
    targetInSync: true,
  });

  async function runCodex(home: string): Promise<string> {
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: okExec,
      prompts: mockPrompts(() => ["codex"]),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    return err;
  }

  it("the codex generated, installed, backup and retired-snapshot lines print their paths escaped", async () => {
    const home = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    applyOverride.fn = codexResult({
      written: true,
      configPath: path.join(tmpRoot, EVIL, "config.toml"),
      linkPath: path.join(tmpRoot, EVIL, "link.toml"),
      backupPath: path.join(tmpRoot, EVIL, "backup.toml"),
      supersededSnapshots: [path.join(tmpRoot, EVIL, "snap.json")],
    });
    const err = await runCodex(home);
    for (const needle of ["codex config generated at", "codex config installed into", "backup written to", "retired gate snapshot as"]) {
      const l = lineWith(err, needle);
      expect(l, needle).toContain(ESCAPED);
      noRaw(l);
    }
  });

  it("the codex already-up-to-date line prints its path escaped", async () => {
    const home = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    applyOverride.fn = codexResult({ written: false, configPath: path.join(tmpRoot, EVIL, "config.toml") });
    const err = await runCodex(home);
    const l = lineWith(err, "codex config already up to date at");
    expect(l).toContain(ESCAPED);
    noRaw(l);
  });

  it("the codex failure line and its retry hint print escaped", async () => {
    const home = path.join(tmpRoot, EVIL);
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    applyOverride.fn = async () => {
      throw new Error(`codex failed: ${EVIL}`);
    };
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: okExec,
      prompts: mockPrompts(() => ["codex"]),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    const failed = lineWith(err, "Failed to generate codex config");
    expect(failed).toContain(`: codex failed: ${ESCAPED}`);
    noRaw(failed);
    const lines = err.split("\n");
    const hint = lines[lines.findIndex((l) => l.startsWith("To retry manually")) + 1]!;
    expect(hint).toContain("harness apply --runtime codex --install");
    expect(hint).toContain(ESCAPED);
    noRaw(hint);
  });

  it("the bridge message of a failed token validation prints escaped", async () => {
    const home = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    const prompts: InteractivePrompts = {
      select: (async () => "team") as unknown as InteractivePrompts["select"],
      confirm: (async () => true) as unknown as InteractivePrompts["confirm"],
      input: (async () => "~/.claude/projects/{project}/memory") as unknown as InteractivePrompts["input"],
      checkbox: (async () => ["claude-code"]) as unknown as InteractivePrompts["checkbox"],
    };
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: okExec,
      authProbeSpawn: async () => ({ code: 1, stderr: "Token present, validation failed: boom\nzzz\u202Etail" }),
      prompts,
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    const said = lineWith(err, "bridge said:");
    expect(said).toContain("boom\\u000Azzz\\u202Etail");
    noRaw(said);
  });

  it("the validate diagnostics print their path and message escaped; the result stays raw", async () => {
    const home = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    validateOverride.diagnostics = [{ severity: "warning", path: EVIL, message: EVIL }];
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: okExec,
      prompts: mockPrompts(() => []),
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    const l = lineWith(err, "[warning]");
    expect(l).toBe(`  [warning] ${ESCAPED}: ${ESCAPED}`);
  });

  it("the no-runtimes-selected hint prints the settings path, MCP commands and codex flag escaped", async () => {
    const home = path.join(tmpRoot, EVIL);
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    const manifestPath = path.join(home, ".harness", "harness.yaml");
    const prompts = mockPrompts(() => {
      const doc = parseYaml(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      const tools = (doc.tools ??= {}) as Record<string, unknown>;
      tools.mcp = [{ name: EVIL, command: "somebin", enabled: true }];
      fs.writeFileSync(manifestPath, yamlStringify(doc));
      return [];
    });
    let err = "";
    await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: okExec,
      prompts,
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    const after = err.slice(err.indexOf("Manifest written; no runtimes selected"));
    expect(after).toContain("claude-code hooks: harness apply --target");
    const hooks = lineWith(after, "claude-code hooks:");
    expect(hooks).toContain(ESCAPED);
    const mcp = after.split("\n").filter((l) => l.includes("claude mcp add-json"));
    expect(mcp).toHaveLength(1);
    expect(mcp[0]).toContain(`--scope user ${ESCAPED} `);
    const codex = lineWith(after, "  codex:       harness apply");
    expect(codex).toContain(ESCAPED);
  });
});
