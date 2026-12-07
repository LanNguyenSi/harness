// A retention prune warning on a gate path reaches the CLI's own injected
// stderr (escaped), never the process stderr. The pruner is made to warn by
// an unreadable live snapshot beside the target plus more than
// RETENTION_KEEP dated backups (the pair `tests/cli/retention-warning-escape.test.ts`
// seeds); the snapshot is named with the other runtime's prefix so the
// running gate verb never reads it itself - only the prune's
// `referencedBackupNames` scan does, and that scan reads both prefixes.
// The retire whose prune warns is the one each verb performs anyway: an
// enable retires the snapshot it applies, a disable retires a spent live
// snapshot before starting a fresh one.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateCodexConfig } from "../../../src/cli/apply/generate-codex-config.js";
import {
  planCodexConfigInstall,
  writeCodexConfigInstall,
} from "../../../src/cli/apply/install-codex-config.js";
import { EX_OK } from "../../../src/cli/exit-codes.js";
import { run } from "../../../src/cli/index.js";
import { parseManifest } from "../../../src/schema/index.js";

// Built from escapes only (check:no-raw-control-bytes).
const EVIL = "evil\nwarning: fake\u001b[31m";
const ESCAPED = "evil\\u000Awarning: fake\\u001B[31m";

const stampOf = (n: number): string => `2026-03-0${n}T08-00-00.000Z`;

let tmp: string;
let dir: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-gate-warn-io-"));
  dir = path.join(tmp, EVIL);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Six dated backups (more than RETENTION_KEEP, so the prune reads the
 * directory) plus an unreadable live snapshot named `<name>` in `dir`: the
 * pair that makes the pruner warn with the snapshot's path. */
function seedSixBackupsAndUnreadable(targetBase: string, snapshotName: string): void {
  for (let n = 1; n <= 6; n++) {
    fs.writeFileSync(path.join(dir, `${targetBase}.bak.${stampOf(n)}`), "old\n");
  }
  fs.writeFileSync(path.join(dir, snapshotName), "{ not json\n");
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

describe("a gate retention prune warning goes through the CLI's stderr, never the process stderr", () => {
  let settingsPath: string;

  function writeSettings(matchers: string[]): void {
    fs.writeFileSync(
      settingsPath,
      `${JSON.stringify(
        {
          hooks: {
            PreToolUse: matchers.map((matcher) => ({ matcher, hooks: [{ command: `hook-${matcher}` }] })),
          },
        },
        null,
        2,
      )}\n`,
    );
  }

  beforeEach(() => {
    fs.mkdirSync(dir, { recursive: true });
    settingsPath = path.join(dir, "settings.json");
    writeSettings(["Write|Edit", "Bash"]);
  });

  it("`gate disable` (claude) reports the spent retire's prune once on the injected stderr", async () => {
    const first = await cli("gate", "disable", "--matcher", "Write|Edit", "--settings", settingsPath);
    expect(first.code).toBe(EX_OK);
    // The file is back at the pre-disable state: the live snapshot is spent,
    // so the next disable retires it, and the retire's prune warns.
    const backup = fs
      .readdirSync(dir)
      .filter((n) => n.startsWith("settings.json.bak."))
      .sort()
      .at(-1)!;
    fs.copyFileSync(path.join(dir, backup), settingsPath);
    seedSixBackupsAndUnreadable("settings.json", `harness.gate-disable-codex.2026-03-07T09-00-00.000Z.json`);

    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const second = await cli("gate", "disable", "--matcher", "Bash", "--settings", settingsPath);
      expect(second.code).toBe(EX_OK);
      expect(second.stdout).toContain("disabled 1 hook group(s)");
      onlyWarningLine(second.stderr);
    } finally {
      spy.mockRestore();
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("`gate enable` (claude) reports the applied retire's prune once on the injected stderr", async () => {
    const off = await cli("gate", "disable", "--matcher", "Bash", "--settings", settingsPath);
    expect(off.code).toBe(EX_OK);
    seedSixBackupsAndUnreadable("settings.json", `harness.gate-disable-codex.2026-03-07T09-00-00.000Z.json`);

    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const on = await cli("gate", "enable", "--settings", settingsPath);
      expect(on.code).toBe(EX_OK);
      expect(on.stdout).toContain("restored 1 hook group(s)");
      onlyWarningLine(on.stderr);
    } finally {
      spy.mockRestore();
    }
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("a Codex gate retention prune warning goes through the CLI's stderr, never the process stderr", () => {
  let configPath: string;

  function installUnits(...matches: string[]): void {
    const generated = generateCodexConfig(
      parseManifest({
        version: 1,
        hooks: matches.map((match, i) => ({
          name: `unit-${i}`,
          event: "PreToolUse",
          match,
          command: `harness pack hook ${i} --runtime codex`,
          blocking: "hard" as const,
          budget_ms: 5000,
        })),
      }),
    );
    writeCodexConfigInstall(
      planCodexConfigInstall({
        configPath,
        generatedPath: "/gen/codex/config.toml",
        generatedContent: generated.content,
      }),
      { now: new Date("2026-10-01T00:00:00.000Z") },
    );
  }

  beforeEach(() => {
    fs.mkdirSync(dir, { recursive: true });
    configPath = path.join(dir, "config.toml");
    fs.writeFileSync(configPath, 'model = "gpt-5.5"\n');
    installUnits("apply_patch", "Bash");
  });

  it("`gate disable --runtime codex` reports the spent retire's prune once on the injected stderr", async () => {
    const first = await cli("gate", "disable", "--runtime", "codex", "--config", configPath, "--matcher", "apply_patch");
    expect(first.code).toBe(EX_OK);
    // The config is back at the pre-disable state: the live snapshot is
    // spent, so the next disable retires it, and the retire's prune warns.
    const backup = fs
      .readdirSync(dir)
      .filter((n) => n.startsWith("config.toml.bak."))
      .sort()
      .at(-1)!;
    fs.copyFileSync(path.join(dir, backup), configPath);
    seedSixBackupsAndUnreadable("config.toml", "harness.gate-disable.2026-03-07T09-00-00.000Z.json");

    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const second = await cli("gate", "disable", "--runtime", "codex", "--config", configPath, "--matcher", "apply_patch");
      expect(second.code).toBe(EX_OK);
      expect(second.stdout).toContain("disabled 1 hook unit(s)");
      onlyWarningLine(second.stderr);
    } finally {
      spy.mockRestore();
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("`gate enable --runtime codex` reports the applied retire's prune once on the injected stderr", async () => {
    const off = await cli("gate", "disable", "--runtime", "codex", "--config", configPath, "--matcher", "Bash");
    expect(off.code).toBe(EX_OK);
    seedSixBackupsAndUnreadable("config.toml", "harness.gate-disable.2026-03-07T09-00-00.000Z.json");

    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const on = await cli("gate", "enable", "--runtime", "codex", "--config", configPath);
      expect(on.code).toBe(EX_OK);
      expect(on.stdout).toContain("restored 1 hook unit(s)");
      onlyWarningLine(on.stderr);
    } finally {
      spy.mockRestore();
    }
    expect(spy).not.toHaveBeenCalled();
  });
});
