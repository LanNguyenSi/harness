// `harness apply` prints its warnings with control characters escaped.
// A warning embeds manifest
// authorship -- the opencode hook warning lists hook names -- and a hook
// name is any non-empty string, so an unescaped newline in one could
// forge a second `warning:` line and an ESC could write terminal escapes
// to the operator's terminal. The CLI must print the visible \uXXXX form
// while `ApplyResult.warnings` and the `--json` output keep the raw text.
// Pattern: tests/cli/apply/apply-posture-warnings.test.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { apply, CODEX_MANAGED_BEGIN, CODEX_MANAGED_END } from "../../../src/cli/apply/index.js";
import { run } from "../../../src/cli/index.js";
import { CODEX_SNAPSHOT_BASENAME_PREFIX, listCodexSnapshots } from "../../../src/cli/gate/codex-snapshot.js";

// Built from escapes only (check:no-raw-control-bytes): the real newline
// and ESC characters exist only in memory, never in this source file.
const EVIL_HOOK_NAME = "evil\nwarning: fake\u001b[31m";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-apply-escape-"));
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function writeHookManifest(): string {
  const manifest = {
    version: 1,
    tools: {
      mcp: [],
      cli: [],
      skills: { enabled: [], source_dirs: [] },
      builtin: { known: [] },
    },
    memory: { directories: [] },
    hooks: [
      { name: EVIL_HOOK_NAME, event: "PreToolUse", command: "true", blocking: false },
    ],
    policies: [],
  };
  const target = path.join(tmpHome, "harness.yaml");
  fs.writeFileSync(target, yamlStringify(manifest));
  return target;
}

// The opencode adapter does not project hooks and warns with their names
// (generate-opencode-config.ts), so this is the raw-manifest-text path.
const ESCAPED_WARNING =
  "warning: 1 hook(s) not projected (evil\\u000Awarning: fake\\u001B[31m): " +
  "opencode has no declarative hook wiring, so they do not run under opencode";

describe("harness apply escapes control characters in printed warnings", () => {
  it("run() apply --runtime opencode: one warning line, visible escapes, no raw LF or ESC", async () => {
    const manifestPath = writeHookManifest();
    let err = "";
    const code = await run({
      argv: ["apply", "--runtime", "opencode", "--config", manifestPath],
      stdout: () => {
        /* swallow */
      },
      stderr: (s) => {
        err += s;
      },
    });
    expect(code).toBe(0);
    const warningLines = err.split("\n").filter((line) => line.startsWith("warning:"));
    // Exactly one: the embedded newline must not have opened a second
    // `warning:` line.
    expect(warningLines).toEqual([ESCAPED_WARNING]);
    // The escapes are printed AS TEXT...
    expect(err).toContain("\\u000A");
    expect(err).toContain("\\u001B");
    // ...and no raw control byte of the name is on the terminal.
    expect(err).not.toContain("\u001b");
    expect(err).not.toContain(`\nwarning: fake\u001b[31m`);
  });

  it("apply() keeps the raw hook name in result.warnings (the API value is not escaped)", async () => {
    writeHookManifest();
    const result = await apply({ homeDir: tmpHome, runtime: "opencode" });
    expect(result.outcome).toBe("applied");
    expect(result.warnings.some((w) => w.includes(EVIL_HOOK_NAME))).toBe(true);
  });

  it("run() apply --json: the JSON parses and its warnings hold the raw name", async () => {
    const manifestPath = writeHookManifest();
    let out = "";
    const code = await run({
      argv: ["apply", "--runtime", "opencode", "--config", manifestPath, "--json"],
      stdout: (s) => {
        out += s;
      },
      stderr: () => {
        /* swallow */
      },
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as { warnings: string[] };
    expect(parsed.warnings.some((w) => w.includes(EVIL_HOOK_NAME))).toBe(true);
  });

  it("run() apply --install: a snapshot warning naming a control-character path prints as one escaped line", async () => {
    // The snapshot warning embeds the codex config directory, which is
    // operator-supplied text: LF + ESC in its name must not forge a line.
    const codexConfig = path.join(tmpHome, "co\nwarning: forged\u001b[31m", "config.toml");
    fs.mkdirSync(path.dirname(codexConfig), { recursive: true });
    fs.writeFileSync(codexConfig, 'model = "x"\n');
    const manifestPath = path.join(tmpHome, "harness.yaml");
    const writeCodexManifest = (command: string): void => {
      fs.writeFileSync(
        manifestPath,
        yamlStringify({
          version: 1,
          tools: { mcp: [], cli: [], skills: { enabled: [], source_dirs: [] }, builtin: { known: [] } },
          memory: { directories: [] },
          hooks: [{ name: "g", event: "PreToolUse", match: "Bash", command, blocking: "hard", budget_ms: 2000 }],
          policies: [],
          policy_packs: [],
        }),
      );
    };
    const cli = async (): Promise<{ err: string; code: number }> => {
      let err = "";
      const code = await run({
        argv: ["apply", "--config", manifestPath, "--runtime", "codex", "--install", "--codex-config", codexConfig],
        stdout: () => {
          /* swallow */
        },
        stderr: (s) => {
          err += s;
        },
      });
      return { err, code };
    };
    writeCodexManifest("/usr/bin/true one");
    expect((await cli()).code).toBe(0);
    fs.writeFileSync(
      path.join(path.dirname(codexConfig), `${CODEX_SNAPSHOT_BASENAME_PREFIX}2026-10-02T00-30-00.000Z.json`),
      "{ not json",
    );
    writeCodexManifest("/usr/bin/true two");
    const r = await cli();
    expect(r.code).toBe(0);
    const warningLines = r.err.split("\n").filter((line) => line.startsWith("warning:"));
    expect(warningLines).toHaveLength(1);
    expect(r.err).toContain("\\u000Awarning: forged\\u001B[31m");
    expect(r.err).not.toContain("\u001b");
    expect(r.err).not.toContain("\nwarning: forged");
  });
});

describe("harness apply escapes control characters in prose result lines", () => {
  function minimalManifest(hooks: unknown[] = []): Record<string, unknown> {
    return {
      version: 1,
      tools: { mcp: [], cli: [], skills: { enabled: [], source_dirs: [] }, builtin: { known: [] } },
      memory: { directories: [] },
      hooks,
      policies: [],
      policy_packs: [],
    };
  }

  async function cli(argv: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
    let stdout = "";
    let stderr = "";
    const code = await run({
      argv,
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
    });
    return { stdout, stderr, code };
  }

  // The result block (everything above the first blank line) as lines, with
  // the time in a backup or snapshot name replaced. Compared as a whole: the
  // same path stands on several lines, so a search for the escaped path alone
  // would let one line vouch for another.
  function resultLines(stdout: string): string[] {
    const [block = ""] = stdout.split("\n\n");
    return block
      .trimEnd()
      .split("\n")
      .map((line) => line.replace(/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d[.-]\d{3}Z/, "<time>"));
  }

  it("dry-run and applied file lists and the lock line escape a line break in the manifest directory", async () => {
    const dir = path.join(tmpHome, "bad\nname");
    fs.mkdirSync(dir, { recursive: true });
    const manifestPath = path.join(dir, "harness.yaml");
    fs.writeFileSync(manifestPath, yamlStringify(minimalManifest()));
    const dry = await cli(["apply", "--config", manifestPath, "--dry-run"]);
    expect(dry.code).toBe(0);
    const shown = path.join(tmpHome, "bad\\u000Aname");
    const files = [`  ${shown}/harness.generated/settings.json`, `  ${shown}/harness.generated/MEMORY.md`];
    expect(resultLines(dry.stdout)).toEqual(["would apply 2 file(s):", ...files]);
    const real = await cli(["apply", "--config", manifestPath]);
    expect(real.code).toBe(0);
    expect(resultLines(real.stdout)).toEqual([
      "applied 2 file(s):",
      ...files,
      `harness.lock written to ${shown}/harness.lock`,
    ]);
    expect(real.stdout).not.toContain("bad\nname");
  });

  it("the target-exists refusal escapes the target path on one stderr line", async () => {
    const dir = path.join(tmpHome, "bad\nname");
    fs.mkdirSync(dir, { recursive: true });
    const manifestPath = path.join(dir, "harness.yaml");
    fs.writeFileSync(manifestPath, yamlStringify(minimalManifest()));
    const target = path.join(dir, "target.json");
    fs.writeFileSync(target, "{}\n");
    const r = await cli(["apply", "--config", manifestPath, "--target", target]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr.split("\n").filter((l) => l.length > 0)).toHaveLength(1);
    expect(r.stderr).toContain("bad\\u000Aname");
    expect(r.stderr).not.toContain("bad\nname");
  });

  it("wrote target, merge summary and backup lines escape the target path", async () => {
    const dir = path.join(tmpHome, "bad\nname");
    fs.mkdirSync(dir, { recursive: true });
    const manifestPath = path.join(dir, "harness.yaml");
    fs.writeFileSync(manifestPath, yamlStringify(minimalManifest()));
    const target = path.join(dir, "target.json");
    const forced = await cli(["apply", "--config", manifestPath, "--target", target, "--force"]);
    expect(forced.code).toBe(0);
    const shown = path.join(tmpHome, "bad\\u000Aname");
    expect(resultLines(forced.stdout)).toEqual([
      "runtime: claude-code (implied by --target)",
      "applied 2 file(s):",
      `  ${shown}/harness.generated/settings.json`,
      `  ${shown}/harness.generated/MEMORY.md`,
      `wrote target: ${shown}/target.json`,
      `harness.lock written to ${shown}/harness.lock`,
    ]);
    expect(forced.stdout).not.toContain("bad\nname");
    const written = JSON.parse(fs.readFileSync(target, "utf8")) as Record<string, unknown>;
    written.extra = 1;
    fs.writeFileSync(target, JSON.stringify(written));
    const merged = await cli(["apply", "--config", manifestPath, "--target", target, "--merge"]);
    expect(merged.code).toBe(0);
    expect(resultLines(merged.stdout)).toEqual([
      "runtime: claude-code (implied by --target)",
      "applied 0 file(s):",
      `merged into ${shown}/target.json: replaced 1 owned key (hooks), preserved 1 other key`,
      `backup written to ${shown}/target.json.bak.<time>`,
      `harness.lock written to ${shown}/harness.lock`,
    ]);
    expect(merged.stdout).not.toContain("bad\nname");
  });

  it("Codex install lines escape the config path, hook ids and retired snapshots; --json keeps raw values", async () => {
    const codexDir = path.join(tmpHome, "co\ndex");
    fs.mkdirSync(codexDir, { recursive: true });
    const codexConfig = path.join(codexDir, "config.toml");
    fs.writeFileSync(codexConfig, 'model = "x"\n');
    const manifestPath = path.join(tmpHome, "harness.yaml");
    const hook = { name: "g\nx", event: "PreToolUse", match: "Bash", command: "/usr/bin/true one", blocking: "hard", budget_ms: 2000 };
    fs.writeFileSync(manifestPath, yamlStringify(minimalManifest([hook])));
    const installArgs = ["apply", "--config", manifestPath, "--runtime", "codex", "--install", "--codex-config", codexConfig];
    const dry = await cli([...installArgs, "--dry-run"]);
    expect(dry.code).toBe(0);
    const shown = path.join(tmpHome, "co\\u000Adex");
    const generated = path.join(tmpHome, "harness.generated");
    expect(resultLines(dry.stdout)).toEqual([
      "would apply 2 file(s):",
      `  ${generated}/codex/config.toml`,
      `  ${generated}/MEMORY.md`,
      `  ${shown}/config.toml (Codex install)`,
    ]);
    expect(dry.stdout).not.toContain("co\ndex");
    const asJson = await cli([...installArgs, "--json"]);
    expect(asJson.code).toBe(0);
    const parsed = JSON.parse(asJson.stdout) as { codexConfigInstall?: { configPath?: string } };
    expect(parsed.codexConfigInstall?.configPath).toBe(codexConfig);
    const disable = await cli(["gate", "disable", "--runtime", "codex", "--config", codexConfig, "--matcher", "Bash"]);
    expect(disable.code).toBe(0);
    expect(listCodexSnapshots(codexDir)).toHaveLength(1);
    fs.writeFileSync(manifestPath, yamlStringify(minimalManifest()));
    const again = await cli(installArgs);
    expect(again.code).toBe(0);
    expect(resultLines(again.stdout)).toEqual([
      "applied 1 file(s):",
      `  ${generated}/codex/config.toml`,
      `updated harness-managed Codex hook block in ${shown}/config.toml`,
      "  removed hook block: g x",
      `backup written to ${shown}/config.toml.harness-backup-<time>`,
      `retired gate snapshot as ${shown}/harness.gate-disable-codex.<time>.superseded.json: the install replaced the hooks block it was taken from`,
      `harness.lock written to ${tmpHome}/harness.lock`,
    ]);
    expect(again.stdout).not.toContain("co\ndex");
  });

  it("removing and removed hook block lines escape a C1 character in the hook name, in the dry run and the real install", async () => {
    // A C1 character survives into the generated `# harness hook:` comment
    // (only C0 and DEL are stripped there), so the removed-hook id can
    // carry one raw into these lines; the print site must escape it.
    const codexDir = path.join(tmpHome, "codex");
    fs.mkdirSync(codexDir, { recursive: true });
    const codexConfig = path.join(codexDir, "config.toml");
    fs.writeFileSync(codexConfig, 'model = "x"\n');
    const manifestPath = path.join(tmpHome, "harness.yaml");
    const hook = {
      name: "g\u009bx",
      event: "PreToolUse",
      match: "Bash",
      command: "/usr/bin/true one",
      blocking: "hard",
      budget_ms: 2000,
    };
    fs.writeFileSync(manifestPath, yamlStringify(minimalManifest([hook])));
    const installArgs = [
      "apply",
      "--config",
      manifestPath,
      "--runtime",
      "codex",
      "--install",
      "--codex-config",
      codexConfig,
    ];
    expect((await cli(installArgs)).code).toBe(0);
    fs.writeFileSync(manifestPath, yamlStringify(minimalManifest()));
    const dry = await cli([...installArgs, "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("    removing hook block: g\\u009Bx\n");
    expect(dry.stdout).not.toContain("\u009b");
    const real = await cli(installArgs);
    expect(real.code).toBe(0);
    expect(real.stdout).toContain("  removed hook block: g\\u009Bx\n");
    expect(real.stdout).not.toContain("\u009b");
  });

  it("preserving and preserved foreign section lines escape a bidi character in a quoted key, in the dry run and the real install", async () => {
    // A foreign table wedged inside the managed block (past the harness
    // hook table, before the END marker) is kept and named by its header;
    // a bidi override in its quoted key must not reach the terminal raw.
    const codexDir = path.join(tmpHome, "codex");
    fs.mkdirSync(codexDir, { recursive: true });
    const codexConfig = path.join(codexDir, "config.toml");
    const foreignHeader = '[projects."a\u202eb"]';
    const before = [
      'model = "x"',
      "",
      "# Harness Codex hook wiring. Generated source: old",
      CODEX_MANAGED_BEGIN,
      "# Generated by harness apply --runtime codex.",
      "# harness hook: old (budget_ms=2000)",
      "[[hooks.PreToolUse]]",
      'matcher = "Bash"',
      'hooks = [{ type = "command", command = "harness pack hook old", timeout = 2 }]',
      "",
      foreignHeader,
      'trust_level = "trusted"',
      "",
      CODEX_MANAGED_END,
      "",
    ].join("\n");
    fs.writeFileSync(codexConfig, before);
    const manifestPath = path.join(tmpHome, "harness.yaml");
    const fresh = {
      name: "fresh",
      event: "PreToolUse",
      match: "Bash",
      command: "/usr/bin/true two",
      blocking: "hard",
      budget_ms: 2000,
    };
    fs.writeFileSync(manifestPath, yamlStringify(minimalManifest([fresh])));
    const installArgs = [
      "apply",
      "--config",
      manifestPath,
      "--runtime",
      "codex",
      "--install",
      "--codex-config",
      codexConfig,
    ];
    const escapedHeader = '[projects."a\\u202Eb"]';
    const dry = await cli([...installArgs, "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain(`    preserving foreign section: ${escapedHeader}\n`);
    expect(dry.stdout).not.toContain("\u202e");
    expect(fs.readFileSync(codexConfig, "utf8")).toBe(before);
    const real = await cli(installArgs);
    expect(real.code).toBe(0);
    expect(real.stdout).toContain(`  preserved foreign section: ${escapedHeader}\n`);
    expect(real.stdout).not.toContain("\u202e");
  });

  it("target already in sync escapes the target path when a later apply has other work", async () => {
    const dir = path.join(tmpHome, "bad\nname");
    fs.mkdirSync(dir, { recursive: true });
    const manifestPath = path.join(dir, "harness.yaml");
    fs.writeFileSync(manifestPath, yamlStringify(minimalManifest()));
    const target = path.join(dir, "target.json");
    const first = await cli(["apply", "--config", manifestPath, "--target", target, "--merge"]);
    expect(first.code).toBe(0);
    // Adding a memory directory changes the generated files but not the
    // merged target, so the next merge has work and the target is in sync.
    const memDir = path.join(dir, "mem");
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(
      path.join(memDir, "note.md"),
      "---\nname: note\ntype: project\ndescription: a note\n---\n",
    );
    fs.writeFileSync(
      manifestPath,
      yamlStringify({
        ...minimalManifest(),
        memory: { directories: [{ path: memDir, scope: "project" }] },
      }),
    );
    const second = await cli(["apply", "--config", manifestPath, "--target", target, "--merge"]);
    expect(second.code).toBe(0);
    const shown = path.join(tmpHome, "bad\\u000Aname");
    expect(resultLines(second.stdout)).toEqual([
      "runtime: claude-code (implied by --target)",
      "applied 1 file(s):",
      `  ${shown}/harness.generated/MEMORY.md`,
      `target already in sync: ${shown}/target.json`,
      `harness.lock written to ${shown}/harness.lock`,
    ]);
    expect(second.stdout).not.toContain("bad\nname");
  });
});
