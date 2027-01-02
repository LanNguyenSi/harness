// A backup copy that fails after the destination was opened must not
// leave a partial `<target>.bak.<timestamp>` file behind: like
// `atomicWriteFile`, a failed write removes the file the call created,
// then the apply aborts with the target untouched. `vi.spyOn` cannot
// target Node builtin namespaces ("Cannot redefine property"), so the
// established call-through `vi.mock` wrapper is used (same workaround as
// `tests/io/read-regular-file.test.ts`): with the matching flag set, a
// `writeSync`/`writeFileSync` (or `fsyncSync`) call on a numeric fd (the
// only such writers in src are in the backup copy in `target-backup.ts`)
// throws EIO. The same wrapper also fails `chmodSync` (EPERM) for the
// apply that changes nothing: there is no unprivileged, portable way to make
// a chmod of one's own file fail.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify as yamlStringify } from "yaml";

const fault = vi.hoisted(() => ({ failWrite: false, failFsync: false, failChmod: false, unlinkName: null as string | null }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    unlinkSync: ((...args: Parameters<typeof actual.unlinkSync>) => {
      if (fault.unlinkName !== null && String(args[0]).endsWith(fault.unlinkName)) {
        throw Object.assign(new Error("EACCES: permission denied, unlink"), { code: "EACCES" });
      }
      return actual.unlinkSync(...args);
    }) as typeof actual.unlinkSync,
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
    chmodSync: ((...args: Parameters<typeof actual.chmodSync>) => {
      if (fault.failChmod) {
        throw Object.assign(new Error("EPERM: operation not permitted, chmod"), { code: "EPERM" });
      }
      return actual.chmodSync(...args);
    }) as typeof actual.chmodSync,
    fsyncSync: ((...args: Parameters<typeof actual.fsyncSync>) => {
      if (fault.failFsync && typeof args[0] === "number") {
        throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
      }
      return actual.fsyncSync(...args);
    }) as typeof actual.fsyncSync,
  };
});

import { apply } from "../../../src/cli/apply/index.js";
import { HarnessExitError } from "../../../src/cli/exit-codes.js";
import { plantStaleTempFile } from "../../_helpers/killed-write-temp.js";

let tmpHome: string;

beforeEach(() => {
  fault.failWrite = false;
  fault.failFsync = false;
  fault.failChmod = false;
  fault.unlinkName = null;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-target-backup-faults-"));
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function writeManifest(hookCommand = "/h.sh"): void {
  const manifest: Record<string, unknown> = {
    version: 1,
    tools: { mcp: [], cli: [], skills: { enabled: [], source_dirs: [] }, builtin: { known: [] } },
    memory: { directories: [] },
    hooks: [
      { name: "h", event: "SessionStart", command: hookCommand, blocking: false, budget_ms: 30000 },
    ],
    policies: [],
  };
  fs.writeFileSync(path.join(tmpHome, "harness.yaml"), yamlStringify(manifest));
}

const NOW = new Date("2026-11-13T08:00:00.000Z");
const STAMP = "2026-11-13T08-00-00.000Z";

function backupName(target: string): string {
  return `${target}.bak.${STAMP}`;
}

const HAND_EDITED = `${JSON.stringify(
  { hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] }, env: { KEEP: "1" } },
  null,
  2,
)}\n`;

describe("apply without changes: tightening that fails", () => {
  it.skipIf(process.getuid?.() === 0)("only warns about a subdirectory it cannot list", async () => {
    writeManifest();
    await apply({ homeDir: tmpHome });
    const closed = path.join(tmpHome, "harness.generated", "closed");
    fs.mkdirSync(closed);
    fs.chmodSync(closed, 0o000);
    try {
      const r = await apply({ homeDir: tmpHome });
      expect(r.outcome).toBe("no-changes");
      expect(r.warnings).toEqual([expect.stringContaining(`cannot restrict ${closed} `)]);
    } finally {
      fs.chmodSync(closed, 0o700);
    }
  });

  it("only warns, once per file, and the apply still succeeds", async () => {
    writeManifest();
    await apply({ homeDir: tmpHome });
    fault.failChmod = true;
    const r = await apply({ homeDir: tmpHome });
    expect(r.outcome).toBe("no-changes");
    for (const name of ["settings.json", ".last-apply"]) {
      const file = path.join(tmpHome, "harness.generated", name);
      expect(r.warnings.filter((w) => w.includes(`cannot restrict ${file} `))).toHaveLength(1);
    }
  });
});

describe("apply --target backup: copy failure after the destination is opened", () => {
  it("the write fails: the partial backup is removed, the apply aborts with the target untouched", async () => {
    writeManifest();
    const target = path.join(tmpHome, "settings.local.json");
    fs.writeFileSync(target, HAND_EDITED);
    fault.failWrite = true;
    let err: unknown;
    try {
      await apply({ homeDir: tmpHome, target, force: true, now: NOW });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HarnessExitError);
    expect((err as Error).message).toContain(backupName(target));
    // The open created the file and the copy then failed: the partial
    // file is gone, not a truncated backup left to restore from.
    expect(fs.existsSync(backupName(target))).toBe(false);
    expect(fs.readdirSync(tmpHome).filter((n) => n.includes(".bak."))).toEqual([]);
    expect(fs.readFileSync(target, "utf8")).toBe(HAND_EDITED);
  });

  it("the write lands but fsync fails: the backup file is still removed, the apply aborts", async () => {
    writeManifest();
    const target = path.join(tmpHome, "settings.local.json");
    fs.writeFileSync(target, HAND_EDITED);
    fault.failFsync = true;
    let err: unknown;
    try {
      await apply({ homeDir: tmpHome, target, force: true, now: NOW });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HarnessExitError);
    expect((err as Error).message).toContain(backupName(target));
    expect(fs.existsSync(backupName(target))).toBe(false);
    expect(fs.readFileSync(target, "utf8")).toBe(HAND_EDITED);
  });

  it("after the injected failure is lifted, the next apply takes the backup and writes normally", async () => {
    writeManifest();
    const target = path.join(tmpHome, "settings.local.json");
    fs.writeFileSync(target, HAND_EDITED);
    fault.failWrite = true;
    await expect(apply({ homeDir: tmpHome, target, force: true, now: NOW })).rejects.toBeInstanceOf(
      HarnessExitError,
    );
    fault.failWrite = false;
    const r = await apply({ homeDir: tmpHome, target, force: true, now: NOW });
    expect(r.targetBackupPath).toBe(backupName(target));
    expect(fs.readFileSync(backupName(target), "utf8")).toBe(HAND_EDITED);
  });
});

// A stale temp file the sweep cannot remove is one warning line that joins the
// apply's own `warnings`, and the apply still succeeds: the sweep is best
// effort and its problem is not a write that failed
// (`sweepStaleTempFiles`, `src/cli/retention.ts`).
describe("apply and a stale temp file it cannot remove", () => {
  it("warns, naming the file, and the apply still succeeds", async () => {
    writeManifest();
    await apply({ homeDir: tmpHome });
    const stale = plantStaleTempFile(path.join(tmpHome, "harness.yaml"));
    fault.unlinkName = path.basename(stale);
    const r = await apply({ homeDir: tmpHome });
    expect(r.outcome).toBe("no-changes");
    expect(fs.existsSync(stale)).toBe(true);
    expect(r.warnings.filter((w) => w.includes(path.basename(stale))).length).toBeGreaterThan(0);
  });
});
