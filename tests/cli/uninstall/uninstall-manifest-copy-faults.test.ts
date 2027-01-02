// A manifest copy that fails after the destination was opened must not leave a
// partial `harness.yaml.bak.uninstall.<TS>` file behind: like the apply target
// backup (tests/cli/apply/apply-target-backup-faults.test.ts), the copy removes
// the file its own exclusive create made, then the uninstall aborts with the
// manifest and settings.json untouched. `vi.spyOn` cannot redefine the Node
// builtin `node:fs` namespace, so the established call-through `vi.mock`
// wrapper is used; it lives in its own file so the numeric-fd write/fsync
// injection cannot disturb the other uninstall tests.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKUP_INFIX } from "../../../src/cli/uninstall/snapshot.js";
import { uninstall, UninstallError } from "../../../src/cli/uninstall/index.js";
import type { ClaudeMcpExec } from "../../../src/io/claude-mcp.js";

const fault = vi.hoisted(() => ({ failWrite: false, failFsync: false }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeSync: ((...args: Parameters<typeof actual.writeSync>) => {
      if (fault.failWrite && typeof args[0] === "number") {
        throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
      }
      return actual.writeSync(...args);
    }) as typeof actual.writeSync,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      if (fault.failWrite && typeof args[0] === "number") {
        throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
      }
      return actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
    fsyncSync: ((...args: Parameters<typeof actual.fsyncSync>) => {
      if (fault.failFsync && typeof args[0] === "number") {
        throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
      }
      return actual.fsyncSync(...args);
    }) as typeof actual.fsyncSync,
  };
});

function execThrowsIfCalled(): ClaudeMcpExec {
  return async () => {
    throw new Error("claude mcp remove must not be spawned in this test");
  };
}

let tmp: string;
let homeDir: string;
let settingsPath: string;

beforeEach(() => {
  fault.failWrite = false;
  fault.failFsync = false;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-uninstall-copy-faults-"));
  homeDir = path.join(tmp, ".claude");
  fs.mkdirSync(homeDir, { recursive: true });
  settingsPath = path.join(homeDir, "settings.json");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const NOW = new Date("2026-05-16T10:00:00Z");
const STAMP = NOW.toISOString().replace(/:/g, "-");

function copyPathFor(manifest: string): string {
  return `${manifest}${BACKUP_INFIX}${STAMP}`;
}

function seedManifestAndSettings(): { manifest: string; settingsBefore: string } {
  const manifest = path.join(homeDir, "harness.yaml");
  fs.writeFileSync(manifest, "hand-written\n");
  const settingsBefore = `${JSON.stringify(
    { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "harness policy intercept" }] }] } },
    null,
    2,
  )}\n`;
  fs.writeFileSync(settingsPath, settingsBefore);
  return { manifest, settingsBefore };
}

function seedRestoreSource(): string {
  const src = path.join(homeDir, "settings.json.pre-harness-2026-05-11");
  fs.writeFileSync(src, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
  return src;
}

describe("uninstall — a partly written manifest copy is removed when the copy fails", () => {
  it.each([
    ["--apply", "the write fails", "apply", "failWrite"],
    ["--apply", "the fsync fails after the write lands", "apply", "failFsync"],
    ["--restore-from", "the write fails", "restore", "failWrite"],
  ] as const)("%s: %s removes the partial copy and aborts with nothing torn down", async (label, _desc, form, which) => {
    void label;
    const { manifest, settingsBefore } = seedManifestAndSettings();
    const backupSource = seedRestoreSource();
    (fault as Record<string, boolean>)[which] = true;

    const opts =
      form === "restore"
        ? { homeDir, settingsPath, restoreFrom: backupSource, now: NOW, mcpExec: execThrowsIfCalled() }
        : { homeDir, settingsPath, apply: true, now: NOW, mcpExec: execThrowsIfCalled() };

    let err: unknown;
    try {
      await uninstall(opts);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(UninstallError);
    expect((err as Error).message).toContain(copyPathFor(manifest));

    // The open created the file and the copy then failed: the partial file is
    // gone, not a truncated backup left to restore from, and nothing else ran.
    expect(fs.existsSync(copyPathFor(manifest))).toBe(false);
    expect(fs.readdirSync(homeDir).filter((n) => n.startsWith("harness.yaml"))).toEqual(["harness.yaml"]);
    expect(fs.readFileSync(manifest, "utf8")).toBe("hand-written\n");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(settingsBefore);
    expect(fs.existsSync(`${settingsPath}${BACKUP_INFIX}${STAMP}`)).toBe(false);
    expect(fs.existsSync(path.join(homeDir, `harness.uninstall.${STAMP}.json`))).toBe(false);
  });

  it("after the injected failure is lifted, the next --apply takes the copy normally", async () => {
    const { manifest } = seedManifestAndSettings();
    fault.failWrite = true;
    await expect(
      uninstall({ homeDir, settingsPath, apply: true, now: NOW, mcpExec: execThrowsIfCalled() }),
    ).rejects.toThrow(UninstallError);
    expect(fs.existsSync(copyPathFor(manifest))).toBe(false);

    fault.failWrite = false;
    const r = await uninstall({ homeDir, settingsPath, apply: true, now: NOW, mcpExec: execThrowsIfCalled() });
    if (r.mode !== "apply") throw new Error("expected apply");
    expect(r.manifestBackupPath).toBe(copyPathFor(manifest));
    expect(fs.readFileSync(copyPathFor(manifest), "utf8")).toBe("hand-written\n");
  });
});
