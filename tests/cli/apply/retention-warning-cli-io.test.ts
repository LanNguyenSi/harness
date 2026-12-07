// A retention prune warning on an apply path reaches the CLI's own injected
// stderr (escaped) - or, with `--json`, the result's `warnings` - never the
// process stderr. The pruner is made to warn by an unreadable live snapshot
// beside the target plus more than RETENTION_KEEP dated backups (the pair
// `tests/cli/retention-warning-escape.test.ts` seeds); the warning's path
// carries the payload so the escaping is asserted too. The prune that warns
// is the one each path performs anyway: `apply --target` prunes the target's
// dated backups after writing its pre-overwrite backup, and
// `apply --runtime codex --install` prunes the config's dated backups inside
// the retire of the live gate snapshot the install supersedes.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { EX_OK } from "../../../src/cli/exit-codes.js";
import { run } from "../../../src/cli/index.js";

// Built from escapes only (check:no-raw-control-bytes).
const EVIL = "evil\nwarning: fake\u001b[31m";
const ESCAPED = "evil\\u000Awarning: fake\\u001B[31m";

const stampOf = (n: number): string => `2026-03-0${n}T08-00-00.000Z`;

let tmpHome: string;
let dir: string;
let manifestPath: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-apply-warn-io-"));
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
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

/** Six dated backups (more than RETENTION_KEEP, so the prune reads the
 * directory) plus an unreadable live snapshot in `dir`: the pair that makes
 * the pruner warn with the snapshot's path. */
function seedSixBackupsAndUnreadable(targetBase: string): void {
  for (let n = 1; n <= 6; n++) {
    fs.writeFileSync(path.join(dir, `${targetBase}.bak.${stampOf(n)}`), "old\n");
  }
  fs.writeFileSync(path.join(dir, "harness.gate-disable.2026-03-07T09-00-00.000Z.json"), "{ not json\n");
}

/** The one escaped `warning:` line naming the unreadable snapshot, or a failed assertion. */
function onlyWarningLine(printed: string): string {
  const warningLines = printed.split("\n").filter((line) => line.startsWith("warning:"));
  expect(warningLines).toHaveLength(1);
  const line = warningLines[0]!;
  expect(line).toContain(" the live snapshot ");
  expect(line).toContain(" cannot be read ");
  expect(line).toContain("no backup was removed");
  expect(line).toContain(ESCAPED);
  expect(line).not.toContain("\u001b");
  expect(printed).not.toContain(`\nwarning: fake\u001b[31m`);
  return line;
}

async function cli(
  ...argv: string[]
): Promise<{ stdout: string; stderr: string; code: number }> {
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

describe("an apply retention prune warning goes through the CLI's stderr, never the process stderr", () => {
  let target: string;

  async function applyTarget(...extra: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
    return cli("apply", "--config", manifestPath, "--target", target, "--force", ...extra);
  }

  beforeEach(() => {
    dir = path.join(tmpHome, EVIL);
    fs.mkdirSync(dir, { recursive: true });
    target = path.join(dir, "settings.json");
    fs.writeFileSync(target, '{"hand": 1}\n');
  });

  it("apply --target reports the backup prune once on the injected stderr, escaped", async () => {
    const first = await applyTarget();
    expect(first.code).toBe(EX_OK);
    seedSixBackupsAndUnreadable("settings.json");
    fs.writeFileSync(target, '{"hand": 2}\n');

    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const second = await applyTarget();
      expect(second.code).toBe(EX_OK);
      onlyWarningLine(second.stderr);
    } finally {
      spy.mockRestore();
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("apply --target --json lists the prune warning in `warnings` (raw) and prints no warning line", async () => {
    const first = await applyTarget();
    expect(first.code).toBe(EX_OK);
    seedSixBackupsAndUnreadable("settings.json");
    fs.writeFileSync(target, '{"hand": 2}\n');

    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let parsed: { warnings: string[] };
    let out: { stdout: string; stderr: string; code: number };
    try {
      out = await applyTarget("--json");
      expect(out.code).toBe(EX_OK);
      parsed = JSON.parse(out.stdout) as { warnings: string[] };
    } finally {
      spy.mockRestore();
    }
    expect(spy).not.toHaveBeenCalled();
    // `--json` carries the raw warning: JSON's own escaping keeps it one
    // string, and the prose warning loop is skipped for --json.
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toContain("the live snapshot");
    expect(parsed.warnings[0]).toContain("no backup was removed");
    expect(parsed.warnings[0]).toContain(EVIL);
    expect(out.stderr).not.toContain("warning:");
  });
});

describe("apply --runtime codex --install routes the retire's prune warning through the CLI's stderr", () => {
  let codexConfig: string;

  function writeManifest(command: string): void {
    fs.writeFileSync(
      manifestPath,
      yamlStringify({
        version: 1,
        tools: { mcp: [], cli: [], skills: { enabled: [], source_dirs: [] }, builtin: { known: [] } },
        memory: { directories: [] },
        hooks: [
          { name: "shell-guard", event: "PreToolUse", match: "Bash", command, blocking: "hard", budget_ms: 2000 },
        ],
        policies: [],
        policy_packs: [],
      }),
    );
  }

  const installArgs = (): string[] => [
    "apply",
    "--config",
    manifestPath,
    "--runtime",
    "codex",
    "--install",
    "--codex-config",
    codexConfig,
  ];

  beforeEach(() => {
    dir = path.join(tmpHome, EVIL);
    fs.mkdirSync(dir, { recursive: true });
    codexConfig = path.join(dir, "config.toml");
    fs.writeFileSync(codexConfig, 'model = "gpt-5.5"\n');
  });

  it("the install reports the retire's prune once on the injected stderr, escaped, and the install succeeds", async () => {
    writeManifest("/usr/bin/true one");
    expect((await cli(...installArgs())).code).toBe(EX_OK);
    const off = await cli("gate", "disable", "--runtime", "codex", "--config", codexConfig, "--matcher", "Bash");
    expect(off.code).toBe(EX_OK);
    // The install re-renders the block, supersedes the live snapshot, and
    // the retire's prune finds 7 dated backups with unreadable references.
    seedSixBackupsAndUnreadable("config.toml");
    writeManifest("/usr/bin/true two");

    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const on = await cli(...installArgs());
      expect(on.code).toBe(EX_OK);
      expect(on.stdout).toContain("retired gate snapshot as");
      onlyWarningLine(on.stderr);
    } finally {
      spy.mockRestore();
    }
    expect(spy).not.toHaveBeenCalled();
  });
});
