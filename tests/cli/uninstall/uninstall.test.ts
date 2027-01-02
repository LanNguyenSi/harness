import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { distUrl, expectBounded, mkfifo, runChild } from "../../_helpers/fifo-child.js";
import { uninstall, UninstallError } from "../../../src/cli/uninstall/index.js";
import { buildProgram } from "../../../src/cli/index.js";
import { SNAPSHOT_MARKER_KEYS } from "../../../src/cli/uninstall/snapshot.js";
import {
  BACKUP_INFIX,
  SNAPSHOT_BASENAME_PREFIX,
  SNAPSHOT_VERSION,
  type UninstallSnapshot,
} from "../../../src/cli/uninstall/snapshot.js";
import { manualRemoveLines, type ClaudeMcpExec } from "../../../src/io/claude-mcp.js";
import { HermeticSpawnViolationError } from "../../../src/runtime/hermetic-spawn-guard.js";

// Mutable override for `os.homedir()`, used ONLY by the "MCP registry axis
// seatbelt" tests below to keep the real-homedir fallback inside `tmp`
// when a test intentionally omits the `homeDir` option (to exercise
// `mcpRegistryAxisAllowed`'s "no explicit override" branch without ever
// touching the developer's actual home directory). `vi.spyOn` can't patch
// a live ESM namespace export directly ("Module namespace is not
// configurable in ESM"), hence the `vi.mock` + `vi.hoisted` indirection.
// Every other test in this file leaves `homedirOverride.value` unset, so
// `os.homedir()` behaves exactly as the real one for them.
const homedirOverride = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => homedirOverride.value ?? actual.homedir() };
});

let tmp: string;
let homeDir: string;
let settingsPath: string;
/** `resolveClaudeUserRegistryPath` derives this as `path.join(path.dirname(homeDir), ".claude.json")`. */
let registryPath: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-uninstall-"));
  homeDir = path.join(tmp, ".claude");
  fs.mkdirSync(homeDir, { recursive: true });
  settingsPath = path.join(homeDir, "settings.json");
  registryPath = path.join(tmp, ".claude.json");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeSettings(obj: Record<string, unknown>): void {
  fs.writeFileSync(settingsPath, `${JSON.stringify(obj, null, 2)}\n`);
}

function writeRegistry(obj: Record<string, unknown>): void {
  fs.writeFileSync(registryPath, `${JSON.stringify(obj, null, 2)}\n`);
}

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
}

// ---------------------------------------------------------------------
// Fake-exec helpers (mirrors tests/cli/doctor-claude-mcp.test.ts) — every
// test in the "MCP registry deregistration" describe blocks below injects
// `mcpExec` so no real `claude` CLI is ever spawned.
// ---------------------------------------------------------------------

function execCliMissing(): ClaudeMcpExec {
  return async () => ({ code: 127, stdout: "", stderr: "", enoent: true, timedOut: false });
}

function execThrowsIfCalled(): ClaudeMcpExec {
  return async () => {
    throw new Error("claude mcp remove must not be spawned in this test");
  };
}

/**
 * Records every `args` array it's called with and resolves per-name
 * outcomes from `outcomes` (default: success, exit 0). The server name is
 * always the last element of `claude mcp remove --scope user <name>`.
 */
function execRecordingRemove(
  calls: string[][],
  outcomes: Record<string, { code: number; stderr?: string }> = {},
): ClaudeMcpExec {
  return async (args) => {
    calls.push(args);
    const name = args[args.length - 1] ?? "";
    const outcome = outcomes[name] ?? { code: 0 };
    return {
      code: outcome.code,
      stdout: "",
      stderr: outcome.stderr ?? "",
      enoent: false,
      timedOut: false,
    };
  };
}

describe("uninstall — inventory (no --apply)", () => {
  it("reports all harness-owned artefacts and leaves disk untouched", async () => {
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), "version: 1\n");
    fs.writeFileSync(path.join(homeDir, "harness.lock"), "{}\n");
    fs.mkdirSync(path.join(homeDir, "harness.generated", ".approvals"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, "harness.generated", "settings.json"),
      "{}\n",
    );
    fs.writeFileSync(
      path.join(homeDir, "settings.json.pre-harness-2026-05-11"),
      `${JSON.stringify({ ok: true })}\n`,
    );
    writeSettings({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/foreign-hook" }] },
          {
            matcher: "Edit|Write|Bash",
            hooks: [{ type: "command", command: "harness policy intercept" }],
          },
        ],
        SessionStart: [
          { hooks: [{ type: "command", command: "harness session-start preflight" }] },
        ],
      },
      mcpServers: {
        "grounding-mcp": { command: "node", args: ["./grounding/dist/server.js"] },
        "foreign-mcp": { command: "node", args: ["./foreign/server.js"] },
      },
    });

    const r = await uninstall({ homeDir, settingsPath, mcpExec: execThrowsIfCalled() });
    expect(r.mode).toBe("list");
    if (r.mode !== "list") return;
    expect(r.inventory.manifestPath).toBe(path.join(homeDir, "harness.yaml"));
    expect(r.inventory.lockPath).toBe(path.join(homeDir, "harness.lock"));
    expect(r.inventory.generatedDir).toBe(path.join(homeDir, "harness.generated"));
    expect(r.inventory.preHarnessBackups).toEqual([
      path.join(homeDir, "settings.json.pre-harness-2026-05-11"),
    ]);
    expect(r.inventory.hookGroups.map((g) => `${g.event}[${g.index}]`)).toEqual([
      "PreToolUse[1]",
      "SessionStart[0]",
    ]);
    // grounding-mcp is owned by the default allowlist; foreign-mcp is foreign.
    expect(r.inventory.mcpServers).toEqual(["grounding-mcp"]);
    // No registry file on disk -> nothing registered, nothing planned.
    expect(r.inventory.mcpRegistryServers).toEqual([]);
    expect(r.inventory.mcpRegistryReadError).toBeNull();

    // No new files on disk besides what we set up.
    const all = fs.readdirSync(homeDir).sort();
    expect(all).toContain("settings.json");
    expect(all.some((n) => n.startsWith(BACKUP_INFIX))).toBe(false);
    expect(all.some((n) => n.startsWith(SNAPSHOT_BASENAME_PREFIX))).toBe(false);
  });

  it("returns an empty inventory when ~/.claude is empty", async () => {
    const r = await uninstall({ homeDir, settingsPath, mcpExec: execThrowsIfCalled() });
    if (r.mode !== "list") throw new Error("expected list");
    expect(r.inventory.manifestPath).toBeNull();
    expect(r.inventory.lockPath).toBeNull();
    expect(r.inventory.generatedDir).toBeNull();
    expect(r.inventory.hookGroups).toEqual([]);
    expect(r.inventory.mcpServers).toEqual([]);
    expect(r.inventory.mcpRegistryServers).toEqual([]);
    expect(r.inventory.preHarnessBackups).toEqual([]);
  });

  it("treats mixed (harness + foreign) hook groups as foreign and warns", async () => {
    writeSettings({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "harness policy intercept" },
              { type: "command", command: "/usr/local/bin/my-other-hook" },
            ],
          },
        ],
      },
    });
    const r = await uninstall({ homeDir, settingsPath, mcpExec: execThrowsIfCalled() });
    if (r.mode !== "list") throw new Error("expected list");
    expect(r.inventory.hookGroups).toEqual([]);
    expect(r.inventory.warnings.join("\n")).toMatch(/mixed group/);
  });

  it("falls back to the bundled-template allowlist when the manifest is gone", async () => {
    // No manifest on disk. uninstall must still recognise the MCP names
    // the bundled templates wire by default (agent-tasks, codebase-oracle,
    // grounding-mcp), else a manifest-less uninstall silently strands them.
    writeSettings({
      mcpServers: {
        "agent-tasks": { command: "a" },
        "codebase-oracle": { command: "c" },
        "grounding-mcp": { command: "g" },
        "foreign": { command: "f" },
      },
    });
    const r = await uninstall({ homeDir, settingsPath, mcpExec: execThrowsIfCalled() });
    if (r.mode !== "list") throw new Error("expected list");
    expect(r.inventory.mcpServers.sort()).toEqual([
      "agent-tasks",
      "codebase-oracle",
      "grounding-mcp",
    ]);
  });

  it("picks up manifest-declared MCP names beyond the default allowlist", async () => {
    fs.writeFileSync(
      path.join(homeDir, "harness.yaml"),
      "tools:\n  mcp:\n    - name: my-custom-mcp\n      command: x\n",
    );
    writeSettings({
      mcpServers: {
        "my-custom-mcp": { command: "x" },
        "grounding-mcp": { command: "g" },
        "foreign": { command: "f" },
      },
    });
    const r = await uninstall({ homeDir, settingsPath, mcpExec: execThrowsIfCalled() });
    if (r.mode !== "list") throw new Error("expected list");
    expect(r.inventory.mcpServers.sort()).toEqual(["grounding-mcp", "my-custom-mcp"]);
  });
});

describe("uninstall — --apply", () => {
  it("removes harness-owned hook groups + mcpServers, writes backup + snapshot, leaves siblings intact", async () => {
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), "version: 1\n");
    fs.writeFileSync(path.join(homeDir, "harness.lock"), "{}\n");
    fs.mkdirSync(path.join(homeDir, "harness.generated"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, "harness.generated", "marker"), "x");
    writeSettings({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "/foreign-hook" }] },
          { matcher: "Edit|Write|Bash", hooks: [{ type: "command", command: "harness policy intercept" }] },
        ],
      },
      mcpServers: {
        "grounding-mcp": { command: "g" },
        "foreign": { command: "f" },
      },
      theme: "dark",
    });
    fs.chmodSync(settingsPath, 0o644);

    const r = await uninstall({
      homeDir,
      settingsPath,
      apply: true,
      now: new Date("2026-05-16T10:00:00Z"),
      mcpExec: execThrowsIfCalled(),
    });
    expect(r.mode).toBe("apply");
    if (r.mode !== "apply") return;

    expect(r.backupPath).not.toBeNull();
    expect(r.snapshotPath).not.toBeNull();
    for (const file of [settingsPath, r.backupPath!, r.snapshotPath!]) {
      expect(fs.statSync(file).mode & 0o777, file).toBe(0o600);
    }
    expect(r.removedFiles).toContain(path.join(homeDir, "harness.yaml"));
    expect(r.removedFiles).toContain(path.join(homeDir, "harness.lock"));
    expect(r.removedFiles).toContain(path.join(homeDir, "harness.generated"));
    expect(fs.existsSync(path.join(homeDir, "harness.yaml"))).toBe(false);
    expect(fs.existsSync(path.join(homeDir, "harness.generated"))).toBe(false);
    // No registry file on disk -> no candidates -> no exec calls at all
    // (execThrowsIfCalled would have failed the test otherwise).
    expect(r.mcpRegistryRemovals).toEqual([]);

    const after = readJson(settingsPath);
    const hooks = after["hooks"] as Record<string, unknown[]>;
    expect(hooks["PreToolUse"]).toHaveLength(1);
    expect((hooks["PreToolUse"]?.[0] as { matcher: string }).matcher).toBe("Bash");
    expect(after["mcpServers"]).toEqual({ foreign: { command: "f" } });
    expect(after["theme"]).toBe("dark");

    // Backup preserves the pre-mutation bytes verbatim.
    if (r.backupPath === null) throw new Error("backupPath null");
    const backup = fs.readFileSync(r.backupPath, "utf8");
    expect(backup).toContain("harness policy intercept");
    expect(backup).toContain("grounding-mcp");

    // Snapshot is well-formed.
    if (r.snapshotPath === null) throw new Error("snapshotPath null");
    const snap = readJson(r.snapshotPath) as unknown as UninstallSnapshot;
    expect(snap.version).toBe(SNAPSHOT_VERSION);
    expect(snap.settingsPath).toBe(settingsPath);
    expect(snap.removedHookGroups).toHaveLength(1);
    expect(snap.removedHookGroups[0]?.event).toBe("PreToolUse");
    expect(snap.removedMcpServers.map((s) => s.name)).toEqual(["grounding-mcp"]);
    expect(snap.settingsBeforeSha256).not.toBe(snap.settingsAfterSha256);
  });

  it("drops the hooks and mcpServers keys entirely when removal empties them", async () => {
    writeSettings({
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "harness policy intercept" }] }] },
      mcpServers: { "grounding-mcp": { command: "g" } },
    });
    const r = await uninstall({ homeDir, settingsPath, apply: true, mcpExec: execThrowsIfCalled() });
    if (r.mode !== "apply") throw new Error("expected apply");
    const after = readJson(settingsPath);
    expect(after).not.toHaveProperty("hooks");
    expect(after).not.toHaveProperty("mcpServers");
  });

  it("keeps a `__proto__` hook event in the settings it rewrites", async () => {
    // Written as a JSON string: an object literal cannot carry an own
    // `__proto__` key, and only a parsed file reproduces the shape the
    // uninstall walk reads.
    const FOREIGN = { matcher: "Bash", hooks: [{ type: "command", command: "/foreign-hook" }] };
    const PROTO_GROUP = { matcher: "P", hooks: [{ type: "command", command: "/proto-hook" }] };
    const GATED = { matcher: "Edit|Write", hooks: [{ type: "command", command: "harness policy intercept" }] };
    fs.writeFileSync(
      settingsPath,
      `{"hooks":{"__proto__":[${JSON.stringify(PROTO_GROUP)}],"PreToolUse":[${JSON.stringify(FOREIGN)},${JSON.stringify(GATED)}]}}\n`,
    );
    const r = await uninstall({ homeDir, settingsPath, apply: true, mcpExec: execThrowsIfCalled() });
    if (r.mode !== "apply") throw new Error("expected apply");
    const hooks = readJson(settingsPath)["hooks"] as Record<string, unknown>;
    // The kept events are written in sorted order, as the walk has always done.
    expect(Object.keys(hooks)).toEqual(["PreToolUse", "__proto__"]);
    expect(hooks["__proto__"]).toEqual([PROTO_GROUP]);
    expect(hooks["PreToolUse"]).toEqual([FOREIGN]);
    if (r.snapshotPath === null) throw new Error("expected a snapshot");
    const snap = readJson(r.snapshotPath) as unknown as {
      removedHookGroups: Array<{ event: string; index: number }>;
    };
    expect(snap.removedHookGroups.map((g) => `${g.event}[${g.index}]`)).toEqual(["PreToolUse[1]"]);
  });

  it("on a clean system with no harness install, exits without writing anything", async () => {
    const r = await uninstall({ homeDir, settingsPath, apply: true, mcpExec: execThrowsIfCalled() });
    if (r.mode !== "apply") throw new Error("expected apply");
    expect(r.backupPath).toBeNull();
    expect(r.snapshotPath).toBeNull();
    expect(r.removedFiles).toEqual([]);
    expect(r.mcpRegistryRemovals).toEqual([]);
    const entries = fs.readdirSync(homeDir);
    expect(entries).toEqual([]);
  });

  it("with no settings.json, still removes ~/.claude/harness.* on --apply", async () => {
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), "version: 1\n");
    fs.writeFileSync(path.join(homeDir, "harness.lock"), "{}\n");
    // No settings.json on disk.
    const r = await uninstall({ homeDir, settingsPath, apply: true, mcpExec: execThrowsIfCalled() });
    if (r.mode !== "apply") throw new Error("expected apply");
    expect(r.removedFiles).toEqual([
      path.join(homeDir, "harness.yaml"),
      path.join(homeDir, "harness.lock"),
    ]);
    expect(r.backupPath).toBeNull();
    expect(r.snapshotPath).toBeNull();
  });
});

describe("uninstall — refuses malformed settings.json", () => {
  it("throws on unreadable JSON", async () => {
    fs.writeFileSync(settingsPath, "{ not json");
    await expect(uninstall({ homeDir, settingsPath })).rejects.toThrow(UninstallError);
    await expect(uninstall({ homeDir, settingsPath })).rejects.toThrow(/not valid JSON/);
  });

  it("throws when settings.json is an array", async () => {
    fs.writeFileSync(settingsPath, "[]");
    await expect(uninstall({ homeDir, settingsPath })).rejects.toThrow(/not a JSON object/);
  });

  it("throws when hooks is not an object", async () => {
    writeSettings({ hooks: ["bad"] as unknown as Record<string, unknown[]> });
    await expect(uninstall({ homeDir, settingsPath })).rejects.toThrow(
      /`hooks` field is not an object/,
    );
  });

  it("throws when mcpServers is not an object", async () => {
    writeSettings({ mcpServers: [] as unknown as Record<string, unknown> });
    await expect(uninstall({ homeDir, settingsPath })).rejects.toThrow(
      /`mcpServers` field is not an object/,
    );
  });
});

describe("uninstall — --restore-from", () => {
  it("atomically replaces settings.json from a pre-harness backup, snapshots both, and unlinks harness files", async () => {
    const pristine = { theme: "dark", mcpServers: { foreign: { command: "f" } } };
    const backupSource = path.join(homeDir, "settings.json.pre-harness-2026-05-11");
    fs.writeFileSync(backupSource, `${JSON.stringify(pristine, null, 2)}\n`);
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), "version: 1\n");
    fs.writeFileSync(path.join(homeDir, "harness.lock"), "{}\n");
    writeSettings({
      hooks: {
        PreToolUse: [{ hooks: [{ type: "command", command: "harness policy intercept" }] }],
      },
      mcpServers: { "grounding-mcp": { command: "g" }, foreign: { command: "f" } },
      theme: "dark",
    });
    fs.chmodSync(settingsPath, 0o644);

    const r = await uninstall({
      homeDir,
      settingsPath,
      restoreFrom: backupSource,
      now: new Date("2026-05-16T10:00:00Z"),
      mcpExec: execThrowsIfCalled(),
    });
    if (r.mode !== "restore") throw new Error("expected restore");
    for (const file of [settingsPath, r.backupPath, r.snapshotPath]) {
      expect(fs.statSync(file).mode & 0o777, file).toBe(0o600);
    }

    const after = readJson(settingsPath);
    expect(after).toEqual(pristine);
    expect(fs.existsSync(path.join(homeDir, "harness.yaml"))).toBe(false);
    expect(fs.existsSync(path.join(homeDir, "harness.lock"))).toBe(false);
    expect(r.mcpRegistryRemovals).toEqual([]);

    // Backup of pre-restore live file lands next to settings.json.
    expect(fs.existsSync(r.backupPath)).toBe(true);
    const pre = readJson(r.backupPath);
    expect(pre).toHaveProperty("hooks");

    const snap = readJson(r.snapshotPath) as unknown as UninstallSnapshot & { restoredFrom: string };
    expect(snap.restoredFrom).toBe(backupSource);
    expect(snap.removedHookGroups).toHaveLength(1);
    expect(snap.removedMcpServers.map((s) => s.name)).toEqual(["grounding-mcp"]);
  });

  it("also deregisters an owned+registered MCP server from the live registry (exact argv asserted, not just the shared-helper proxy)", async () => {
    const pristine = { theme: "dark" };
    const backupSource = path.join(homeDir, "settings.json.pre-harness-2026-05-11");
    fs.writeFileSync(backupSource, `${JSON.stringify(pristine, null, 2)}\n`);
    writeSettings({ theme: "dark" });
    writeRegistry({
      mcpServers: {
        "grounding-mcp": { command: "node", args: ["server.js"] },
        "foreign-mcp": { command: "node" },
      },
    });

    const calls: string[][] = [];
    const r = await uninstall({
      homeDir,
      settingsPath,
      restoreFrom: backupSource,
      mcpExec: execRecordingRemove(calls),
    });
    if (r.mode !== "restore") throw new Error("expected restore");

    // Only the owned+registered name is touched; the foreign entry is
    // never even a candidate.
    expect(calls).toEqual([["mcp", "remove", "--scope", "user", "grounding-mcp"]]);
    expect(r.mcpRegistryRemovals).toEqual([
      { name: "grounding-mcp", status: "removed", message: "" },
    ]);
  });

  it("refuses when the restore source is not valid JSON", async () => {
    const bad = path.join(tmp, "bad.json");
    fs.writeFileSync(bad, "{ corrupt");
    writeSettings({});
    await expect(uninstall({ homeDir, settingsPath, restoreFrom: bad })).rejects.toThrow(
      /restore source .* is not valid JSON/,
    );
  });

  it("refuses an uninstall snapshot record as the restore source and leaves settings.json untouched", async () => {
    const live = { theme: "dark", hooks: { PreToolUse: [] } };
    writeSettings(live);
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), "version: 1\n");
    const snapshotRecord = path.join(tmp, "harness.uninstall.2026-05-16T10-00-00.000Z.json");
    fs.writeFileSync(
      snapshotRecord,
      `${JSON.stringify({
        version: 1,
        createdAt: "2026-05-16T10:00:00.000Z",
        settingsPath,
        settingsBackupPath: `${settingsPath}.bak.uninstall.x`,
        settingsBeforeSha256: "a",
        settingsAfterSha256: "b",
        removedHookGroups: [],
        removedMcpServers: [],
      })}\n`,
    );
    await expect(
      uninstall({ homeDir, settingsPath, restoreFrom: snapshotRecord, mcpExec: execThrowsIfCalled() }),
    ).rejects.toThrow(/uninstall snapshot record, not a settings file/);
    expect(readJson(settingsPath)).toEqual(live);
    // Refused before any teardown: the manifest is still there.
    expect(fs.existsSync(path.join(homeDir, "harness.yaml"))).toBe(true);
  });

  const variants: Array<[string, unknown]> = [
    ["object-shaped removedHookGroups", { version: 1, removedHookGroups: {} }],
    ["removedHookGroups without version", { removedHookGroups: [] }],
    ["other marker key only", { settingsBeforeSha256: "a" }],
    ["snapshot wrapped under another key", { snapshot: { version: 1, removedHookGroups: [] } }],
  ];
  for (const [label, body] of variants) {
    it(`refuses a snapshot variant (${label}) and leaves settings.json untouched`, async () => {
      const live = { theme: "dark" };
      writeSettings(live);
      const src = path.join(tmp, "variant.json");
      fs.writeFileSync(src, `${JSON.stringify(body)}\n`);
      await expect(
        uninstall({ homeDir, settingsPath, restoreFrom: src, mcpExec: execThrowsIfCalled() }),
      ).rejects.toThrow(/variant\.json is a harness uninstall snapshot record, not a settings file/);
      expect(readJson(settingsPath)).toEqual(live);
    });
  }

  it("pins the snapshot marker key list", () => {
    expect([...SNAPSHOT_MARKER_KEYS]).toEqual([
      "removedHookGroups",
      "removedMcpServers",
      "settingsBackupPath",
      "settingsBeforeSha256",
      "settingsAfterSha256",
      "restoredFrom",
    ]);
  });

  for (const key of SNAPSHOT_MARKER_KEYS) {
    it(`refuses a source whose only key is the marker ${key}`, async () => {
      const live = { theme: "dark" };
      writeSettings(live);
      const src = path.join(tmp, "variant.json");
      fs.writeFileSync(src, `${JSON.stringify({ [key]: "x" })}\n`);
      await expect(
        uninstall({ homeDir, settingsPath, restoreFrom: src, mcpExec: execThrowsIfCalled() }),
      ).rejects.toThrow(/is a harness uninstall snapshot record, not a settings file/);
      expect(readJson(settingsPath)).toEqual(live);
    });

    it(`refuses a source with the marker ${key} next to other top-level keys`, async () => {
      const live = { theme: "dark" };
      writeSettings(live);
      const src = path.join(tmp, "variant.json");
      fs.writeFileSync(src, `${JSON.stringify({ theme: "light", [key]: "x" })}\n`);
      await expect(
        uninstall({ homeDir, settingsPath, restoreFrom: src, mcpExec: execThrowsIfCalled() }),
      ).rejects.toThrow(/is a harness uninstall snapshot record, not a settings file/);
      expect(readJson(settingsPath)).toEqual(live);
    });
  }

  it("refuses a one-level wrapper around a marker key", async () => {
    const live = { theme: "dark" };
    writeSettings(live);
    const src = path.join(tmp, "variant.json");
    fs.writeFileSync(src, `${JSON.stringify({ env: { settingsBackupPath: "/x" } })}\n`);
    await expect(
      uninstall({ homeDir, settingsPath, restoreFrom: src, mcpExec: execThrowsIfCalled() }),
    ).rejects.toThrow(/is a harness uninstall snapshot record, not a settings file/);
    expect(readJson(settingsPath)).toEqual(live);
  });

  it("restores a two-level wrapper around a marker key (the check stops at one level)", async () => {
    const body = { a: { b: { removedHookGroups: [] } } };
    writeSettings({ theme: "light" });
    const src = path.join(homeDir, "two-level.json");
    fs.writeFileSync(src, `${JSON.stringify(body)}\n`);
    const r = await uninstall({ homeDir, settingsPath, restoreFrom: src, mcpExec: execThrowsIfCalled() });
    expect(r.mode).toBe("restore");
    expect(readJson(settingsPath)).toEqual(body);
  });

  it("restores a multi-key object whose first key wraps a marker key (the wrapper needs exactly one key)", async () => {
    const body = { env: { settingsBackupPath: "/x" }, theme: "dark" };
    writeSettings({ theme: "light" });
    const src = path.join(homeDir, "multi-key.json");
    fs.writeFileSync(src, `${JSON.stringify(body)}\n`);
    const r = await uninstall({ homeDir, settingsPath, restoreFrom: src, mcpExec: execThrowsIfCalled() });
    expect(r.mode).toBe("restore");
    expect(readJson(settingsPath)).toEqual(body);
  });

  it("restores a single-key wrapper whose inner object has no marker key", async () => {
    const body = { env: { FOO: "1" } };
    writeSettings({ theme: "light" });
    const src = path.join(homeDir, "env-only.json");
    fs.writeFileSync(src, `${JSON.stringify(body)}\n`);
    const r = await uninstall({ homeDir, settingsPath, restoreFrom: src, mcpExec: execThrowsIfCalled() });
    expect(r.mode).toBe("restore");
    expect(readJson(settingsPath)).toEqual(body);
  });

  it("restores a settings backup with unrelated nested objects (single top-level key)", async () => {
    const pristine = { env: { removedNote: { a: 1 } } };
    const src = path.join(homeDir, "settings.json.pre-harness-2026-05-11");
    fs.writeFileSync(src, `${JSON.stringify(pristine)}\n`);
    writeSettings({ theme: "light" });
    const r = await uninstall({ homeDir, settingsPath, restoreFrom: src, mcpExec: execThrowsIfCalled() });
    expect(r.mode).toBe("restore");
    expect(readJson(settingsPath)).toEqual(pristine);
  });

  it("still restores a real settings backup that happens to carry a version key", async () => {
    const pristine = { version: 3, theme: "dark" };
    const backupSource = path.join(homeDir, "settings.json.pre-harness-2026-05-11");
    fs.writeFileSync(backupSource, `${JSON.stringify(pristine, null, 2)}\n`);
    writeSettings({ theme: "light" });
    const r = await uninstall({
      homeDir,
      settingsPath,
      restoreFrom: backupSource,
      mcpExec: execThrowsIfCalled(),
    });
    expect(r.mode).toBe("restore");
    expect(readJson(settingsPath)).toEqual(pristine);
  });

  it("refuses when settings.json does not exist", async () => {
    const src = path.join(tmp, "src.json");
    fs.writeFileSync(src, `${JSON.stringify({ theme: "dark" })}\n`);
    await expect(uninstall({ homeDir, settingsPath, restoreFrom: src })).rejects.toThrow(
      /does not exist; nothing to restore over/,
    );
  });
});

describe("uninstall — gate state + state root (harness-discovery M2)", () => {
  it("inventories and removes .understanding-gate/ under the state root", async () => {
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), "version: 1\n");
    const gateDir = path.join(homeDir, ".understanding-gate");
    fs.mkdirSync(path.join(gateDir, "reports"), { recursive: true });
    fs.writeFileSync(path.join(gateDir, "reports", "r.json"), "{}\n");
    fs.mkdirSync(path.join(gateDir, "parse-errors"), { recursive: true });

    const listed = await uninstall({ homeDir, settingsPath, mcpExec: execThrowsIfCalled() });
    expect(listed.mode).toBe("list");
    if (listed.mode !== "list") return;
    expect(listed.inventory.gateStateDir).toBe(gateDir);
    // Dry-run leaves it on disk.
    expect(fs.existsSync(gateDir)).toBe(true);

    const r = await uninstall({ homeDir, settingsPath, apply: true, mcpExec: execThrowsIfCalled() });
    expect(r.mode).toBe("apply");
    if (r.mode !== "apply") return;
    expect(r.removedFiles).toContain(gateDir);
    expect(fs.existsSync(gateDir)).toBe(false);
  });

  it("resolves manifest/lock/generated/gate-state from a split state root (migrated installs)", async () => {
    const stateDir = path.join(tmp, ".harness");
    fs.mkdirSync(path.join(stateDir, "harness.generated"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "harness.yaml"), "version: 1\n");
    fs.mkdirSync(path.join(stateDir, ".understanding-gate"), { recursive: true });
    writeSettings({});

    const r = await uninstall({
      homeDir,
      settingsPath,
      stateDir,
      apply: true,
      mcpExec: execThrowsIfCalled(),
    });
    expect(r.mode).toBe("apply");
    if (r.mode !== "apply") return;
    expect(r.inventory.stateDir).toBe(stateDir);
    expect(r.inventory.homeDir).toBe(homeDir);
    expect(r.removedFiles).toContain(path.join(stateDir, "harness.yaml"));
    expect(fs.existsSync(path.join(stateDir, "harness.generated"))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, ".understanding-gate"))).toBe(false);
  });

  it("explicit homeDir without stateDir keeps the historic single-root contract", async () => {
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), "version: 1\n");
    const r = await uninstall({ homeDir, settingsPath, mcpExec: execThrowsIfCalled() });
    expect(r.mode).toBe("list");
    if (r.mode !== "list") return;
    expect(r.inventory.stateDir).toBe(homeDir);
    expect(r.inventory.manifestPath).toBe(path.join(homeDir, "harness.yaml"));
  });

  it("dry-run listing prints the gate dir line with the leftover-state label", async () => {
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), "version: 1\n");
    const gateDir = path.join(homeDir, ".understanding-gate");
    fs.mkdirSync(gateDir, { recursive: true });

    let out = "";
    const program = buildProgram({
      stdout: (s: string) => {
        out += s;
      },
      stderr: () => {},
    });
    await program.parseAsync(["uninstall", "--home", homeDir, "--settings", settingsPath], {
      from: "user",
    });
    expect(out).toContain(`  gate:      ${gateDir}/ (leftover understanding-gate state)\n`);
  });
});

describe("uninstall — real-state-root seatbelt", () => {
  it("refuses to resolve the real state root without explicit overrides (test-leak guard)", async () => {
    const saved = process.env.HARNESS_ALLOW_REAL_GENERATED_DIR;
    delete process.env.HARNESS_ALLOW_REAL_GENERATED_DIR;
    try {
      await expect(uninstall({ settingsPath })).rejects.toThrow(UninstallError);
      await expect(uninstall({ settingsPath })).rejects.toThrow(/refused to fall back/);
    } finally {
      if (saved === undefined) delete process.env.HARNESS_ALLOW_REAL_GENERATED_DIR;
      else process.env.HARNESS_ALLOW_REAL_GENERATED_DIR = saved;
    }
  });
});

// ---------------------------------------------------------------------
// MCP registry deregistration (task d6086441): `claude mcp remove` for
// harness-owned servers actually REGISTERED in the claude CLI's
// user-scope registry (~/.claude.json — here `registryPath`, a temp-dir
// stand-in). Orthogonal to the settings.json `mcpServers` block handled
// above.
// ---------------------------------------------------------------------

describe("uninstall — MCP registry deregistration, dry-run", () => {
  it("lists planned removals with ZERO exec calls", async () => {
    writeRegistry({
      mcpServers: {
        "grounding-mcp": { command: "node", args: ["server.js"] },
        "foreign-mcp": { command: "node", args: ["other.js"] },
      },
    });
    const r = await uninstall({ homeDir, settingsPath, mcpExec: execThrowsIfCalled() });
    if (r.mode !== "list") throw new Error("expected list");
    expect(r.inventory.mcpRegistryPath).toBe(registryPath);
    // Owned (default allowlist) + registered -> planned; foreign untouched.
    expect(r.inventory.mcpRegistryServers).toEqual(["grounding-mcp"]);
  });
});

describe("uninstall — MCP registry deregistration, --apply", () => {
  it("removes owned+registered names via exact `claude mcp remove` commands; non-owned stays untouched", async () => {
    writeRegistry({
      mcpServers: {
        "grounding-mcp": { command: "node", args: ["server.js"] },
        "foreign-mcp": { command: "node", args: ["other.js"] },
      },
    });
    const calls: string[][] = [];
    const r = await uninstall({
      homeDir,
      settingsPath,
      apply: true,
      mcpExec: execRecordingRemove(calls),
    });
    if (r.mode !== "apply") throw new Error("expected apply");
    expect(calls).toEqual([["mcp", "remove", "--scope", "user", "grounding-mcp"]]);
    expect(r.mcpRegistryRemovals).toEqual([
      { name: "grounding-mcp", status: "removed", message: "" },
    ]);
  });

  it("attempts no remove for an owned name that is not actually registered", async () => {
    // settings.json declares grounding-mcp owned (drives the settings.json
    // cleanup path), but the LIVE registry only has an unrelated foreign
    // entry — the registry-removal path must never blindly iterate the
    // DEFAULT_OWNED_MCP_SERVERS/manifest allowlist; only names confirmed
    // present via a read-only registry check are candidates.
    writeSettings({ mcpServers: { "grounding-mcp": { command: "g" } } });
    writeRegistry({ mcpServers: { "foreign-mcp": { command: "node" } } });
    const r = await uninstall({
      homeDir,
      settingsPath,
      apply: true,
      mcpExec: execThrowsIfCalled(),
    });
    if (r.mode !== "apply") throw new Error("expected apply");
    // settings.json cleanup still ran (independent subsystem).
    expect(r.backupPath).not.toBeNull();
    expect(r.inventory.mcpRegistryServers).toEqual([]);
    expect(r.mcpRegistryRemovals).toEqual([]);
  });

  it("with no registry file on disk, attempts no remove", async () => {
    const r = await uninstall({
      homeDir,
      settingsPath,
      apply: true,
      mcpExec: execThrowsIfCalled(),
    });
    if (r.mode !== "apply") throw new Error("expected apply");
    expect(r.inventory.mcpRegistryServers).toEqual([]);
    expect(r.mcpRegistryRemovals).toEqual([]);
  });

  it("CLI missing: warns with copy-pasteable manual commands, no hard fail", async () => {
    writeRegistry({ mcpServers: { "grounding-mcp": { command: "node" } } });
    const r = await uninstall({
      homeDir,
      settingsPath,
      apply: true,
      mcpExec: execCliMissing(),
    });
    if (r.mode !== "apply") throw new Error("expected apply");
    expect(r.mcpRegistryRemovals).toEqual([
      { name: "grounding-mcp", status: "cli-missing", message: "claude CLI not found on PATH" },
    ]);
    const warningsText = r.inventory.warnings.join("\n");
    for (const line of manualRemoveLines(["grounding-mcp"])) {
      expect(warningsText).toContain(line);
    }
  });

  it("registry read error: no remove attempted, warning surfaced (D-002 analogy)", async () => {
    fs.writeFileSync(registryPath, "{ not json");
    const r = await uninstall({
      homeDir,
      settingsPath,
      apply: true,
      mcpExec: execThrowsIfCalled(),
    });
    if (r.mode !== "apply") throw new Error("expected apply");
    expect(r.inventory.mcpRegistryReadError).not.toBeNull();
    expect(r.inventory.mcpRegistryServers).toEqual([]);
    expect(r.mcpRegistryRemovals).toEqual([]);
    expect(r.inventory.warnings.join("\n")).toMatch(
      /could not read the claude CLI user-scope MCP registry/,
    );
  });

  it("partial success: settings.json cleanup succeeds while one registry remove fails, distinguishably reported", async () => {
    writeSettings({
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "harness policy intercept" }] }] },
    });
    writeRegistry({
      mcpServers: {
        "agent-tasks": { command: "a" },
        "grounding-mcp": { command: "g" },
      },
    });
    const calls: string[][] = [];
    const r = await uninstall({
      homeDir,
      settingsPath,
      apply: true,
      mcpExec: execRecordingRemove(calls, {
        "grounding-mcp": { code: 1, stderr: "boom" },
      }),
    });
    if (r.mode !== "apply") throw new Error("expected apply");
    // settings.json cleanup happened (hook group removed -> backup/snapshot written).
    expect(r.backupPath).not.toBeNull();
    expect(r.snapshotPath).not.toBeNull();
    // Per-name outcomes are distinguishable: one removed, one errored.
    expect(r.mcpRegistryRemovals).toEqual([
      { name: "agent-tasks", status: "removed", message: "" },
      { name: "grounding-mcp", status: "error", message: "boom" },
    ]);
    const warningsText = r.inventory.warnings.join("\n");
    expect(warningsText).toMatch(/grounding-mcp: error/);
    expect(warningsText).not.toMatch(/agent-tasks: /);
  });
});

describe("uninstall — hermetic spawn guard, claude-mcp path (task 0d80e969)", () => {
  it("a registered owned MCP server with NO injected mcpExec fails hard instead of silently spawning the real claude CLI", async () => {
    // Chain meta-test (review finding, task 0d80e969): pins the property
    // this task's implementer verified by inspection but never pinned in
    // a test — that uninstall()'s call chain down to `realClaudeMcpExec`
    // has NO swallowing catch anywhere. `removeRegisteredMcpServers`
    // (src/cli/uninstall/index.ts) awaits `removeMcpServer` with no
    // try/catch, and `uninstall()` has no try/catch wrapping either of
    // its two `removeRegisteredMcpServers` call sites (restore-mode,
    // apply-mode). Passing an explicit `homeDir` (as every other test in
    // this file does) satisfies `mcpRegistryAxisAllowed`, so the registry
    // read + remove attempt actually happens.
    //
    // Deliberately does NOT inject `mcpExec`. The registry has one owned,
    // registered name (grounding-mcp), so `removeRegisteredMcpServers`
    // actually attempts a `claude mcp remove` call and falls through to
    // the real `realClaudeMcpExec()`.
    writeRegistry({ mcpServers: { "grounding-mcp": { command: "node", args: ["server.js"] } } });
    await expect(
      uninstall({
        homeDir,
        settingsPath,
        apply: true,
        // Deliberately NOT injecting mcpExec.
      }),
    ).rejects.toThrow(HermeticSpawnViolationError);
  });
});

describe("uninstall — MCP registry axis seatbelt (task d6086441 review finding)", () => {
  // Every test here intentionally omits the `homeDir` OPTION to exercise
  // `mcpRegistryAxisAllowed`'s "no explicit override" branch. Since the
  // real (unmocked) fallback would otherwise resolve toward the
  // developer's actual home directory, `homedirOverride.value` (module
  // top) is set to stay inside `tmp` — this does NOT affect the guard
  // itself, which keys off `opts.homeDir` being undefined, not the
  // resolved path.
  afterEach(() => {
    homedirOverride.value = undefined;
  });

  it("blocks the axis entirely (no read, no remove) without --home, mcpExec, or the env flag", async () => {
    homedirOverride.value = tmp;
    const stateDir = path.join(tmp, ".harness-state");
    fs.mkdirSync(stateDir, { recursive: true });
    const isolatedSettingsPath = path.join(tmp, "isolated-settings.json");
    // Populate what the (mocked) real registry path resolves to, so a
    // guard regression would have an owned+registered name to actually
    // find and remove — proving the block, not just an empty-by-accident
    // result.
    writeRegistry({ mcpServers: { "grounding-mcp": { command: "g" } } });

    const saved = process.env.HARNESS_ALLOW_REAL_GENERATED_DIR;
    delete process.env.HARNESS_ALLOW_REAL_GENERATED_DIR;
    try {
      const r = await uninstall({ stateDir, settingsPath: isolatedSettingsPath, apply: true });
      if (r.mode !== "apply") throw new Error("expected apply");
      expect(r.inventory.mcpRegistryServers).toEqual([]);
      expect(r.mcpRegistryRemovals).toEqual([]);
      expect(r.inventory.warnings.join("\n")).toMatch(
        /skipped the claude CLI user-scope MCP registry check/,
      );
    } finally {
      if (saved === undefined) delete process.env.HARNESS_ALLOW_REAL_GENERATED_DIR;
      else process.env.HARNESS_ALLOW_REAL_GENERATED_DIR = saved;
    }
  });

  it("unlocks the axis via HARNESS_ALLOW_REAL_GENERATED_DIR=1 even without --home (dry-run stays hermetic)", async () => {
    homedirOverride.value = tmp;
    const stateDir = path.join(tmp, ".harness-state");
    fs.mkdirSync(stateDir, { recursive: true });
    const isolatedSettingsPath = path.join(tmp, "isolated-settings.json");
    writeRegistry({
      mcpServers: {
        "grounding-mcp": { command: "g" },
        "foreign-mcp": { command: "f" },
      },
    });

    const saved = process.env.HARNESS_ALLOW_REAL_GENERATED_DIR;
    process.env.HARNESS_ALLOW_REAL_GENERATED_DIR = "1";
    try {
      // Dry-run (no --apply): remove is never attempted regardless of the
      // guard — execThrowsIfCalled proves it — only the read-only listing
      // is under test here.
      const r = await uninstall({
        stateDir,
        settingsPath: isolatedSettingsPath,
        mcpExec: execThrowsIfCalled(),
      });
      if (r.mode !== "list") throw new Error("expected list");
      expect(r.inventory.mcpRegistryServers).toEqual(["grounding-mcp"]);
      expect(r.inventory.warnings.join("\n")).not.toMatch(
        /skipped the claude CLI user-scope MCP registry check/,
      );
    } finally {
      if (saved === undefined) delete process.env.HARNESS_ALLOW_REAL_GENERATED_DIR;
      else process.env.HARNESS_ALLOW_REAL_GENERATED_DIR = saved;
    }
  });

  it("unlocks the axis via an explicit --home override, independent of the env flag", async () => {
    const stateDir = path.join(tmp, ".harness-state");
    fs.mkdirSync(stateDir, { recursive: true });
    writeRegistry({ mcpServers: { "grounding-mcp": { command: "g" } } });

    const saved = process.env.HARNESS_ALLOW_REAL_GENERATED_DIR;
    delete process.env.HARNESS_ALLOW_REAL_GENERATED_DIR;
    try {
      const r = await uninstall({
        homeDir,
        stateDir,
        settingsPath,
        mcpExec: execThrowsIfCalled(),
      });
      if (r.mode !== "list") throw new Error("expected list");
      expect(r.inventory.mcpRegistryServers).toEqual(["grounding-mcp"]);
    } finally {
      if (saved === undefined) delete process.env.HARNESS_ALLOW_REAL_GENERATED_DIR;
      else process.env.HARNESS_ALLOW_REAL_GENERATED_DIR = saved;
    }
  });
});

describe("uninstall — MCP-remove configDir alignment (batch19/T-005-R2, review round 2, Fix 3 — task fb3e4dce)", () => {
  // Before this fix, `removeRegisteredMcpServers` (src/cli/uninstall/
  // index.ts) never threaded `configDir` at all — a REAL `claude mcp
  // remove` spawned there under a non-default `--home` mutated the
  // OS-default `~/.claude.json` instead of `inventory.mcpRegistryPath`
  // (the file the read-only listing pass actually found the server in),
  // the init/uninstall asymmetry Fix 2 closed only on the `init` side.
  afterEach(() => {
    homedirOverride.value = undefined;
  });

  it("threads configDir === dirname(mcpRegistryPath) to `claude mcp remove` under an explicit --home override", async () => {
    writeRegistry({ mcpServers: { "grounding-mcp": { command: "node", args: ["server.js"] } } });
    const seen: Array<{ args: string[]; configDir?: string }> = [];
    const exec: ClaudeMcpExec = async (args, _timeoutMs, configDir) => {
      seen.push({ args, configDir });
      return { code: 0, stdout: "", stderr: "", enoent: false, timedOut: false };
    };
    const r = await uninstall({ homeDir, settingsPath, apply: true, mcpExec: exec });
    if (r.mode !== "apply") throw new Error("expected apply");
    expect(r.inventory.mcpRegistryPath).toBe(registryPath);
    expect(seen).toEqual([
      {
        args: ["mcp", "remove", "--scope", "user", "grounding-mcp"],
        configDir: path.dirname(registryPath),
      },
    ]);
  });

  it("does NOT override configDir on the pure default resolution (no --home) — same corrected semantics as ensureMcpServers' Fix 2", async () => {
    // `homedirOverride.value = tmp` redirects `os.homedir()` (used by
    // BOTH `resolveHomeDir` in uninstall's own code AND
    // `resolveMcpConfigDirOverride`'s internal default computation) into
    // this test's own tmp dir, so `opts.homeDir` stays genuinely
    // undefined (the real "no --home" shape) without ever touching the
    // developer's actual home directory — same technique the "MCP
    // registry axis seatbelt" tests above use.
    homedirOverride.value = tmp;
    const stateDir = path.join(tmp, ".harness-state");
    fs.mkdirSync(stateDir, { recursive: true });
    const isolatedSettingsPath = path.join(tmp, "isolated-settings.json");
    writeRegistry({ mcpServers: { "grounding-mcp": { command: "g" } } });
    const seen: Array<{ configDir?: string }> = [];
    const exec: ClaudeMcpExec = async (_args, _timeoutMs, configDir) => {
      seen.push({ configDir });
      return { code: 0, stdout: "", stderr: "", enoent: false, timedOut: false };
    };
    const r = await uninstall({
      stateDir,
      settingsPath: isolatedSettingsPath,
      apply: true,
      mcpExec: exec, // unlocks mcpRegistryAxisAllowed WITHOUT an explicit homeDir
    });
    if (r.mode !== "apply") throw new Error("expected apply");
    expect(seen).toEqual([{ configDir: undefined }]);
  });
});

// ---------------------------------------------------------------------
// A present harness.yaml is copied to harness.yaml.bak.uninstall.<TS> beside
// it as the FIRST write of --apply / --restore-from, so a hand-written
// manifest is never destroyed without a copy.
// ---------------------------------------------------------------------

const NOW = new Date("2026-05-16T10:00:00Z");
const STAMP = NOW.toISOString().replace(/:/g, "-");

function listHome(): string[] {
  return fs.readdirSync(homeDir).sort();
}

/** The `harness.yaml.bak.uninstall.<STAMP>` copy path for a given manifest. */
function copyPathFor(manifest: string): string {
  return `${manifest}${BACKUP_INFIX}${STAMP}`;
}

describe("uninstall — copies a present harness.yaml before the first write", () => {
  it("--apply copies the manifest byte-identical at mode 0600, same stamp as the settings backup, then removes the original", async () => {
    const manifest = path.join(homeDir, "harness.yaml");
    // Trailing invalid UTF-8 bytes: a copy that reads or writes through a
    // utf8 string would turn 0xff 0xfe into U+FFFD, so byte identity only
    // holds if the copy is read and written as raw bytes.
    const body = Buffer.concat([
      Buffer.from("version: 1\nenv: SECRET_VALUE\n"),
      Buffer.from([0xff, 0xfe]),
    ]);
    fs.writeFileSync(manifest, body);
    fs.chmodSync(manifest, 0o644);
    writeSettings({
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "harness policy intercept" }] }] },
    });

    const r = await uninstall({ homeDir, settingsPath, apply: true, now: NOW, mcpExec: execThrowsIfCalled() });
    if (r.mode !== "apply") throw new Error("expected apply");

    const copy = copyPathFor(manifest);
    expect(r.manifestBackupPath).toBe(copy);
    expect(fs.readFileSync(copy).equals(body)).toBe(true);
    expect(fs.statSync(copy).mode & 0o777, copy).toBe(0o600);
    // Same stamp as the settings backup.
    expect(r.backupPath).toBe(`${settingsPath}${BACKUP_INFIX}${STAMP}`);
    // The original is what --apply removes; the copy survives.
    expect(r.removedFiles).toContain(manifest);
    expect(fs.existsSync(manifest)).toBe(false);
    expect(fs.existsSync(copy)).toBe(true);
  });

  it("--restore-from copies the manifest byte-identical at mode 0600 before restoring", async () => {
    const manifest = path.join(homeDir, "harness.yaml");
    const body = "version: 1\nenv: SECRET_VALUE\n";
    fs.writeFileSync(manifest, body);
    fs.chmodSync(manifest, 0o644);
    const backupSource = path.join(homeDir, "settings.json.pre-harness-2026-05-11");
    fs.writeFileSync(backupSource, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
    writeSettings({
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "harness policy intercept" }] }] },
    });

    const r = await uninstall({ homeDir, settingsPath, restoreFrom: backupSource, now: NOW, mcpExec: execThrowsIfCalled() });
    if (r.mode !== "restore") throw new Error("expected restore");

    const copy = copyPathFor(manifest);
    expect(r.manifestBackupPath).toBe(copy);
    expect(fs.readFileSync(copy, "utf8")).toBe(body);
    expect(fs.statSync(copy).mode & 0o777, copy).toBe(0o600);
    expect(fs.existsSync(manifest)).toBe(false);
  });

  it("--apply copies a symlinked manifest beside the link (mode 0600) with the target's bytes, leaves the target alone, and still removes the manifest-declared MCP server", async () => {
    // The manifest is a symlink into a directory outside the state root. The
    // copy is read THROUGH the link (its current bytes are what --apply
    // destroys) but sits beside the link, mirroring the apply target backup;
    // --apply unlinks the link, never the target, and the manifest-declared
    // MCP name (read through the link) is still torn down from settings.
    const target = path.join(tmp, "elsewhere", "real-manifest.yaml");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const body = "tools:\n  mcp:\n    - name: custom-linked-mcp\n      command: x\n";
    fs.writeFileSync(target, body);
    fs.chmodSync(target, 0o644);
    const manifest = path.join(homeDir, "harness.yaml");
    fs.symlinkSync(target, manifest);
    writeSettings({
      mcpServers: { "custom-linked-mcp": { command: "x" }, foreign: { command: "f" } },
    });

    const r = await uninstall({ homeDir, settingsPath, apply: true, now: NOW, mcpExec: execThrowsIfCalled() });
    if (r.mode !== "apply") throw new Error("expected apply");

    // The copy is beside the LINK, byte-identical to the target's bytes, mode 0600.
    const copy = copyPathFor(manifest);
    expect(r.manifestBackupPath).toBe(copy);
    expect(fs.readFileSync(copy).equals(Buffer.from(body, "utf8"))).toBe(true);
    expect(fs.statSync(copy).mode & 0o777, copy).toBe(0o600);
    // No copy was written beside the target: it mirrors the link, not its referent.
    expect(fs.existsSync(copyPathFor(target))).toBe(false);
    // --apply unlinks the link; the symlink target survives untouched.
    expect(r.removedFiles).toContain(manifest);
    expect(fs.existsSync(manifest)).toBe(false);
    expect(fs.lstatSync(target).isFile()).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe(body);
    // The MCP name known only through the (linked) manifest is still removed.
    expect(readJson(settingsPath)["mcpServers"]).toEqual({ foreign: { command: "f" } });
  });

  it("takes the manifest copy on --apply even when there is no settings.json to rewrite", async () => {
    const manifest = path.join(homeDir, "harness.yaml");
    fs.writeFileSync(manifest, "version: 1\n");
    fs.writeFileSync(path.join(homeDir, "harness.lock"), "{}\n");
    // No settings.json on disk: the copy is the only write before removal.

    const r = await uninstall({ homeDir, settingsPath, apply: true, now: NOW, mcpExec: execThrowsIfCalled() });
    if (r.mode !== "apply") throw new Error("expected apply");

    const copy = copyPathFor(manifest);
    expect(r.backupPath).toBeNull();
    expect(r.snapshotPath).toBeNull();
    expect(r.manifestBackupPath).toBe(copy);
    expect(fs.existsSync(copy)).toBe(true);
    expect(fs.statSync(copy).mode & 0o777).toBe(0o600);
  });

  it.each([
    ["--apply", "apply"],
    ["--restore-from", "restore"],
  ] as const)("with no harness.yaml, %s writes no manifest copy and reports none", async (_label, form) => {
    if (form === "restore") {
      const backupSource = path.join(homeDir, "settings.json.pre-harness-2026-05-11");
      fs.writeFileSync(backupSource, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
      writeSettings({ theme: "dark" });
      const r = await uninstall({ homeDir, settingsPath, restoreFrom: backupSource, now: NOW, mcpExec: execThrowsIfCalled() });
      if (r.mode !== "restore") throw new Error("expected restore");
      expect(r.manifestBackupPath).toBeNull();
    } else {
      const r = await uninstall({ homeDir, settingsPath, apply: true, now: NOW, mcpExec: execThrowsIfCalled() });
      if (r.mode !== "apply") throw new Error("expected apply");
      expect(r.manifestBackupPath).toBeNull();
    }
    // No copy was written: nothing under homeDir carries the manifest-copy name.
    expect(listHome().some((n) => n.startsWith(`harness.yaml${BACKUP_INFIX}`))).toBe(false);
  });

  it("a later --apply leaves the copy an earlier --apply took (uninstall never prunes the copies)", async () => {
    const manifest = path.join(homeDir, "harness.yaml");
    fs.writeFileSync(manifest, "first\n");
    const r1 = await uninstall({ homeDir, settingsPath, apply: true, now: new Date("2026-05-16T10:00:00Z"), mcpExec: execThrowsIfCalled() });
    if (r1.mode !== "apply") throw new Error("expected apply");
    const copy1 = copyPathFor(manifest);
    expect(fs.existsSync(copy1)).toBe(true);

    // A re-created manifest, a second uninstall a minute later.
    fs.writeFileSync(manifest, "second\n");
    const r2 = await uninstall({ homeDir, settingsPath, apply: true, now: new Date("2026-05-16T10:01:00Z"), mcpExec: execThrowsIfCalled() });
    if (r2.mode !== "apply") throw new Error("expected apply");

    // The first copy is left alone (not overwritten, not pruned), and both
    // are byte-identical to the manifest each uninstall saw.
    expect(fs.readFileSync(copy1, "utf8")).toBe("first\n");
    expect(fs.existsSync(copy1)).toBe(true);
    const copy2 = `${manifest}${BACKUP_INFIX}2026-05-16T10-01-00.000Z`;
    expect(r2.manifestBackupPath).toBe(copy2);
    expect(fs.readFileSync(copy2, "utf8")).toBe("second\n");
  });
});

// The copy runs before any settings rewrite: when it cannot be written the
// command aborts with its other errors' exit code and touches nothing.
describe("uninstall — a manifest copy that cannot be written aborts before any write", () => {
  it.each([
    ["--apply, a directory already at the copy name", "apply", "dir"],
    ["--apply, a regular file already at the copy name (never overwritten)", "apply", "file"],
    ["--restore-from, a directory already at the copy name", "restore", "dir"],
  ] as const)("aborts %s with settings.json and the manifest intact", async (_label, form, plant) => {
    const manifest = path.join(homeDir, "harness.yaml");
    fs.writeFileSync(manifest, "hand-written\n");
    const before = writeSettingsAndSnapshot();
    const backupSource = seedRestoreSource();

    const copy = copyPathFor(manifest);
    if (plant === "dir") fs.mkdirSync(copy);
    else fs.writeFileSync(copy, "PRE-EXISTING, MUST SURVIVE");

    const opts = form === "restore"
      ? { homeDir, settingsPath, restoreFrom: backupSource, now: NOW, mcpExec: execThrowsIfCalled() }
      : { homeDir, settingsPath, apply: true, now: NOW, mcpExec: execThrowsIfCalled() };
    await expect(uninstall(opts)).rejects.toThrow(UninstallError);
    await expect(uninstall(opts)).rejects.toThrow(/cannot write the manifest copy/);

    // Nothing was torn down: the manifest is intact, settings.json unchanged,
    // and no settings backup or snapshot was written (so the copy really ran
    // before the first write of the form).
    expect(fs.readFileSync(manifest, "utf8")).toBe("hand-written\n");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(before);
    expect(fs.existsSync(`${settingsPath}${BACKUP_INFIX}${STAMP}`)).toBe(false);
    expect(fs.existsSync(path.join(homeDir, `harness.uninstall.${STAMP}.json`))).toBe(false);
    if (plant === "file") expect(fs.readFileSync(copy, "utf8")).toBe("PRE-EXISTING, MUST SURVIVE");
  });

  // A regular-file manifest that cannot be read aborts in the copy step (it is
  // refused there, wrapped in this verb's error type), before any write.
  it.skipIf(process.getuid?.() === 0)("aborts when the manifest cannot be read, with settings.json and the manifest intact", async () => {
    const manifest = path.join(homeDir, "harness.yaml");
    fs.writeFileSync(manifest, "hand-written\n");
    const before = writeSettingsAndSnapshot();
    fs.chmodSync(manifest, 0o000);
    try {
      await expect(
        uninstall({ homeDir, settingsPath, apply: true, now: NOW, mcpExec: execThrowsIfCalled() }),
      ).rejects.toThrow(UninstallError);
      await expect(
        uninstall({ homeDir, settingsPath, apply: true, now: NOW, mcpExec: execThrowsIfCalled() }),
      ).rejects.toThrow(/cannot read .*harness\.yaml/);
    } finally {
      fs.chmodSync(manifest, 0o600);
    }

    // Nothing was torn down: the manifest survives, settings.json unchanged,
    // no settings backup/snapshot and no manifest copy written.
    expect(fs.readFileSync(manifest, "utf8")).toBe("hand-written\n");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(before);
    expect(fs.existsSync(`${settingsPath}${BACKUP_INFIX}${STAMP}`)).toBe(false);
    expect(listHome().some((n) => n.startsWith(`harness.yaml${BACKUP_INFIX}`))).toBe(false);
  });

  function writeSettingsAndSnapshot(): string {
    const body = `${JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "harness policy intercept" }] }] } }, null, 2)}\n`;
    fs.writeFileSync(settingsPath, body);
    return body;
  }

  function seedRestoreSource(): string {
    const src = path.join(homeDir, "settings.json.pre-harness-2026-05-11");
    fs.writeFileSync(src, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
    return src;
  }
});

// A manifest that is not a regular file is refused before it is read (a FIFO
// would block), and nothing is torn down. Needs mkfifo, so skipped on win32.
describe.skipIf(process.platform === "win32")("uninstall — refuses a manifest that is not a regular file", () => {
  const settingsBody = `${JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "harness policy intercept" }] }] } }, null, 2)}\n`;
  function expectNothingTornDown(): void {
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(settingsBody);
    expect(fs.existsSync(`${settingsPath}${BACKUP_INFIX}${STAMP}`)).toBe(false);
    expect(listHome().some((n) => n.startsWith(`harness.yaml${BACKUP_INFIX}`))).toBe(false);
  }

  it("refuses a directory without reading it, and changes nothing", async () => {
    const manifest = path.join(homeDir, "harness.yaml");
    fs.mkdirSync(manifest);
    fs.writeFileSync(settingsPath, settingsBody);

    await expect(
      uninstall({ homeDir, settingsPath, apply: true, now: NOW, mcpExec: execThrowsIfCalled() }),
    ).rejects.toThrow(/is not a regular file/);

    expectNothingTornDown();
  });

  // A FIFO read would block the test worker when the guard is missing, so this
  // runs in a child under a kill timeout (needs `npm run build`, like the
  // other FIFO tests).
  it("refuses a FIFO without reading it and without hanging, and changes nothing", () => {
    const manifest = path.join(homeDir, "harness.yaml");
    mkfifo(manifest);
    fs.writeFileSync(settingsPath, settingsBody);

    const run = runChild(
      `import(${JSON.stringify(distUrl("cli/uninstall/index.js"))}).then((m) =>` +
        `m.uninstall({ homeDir: process.argv[1], settingsPath: process.argv[2], apply: true,` +
        ` now: new Date(${NOW.getTime()}) })).then(` +
        `() => console.log(JSON.stringify("wrote")),` +
        ` (e) => console.log(JSON.stringify({ name: e.name, message: e.message })));`,
      [homeDir, settingsPath],
    );
    expectBounded(run);
    expect((run.value as { name?: string }).name).toBe("UninstallError");
    expect(String((run.value as { message?: string }).message)).toMatch(/is not a regular file/);
    expect(fs.lstatSync(manifest).isFIFO()).toBe(true);

    expectNothingTornDown();
  });
});

// The command names the copy: apply and restore print its path, the dry run
// says it will be taken, and a run with no manifest stays silent about one.
describe("uninstall — the copy is named in the output", () => {
  async function runCli(args: string[]): Promise<string> {
    let out = "";
    const program = buildProgram({
      stdout: (s: string) => {
        out += s;
      },
      stderr: () => {},
    });
    await program.parseAsync(args, { from: "user" });
    return out;
  }

  function findCopy(): string | undefined {
    return listHome().find((n) => n.startsWith(`harness.yaml${BACKUP_INFIX}`));
  }

  it("the dry run says the copy will be taken, without taking it", async () => {
    const manifest = path.join(homeDir, "harness.yaml");
    fs.writeFileSync(manifest, "version: 1\n");
    const out = await runCli(["uninstall", "--home", homeDir, "--settings", settingsPath]);
    expect(out).toMatch(/--apply first copies it to harness\.yaml\.bak\.uninstall\.\<TS\>/);
    // The dry run takes no copy.
    expect(findCopy()).toBeUndefined();
  });

  it("the dry run promises no copy of a manifest that is not a regular file", async () => {
    fs.mkdirSync(path.join(homeDir, "harness.yaml"));
    const out = await runCli(["uninstall", "--home", homeDir, "--settings", settingsPath]);
    expect(out).toContain("(not a regular file: --apply refuses to copy or remove it)");
    expect(out).not.toContain("--apply first copies it");
  });

  it("--apply names the copy path and leaves it on disk", async () => {
    const manifest = path.join(homeDir, "harness.yaml");
    fs.writeFileSync(manifest, "version: 1\n");
    fs.writeFileSync(path.join(homeDir, "harness.lock"), "{}\n");
    const out = await runCli(["uninstall", "--apply", "--home", homeDir, "--settings", settingsPath]);
    expect(out).toMatch(/manifest copy: .+harness\.yaml\.bak\.uninstall\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z/);
    const copy = findCopy();
    expect(copy).toBeDefined();
    expect(fs.readFileSync(path.join(homeDir, copy!), "utf8")).toBe("version: 1\n");
    expect(fs.existsSync(manifest)).toBe(false);
  });

  it("--restore-from names the copy path", async () => {
    const manifest = path.join(homeDir, "harness.yaml");
    fs.writeFileSync(manifest, "version: 1\n");
    const backupSource = path.join(homeDir, "settings.json.pre-harness-2026-05-11");
    fs.writeFileSync(backupSource, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
    writeSettings({ theme: "dark" });
    const out = await runCli(["uninstall", "--restore-from", backupSource, "--home", homeDir, "--settings", settingsPath]);
    expect(out).toMatch(/manifest copy: .+harness\.yaml\.bak\.uninstall\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z/);
    expect(findCopy()).toBeDefined();
  });

  it.each([
    ["dry run", "list"],
    ["--apply", "apply"],
    ["--restore-from", "restore"],
  ] as const)("names no copy with no manifest (%s)", async (_label, form) => {
    let args = ["uninstall", "--home", homeDir, "--settings", settingsPath];
    if (form === "apply") args = ["uninstall", "--apply", "--home", homeDir, "--settings", settingsPath];
    if (form === "restore") {
      const backupSource = path.join(homeDir, "settings.json.pre-harness-2026-05-11");
      fs.writeFileSync(backupSource, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
      writeSettings({ theme: "dark" });
      args = ["uninstall", "--restore-from", backupSource, "--home", homeDir, "--settings", settingsPath];
    }
    const out = await runCli(args);
    expect(out).not.toMatch(/harness\.yaml\.bak\.uninstall/);
    expect(out).not.toMatch(/manifest copy/);
    expect(findCopy()).toBeUndefined();
  });
});
