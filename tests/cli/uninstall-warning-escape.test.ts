// `harness uninstall` prints its inventory warnings and the Codex block
// warning with control characters escaped. Both interpolate paths the
// operator (or a foreign installer) chose: the read-failure warning names
// the `--codex-config` path, and `codexBlockWarning` names it too. A path
// can carry LF or ESC, so an unescaped one could forge a second `warning:`
// line or write terminal escapes. `uninstall` has no `--json`, so the API
// result (`inventory.warnings`) is the raw-value surface.
// Pattern: tests/cli/apply/apply-warning-escape.test.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { run } from "../../src/cli/index.js";
import {
  CODEX_MANAGED_BEGIN,
  CODEX_MANAGED_END,
  CODEX_MANAGED_SOURCE_PREFIX,
} from "../../src/cli/apply/install-codex-config.js";
import { uninstall } from "../../src/cli/uninstall/index.js";
import { manualRemoveLines, type ClaudeMcpExec } from "../../src/io/claude-mcp.js";

// Built from escapes only (check:no-raw-control-bytes).
const EVIL = "evil\nwarning: fake\u001b[31m\u001b]8;;x\u0007\u009b";
const ESCAPED = "evil\\u000Awarning: fake\\u001B[31m\\u001B]8;;x\\u0007\\u009B";

const BLOCK = [
  `${CODEX_MANAGED_SOURCE_PREFIX} Generated source: /tmp/gen/codex.toml`,
  CODEX_MANAGED_BEGIN,
  "[[hooks.PreToolUse]]",
  'matcher = "apply_patch"',
  CODEX_MANAGED_END,
  "",
].join("\n");

let tmp: string;
let homeDir: string;
let settingsPath: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-uninstall-escape-"));
  homeDir = path.join(tmp, ".claude");
  fs.mkdirSync(homeDir, { recursive: true });
  settingsPath = path.join(homeDir, "settings.json");
  fs.writeFileSync(settingsPath, "{}\n");
  // Keep the effective Claude Code MCP registry inside tmp (same
  // indirection as tests/cli/uninstall/codex-block.test.ts uses for the
  // state root): no call may touch the real ~/.claude.json.
  savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = tmp;
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function assertNoRawControlChars(captured: string): void {
  expect(captured).not.toContain("\u001b");
  expect(captured).not.toContain("\u0007");
  expect(captured).not.toContain("\u009b");
  expect(captured).not.toContain(`\nwarning: fake\u001b[31m`);
}

async function runCli(args: string[]): Promise<{ err: string; out: string }> {
  let err = "";
  let out = "";
  await run({
    argv: ["uninstall", ...args],
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    },
  });
  return { err, out };
}

describe("harness uninstall escapes control characters in its warnings", () => {
  it("dry-run list with a directory at --codex-config: one warning line, visible escapes", async () => {
    const codexDir = path.join(tmp, EVIL);
    fs.mkdirSync(codexDir, { recursive: true });
    const { err, out } = await runCli(["--home", homeDir, "--settings", settingsPath, "--codex-config", codexDir]);
    expect(out).toContain("no harness install found");
    const warningLines = err.split("\n").filter((line) => line.startsWith("warning:"));
    expect(warningLines).toHaveLength(1);
    expect(warningLines[0]).toContain("check it for a harness-managed block by hand");
    expect(err).toContain(ESCAPED);
    assertNoRawControlChars(err);
  });

  it("--apply with a block under a control-character path: the Codex block warning is one escaped line", async () => {
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), "version: 1\n");
    const codexConfig = path.join(tmp, EVIL, "config.toml");
    fs.mkdirSync(path.dirname(codexConfig), { recursive: true });
    fs.writeFileSync(codexConfig, BLOCK);
    const { err } = await runCli([
      "--apply",
      "--home",
      homeDir,
      "--settings",
      settingsPath,
      "--codex-config",
      codexConfig,
    ]);
    const warningLines = err.split("\n").filter((line) => line.startsWith("warning:"));
    expect(warningLines).toHaveLength(1);
    expect(warningLines[0]).toContain(" still holds a harness-managed Codex hook block");
    expect(err).toContain(ESCAPED);
    assertNoRawControlChars(err);
    // uninstall never edits the Codex config.
    expect(fs.readFileSync(codexConfig, "utf8")).toBe(BLOCK);
  });

  it("dry-run list with an install present: the inventory warning after the listing is one escaped line", async () => {
    // A present install takes the other list branch, which prints the same
    // warnings after the listing.
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), "version: 1\n");
    const codexDir = path.join(tmp, EVIL);
    fs.mkdirSync(codexDir, { recursive: true });
    const { err, out } = await runCli(["--home", homeDir, "--settings", settingsPath, "--codex-config", codexDir]);
    expect(out).toContain("harness install under");
    const warningLines = err.split("\n").filter((line) => line.startsWith("warning:"));
    expect(warningLines).toHaveLength(1);
    expect(warningLines[0]).toContain("check it for a harness-managed block by hand");
    expect(err).toContain(ESCAPED);
    assertNoRawControlChars(err);
  });

  it("--apply with an unreadable Codex config: the inventory read warning is one escaped line", async () => {
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), "version: 1\n");
    const codexDir = path.join(tmp, EVIL);
    fs.mkdirSync(codexDir, { recursive: true });
    const { err } = await runCli(["--apply", "--home", homeDir, "--settings", settingsPath, "--codex-config", codexDir]);
    const warningLines = err.split("\n").filter((line) => line.startsWith("warning:"));
    expect(warningLines).toHaveLength(1);
    expect(warningLines[0]).toContain("check it for a harness-managed block by hand");
    expect(err).toContain(ESCAPED);
    assertNoRawControlChars(err);
  });

  it("--restore-from with a block under a control-character path: the Codex block warning is one escaped line", async () => {
    const restoreSource = path.join(tmp, "restore-source.json");
    fs.writeFileSync(restoreSource, '{"hooks": []}\n');
    const codexConfig = path.join(tmp, EVIL, "config.toml");
    fs.mkdirSync(path.dirname(codexConfig), { recursive: true });
    fs.writeFileSync(codexConfig, BLOCK);
    const { err, out } = await runCli([
      "--restore-from",
      restoreSource,
      "--home",
      homeDir,
      "--settings",
      settingsPath,
      "--codex-config",
      codexConfig,
    ]);
    expect(out).toContain("restored ");
    const warningLines = err.split("\n").filter((line) => line.startsWith("warning:"));
    expect(warningLines).toHaveLength(1);
    expect(warningLines[0]).toContain(" still holds a harness-managed Codex hook block");
    expect(err).toContain(ESCAPED);
    assertNoRawControlChars(err);
  });

  it("--restore-from with an unreadable Codex config: the inventory read warning is one escaped line", async () => {
    const restoreSource = path.join(tmp, "restore-source.json");
    fs.writeFileSync(restoreSource, '{"hooks": []}\n');
    const codexDir = path.join(tmp, EVIL);
    fs.mkdirSync(codexDir, { recursive: true });
    const { err, out } = await runCli([
      "--restore-from",
      restoreSource,
      "--home",
      homeDir,
      "--settings",
      settingsPath,
      "--codex-config",
      codexDir,
    ]);
    expect(out).toContain("restored ");
    const warningLines = err.split("\n").filter((line) => line.startsWith("warning:"));
    expect(warningLines).toHaveLength(1);
    expect(warningLines[0]).toContain("check it for a harness-managed block by hand");
    expect(err).toContain(ESCAPED);
    assertNoRawControlChars(err);
  });

  it("uninstall() keeps the raw path in inventory.warnings (the API value is not escaped)", async () => {
    const codexDir = path.join(tmp, EVIL);
    fs.mkdirSync(codexDir, { recursive: true });
    const noExec: ClaudeMcpExec = async () => {
      throw new Error("claude mcp remove must not be spawned in this test");
    };
    const r = await uninstall({
      homeDir,
      settingsPath,
      codexConfigPath: codexDir,
      mcpExec: noExec,
    });
    const warning = r.inventory.warnings.find((w) => w.startsWith("could not read"));
    expect(warning).toBeDefined();
    expect(warning).toContain(EVIL);
    expect(warning).not.toContain("\\u000A");
  });
});

// `appendMcpRegistryWarnings` (the deregistration-failure warning) is one
// warning ENTRY PER LINE: header, one line per failed server, the "Remove
// them yourself:" line, one line per manual command. Each entry prints as
// its own `warning:` line (the print loop is the one-entry-per-`warning:`
// line loop pinned by the cases above), and a server name carrying a
// newline stays inside ONE entry, so the print-site escaping renders that
// newline as visible `\u000A` inside the entry's own line instead of
// forging a second line. The hermetic spawn guard keeps a real spawn from
// reaching this producer under vitest, so the entry shape is pinned on
// the API value; the per-entry display form (`warning: ` + the escaped
// entry) is pinned by the CLI cases above.
describe("harness uninstall appends the MCP registry warning one entry per line", () => {
  function registryPathIn(dir: string): string {
    return path.join(dir, ".claude.json");
  }

  it("two clean failures: header, per-server lines, Remove line and commands, all single-line", async () => {
    fs.writeFileSync(
      registryPathIn(tmp),
      JSON.stringify({
        mcpServers: { "grounding-mcp": { command: "g" }, "agent-tasks": { command: "a" } },
      }),
    );
    const r = await uninstall({
      homeDir,
      settingsPath,
      apply: true,
      mcpExec: async () => ({ code: 127, stdout: "", stderr: "", enoent: true, timedOut: false }),
    });
    if (r.mode !== "apply") throw new Error("expected apply");
    const warnings = r.inventory.warnings;
    // The deregistration block, located by its header (the fixture's
    // registry names also trigger the unrelated project-level warning
    // lines, which sit before it): header + 2 server lines +
    // "Remove them yourself:" + 2 commands.
    const header = warnings.findIndex((w) => w.startsWith("could not deregister"));
    expect(header).toBeGreaterThanOrEqual(0);
    const block = warnings.slice(header);
    expect(block).toHaveLength(6);
    expect(block[0]).toContain("could not deregister 2 harness-owned MCP server(s)");
    expect(block[1]).toContain("agent-tasks: cli-missing");
    expect(block[2]).toContain("grounding-mcp: cli-missing");
    expect(block[3]).toBe("Remove them yourself:");
    for (const line of manualRemoveLines(["grounding-mcp", "agent-tasks"])) {
      expect(block).toContain(`  ${line}`);
    }
    // Clean input: real line breaks are the entry boundaries only, so no
    // entry contains a newline and the collapsed `\u000A` form appears
    // nowhere (each entry prints as its own `warning:` line).
    for (const w of warnings) {
      expect(w.includes("\n")).toBe(false);
      expect(w).not.toContain("\\u000A");
    }
  });

  it("a server name with control characters stays inside its own raw entries", async () => {
    fs.writeFileSync(
      path.join(homeDir, "harness.yaml"),
      yamlStringify({
        version: 1,
        tools: { mcp: [{ name: EVIL, command: "x", enabled: true }] },
      }),
    );
    fs.writeFileSync(
      registryPathIn(tmp),
      JSON.stringify({ mcpServers: { [EVIL]: { command: "x" } } }),
    );
    const r = await uninstall({
      homeDir,
      settingsPath,
      apply: true,
      mcpExec: async () => ({ code: 127, stdout: "", stderr: "", enoent: true, timedOut: false }),
    });
    if (r.mode !== "apply") throw new Error("expected apply");
    const warnings = r.inventory.warnings;
    // header + 1 server line + "Remove them yourself:" + 1 command.
    expect(warnings).toHaveLength(4);
    const problemLine = warnings.filter((w) => w.includes("cli-missing"));
    expect(problemLine).toHaveLength(1);
    expect(problemLine[0]).toContain(EVIL);
    expect(problemLine[0]).not.toContain("\\u000A");
    expect(warnings).toContain(`  ${manualRemoveLines([EVIL])[0]}`);
  });
});
