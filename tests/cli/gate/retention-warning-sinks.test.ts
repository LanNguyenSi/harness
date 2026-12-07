// Every retention warning a gate command's retire or supersede produces
// reaches the CLI's own injected stderr, whichever prune raised it and
// whether or not the command goes on to succeed. Each case is aimed at one
// sink wiring: the retired-snapshot prune (Claude and Codex), the Codex
// `harness-backup` prune, the supersede on a relocated merge, and a refusal
// that follows a retire. A removal that fails is simulated through a mock of
// `node:fs` whose `unlinkSync` refuses retired and superseded snapshot names
// while `unlinkFails` is set (a spy on the module namespace is not possible
// in ESM), which is how the retired-snapshot prune comes to warn.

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

const hoisted = vi.hoisted(() => ({ unlinkFails: false }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const unlinkSync = (p: import("node:fs").PathLike): void => {
    if (hoisted.unlinkFails && (String(p).endsWith(".restored.json") || String(p).endsWith(".superseded.json"))) {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    }
    actual.unlinkSync(p);
  };
  return { ...actual, unlinkSync, default: { ...actual, unlinkSync } };
});

const stampOf = (n: number): string => `2026-03-0${n}T08-00-00.000Z`;
/** The stamp form of a Codex install backup (`config.toml.harness-backup-<stamp>`). */
const installStampOf = (n: number): string => `2026-03-0${n}T08-00-00-000Z`;

let tmp: string;
let dir: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-gate-sinks-"));
  dir = path.join(tmp, "cfg");
  fs.mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  hoisted.unlinkFails = false;
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function cli(...argv: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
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

/** Six dated backups (more than RETENTION_KEEP) plus an unreadable live snapshot: the pair that makes the dated-backup prune warn. */
function seedBackupsAndUnreadable(targetBase: string, kind: "bak" | "harness-backup", snapshotName: string, where = dir): void {
  for (let n = 1; n <= 6; n++) {
    const name = kind === "bak" ? `${targetBase}.bak.${stampOf(n)}` : `${targetBase}.harness-backup-${installStampOf(n)}`;
    fs.writeFileSync(path.join(where, name), "old\n");
  }
  fs.writeFileSync(path.join(where, snapshotName), "{ not json\n");
}

/** Six old retired files, so the next retire's prune has two to remove. */
function seedRetired(prefix: string, suffix: string, where = dir): void {
  for (let n = 1; n <= 6; n++) fs.writeFileSync(path.join(where, `${prefix}${stampOf(n)}${suffix}`), "{}\n");
}

/** From now on a retired or superseded snapshot cannot be removed, as a read-only entry would be. */
function failRetiredRemovals(): void {
  hoisted.unlinkFails = true;
}

function warningLines(printed: string): string[] {
  return printed.split("\n").filter((l) => l.startsWith("warning:"));
}

function writeSettings(file: string, matchers: string[]): void {
  fs.writeFileSync(
    file,
    `${JSON.stringify(
      { hooks: { PreToolUse: matchers.map((matcher) => ({ matcher, hooks: [{ command: `hook-${matcher}` }] })) } },
      null,
      2,
    )}\n`,
  );
}

describe("a retention warning reaches the injected stderr on every sink", () => {
  let settingsPath: string;

  beforeEach(() => {
    settingsPath = path.join(dir, "settings.json");
    writeSettings(settingsPath, ["Write|Edit", "Bash"]);
  });

  it("claude: a refusal after a retire still prints the retire's prune warning, and the refusal stays", async () => {
    const first = await cli("gate", "disable", "--matcher", "Write|Edit", "--settings", settingsPath);
    expect(first.code).toBe(EX_OK);
    const live = fs.readdirSync(dir).filter((n) => n.startsWith("harness.gate-disable.") && n.endsWith(".json"));
    expect(live).toHaveLength(1);
    const olderPath = path.join(dir, live[0]!);
    // A newer snapshot of a group the file still holds: spent, so the next
    // disable retires it, and then meets the older one whose group is missing.
    const older = JSON.parse(fs.readFileSync(olderPath, "utf8")) as Record<string, unknown>;
    const removedOlder = older["removed"] as Array<Record<string, unknown>>;
    const newer = {
      ...older,
      createdAt: "2099-01-01T00:00:00.000Z",
      settingsAfterSha256: "0".repeat(64),
      removed: [{ ...removedOlder[0]!, group: { matcher: "Bash", hooks: [{ command: "hook-Bash" }] } }],
    };
    fs.writeFileSync(path.join(dir, "harness.gate-disable.2099-01-01T00-00-00.000Z.json"), `${JSON.stringify(newer, null, 2)}\n`);
    // The file drifted since: an extra group, so the older snapshot is not joined.
    writeSettings(settingsPath, ["Bash", "Extra"]);
    seedBackupsAndUnreadable("settings.json", "bak", "harness.gate-disable-codex.2026-03-07T09-00-00.000Z.json");

    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let second: { stdout: string; stderr: string; code: number };
    try {
      second = await cli("gate", "disable", "--matcher", "Bash", "--settings", settingsPath);
    } finally {
      spy.mockRestore();
    }
    expect(second.code).not.toBe(EX_OK);
    expect(second.stderr).toContain("Retired the spent snapshot(s) walked past first");
    const lines = warningLines(second.stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("no backup was removed");
    expect(second.stderr.indexOf("warning:")).toBeLessThan(second.stderr.indexOf("Retired the spent"));
    expect(spy).not.toHaveBeenCalled();
  });

  it("claude enable: the retired-snapshot prune's warning goes through the injected stderr", async () => {
    expect((await cli("gate", "disable", "--matcher", "Bash", "--settings", settingsPath)).code).toBe(EX_OK);
    seedRetired("harness.gate-disable.", ".restored.json");
    failRetiredRemovals();
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let on: { stdout: string; stderr: string; code: number };
    try {
      on = await cli("gate", "enable", "--settings", settingsPath);
    } finally {
      spy.mockRestore();
    }
    expect(on.code).toBe(EX_OK);
    expect(warningLines(on.stderr).some((l) => l.includes("cannot remove"))).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it("claude disable through a symlinked settings path: the supersede's prune warning goes through the injected stderr", async () => {
    const realDir = path.join(tmp, "real");
    fs.mkdirSync(realDir);
    const realSettings = path.join(realDir, "settings.json");
    writeSettings(realSettings, ["Write|Edit", "Bash"]);
    const link = path.join(dir, "settings.json");
    fs.rmSync(link);
    fs.symlinkSync(realSettings, link);
    expect((await cli("gate", "disable", "--matcher", "Write|Edit", "--settings", link)).code).toBe(EX_OK);
    // An older release left the snapshot beside the link: move it there.
    const snap = fs.readdirSync(realDir).find((n) => n.startsWith("harness.gate-disable.") && n.endsWith(".json"))!;
    fs.renameSync(path.join(realDir, snap), path.join(dir, snap));
    seedRetired("harness.gate-disable.", ".superseded.json");
    failRetiredRemovals();

    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let second: { stdout: string; stderr: string; code: number };
    try {
      second = await cli("gate", "disable", "--matcher", "Bash", "--settings", link);
    } finally {
      spy.mockRestore();
    }
    expect(second.code).toBe(EX_OK);
    expect(second.stdout).toContain("disabled 1 hook group(s)");
    expect(fs.readdirSync(realDir).some((n) => n.startsWith("harness.gate-disable.") && n.endsWith(".json") && !n.endsWith(".superseded.json"))).toBe(true);
    expect(warningLines(second.stderr).some((l) => l.includes("cannot remove"))).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("a Codex retention warning reaches the injected stderr on every sink", () => {
  let configPath: string;

  beforeEach(() => {
    configPath = path.join(dir, "config.toml");
    fs.writeFileSync(configPath, 'model = "gpt-5.5"\n');
    const generated = generateCodexConfig(
      parseManifest({
        version: 1,
        hooks: ["apply_patch", "Bash"].map((match, i) => ({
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
      planCodexConfigInstall({ configPath, generatedPath: "/gen/codex/config.toml", generatedContent: generated.content }),
      { now: new Date("2026-10-01T00:00:00.000Z") },
    );
  });

  it("enable: the retired-snapshot prune's warning goes through the injected stderr", async () => {
    expect((await cli("gate", "disable", "--runtime", "codex", "--config", configPath, "--matcher", "Bash")).code).toBe(EX_OK);
    seedRetired("harness.gate-disable-codex.", ".restored.json");
    failRetiredRemovals();
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let on: { stdout: string; stderr: string; code: number };
    try {
      on = await cli("gate", "enable", "--runtime", "codex", "--config", configPath);
    } finally {
      spy.mockRestore();
    }
    expect(on.code).toBe(EX_OK);
    expect(warningLines(on.stderr).some((l) => l.includes("cannot remove"))).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it("enable: the harness-backup prune's warning goes through the injected stderr", async () => {
    expect((await cli("gate", "disable", "--runtime", "codex", "--config", configPath, "--matcher", "Bash")).code).toBe(EX_OK);
    seedBackupsAndUnreadable("config.toml", "harness-backup", "harness.gate-disable.2026-03-07T09-00-00.000Z.json");
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let on: { stdout: string; stderr: string; code: number };
    try {
      on = await cli("gate", "enable", "--runtime", "codex", "--config", configPath);
    } finally {
      spy.mockRestore();
    }
    expect(on.code).toBe(EX_OK);
    const lines = warningLines(on.stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("no backup was removed");
    expect(spy).not.toHaveBeenCalled();
  });
});
