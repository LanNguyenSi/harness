// The `harness adopt` no-drift line prints the settings file the operator
// named and the manifest path it compared against, both interpolated into
// one stdout line. A file name is arbitrary operator text (an argument on
// the command line, and the same shape of value on every other print site
// of this class), so an embedded newline could forge a second
// diagnostic-looking line and an ESC could write terminal escapes. The CLI
// must print the visible \uXXXX form while `adopt()`'s result keeps the
// raw paths. Pattern: tests/cli/apply/apply-warning-escape.test.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { adopt } from "../../src/cli/adopt/index.js";
import { run } from "../../src/cli/index.js";

// Built from escapes only (check:no-raw-control-bytes).
const EVIL = "evil\nwarning: fake\u001b[31m\u001b]8;;x\u0007\u009b";
const ESCAPED = "evil\\u000Awarning: fake\\u001B[31m\\u001B]8;;x\\u0007\\u009B";

let tmpHome: string;
let manifestPath: string;
let settingsFile: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-adopt-escape-"));
  manifestPath = path.join(tmpHome, "harness.yaml");
  fs.writeFileSync(
    manifestPath,
    yamlStringify({
      version: 1,
      tools: { mcp: [], cli: [], skills: { enabled: [], source_dirs: [] }, builtin: { known: [] } },
      memory: { directories: [] },
      hooks: [],
      policies: [],
    }),
  );
  // The settings file the operator names: an empty settings.json whose
  // NAME carries the payload. Empty hooks and no MCP servers, so the
  // outcome is `no-drift` and the compared paths reach the print site.
  settingsFile = path.join(tmpHome, EVIL);
  fs.writeFileSync(settingsFile, "{}\n");
  // Keep the effective Claude Code registry inside tmp: the CLI path has
  // no registryPath injection, and CLAUDE_CONFIG_DIR moves it off
  // the real ~/.claude.json (same indirection as tests/cli/adopt.test.ts).
  savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = tmpHome;
  fs.writeFileSync(path.join(tmpHome, ".claude.json"), JSON.stringify({ mcpServers: {} }));
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("harness adopt escapes control characters in the no-drift line", () => {
  it("run() adopt: one no-drift line, visible escapes, no raw control character", async () => {
    let out = "";
    const code = await run({
      argv: ["adopt", settingsFile, "--config", manifestPath],
      stdout: (s) => {
        out += s;
      },
      stderr: () => {
        /* swallow */
      },
    });
    expect(code).toBe(0);
    const driftLines = out.split("\n").filter((line) => line.startsWith("nothing to adopt"));
    expect(driftLines).toHaveLength(1);
    expect(out).toContain(ESCAPED);
    expect(out).not.toContain("\u001b");
    expect(out).not.toContain("\u0007");
    expect(out).not.toContain("\u009b");
    expect(out).not.toContain(`\nwarning: fake\u001b[31m`);
  });

  it("adopt() keeps the raw manifest path in its result (the API value is not escaped)", async () => {
    const r = await adopt(settingsFile, { configPath: manifestPath, registryPath: path.join(tmpHome, ".claude.json") });
    expect(r.outcome).toBe("no-drift");
    expect(r.manifestPath).toBe(manifestPath);
    expect(r.manifestPath).not.toContain("\\u000A");
  });

  it("a payload in the MANIFEST path (not the file name) prints escaped on the no-drift line", async () => {
    // Same line, other interpolated value: `result.manifestPath` is the
    // resolved `--config` path, arbitrary operator text like the file
    // name, so it escapes too. The settings file itself stays clean.
    const evilDir = path.join(tmpHome, `${EVIL}-m`);
    fs.mkdirSync(evilDir, { recursive: true });
    const evilManifest = path.join(evilDir, "harness.yaml");
    fs.copyFileSync(manifestPath, evilManifest);
    let out = "";
    const code = await run({
      argv: ["adopt", settingsFile, "--config", evilManifest],
      stdout: (s) => {
        out += s;
      },
      stderr: () => {
        /* swallow */
      },
    });
    expect(code).toBe(0);
    const driftLines = out.split("\n").filter((line) => line.startsWith("nothing to adopt"));
    expect(driftLines).toHaveLength(1);
    expect(driftLines[0]).toContain(ESCAPED);
    expect(driftLines[0]).not.toContain("\u001b");
    expect(driftLines[0]).not.toContain("\u0007");
    expect(driftLines[0]).not.toContain("\u009b");
    expect(out).not.toContain(`\nwarning: fake\u001b[31m`);
  });

  it("a payload key in the dead mcpServers block prints the warning as one escaped line", async () => {
    // `deadSettingsMcpNames` carries the settings file's own
    // `mcpServers` keys (any object keys), interpolated together with
    // the file the operator named. BOTH values carry the payload here
    // (the file is the EVIL-named one from beforeEach, rewritten), so
    // removing the escape on either one splits the `⚠` line and fails
    // the ESCAPED assertion on the surviving `⚠` fragment.
    fs.writeFileSync(
      settingsFile,
      `${JSON.stringify({ mcpServers: { [EVIL]: { command: "x" } } })}\n`,
    );
    let err = "";
    const code = await run({
      argv: ["adopt", settingsFile, "--config", manifestPath],
      stdout: () => {
        /* swallow */
      },
      stderr: (s) => {
        err += s;
      },
    });
    expect(code).toBe(0);
    const warnLines = err.split("\n").filter((line) => line.startsWith("⚠"));
    expect(warnLines).toHaveLength(1);
    expect(warnLines[0]).toContain("has a dead `mcpServers` block");
    expect(warnLines[0]).toContain(ESCAPED);
    expect(err).not.toContain("\u001b");
    expect(err).not.toContain("\u0007");
    expect(err).not.toContain("\u009b");
    expect(err).not.toContain(`\nwarning: fake\u001b[31m`);
  });

  it("a payload in the registry read error prints the warning as one escaped line", async () => {
    // The error text embeds the registry path, which the environment
    // (CLAUDE_CONFIG_DIR) chooses, so it is payload-shaped like every
    // other value on this line. An unparseable registry whose directory
    // name carries the payload produces the read error.
    const evilConfigDir = path.join(tmpHome, `${EVIL}-r`);
    fs.mkdirSync(evilConfigDir, { recursive: true });
    fs.writeFileSync(path.join(evilConfigDir, ".claude.json"), "{ bad\n");
    process.env.CLAUDE_CONFIG_DIR = evilConfigDir;
    let err = "";
    const code = await run({
      argv: ["adopt", settingsFile, "--config", manifestPath],
      stdout: () => {
        /* swallow */
      },
      stderr: (s) => {
        err += s;
      },
    });
    expect(code).toBe(0);
    const warnLines = err.split("\n").filter((line) => line.startsWith("⚠"));
    expect(warnLines).toHaveLength(1);
    expect(warnLines[0]).toContain("could not read the Claude Code MCP registry:");
    expect(warnLines[0]).toContain(ESCAPED);
    expect(err).not.toContain("\u001b");
    expect(err).not.toContain("\u0007");
    expect(err).not.toContain("\u009b");
    expect(err).not.toContain(`\nwarning: fake\u001b[31m`);
  });
});
