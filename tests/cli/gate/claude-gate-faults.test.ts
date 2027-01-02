import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EX_FAIL } from "../../../src/cli/exit-codes.js";
import { gateDisable, GateDisableError } from "../../../src/cli/gate/disable.js";
import { gateEnable, GateEnableError } from "../../../src/cli/gate/enable.js";
import { run } from "../../../src/cli/index.js";
import { liveSnapshotNames, retiredSnapshotNames, supersededSnapshotNames } from "../../_helpers/claude-gate-legacy.js";

// The Claude gate's writes go through atomicWriteFile. Every write is
// reported to `fault.onWrite` before it happens; a hook that throws makes
// that write fail, the way a full disk or a killed process would, and the
// recorded order pins backup -> snapshot -> settings.json. Every retire
// (the rename to *.restored.json) is reported to `fault.onRetire` the same
// way, so a rename refused by the filesystem can be simulated. The other
// hooks mark where another process's steps can land: after a write
// (`onWritten`), after the listing of the live snapshots (`onList`) and
// between an enable's rename and its check (`onRetired`).
const fault = vi.hoisted(() => ({
  onWrite: null as null | ((filePath: string, content: string) => void),
  onWritten: null as null | ((filePath: string) => void),
  onList: null as null | (() => void),
  onRetire: null as null | ((snapPath: string) => void),
  onRetired: null as null | ((snapPath: string, retiredPath: string) => void),
}));

vi.mock("../../../src/cli/gate/snapshot.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/cli/gate/snapshot.js")>();
  return {
    ...actual,
    listLiveSnapshots: (settingsPath: string) => {
      const found = actual.listLiveSnapshots(settingsPath);
      fault.onList?.();
      return found;
    },
    retireSnapshot: (snapPath: string, warn: (message: string) => void, afterRename?: (retired: string) => void) => {
      fault.onRetire?.(snapPath);
      return actual.retireSnapshot(snapPath, warn, afterRename && ((retired) => {
        fault.onRetired?.(snapPath, retired);
        afterRename(retired);
      }));
    },
    supersedeSnapshot: (snapPath: string, warn: (message: string) => void) => {
      fault.onRetire?.(snapPath);
      return actual.supersedeSnapshot(snapPath, warn);
    },
  };
});

/** What a directory the user cannot write to answers to the rename. */
function renameRefused(snapPath: string): never {
  const err = new Error(`EACCES: permission denied, rename '${snapPath}'`) as NodeJS.ErrnoException;
  err.code = "EACCES";
  throw err;
}

vi.mock("../../../src/io/atomic-write.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/io/atomic-write.js")>();
  return {
    ...actual,
    atomicWriteFile: (filePath: string, content: string, ...rest: unknown[]) => {
      fault.onWrite?.(filePath, content);
      const written = (actual.atomicWriteFile as (...a: unknown[]) => unknown)(filePath, content, ...rest);
      fault.onWritten?.(filePath);
      return written;
    },
  };
});

let tmp: string;
let settingsPath: string;

const T1 = new Date("2026-01-01T00:00:01.000Z");
const T2 = new Date("2026-01-01T00:00:02.000Z");
const T3 = new Date("2026-01-01T00:00:03.000Z");

function kindOf(filePath: string): "backup" | "snapshot" | "settings" | "other" {
  const name = path.basename(filePath);
  if (name.includes(".bak.")) return "backup";
  if (name.startsWith("harness.gate-disable.")) return "snapshot";
  if (name === "settings.json") return "settings";
  return "other";
}

function matchers(): string[] {
  const hooks = (JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { hooks?: Record<string, Array<{ matcher: string }>> }).hooks;
  return (hooks?.["PreToolUse"] ?? []).map((g) => g.matcher);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-claude-gate-faults-"));
  settingsPath = path.join(tmp, "settings.json");
  fs.writeFileSync(
    settingsPath,
    `${JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            { matcher: "Write|Edit", hooks: [{ command: "branch-protection" }] },
            { matcher: "Bash", hooks: [{ command: "bash-hook" }] },
            { matcher: "Task", hooks: [{ command: "task-hook" }] },
          ],
        },
      },
      null,
      2,
    )}\n`,
  );
});

afterEach(() => {
  fault.onWrite = null;
  fault.onWritten = null;
  fault.onList = null;
  fault.onRetire = null;
  fault.onRetired = null;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("gateDisable: write order", () => {
  it("writes the backup, then the snapshot, then settings.json on a fresh disable", () => {
    const order: string[] = [];
    fault.onWrite = (p) => order.push(kindOf(p));
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    expect(order).toEqual(["backup", "snapshot", "settings"]);
  });

  it("writes the backup, then the merged snapshot, then settings.json on a merge", () => {
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    const order: string[] = [];
    fault.onWrite = (p) => order.push(kindOf(p));
    const r = gateDisable({ settingsPath, matcher: "Bash", now: T2 });
    expect(r.mode === "remove" && r.merged).toBe(true);
    expect(order).toEqual(["backup", "snapshot", "settings"]);
  });

  it("leaves the file untouched when the snapshot write fails (nothing mutated without its way back)", () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    fault.onWrite = (p) => {
      if (kindOf(p) === "snapshot") throw new Error("disk full");
    };
    expect(() => gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 })).toThrow(/disk full/);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
    expect(liveSnapshotNames(settingsPath)).toEqual([]);
  });

  it("changes neither the file nor the snapshot when the backup write fails on a merge", () => {
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    const file = fs.readFileSync(settingsPath, "utf8");
    const snap = liveSnapshotNames(settingsPath);
    const snapBody = fs.readFileSync(path.join(tmp, snap[0] ?? ""), "utf8");
    fault.onWrite = (p) => {
      if (kindOf(p) === "backup") throw new Error("disk full");
    };
    expect(() => gateDisable({ settingsPath, matcher: "Bash", now: T2 })).toThrow(/disk full/);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(file);
    expect(fs.readFileSync(path.join(tmp, snap[0] ?? ""), "utf8")).toBe(snapBody);
  });
});

describe("gateDisable: the settings.json write fails after the snapshot was written", () => {
  it("merge path: rolls the live snapshot back to its pre-merge body, rethrows, and a retry restores the original", () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    const [name] = liveSnapshotNames(settingsPath);
    const snapFile = path.join(tmp, name ?? "");
    const premerge = fs.readFileSync(snapFile, "utf8");
    const afterFirst = fs.readFileSync(settingsPath, "utf8");

    fault.onWrite = (p) => {
      if (kindOf(p) === "settings") throw new Error("write failed");
    };
    expect(() => gateDisable({ settingsPath, matcher: "Bash", now: T2 })).toThrow(/write failed/);
    fault.onWrite = null;
    expect(fs.readFileSync(snapFile, "utf8")).toBe(premerge);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(afterFirst);

    // Retry: merges once, so one enable brings back each group exactly once.
    const retry = gateDisable({ settingsPath, matcher: "Bash", now: T3 });
    expect(retry.mode === "remove" && retry.merged).toBe(true);
    const on = gateEnable({ settingsPath });
    expect(on.mode).toBe("restored");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
    expect(matchers()).toEqual(["Write|Edit", "Bash", "Task"]);
  });

  it("merge path, rollback fails too: both errors and the way out are reported and enable restores without --force and without duplicates", () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    const [name] = liveSnapshotNames(settingsPath);
    let snapshotWrites = 0;
    fault.onWrite = (p) => {
      if (kindOf(p) === "snapshot") {
        snapshotWrites += 1;
        if (snapshotWrites > 1) throw new Error("rollback failed");
      }
      if (kindOf(p) === "settings") throw new Error("write failed");
    };
    let thrown: unknown;
    try {
      gateDisable({ settingsPath, matcher: "Bash", now: T2 });
    } catch (err) {
      thrown = err;
    }
    fault.onWrite = null;
    expect(thrown).toBeInstanceOf(GateDisableError);
    const message = (thrown as Error).message;
    expect(message).toContain(`cannot write ${settingsPath}: write failed`);
    expect(message).toContain(`the snapshot ${path.join(tmp, name ?? "")}, already merged, could not be put back (rollback failed)`);
    expect(message).toContain(`Run \`harness gate enable --settings ${settingsPath}\``);
    // The merged snapshot stayed, the file is still the first disable's state.
    expect(matchers()).toEqual(["Bash", "Task"]);

    const on = gateEnable({ settingsPath });
    expect(on.mode).toBe("restored");
    if (on.mode !== "restored") return;
    expect(on.restoredCount).toBe(1);
    expect(on.alreadyBack).toEqual(['PreToolUse matcher="Bash"']);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
    expect(matchers()).toEqual(["Write|Edit", "Bash", "Task"]);
    expect(liveSnapshotNames(settingsPath)).toEqual([]);
  });

  it("fresh path: the snapshot stays, enable only retires it, and a retried disable starts a new one", () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    fault.onWrite = (p) => {
      if (kindOf(p) === "settings") throw new Error("write failed");
    };
    expect(() => gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 })).toThrow(/write failed/);
    fault.onWrite = null;
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
    expect(liveSnapshotNames(settingsPath)).toHaveLength(1);

    // A retried disable finds the live snapshot spent (file at its pre-disable state) and retires it.
    const retry = gateDisable({ settingsPath, matcher: "Write|Edit", now: T2 });
    if (retry.mode !== "remove") throw new Error("expected remove");
    expect(retry.merged).toBe(false);
    expect(retry.retired).toHaveLength(1);
    expect(liveSnapshotNames(settingsPath)).toHaveLength(1);
    expect(retiredSnapshotNames(settingsPath)).toHaveLength(1);
    gateEnable({ settingsPath });
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
  });
});

describe("a retire the filesystem refuses", () => {
  async function cli(...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = "";
    let stderr = "";
    const code = await run({
      argv: ["gate", ...argv, "--settings", settingsPath],
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
    });
    return { code, stdout, stderr };
  }

  it("disable: a spent snapshot that cannot be retired stops the disable before it writes, naming the snapshot and the way out", async () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    const [name] = liveSnapshotNames(settingsPath);
    // Restored by hand from the backup: the snapshot is spent.
    fs.writeFileSync(settingsPath, original);
    const files = fs.readdirSync(tmp).sort();
    fault.onRetire = renameRefused;
    const r = await cli("disable", "--matcher", "Bash");
    expect(r.code).toBe(EX_FAIL);
    expect(r.stderr).toContain(`the live gate snapshot ${path.join(tmp, name ?? "")} is spent`);
    expect(r.stderr).toContain("EACCES");
    expect(r.stderr).toContain("Move it out of the directory by hand");
    expect(r.stderr).toContain(`${settingsPath} was not changed`);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
    expect(fs.readdirSync(tmp).sort()).toEqual(files);
  });

  it("disable: a refusal whose walked-past spent snapshot cannot be retired names that snapshot", () => {
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    const [name] = liveSnapshotNames(settingsPath);
    fs.writeFileSync(settingsPath, `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Write|Edit", hooks: [{ command: "branch-protection" }] }, { matcher: "Bash", hooks: [{ command: "bash-hook" }] }, { matcher: "Task", hooks: [{ command: "task-hook" }] }] }, model: "x" }, null, 2)}\n`);
    // An older live snapshot (an earlier release's) still names a missing group.
    const older = path.join(tmp, "harness.gate-disable.2025-12-31T00-00-00.000Z.json");
    const body = JSON.parse(fs.readFileSync(path.join(tmp, name ?? ""), "utf8")) as Record<string, unknown>;
    fs.writeFileSync(older, JSON.stringify({ ...body, createdAt: "2025-12-31T00:00:00.000Z", removed: [{ event: "PreToolUse", index: 0, group: { matcher: "Stop", hooks: [] } }] }));
    fault.onRetire = renameRefused;
    expect(() => gateDisable({ settingsPath, matcher: "Task", now: T2 })).toThrow(GateDisableError);
    expect(() => gateDisable({ settingsPath, matcher: "Task", now: T2 })).toThrow(`the live gate snapshot ${path.join(tmp, name ?? "")} is spent`);
  });

  it("enable: a retire that fails after the write says the groups were restored and names the snapshot to move aside", async () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    const [name] = liveSnapshotNames(settingsPath);
    fault.onRetire = renameRefused;
    const r = await cli("enable");
    expect(r.code).toBe(EX_FAIL);
    expect(r.stderr).toContain(`restored 1 hook group(s) into ${settingsPath}, but cannot retire the snapshot ${path.join(tmp, name ?? "")}`);
    expect(r.stderr).toContain("Move it out of the directory by hand");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);

    // Left live, it is harmless: the next enable finds the file at its pre-disable state and only retires it.
    fault.onRetire = null;
    const again = await cli("enable");
    expect(again.code).toBe(0);
    expect(liveSnapshotNames(settingsPath)).toEqual([]);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
  });

  it("enable: a retire that fails with the file at its pre-disable state names the snapshot", () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    fs.writeFileSync(settingsPath, original);
    fault.onRetire = renameRefused;
    expect(() => gateEnable({ settingsPath })).toThrow(GateEnableError);
    expect(() => gateEnable({ settingsPath })).toThrow(`${settingsPath} needed no write, but cannot retire the snapshot`);
  });

  it("enable: a retire that fails with every group back names the snapshot", () => {
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    const edited = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { hooks: { PreToolUse: unknown[] }; model?: string };
    edited.hooks.PreToolUse.push({ matcher: "Write|Edit", hooks: [{ command: "branch-protection" }] });
    edited.model = "x";
    fs.writeFileSync(settingsPath, `${JSON.stringify(edited, null, 2)}\n`);
    fault.onRetire = renameRefused;
    expect(() => gateEnable({ settingsPath })).toThrow(GateEnableError);
    expect(() => gateEnable({ settingsPath })).toThrow(/needed no write, but cannot retire the snapshot .*EACCES/);
  });
});

describe("a settings path that is a symlink: the write the filesystem refuses", () => {
  let link: string;

  /** What a directory the user cannot write to answers to the open of a temp file. */
  function readOnly(code = "EACCES"): never {
    const err = new Error(`${code}: write refused, open`) as NodeJS.ErrnoException;
    err.code = code;
    throw err;
  }

  beforeEach(() => {
    link = path.join(tmp, "link.json");
    fs.symlinkSync(settingsPath, link);
  });

  it("the snapshot write: the settings file and the snapshots stay as they were, the message says which backup was left", () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    fault.onWrite = (p) => {
      if (kindOf(p) === "snapshot") readOnly();
    };
    let message = "";
    try {
      gateDisable({ settingsPath: link, matcher: "Write|Edit", now: T1 });
    } catch (err) {
      expect(err).toBeInstanceOf(GateDisableError);
      message = (err as Error).message;
    }
    expect(message).toContain(`${link} is a symlink to ${settingsPath}`);
    expect(message).toMatch(/The backup .*\.bak\..* was written; .*link\.json and the snapshots were not changed\./);
    expect(message).toContain(`harness gate disable --matcher 'Write|Edit' --settings ${link}\` again`);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
    expect(liveSnapshotNames(settingsPath)).toEqual([]);
  });

  it("the settings write after a fresh snapshot: the message says the file is unchanged and names the snapshot an enable or a disable run again retires", () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    fault.onWrite = (p) => {
      if (kindOf(p) === "settings") readOnly();
    };
    let message = "";
    try {
      gateDisable({ settingsPath: link, matcher: "Write|Edit", now: T1 });
    } catch (err) {
      expect(err).toBeInstanceOf(GateDisableError);
      message = (err as Error).message;
    }
    expect(message).toMatch(
      /was not changed \(the backup .* was written, and the snapshot .*, which an enable or this disable run again through .* retires\)\./,
    );
    expect(message).not.toContain("a later gate call");
    // The link sits beside the file, so no copy is offered and no order of enable and copy is named.
    expect(message).not.toContain("replace the link with a copy");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
    fault.onWrite = null;
    // The snapshot describes a removal that did not happen: the retry retires it as spent and starts a fresh one.
    const retry = gateDisable({ settingsPath: link, matcher: "Write|Edit", now: T2 });
    expect(retry.mode === "remove" && retry.retired).toHaveLength(1);
  });

  it("the settings write on a merge: the snapshot is put back and the message does not claim a leftover snapshot", () => {
    gateDisable({ settingsPath: link, matcher: "Write|Edit", now: T1 });
    const [name] = liveSnapshotNames(settingsPath);
    const premerge = fs.readFileSync(path.join(tmp, name ?? ""), "utf8");
    fault.onWrite = (p) => {
      if (kindOf(p) === "settings") readOnly();
    };
    let message = "";
    try {
      gateDisable({ settingsPath: link, matcher: "Bash", now: T2 });
    } catch (err) {
      expect(err).toBeInstanceOf(GateDisableError);
      message = (err as Error).message;
    }
    expect(message).toMatch(/was not changed \(the backup .* was written\)\./);
    expect(message).not.toContain("retires");
    expect(fs.readFileSync(path.join(tmp, name ?? ""), "utf8")).toBe(premerge);
  });

  it("the backup write: the settings file was not changed, and a failure that is not a permission refusal is rethrown as it is", () => {
    fault.onWrite = (p) => {
      if (kindOf(p) === "backup") readOnly();
    };
    expect(() => gateDisable({ settingsPath: link, matcher: "Write|Edit", now: T1 })).toThrow(`${link} was not changed.`);
    fault.onWrite = (p) => {
      if (kindOf(p) === "backup") throw new Error("disk full");
    };
    expect(() => gateDisable({ settingsPath: link, matcher: "Write|Edit", now: T1 })).toThrow(/^disk full$/);
  });

  it.each(["EACCES", "EPERM", "EROFS"])("%s on the backup write is a refusal naming the link; ENOSPC is not", (code) => {
    fault.onWrite = (p) => {
      if (kindOf(p) === "backup") readOnly(code);
    };
    expect(() => gateDisable({ settingsPath: link, matcher: "Write|Edit", now: T1 })).toThrow(
      new RegExp(`cannot be written \\(${code}\\)`),
    );
    // EPERM may come from the file or from its directory, so the message names both and asserts neither.
    expect(() => gateDisable({ settingsPath: link, matcher: "Write|Edit", now: T1 })).toThrow(
      code === "EPERM"
        ? `the file ${settingsPath} or the directory ${tmp} that holds it cannot be written (EPERM)`
        : `the directory ${tmp} that holds that file cannot be written (${code})`,
    );
    expect(() => gateDisable({ settingsPath: link, matcher: "Write|Edit", now: T1 })).toThrow(
      code === "EPERM" ? `make ${settingsPath} and ${tmp} writable, then run` : `make ${tmp} writable, then run`,
    );
    fault.onWrite = (p) => {
      if (kindOf(p) === "backup") readOnly("ENOSPC");
    };
    expect(() => gateDisable({ settingsPath: link, matcher: "Write|Edit", now: T1 })).toThrow(/^ENOSPC: write refused/);
  });

  it("an enable whose settings write is refused names the link, keeps the snapshot live and passes --force on", () => {
    gateDisable({ settingsPath: link, matcher: "Write|Edit", now: T1 });
    fault.onWrite = (p) => {
      if (kindOf(p) === "settings") readOnly();
    };
    expect(() => gateEnable({ settingsPath: link })).toThrow(/run `harness gate enable --settings .*link\.json` again/);
    expect(() => gateEnable({ settingsPath: link, force: true })).toThrow(/harness gate enable --force --settings .*link\.json/);
    expect(() => gateEnable({ settingsPath: link })).toThrow(
      "or by hand: put the groups back (the snapshot lists them; ",
    );
    expect(() => gateEnable({ settingsPath: link })).toThrow(
      "then move the snapshot aside (rename it to *.restored.json) once you can write its directory.",
    );
    // EPERM may come from the file or from its directory: both are named, and both are to be made writable.
    fault.onWrite = (p) => {
      if (kindOf(p) === "settings") readOnly("EPERM");
    };
    expect(() => gateEnable({ settingsPath: link })).toThrow(
      `the file ${settingsPath} or the directory ${tmp} that holds it cannot be written (EPERM)`,
    );
    expect(() => gateEnable({ settingsPath: link })).toThrow(`Make ${settingsPath} and ${tmp} writable and run`);
    expect(liveSnapshotNames(settingsPath)).toHaveLength(1);
    // A write that fails for another reason is rethrown as it is.
    fault.onWrite = (p) => {
      if (kindOf(p) === "settings") throw new Error("disk full");
    };
    expect(() => gateEnable({ settingsPath: link })).toThrow(/^disk full$/);
  });
});

describe("a merge that moves the snapshot beside the file a settings link leads to", () => {
  let aPath: string;
  let bPath: string;
  let oldSnap: string;

  /** A snapshot beside a/settings.json taken while it was a regular file, which a link to b/settings.json then replaced. */
  beforeEach(() => {
    const aDir = path.join(tmp, "a");
    const bDir = path.join(tmp, "b");
    fs.mkdirSync(aDir);
    fs.mkdirSync(bDir);
    aPath = path.join(aDir, "settings.json");
    bPath = path.join(bDir, "settings.json");
    fs.renameSync(settingsPath, aPath);
    gateDisable({ settingsPath: aPath, matcher: "Write|Edit", now: T1 });
    oldSnap = path.join(aDir, liveSnapshotNames(aPath)[0] ?? "");
    fs.renameSync(aPath, bPath);
    fs.symlinkSync(bPath, aPath);
  });

  it("a settings write that fails removes the copy and leaves the earlier snapshot live and untouched", () => {
    const body = fs.readFileSync(oldSnap, "utf8");
    fault.onWrite = (p) => {
      if (kindOf(p) === "settings") throw new Error("write failed");
    };
    expect(() => gateDisable({ settingsPath: aPath, matcher: "Bash", now: T2 })).toThrow(/write failed/);
    expect(liveSnapshotNames(bPath)).toEqual([]);
    expect(fs.readFileSync(oldSnap, "utf8")).toBe(body);
    expect(supersededSnapshotNames(aPath)).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))(
    "a copy that cannot be removed after the failed write is reported with the way out",
    () => {
      fault.onWrite = (p) => {
        if (kindOf(p) === "settings") {
          fs.chmodSync(path.dirname(bPath), 0o555);
          throw new Error("write failed");
        }
      };
      try {
        expect(() => gateDisable({ settingsPath: aPath, matcher: "Bash", now: T2 })).toThrow(/could not be put back/);
      } finally {
        fs.chmodSync(path.dirname(bPath), 0o755);
      }
    },
  );

  it("an earlier snapshot that cannot be retired after the write is named, with what was done", () => {
    fault.onRetire = renameRefused;
    let message = "";
    try {
      gateDisable({ settingsPath: aPath, matcher: "Bash", now: T2 });
    } catch (err) {
      expect(err).toBeInstanceOf(GateDisableError);
      message = (err as Error).message;
    }
    expect(message).toContain(`removed 1 hook group(s) from ${aPath} and merged the live snapshot into`);
    expect(message).toContain(`cannot retire the earlier snapshot ${oldSnap}`);
    expect(message).toContain("EACCES");
    expect(message).toContain("rename it to *.superseded.json");
    expect(message).toContain(`until then \`harness gate enable --settings ${aPath}\` exits non-zero on it.`);
    const hooks = (JSON.parse(fs.readFileSync(bPath, "utf8")) as { hooks: { PreToolUse: Array<{ matcher: string }> } }).hooks;
    expect(hooks.PreToolUse.map((g) => g.matcher)).toEqual(["Task"]);
  });
});

describe("a refused write behind a settings link in another directory: which way out is named", () => {
  let aPath: string;
  let bPath: string;

  function backupRefused(): void {
    fault.onWrite = (p) => {
      if (kindOf(p) === "backup") {
        const err = new Error("EACCES: write refused, open") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
    };
  }

  function refusal(): string {
    try {
      gateDisable({ settingsPath: aPath, matcher: "Bash", now: T3 });
    } catch (err) {
      expect(err).toBeInstanceOf(GateDisableError);
      return (err as Error).message;
    }
    throw new Error("expected the disable to refuse");
  }

  beforeEach(() => {
    fs.mkdirSync(path.join(tmp, "a"));
    fs.mkdirSync(path.join(tmp, "b"));
    aPath = path.join(tmp, "a", "settings.json");
    bPath = path.join(tmp, "b", "settings.json");
    fs.renameSync(settingsPath, bPath);
    fs.symlinkSync(bPath, aPath);
  });

  it("a spent snapshot beside the file that this disable retired first is not named as live, and the copy is offered", () => {
    const original = fs.readFileSync(bPath, "utf8");
    gateDisable({ settingsPath: bPath, matcher: "Write|Edit", now: T1 });
    // The group came back by hand: the live snapshot is spent, and the next disable retires it before it writes.
    fs.writeFileSync(bPath, original);
    const [spent] = liveSnapshotNames(bPath);
    backupRefused();
    const message = refusal();
    // The failed disable gives the spent snapshot its name back; it holds nothing the copy would lose.
    expect(liveSnapshotNames(bPath)).toEqual([spent]);
    expect(message).not.toContain(spent ?? "?");
    expect(message).toContain(`(\`cp ${bPath} ${aPath}.copy && mv ${aPath}.copy ${aPath}\`)`);
  });

  it("a live snapshot beside the link, not beside the file, is found again through a copy, so the copy is offered", () => {
    // The snapshot was taken while a/settings.json was a regular file; b/settings.json is that file moved.
    fs.unlinkSync(aPath);
    fs.renameSync(bPath, aPath);
    gateDisable({ settingsPath: aPath, matcher: "Write|Edit", now: T1 });
    fs.renameSync(aPath, bPath);
    fs.symlinkSync(bPath, aPath);
    backupRefused();
    const message = refusal();
    expect(message).toContain(`(\`cp ${bPath} ${aPath}.copy && mv ${aPath}.copy ${aPath}\`)`);
    expect(message).not.toContain("Do not replace the link");
  });

  describe("the settings write refused after this call wrote its own snapshot", () => {
    function settingsRefused(): void {
      fault.onWrite = (p) => {
        if (kindOf(p) === "settings") {
          const err = new Error("EACCES: write refused, open") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        }
      };
    }

    it("names the enable through the link before the copy, and following that order leaves no live snapshot", () => {
      const original = fs.readFileSync(bPath, "utf8");
      settingsRefused();
      const message = refusal();
      const [snap] = liveSnapshotNames(bPath);
      expect(snap).toBeDefined();
      const enable = `harness gate enable --settings ${aPath}`;
      const copy = `cp ${bPath} ${aPath}.copy && mv ${aPath}.copy ${aPath}`;
      expect(message).toContain(`first run \`${enable}\` (it retires that snapshot) or move ${path.join(tmp, "b", snap ?? "")} aside`);
      expect(message.indexOf(enable)).toBeGreaterThan(-1);
      expect(message.indexOf(enable)).toBeLessThan(message.indexOf(copy));
      // The advice, followed: the enable through the link retires the snapshot of the unchanged file.
      fault.onWrite = null;
      gateEnable({ settingsPath: aPath });
      expect(liveSnapshotNames(bPath)).toEqual([]);
      expect(fs.readFileSync(bPath, "utf8")).toBe(original);
    });

    it("the other order is why: an enable through the copy finds nothing, and the snapshot stays live beside the original file", () => {
      settingsRefused();
      refusal();
      expect(liveSnapshotNames(bPath)).toHaveLength(1);
      fault.onWrite = null;
      fs.rmSync(aPath);
      fs.copyFileSync(bPath, aPath);
      expect(gateEnable({ settingsPath: aPath }).mode).toBe("no-snapshots");
      expect(liveSnapshotNames(bPath)).toHaveLength(1);
    });
  });

  it("a live snapshot beside the file is named and the copy is not offered", () => {
    gateDisable({ settingsPath: bPath, matcher: "Write|Edit", now: T1 });
    const [live] = liveSnapshotNames(bPath);
    backupRefused();
    const message = refusal();
    expect(message).toContain(`while the live snapshot(s) beside that file are there (${path.join(tmp, "b", live ?? "")})`);
    expect(message).not.toContain("cp ");
  });
});

// A second `gate disable` that runs to its end inside a write of the first,
// the way a parallel process would, and other writes that land there.
describe("gateDisable: another run writes between this run's read and its write", () => {
  /** Runs `other` once, right before the first write of the given kind. */
  function during(kind: ReturnType<typeof kindOf>, other: () => void): void {
    fault.onWrite = (p) => {
      if (kindOf(p) !== kind) return;
      fault.onWrite = null;
      other();
    };
  }
  const snapshotBodies = (): string[] =>
    liveSnapshotNames(settingsPath).map((n) => fs.readFileSync(path.join(tmp, n), "utf8"));

  it.each([
    ["before this run's snapshot, at another time", "backup", T2],
    ["before this run's snapshot, in the same millisecond", "backup", T1],
    ["after this run's snapshot", "settings", T2],
  ] as const)("only one of two disables on different hooks succeeds: %s", (_name, kind, otherTime) => {
    const original = fs.readFileSync(settingsPath, "utf8");
    during(kind, () => void gateDisable({ settingsPath, matcher: "Bash", now: otherTime }));

    expect(() => gateDisable({ settingsPath, matcher: "Task", now: T1 })).toThrow(/changed since harness read it/);

    expect(matchers()).toEqual(["Write|Edit", "Task"]);
    // The one live snapshot is the successful run's.
    expect(snapshotBodies().map((b) => (JSON.parse(b) as { filter: { matcher: string } }).filter.matcher)).toEqual(["Bash"]);
    expect(gateEnable({ settingsPath }).mode).toBe("restored");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
  });

  it("two disables merging into one snapshot: the second to write it refuses and the first's merge stays", () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    gateDisable({ settingsPath, matcher: "Task", now: T1 });
    during("snapshot", () => void gateDisable({ settingsPath, matcher: "Bash", now: T2 }));

    expect(() => gateDisable({ settingsPath, matcher: "Write|Edit", now: T3 })).toThrow(/changed since harness read it/);

    expect(matchers()).toEqual(["Write|Edit"]);
    expect(gateEnable({ settingsPath }).mode).toBe("restored");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
  });

  it("does not roll its merge back over a snapshot another run wrote since", () => {
    gateDisable({ settingsPath, matcher: "Task", now: T1 });
    const snapFile = path.join(tmp, liveSnapshotNames(settingsPath)[0] ?? "");
    during("settings", () => {
      fs.writeFileSync(snapFile, "another run's snapshot\n");
      fs.writeFileSync(settingsPath, "{}\n");
    });

    // The refusal itself, not a report of a rollback that failed.
    expect(() => gateDisable({ settingsPath, matcher: "Bash", now: T2 })).toThrow(
      expect.objectContaining({
        message: `${settingsPath} changed since harness read it; nothing was written to it, run the command again`,
      }),
    );

    expect(fs.readFileSync(snapFile, "utf8")).toBe("another run's snapshot\n");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe("{}\n");
  });

  it("a refused snapshot write leaves the spent snapshot it had retired live", () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    gateDisable({ settingsPath, matcher: "Task", now: T1 });
    const [spent] = liveSnapshotNames(settingsPath);
    fs.writeFileSync(settingsPath, original);
    during("snapshot", () => {
      fs.writeFileSync(path.join(tmp, (spent ?? "").replace("00-00-01", "00-00-02")), "another run's snapshot\n");
    });

    expect(() => gateDisable({ settingsPath, matcher: "Bash", now: T2 })).toThrow(/changed since harness read it/);

    expect(liveSnapshotNames(settingsPath)).toContain(spent);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
  });

  it("a retired snapshot that is gone by the time of the refusal does not replace the refusal's message", () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    gateDisable({ settingsPath, matcher: "Task", now: T1 });
    fs.writeFileSync(settingsPath, original);
    during("settings", () => {
      for (const name of fs.readdirSync(tmp).filter((n) => n.endsWith(".restored.json"))) fs.rmSync(path.join(tmp, name));
      fs.writeFileSync(settingsPath, "{}\n");
    });

    expect(() => gateDisable({ settingsPath, matcher: "Bash", now: T2 })).toThrow(/changed since harness read it/);
  });

  const liveSnapshots = (): string[] => liveSnapshotNames(settingsPath).map((n) => path.join(tmp, n));
  const refusalAbout = (file: string): unknown =>
    expect.objectContaining({
      exitCode: EX_FAIL,
      message: `${file} changed since harness read it; nothing was written to it, run the command again`,
    });

  /** settings.json becomes a link into `dot/`; the live snapshot stays beside the link. */
  function linkSettingsAway(): string {
    const dot = path.join(tmp, "dot");
    fs.mkdirSync(dot);
    fs.renameSync(settingsPath, path.join(dot, "settings.json"));
    fs.symlinkSync(path.join(dot, "settings.json"), settingsPath);
    return dot;
  }

  it.each([
    ["merging into it", false],
    ["moving it beside the linked file", true],
  ] as const)("`gate enable` retiring the joined snapshot while a disable is %s refuses the disable", (_name, relocated) => {
    if (relocated && process.platform === "win32") return;
    const original = fs.readFileSync(settingsPath, "utf8");
    gateDisable({ settingsPath, matcher: "Task", now: T1 });
    const [joined] = liveSnapshots();
    if (relocated) linkSettingsAway();
    during("backup", () => void gateEnable({ settingsPath }));

    expect(() => gateDisable({ settingsPath, matcher: "Bash", now: T2 })).toThrow(refusalAbout(joined ?? ""));

    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
    expect(liveSnapshots()).toEqual([]);
  });

  // Both runs take the same millisecond, so the same snapshot name: the second
  // retires the first's snapshot as spent and puts its own there.
  it("a refused disable does not remove the snapshot another run of the same millisecond put at its name", () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    during("settings", () => void gateDisable({ settingsPath, matcher: "Bash", now: T1 }));

    expect(() => gateDisable({ settingsPath, matcher: "Task", now: T1 })).toThrow(/changed since harness read it/);

    expect(gateEnable({ settingsPath }).mode).toBe("restored");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
  });

  it("a refused disable gives a snapshot it had retired its name back, though its own used the same one", () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    gateDisable({ settingsPath, matcher: "Task", now: T1 });
    const [name] = liveSnapshots();
    const body = fs.readFileSync(name ?? "", "utf8");
    fs.writeFileSync(settingsPath, original);
    during("settings", () => fs.writeFileSync(settingsPath, "{}\n"));

    expect(() => gateDisable({ settingsPath, matcher: "Bash", now: T1 })).toThrow(/changed since harness read it/);

    expect(liveSnapshots()).toEqual([name]);
    expect(fs.readFileSync(name ?? "", "utf8")).toBe(body);
  });

  it("a refused disable leaves a snapshot that took the retired one's name meanwhile", () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    gateDisable({ settingsPath, matcher: "Task", now: T1 });
    const [name] = liveSnapshots();
    fs.writeFileSync(settingsPath, original);
    during("settings", () => {
      fs.writeFileSync(name ?? "", "another run's snapshot\n");
      fs.writeFileSync(settingsPath, "{}\n");
    });

    expect(() => gateDisable({ settingsPath, matcher: "Bash", now: T2 })).toThrow(/changed since harness read it/);

    expect(fs.readFileSync(name ?? "", "utf8")).toBe("another run's snapshot\n");
  });

  it.skipIf(process.platform === "win32")("a refused settings write after a relocated merge removes the copy", () => {
    gateDisable({ settingsPath, matcher: "Task", now: T1 });
    const beside = liveSnapshots();
    const dot = linkSettingsAway();
    during("settings", () => fs.writeFileSync(settingsPath, "{}\n"));

    expect(() => gateDisable({ settingsPath, matcher: "Bash", now: T2 })).toThrow(/changed since harness read it/);

    expect(fs.readdirSync(dot).filter((n) => n.startsWith("harness.gate-disable."))).toEqual([]);
    expect(liveSnapshots()).toEqual(beside);
  });

  // The live snapshot sits beside a link, so both runs copy the merge to the
  // same new name beside the file it leads to.
  it.skipIf(process.platform === "win32")("two disables relocating one snapshot: the second refuses and keeps the first's copy", () => {
    const original = fs.readFileSync(settingsPath, "utf8");
    gateDisable({ settingsPath, matcher: "Task", now: T1 });
    const dot = path.join(tmp, "dot");
    fs.mkdirSync(dot);
    fs.renameSync(settingsPath, path.join(dot, "settings.json"));
    fs.symlinkSync(path.join(dot, "settings.json"), settingsPath);
    during("snapshot", () => void gateDisable({ settingsPath, matcher: "Bash", now: T2 }));

    expect(() => gateDisable({ settingsPath, matcher: "Write|Edit", now: T3 })).toThrow(/changed since harness read it/);

    expect(matchers()).toEqual(["Write|Edit"]);
    expect(gateEnable({ settingsPath }).mode).toBe("restored");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
  });

  it("`harness gate disable` exits 1 with that one message", async () => {
    during("settings", () => fs.writeFileSync(settingsPath, "{}\n"));
    let stdout = "";
    let stderr = "";
    const code = await run({
      argv: ["gate", "disable", "--matcher", "Bash", "--settings", settingsPath],
      stdout: (s) => (stdout += s),
      stderr: (s) => (stderr += s),
    });
    expect(code).toBe(EX_FAIL);
    expect(stderr).toBe(
      `${settingsPath} changed since harness read it; nothing was written to it, run the command again\n`,
    );
    expect(stdout).toBe("");
  });
});

describe("gateDisable and gateEnable of one file at the same time", () => {
  const read = (file: string): string => fs.readFileSync(file, "utf8");
  const livePaths = (): string[] => liveSnapshotNames(settingsPath).map((n) => path.join(tmp, n));
  /** Runs `other` once, at the disable's write of settings.json, before it or after it. */
  function atLiveWrite(when: "onWrite" | "onWritten", other: () => void): void {
    fault[when] = (p) => {
      if (kindOf(p) !== "settings") return;
      fault[when] = null;
      other();
    };
  }
  /** What an enable's retire does to the name, without the rest of it. */
  const retireByName = (): void => {
    const [live] = livePaths();
    fs.renameSync(live ?? "", (live ?? "").replace(/\.json$/, ".restored.json"));
  };

  it.each([
    ["a fresh snapshot, retired by an enable that found nothing to restore", false],
    ["a merged snapshot, gone before the write", true],
  ])("the disable writes its snapshot back: %s", (_name, merged) => {
    const original = read(settingsPath);
    if (merged) gateDisable({ settingsPath, matcher: "Task", now: T1 });
    atLiveWrite("onWrite", merged ? retireByName : () => void gateEnable({ settingsPath }));

    const r = gateDisable({ settingsPath, matcher: "Bash", now: T2 });

    expect(livePaths()).toEqual([r.mode === "remove" ? r.snapshotPath : ""]);
    gateEnable({ settingsPath });
    expect(read(settingsPath)).toBe(original);
  });

  it("the disable writes nothing back when the enable restored the hooks after its write", () => {
    const original = read(settingsPath);
    atLiveWrite("onWritten", () => void gateEnable({ settingsPath }));

    gateDisable({ settingsPath, matcher: "Bash", now: T1 });

    expect(read(settingsPath)).toBe(original);
    expect(livePaths()).toEqual([]);
  });

  it.each([
    ["cannot be parsed", "{"],
    ["holds another hook under the matcher", JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "other" }] }] } })],
  ])("the disable keeps its snapshot when the file it reads back %s", (_name, body) => {
    atLiveWrite("onWritten", () => {
      retireByName();
      fs.writeFileSync(settingsPath, body);
    });

    const r = gateDisable({ settingsPath, matcher: "Bash", now: T1 });

    expect(livePaths()).toEqual([r.mode === "remove" ? r.snapshotPath : ""]);
  });

  it("a file that took the snapshot's name before the write-back stays, and the disable succeeds", () => {
    atLiveWrite("onWritten", () => {
      const [live] = livePaths();
      retireByName();
      fault.onWrite = () => {
        fault.onWrite = null;
        fs.writeFileSync(live ?? "", "another run's snapshot\n");
      };
    });

    expect(gateDisable({ settingsPath, matcher: "Bash", now: T1 }).mode).toBe("remove");

    expect(livePaths().map(read)).toEqual(["another run's snapshot\n"]);
  });

  it("a write-back that fails is reported with the backup to restore by hand", () => {
    atLiveWrite("onWritten", () => {
      retireByName();
      fault.onWrite = () => {
        throw new Error("disk full");
      };
    });

    expect(() => gateDisable({ settingsPath, matcher: "Bash", now: T1 })).toThrow(
      expect.objectContaining({
        name: "GateDisableError",
        message: expect.stringMatching(/cannot be written back \(disk full\)\. Put the groups back by hand from .*\.bak\./) as string,
      }),
    );
  });

  it.each(["backup", "snapshot", "settings"] as const)(
    "a disable whose %s write fails gives a snapshot it had retired its name back",
    (kind) => {
      const original = read(settingsPath);
      gateDisable({ settingsPath, matcher: "Task", now: T1 });
      const [spent] = livePaths();
      const body = read(spent ?? "");
      fs.writeFileSync(settingsPath, original);
      fault.onWrite = (p) => {
        if (kindOf(p) === kind) throw new Error("disk full");
      };

      expect(() => gateDisable({ settingsPath, matcher: "Bash", now: T2 })).toThrow("disk full");

      expect(livePaths()).toContain(spent);
      expect(read(spent ?? "")).toBe(body);
    },
  );

  // The disable has written its snapshot and not yet the file when the enable
  // reads them; its live write lands between the enable's rename and check.
  const handEdited = (original: string): string => `${JSON.stringify({ ...(JSON.parse(original) as object), model: "x" })}\n`;
  it.each([
    ["the file is the pre-disable one", (original: string) => original, "needed no write"],
    ["every group is there in an edited file", handEdited, "needed no write"],
    ["it restored the groups itself", (_original: string, off: string) => off, "restored 2 hook group(s)"],
  ])("the enable gives the name back and fails when hooks are off after its rename: %s", (_name, atRead, done) => {
    const original = read(settingsPath);
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    gateDisable({ settingsPath, matcher: "Bash", now: T2 });
    const off = read(settingsPath);
    const [snap] = livePaths();
    const body = read(snap ?? "");
    const backups = fs.readdirSync(tmp).filter((n) => n.includes(".bak."));
    // Five newer backups put the snapshot's own past what retention keeps.
    for (let day = 1; day <= 5; day++) fs.writeFileSync(`${settingsPath}.bak.2026-02-0${day}T00-00-00.000Z`, "newer");
    fs.writeFileSync(settingsPath, atRead(original, off));
    fault.onRetired = () => fs.writeFileSync(settingsPath, off);

    expect(() => gateEnable({ settingsPath })).toThrow(
      expect.objectContaining({
        name: "GateEnableError",
        message: expect.stringMatching(
          new RegExp(`${done.replace(/[()]/g, "\\$&")}.*a \`gate disable\` ran meanwhile.*is live again: run \`harness gate enable --settings .*\` again`),
        ) as string,
      }),
    );

    expect(livePaths()).toEqual([snap]);
    expect(read(snap ?? "")).toBe(body);
    expect(fs.readdirSync(tmp)).toEqual(expect.arrayContaining(backups));
    fault.onRetired = null;
    gateEnable({ settingsPath });
    expect(read(settingsPath)).toBe(original);
  });

  it("the enable judges by the retired file: a disable merged into the snapshot after the enable read it", () => {
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    fault.onList = () => {
      fault.onList = null;
      gateDisable({ settingsPath, matcher: "Bash", now: T2 });
    };

    expect(() => gateEnable({ settingsPath, force: true })).toThrow(/run `harness gate enable --force --settings .*` again/);

    expect(livePaths()).toHaveLength(1);
    gateEnable({ settingsPath, force: true });
    // Every group is back; a forced restore of a merged snapshot may order them differently.
    expect(matchers().sort()).toEqual(["Bash", "Task", "Write|Edit"]);
  });

  it.each([
    ["another file has the name", (_live: string, _retired: string) => "another run's snapshot\n", "could not be given its name"],
    ["the disable has written the same snapshot there", (_live: string, retired: string) => read(retired), "is live again"],
  ])("the enable says where the hooks are when %s", (_name, atName, said) => {
    gateDisable({ settingsPath, matcher: "Bash", now: T1 });
    const off = read(settingsPath);
    gateEnable({ settingsPath });
    const [applied] = retiredSnapshotNames(settingsPath).map((n) => path.join(tmp, n));
    const snap = (applied ?? "").replace(".restored.json", ".json");
    fs.renameSync(applied ?? "", snap);
    let put = "";
    fault.onRetired = (live, retired) => {
      fs.writeFileSync(settingsPath, off);
      put = atName(live, retired);
      fs.writeFileSync(live, put);
    };

    let message = "";
    try {
      gateEnable({ settingsPath });
    } catch (err) {
      message = (err as Error).message;
    }

    expect(message).toContain(said);
    expect(message).toContain(snap);
    expect(read(snap)).toBe(put);
    if (said === "could not be given its name") expect(message).toContain(`${applied ?? ""} holds the hooks`);
  });

  it("the enable keeps the name live when the retired file cannot be read back", () => {
    gateDisable({ settingsPath, matcher: "Bash", now: T1 });
    const [snap] = livePaths();
    fault.onRetired = (_live, retired) => fs.writeFileSync(retired, "{");

    expect(() => gateEnable({ settingsPath })).toThrow(/ran meanwhile/);

    expect(livePaths()).toEqual([snap]);
  });

  it("`harness gate enable` exits 1 with that message", async () => {
    gateDisable({ settingsPath, matcher: "Bash", now: T1 });
    const off = read(settingsPath);
    fault.onRetired = () => fs.writeFileSync(settingsPath, off);
    let stderr = "";

    const code = await run({
      argv: ["gate", "enable", "--settings", settingsPath],
      stdout: () => {},
      stderr: (s) => (stderr += s),
    });

    expect(code).toBe(EX_FAIL);
    expect(stderr).toMatch(/a `gate disable` ran meanwhile.*run `harness gate enable --settings .*` again/);
  });
});
