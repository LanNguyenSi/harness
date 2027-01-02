import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gateDisable, GateDisableError } from "../../../src/cli/gate/disable.js";
import {
  listSnapshots,
  readSnapshot,
  sha256Hex,
  SNAPSHOT_VERSION,
} from "../../../src/cli/gate/snapshot.js";
import { gateEnable } from "../../../src/cli/gate/enable.js";
import {
  downgradeToVersion1,
  liveSnapshotNames,
  retiredSnapshotNames,
  writeLegacyChain,
} from "../../_helpers/claude-gate-legacy.js";
import { plantStaleTempFile } from "../../_helpers/killed-write-temp.js";

let tmp: string;
let settingsPath: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-gate-disable-"));
  settingsPath = path.join(tmp, "settings.json");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeSettings(obj: Record<string, unknown>): void {
  fs.writeFileSync(settingsPath, `${JSON.stringify(obj, null, 2)}\n`);
}

describe("gateDisable — listing (no --matcher)", () => {
  it("returns every hook group as a candidate, sorted by event", () => {
    writeSettings({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ command: "/path/to/bash-hook" }] },
          { matcher: "Edit|Write|Bash", hooks: [{ command: "harness pack hook pre-tool-use" }] },
        ],
        Stop: [{ hooks: [{ command: "understanding-gate-claude-stop" }] }],
      },
    });
    const r = gateDisable({ settingsPath });
    expect(r.mode).toBe("list");
    if (r.mode !== "list") return;
    expect(r.candidates).toEqual([
      {
        event: "PreToolUse",
        index: 0,
        matcher: "Bash",
        description: "/path/to/bash-hook",
      },
      {
        event: "PreToolUse",
        index: 1,
        matcher: "Edit|Write|Bash",
        description: "harness pack hook pre-tool-use",
      },
      {
        event: "Stop",
        index: 0,
        matcher: null,
        description: "understanding-gate-claude-stop",
      },
    ]);
  });

  it("returns an empty candidate list when hooks is absent", () => {
    writeSettings({});
    const r = gateDisable({ settingsPath });
    expect(r.mode).toBe("list");
    if (r.mode !== "list") return;
    expect(r.candidates).toEqual([]);
  });

  it("does not write any backup or snapshot in list mode", () => {
    writeSettings({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "h" }] }] },
    });
    gateDisable({ settingsPath });
    const entries = fs.readdirSync(tmp).filter((n) => n !== "settings.json");
    expect(entries).toEqual([]);
  });
});

describe("gateDisable — removal", () => {
  it("removes the matching group, writes a snapshot + backup, leaves siblings intact", () => {
    writeSettings({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ command: "policy-intercept" }] },
          { matcher: "Edit|Write|Bash", hooks: [{ command: "blocker" }] },
        ],
        Stop: [{ hooks: [{ command: "stop-hook" }] }],
      },
      mcpServers: { foo: { command: "x" } },
    });
    fs.chmodSync(settingsPath, 0o644);
    const r = gateDisable({
      settingsPath,
      matcher: "Edit|Write|Bash",
      now: new Date("2026-05-15T10:00:00Z"),
    });
    expect(r.mode).toBe("remove");
    if (r.mode !== "remove") return;
    for (const file of [settingsPath, r.backupPath, r.snapshotPath]) {
      expect(fs.statSync(file).mode & 0o777, file).toBe(0o600);
    }
    expect(r.removed).toHaveLength(1);
    expect(r.removed[0]?.event).toBe("PreToolUse");
    expect(r.removed[0]?.index).toBe(1);

    // settings.json after: matching group gone, sibling group + Stop event + mcpServers kept.
    const after = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    const hooks = after["hooks"] as Record<string, unknown>;
    const pre = hooks["PreToolUse"] as Array<{ matcher?: string }>;
    expect(pre).toHaveLength(1);
    expect(pre[0]?.matcher).toBe("Bash");
    expect((hooks["Stop"] as unknown[]).length).toBe(1);
    expect(after["mcpServers"]).toEqual({ foo: { command: "x" } });

    // Backup is the literal pre-mutation content.
    const backup = fs.readFileSync(r.backupPath, "utf8");
    expect(backup).toContain("Edit|Write|Bash");

    // Snapshot records the right things.
    const snapRead = readSnapshot(r.snapshotPath);
    expect(snapRead.ok).toBe(true);
    if (!snapRead.ok) return;
    const snap = snapRead.snapshot;
    expect(snap.version).toBe(SNAPSHOT_VERSION);
    expect(snap.settingsPath).toBe(settingsPath);
    expect(snap.filter.matcher).toBe("Edit|Write|Bash");
    expect(snap.removed).toHaveLength(1);
    expect(snap.settingsBeforeSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(snap.settingsAfterSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(snap.settingsBeforeSha256).not.toBe(snap.settingsAfterSha256);
  });

  it("removes multiple matching groups across events when the matcher is shared", () => {
    writeSettings({
      hooks: {
        PreToolUse: [
          { matcher: "Edit|Write|Bash", hooks: [{ command: "a" }] },
        ],
        PostToolUse: [
          { matcher: "Edit|Write|Bash", hooks: [{ command: "b" }] },
        ],
      },
    });
    const r = gateDisable({ settingsPath, matcher: "Edit|Write|Bash" });
    if (r.mode !== "remove") throw new Error("expected remove");
    expect(r.removed).toHaveLength(2);
    expect(r.removed.map((x) => x.event).sort()).toEqual(["PostToolUse", "PreToolUse"]);
    const after = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    expect(after["hooks"]).toBeUndefined();
  });

  it("matches substring (not literal-equal): a partial matcher hits the full group", () => {
    writeSettings({
      hooks: {
        PreToolUse: [
          { matcher: "Edit|Write|Bash", hooks: [{ command: "blocker" }] },
        ],
      },
    });
    const r = gateDisable({ settingsPath, matcher: "Edit" });
    if (r.mode !== "remove") throw new Error("expected remove");
    expect(r.removed).toHaveLength(1);
  });

  it("throws when no group matches the supplied matcher", () => {
    writeSettings({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "x" }] }] },
    });
    expect(() => gateDisable({ settingsPath, matcher: "DoesNotExist" })).toThrow(
      GateDisableError,
    );
    // The listing it names reaches the same settings file.
    expect(() => gateDisable({ settingsPath, matcher: "DoesNotExist" })).toThrow(
      `Run \`harness gate disable --settings ${settingsPath}\` (no --matcher) to list the available candidates.`,
    );
  });

  describe("no-match hint for apply --target wiring", () => {
    const listing = "to list the available candidates.";
    function noMatch(opts: { explicit: boolean; matcher: string }): string {
      const home = path.join(tmp, "home");
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      fs.writeFileSync(
        path.join(home, ".claude", "settings.json"),
        JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "x" }] }] } }),
      );
      writeSettings({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "x" }] }] } });
      try {
        gateDisable(opts.explicit ? { settingsPath, matcher: opts.matcher } : { homeDir: home, matcher: opts.matcher });
      } catch (e) {
        return (e as Error).message;
      }
      throw new Error("expected throw");
    }

    it("default settings path: keeps the listing sentence and adds the apply --target hint", () => {
      const msg = noMatch({ explicit: false, matcher: "DoesNotExist" });
      expect(msg).toContain('no hook groups matched matcher substring "DoesNotExist"');
      expect(msg).toContain(listing);
      expect(msg).toContain("`harness apply --target <file>`");
      expect(msg).toContain("`harness gate disable --matcher DoesNotExist --settings <file>`");
      expect(msg.indexOf(listing)).toBeLessThan(msg.indexOf("apply --target"));
    });

    it("explicit --settings: no hint, the operator already chose the file", () => {
      const msg = noMatch({ explicit: true, matcher: "DoesNotExist" });
      expect(msg.endsWith(listing)).toBe(true);
      expect(msg).toBe(
        `no hook groups matched matcher substring "DoesNotExist" in ${settingsPath}. ` +
          `Run \`harness gate disable --settings ${settingsPath}\` (no --matcher) ${listing}`,
      );
    });

    it("empty settingsPath counts as not given: searches the default path and adds the hint", () => {
      const home = path.join(tmp, "home");
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      fs.writeFileSync(
        path.join(home, ".claude", "settings.json"),
        JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "x" }] }] } }),
      );
      let msg = "";
      try {
        gateDisable({ settingsPath: "", homeDir: home, matcher: "DoesNotExist" });
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain(path.join(home, ".claude", "settings.json"));
      expect(msg).toContain("`harness apply --target <file>`");
    });

    it("quotes a matcher with shell-special characters in the hinted command", () => {
      expect(noMatch({ explicit: false, matcher: "Write|Edit" })).toContain(
        "--matcher 'Write|Edit' --settings <file>`",
      );
      expect(noMatch({ explicit: false, matcher: "it's" })).toContain(
        "--matcher 'it'\\''s' --settings <file>`",
      );
    });
  });

  it("drops the `hooks` key entirely when removal empties every event", () => {
    writeSettings({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "x" }] }] },
    });
    gateDisable({ settingsPath, matcher: "Bash" });
    const after = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    expect(after).not.toHaveProperty("hooks");
  });

  it("the snapshot lands in the same directory as settings.json", () => {
    writeSettings({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "x" }] }] },
    });
    const r = gateDisable({ settingsPath, matcher: "Bash" });
    if (r.mode !== "remove") throw new Error("expected remove");
    expect(path.dirname(r.snapshotPath)).toBe(tmp);
    expect(listSnapshots(tmp)).toContain(r.snapshotPath);
  });
});

describe("gateDisable — refuses to operate on malformed settings", () => {
  it("throws on unreadable JSON", () => {
    fs.writeFileSync(settingsPath, "{ this is not json");
    expect(() => gateDisable({ settingsPath, matcher: "Bash" })).toThrow(
      /not valid JSON/,
    );
  });

  it("throws when settings.json is a JSON array (not an object)", () => {
    fs.writeFileSync(settingsPath, "[]");
    expect(() => gateDisable({ settingsPath, matcher: "Bash" })).toThrow(
      /not a JSON object/,
    );
  });

  it("throws when hooks is not an object", () => {
    writeSettings({ hooks: ["bad"] as unknown as Record<string, unknown[]> });
    expect(() => gateDisable({ settingsPath })).toThrow(/`hooks` field is not an object/);
  });

  it("throws when hooks[event] is not an array", () => {
    writeSettings({ hooks: { PreToolUse: "not-an-array" } as unknown as Record<string, unknown[]> });
    expect(() => gateDisable({ settingsPath })).toThrow(/is not an array/);
  });

  it("throws when settings.json is missing", () => {
    // Don't create the file at all.
    expect(() => gateDisable({ settingsPath, matcher: "Bash" })).toThrow(
      /settings file not found/,
    );
  });
});

describe("gateDisable: one live snapshot per settings file", () => {
  const T1 = new Date("2026-01-01T00:00:01.000Z");
  const T2 = new Date("2026-01-01T00:00:02.000Z");
  const T3 = new Date("2026-01-01T00:00:03.000Z");

  function threeGroups(): string {
    writeSettings({
      hooks: {
        PreToolUse: [
          { matcher: "Write|Edit", hooks: [{ command: "branch-protection" }] },
          { matcher: "Bash", hooks: [{ command: "bash-hook" }] },
          { matcher: "Task", hooks: [{ command: "task-hook" }] },
        ],
      },
    });
    return fs.readFileSync(settingsPath, "utf8");
  }

  it("merges a second disable into the live snapshot instead of writing a second one", () => {
    const original = threeGroups();
    const first = gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    const second = gateDisable({ settingsPath, matcher: "Task", now: T2 });
    if (first.mode !== "remove" || second.mode !== "remove") throw new Error("expected remove");
    expect(first.merged).toBe(false);
    expect(second.merged).toBe(true);
    expect(second.snapshotPath).toBe(first.snapshotPath);
    expect(liveSnapshotNames(settingsPath)).toHaveLength(1);

    const read = readSnapshot(second.snapshotPath);
    if (!read.ok) throw new Error(read.reason);
    const snap = read.snapshot;
    expect(snap.version).toBe(SNAPSHOT_VERSION);
    // The original pre-disable state and audit trail stay; the post-disable sha moves to the latest state.
    expect(snap.createdAt).toBe(T1.toISOString());
    expect(snap.settingsBeforeSha256).toBe(sha256Hex(original));
    expect(snap.settingsAfterSha256).toBe(sha256Hex(fs.readFileSync(settingsPath, "utf8")));
    expect(snap.settingsBackupPath).toBe(first.backupPath);
    expect(snap.filter.matcher).toBe("Write|Edit");
    expect(snap.removed.map((r) => [r.step, r.index, (r.group as { matcher: string }).matcher])).toEqual([
      [0, 0, "Write|Edit"],
      [1, 1, "Task"],
    ]);
    expect(snap.merges).toEqual([
      { step: 1, createdAt: T2.toISOString(), matcher: "Task", settingsBackupPath: second.backupPath },
    ]);
    // Each call still backs up the file as it was before that call.
    expect(fs.readFileSync(second.backupPath, "utf8")).toContain("Bash");
    expect(fs.readFileSync(second.backupPath, "utf8")).not.toContain("Write|Edit");
  });

  it("numbers a third disable after the second", () => {
    threeGroups();
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    gateDisable({ settingsPath, matcher: "Task", now: T2 });
    const third = gateDisable({ settingsPath, matcher: "Bash", now: T3 });
    if (third.mode !== "remove") throw new Error("expected remove");
    const read = readSnapshot(third.snapshotPath);
    if (!read.ok) throw new Error(read.reason);
    expect(read.snapshot.removed.map((r) => r.step)).toEqual([0, 1, 2]);
    expect(read.snapshot.merges?.map((m) => m.step)).toEqual([1, 2]);
  });

  it("upgrades a live version 1 snapshot when it merges into it", () => {
    threeGroups();
    const first = gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    if (first.mode !== "remove") throw new Error("expected remove");
    downgradeToVersion1(first.snapshotPath);
    const second = gateDisable({ settingsPath, matcher: "Task", now: T2 });
    if (second.mode !== "remove") throw new Error("expected remove");
    expect(second.merged).toBe(true);
    expect(liveSnapshotNames(settingsPath)).toHaveLength(1);
    const read = readSnapshot(second.snapshotPath);
    if (!read.ok) throw new Error(read.reason);
    expect(read.snapshot.version).toBe(SNAPSHOT_VERSION);
    // The version 1 entry had no step: it counts as step 0, so the merged one is step 1.
    expect(read.snapshot.removed.map((r) => r.step)).toEqual([undefined, 1]);
  });

  it("retires a live snapshot the file already matches the pre-disable state of, and starts a new one", () => {
    threeGroups();
    const first = gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    if (first.mode !== "remove") throw new Error("expected remove");
    // The operator put the file back by hand from the backup.
    fs.copyFileSync(first.backupPath, settingsPath);
    const second = gateDisable({ settingsPath, matcher: "Task", now: T2 });
    if (second.mode !== "remove") throw new Error("expected remove");
    expect(second.merged).toBe(false);
    expect(second.snapshotPath).not.toBe(first.snapshotPath);
    expect(retiredSnapshotNames(settingsPath)).toEqual([
      path.basename(first.snapshotPath).replace(/\.json$/, ".restored.json"),
    ]);
    expect(liveSnapshotNames(settingsPath)).toEqual([path.basename(second.snapshotPath)]);
    const read = readSnapshot(second.snapshotPath);
    if (!read.ok) throw new Error(read.reason);
    expect(read.snapshot.removed).toHaveLength(1);
  });

  it("refuses, without writing anything, when a live snapshot cannot be read", () => {
    threeGroups();
    const bad = path.join(tmp, "harness.gate-disable.2026-01-01T00-00-00.000Z.json");
    fs.writeFileSync(bad, "{ broken");
    const before = fs.readFileSync(settingsPath, "utf8");
    expect(() => gateDisable({ settingsPath, matcher: "Task", now: T1 })).toThrow(GateDisableError);
    expect(() => gateDisable({ settingsPath, matcher: "Task", now: T1 })).toThrow(/not valid JSON/);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(before);
    expect(fs.readdirSync(tmp).filter((n) => n.includes(".bak."))).toEqual([]);
  });

  it("does not merge into a snapshot taken for another settings file in the same directory", () => {
    threeGroups();
    const other = path.join(tmp, "settings.local.json");
    fs.writeFileSync(other, `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "x" }] }] } }, null, 2)}\n`);
    const o = gateDisable({ settingsPath: other, matcher: "Bash", now: T1 });
    const mine = gateDisable({ settingsPath, matcher: "Task", now: T2 });
    if (o.mode !== "remove" || mine.mode !== "remove") throw new Error("expected remove");
    expect(mine.merged).toBe(false);
    expect(mine.snapshotPath).not.toBe(o.snapshotPath);
  });
});

describe("gateDisable: a live snapshot the file no longer matches", () => {
  const T1 = new Date("2026-01-01T00:00:01.000Z");
  const T2 = new Date("2026-01-01T00:00:02.000Z");
  const T3 = new Date("2026-01-01T00:00:03.000Z");

  function threeGroups(): string {
    writeSettings({
      hooks: {
        PreToolUse: [
          { matcher: "Write|Edit", hooks: [{ command: "branch-protection --v1" }] },
          { matcher: "Bash", hooks: [{ command: "bash-hook" }] },
          { matcher: "Task", hooks: [{ command: "task-hook" }] },
        ],
      },
    });
    return fs.readFileSync(settingsPath, "utf8");
  }

  function matchers(): string[] {
    const hooks = (JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { hooks?: Record<string, Array<{ matcher: string }>> }).hooks;
    return (hooks?.["PreToolUse"] ?? []).map((g) => g.matcher);
  }

  it("does not take a group that came back in a changed form as spent: refuses naming both commands, and --force then disable never duplicates a group", () => {
    threeGroups();
    const first = gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    if (first.mode !== "remove") throw new Error("expected remove");
    // An apply re-rendered the group in a new form, or another hook shares the matcher: the gate cannot tell.
    const edited = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { hooks: { PreToolUse: unknown[] } };
    edited.hooks.PreToolUse.unshift({ matcher: "Write|Edit", hooks: [{ command: "branch-protection --v2" }] });
    fs.writeFileSync(settingsPath, `${JSON.stringify(edited, null, 2)}\n`);
    const file = fs.readFileSync(settingsPath, "utf8");

    let message = "";
    try {
      gateDisable({ settingsPath, matcher: "Bash", now: T2 });
    } catch (err) {
      expect(err).toBeInstanceOf(GateDisableError);
      message = (err as Error).message;
    }
    expect(message).toContain("`branch-protection --v1`");
    expect(message).toContain("`branch-protection --v2`");
    expect(message).toContain("do not count as back");
    expect(message).toContain(`If the file's group stands in for the snapshot's, run \`harness gate enable --force --settings ${settingsPath}\``);
    // The way that keeps the gate's group when the file's is another hook: the backup has it, plain enable then this.
    expect(message).toContain(`Otherwise make the file hold the snapshot's group (${first.backupPath} has it) and run \`harness gate enable --settings ${settingsPath}\`.`);
    expect(message).toContain("Nothing was changed.");
    expect(message).not.toContain("still missing");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(file);
    expect(liveSnapshotNames(settingsPath)).toEqual([path.basename(first.snapshotPath)]);
    expect(retiredSnapshotNames(settingsPath)).toEqual([]);

    // The way out: --force takes the changed group as back and retires; the disable then starts fresh.
    expect(gateEnable({ settingsPath, force: true }).mode).toBe("already-restored");
    const second = gateDisable({ settingsPath, matcher: "Bash", now: T2 });
    if (second.mode !== "remove") throw new Error("expected remove");
    expect(second.merged).toBe(false);
    const read = readSnapshot(second.snapshotPath);
    if (!read.ok) throw new Error(read.reason);
    expect(read.snapshot.removed.map((r) => (r.group as { matcher: string }).matcher)).toEqual(["Bash"]);
    const on = gateEnable({ settingsPath });
    expect(on.mode).toBe("restored");
    expect(matchers()).toEqual(["Write|Edit", "Bash", "Task"]);
  });

  it("retires a spent snapshot whose groups came back unchanged among other edits, and starts a fresh one", () => {
    threeGroups();
    const first = gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    if (first.mode !== "remove") throw new Error("expected remove");
    const edited = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { hooks: { PreToolUse: unknown[] }; model?: string };
    edited.hooks.PreToolUse.push({ hooks: [{ command: "branch-protection --v1" }], matcher: "Write|Edit" });
    edited.model = "x";
    fs.writeFileSync(settingsPath, `${JSON.stringify(edited, null, 2)}\n`);

    const second = gateDisable({ settingsPath, matcher: "Bash", now: T2 });
    if (second.mode !== "remove") throw new Error("expected remove");
    expect(second.merged).toBe(false);
    expect(second.retired).toEqual([first.snapshotPath.replace(/\.json$/, ".restored.json")]);
    expect(liveSnapshotNames(settingsPath)).toEqual([path.basename(second.snapshotPath)]);
  });

  it("retires a stale version 1 snapshot a released enable left behind after the file was edited, and starts fresh", () => {
    threeGroups();
    const first = gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    if (first.mode !== "remove") throw new Error("expected remove");
    downgradeToVersion1(first.snapshotPath);
    // What a released enable did: put the groups back and leave the snapshot live. Then the file was edited.
    fs.copyFileSync(first.backupPath, settingsPath);
    const edited = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    edited["model"] = "x";
    fs.writeFileSync(settingsPath, `${JSON.stringify(edited, null, 2)}\n`);

    const second = gateDisable({ settingsPath, matcher: "Bash", now: T2 });
    if (second.mode !== "remove") throw new Error("expected remove");
    expect(second.merged).toBe(false);
    expect(retiredSnapshotNames(settingsPath)).toHaveLength(1);
    expect(liveSnapshotNames(settingsPath)).toEqual([path.basename(second.snapshotPath)]);
    const on = gateEnable({ settingsPath });
    expect(on.mode).toBe("restored");
    expect(matchers()).toEqual(["Write|Edit", "Bash", "Task"]);
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf8"))).toMatchObject({ model: "x" });
  });

  it("refuses, writing nothing, while a group of the live snapshot is still missing and the file drifted; --force is the way out", () => {
    threeGroups();
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    gateDisable({ settingsPath, matcher: "Bash", now: T2 });
    // The operator put one group back by hand and changed it; the other is still removed.
    writeSettings({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "bash-hook --by-hand" }] }, { matcher: "Task", hooks: [{ command: "task-hook" }] }] } });
    const file = fs.readFileSync(settingsPath, "utf8");
    const files = fs.readdirSync(tmp).sort();
    const snapBody = fs.readFileSync(path.join(tmp, liveSnapshotNames(settingsPath)[0] ?? ""), "utf8");

    let message = "";
    try {
      gateDisable({ settingsPath, matcher: "Task", now: T3 });
    } catch (err) {
      expect(err).toBeInstanceOf(GateDisableError);
      message = (err as Error).message;
    }
    expect(message).toContain(settingsPath);
    expect(message).toContain(liveSnapshotNames(settingsPath)[0]);
    expect(message).toContain('PreToolUse matcher="Write|Edit"');
    expect(message).toContain("harness gate enable --force");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(file);
    expect(fs.readdirSync(tmp).sort()).toEqual(files);
    expect(fs.readFileSync(path.join(tmp, liveSnapshotNames(settingsPath)[0] ?? ""), "utf8")).toBe(snapBody);

    // The way out named in the refusal works, and then the disable goes through.
    expect(gateEnable({ settingsPath, force: true }).mode).toBe("restored");
    expect(matchers()).toEqual(["Write|Edit", "Bash", "Task"]);
    const again = gateDisable({ settingsPath, matcher: "Task", now: T3 });
    expect(again.mode === "remove" && again.merged).toBe(false);
  });

  it("refuses naming enable --force with the call's --settings when only a removed group is missing", () => {
    threeGroups();
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    // An edit since: a new group, and the removed one is still out of the file.
    writeSettings({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "bash-hook" }] }, { matcher: "Task", hooks: [{ command: "task-hook" }] }, { matcher: "Read", hooks: [{ command: "read-hook" }] }] } });
    let message = "";
    try {
      gateDisable({ settingsPath, matcher: "Task", now: T2 });
    } catch (err) {
      expect(err).toBeInstanceOf(GateDisableError);
      message = (err as Error).message;
    }
    expect(message).toContain("still missing");
    expect(message).not.toContain("do not count as back");
    expect(message).toContain(`Run \`harness gate enable --force --settings ${settingsPath}\`: it puts the missing groups back`);
  });

  it("does not start a second snapshot when the retry finds the live one still describing the file", () => {
    threeGroups();
    gateDisable({ settingsPath, matcher: "Write|Edit", now: T1 });
    const b = gateDisable({ settingsPath, matcher: "Bash", now: T2 });
    if (b.mode !== "remove") throw new Error("expected remove");
    expect(b.merged).toBe(true);
    expect(b.retired).toEqual([]);
    expect(liveSnapshotNames(settingsPath)).toHaveLength(1);
  });

  it("with several legacy live snapshots merges into the newest and leaves the older one live", () => {
    const original = threeGroups();
    const [older, newest] = writeLegacyChain(
      settingsPath,
      { matcher: "Write|Edit", now: T1 },
      { matcher: "Bash", now: T2 },
    );
    const r = gateDisable({ settingsPath, matcher: "Task", now: T3 });
    if (r.mode !== "remove") throw new Error("expected remove");
    expect(r.merged).toBe(true);
    expect(r.snapshotPath).toBe(newest);
    expect(r.retired).toEqual([]);
    expect(liveSnapshotNames(settingsPath)).toEqual([path.basename(older), path.basename(newest)].sort());
    const olderBody = readSnapshot(older);
    if (!olderBody.ok) throw new Error(olderBody.reason);
    expect(olderBody.snapshot.removed).toHaveLength(1);
    const newestBody = readSnapshot(newest);
    if (!newestBody.ok) throw new Error(newestBody.reason);
    expect(newestBody.snapshot.removed.map((g) => (g.group as { matcher: string }).matcher)).toEqual(["Bash", "Task"]);

    // First enable restores the merged newest snapshot and names the one left; the second finishes.
    const one = gateEnable({ settingsPath });
    expect(one.mode).toBe("restored");
    if (one.mode !== "restored") return;
    expect(one.restoredCount).toBe(2);
    expect(one.remaining).toEqual([older]);
    expect(matchers()).toEqual(["Bash", "Task"]);
    const two = gateEnable({ settingsPath });
    expect(two.mode).toBe("restored");
    if (two.mode !== "restored") return;
    expect(two.remaining).toEqual([]);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(original);
  });

  it("a refusal on an older legacy snapshot first retires the spent newer ones it walked past", () => {
    threeGroups();
    const [older, newest] = writeLegacyChain(
      settingsPath,
      { matcher: "Write|Edit", now: T1 },
      { matcher: "Bash", now: T2 },
    );
    // A released enable put the newest snapshot's group back and left the snapshot live; then the file was edited.
    writeSettings({
      model: "x",
      hooks: {
        PreToolUse: [
          { matcher: "Task", hooks: [{ command: "task-hook" }] },
          { matcher: "Bash", hooks: [{ command: "bash-hook" }] },
        ],
      },
    });
    const file = fs.readFileSync(settingsPath, "utf8");
    let message = "";
    try {
      gateDisable({ settingsPath, matcher: "Task", now: T3 });
    } catch (err) {
      expect(err).toBeInstanceOf(GateDisableError);
      message = (err as Error).message;
    }
    const retiredNewest = newest.replace(/\.json$/, ".restored.json");
    expect(message).toContain(older);
    expect(message).toContain('PreToolUse matcher="Write|Edit"');
    expect(message).toContain(`Retired the spent snapshot(s) walked past first (${retiredNewest})`);
    expect(message).toContain("harness gate enable --force");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(file);
    expect(liveSnapshotNames(settingsPath)).toEqual([path.basename(older)]);
    expect(retiredSnapshotNames(settingsPath)).toEqual([path.basename(retiredNewest)]);
    expect(fs.readdirSync(tmp).filter((n) => n.includes(".bak.") && n.includes("T00-00-03"))).toEqual([]);

    // Two commands out: enable --force on the one left, then the disable.
    const forced = gateEnable({ settingsPath, force: true });
    expect(forced.mode).toBe("restored");
    if (forced.mode !== "restored") return;
    expect(forced.remaining).toEqual([]);
    const again = gateDisable({ settingsPath, matcher: "Task", now: T3 });
    expect(again.mode).toBe("remove");
  });

  it("retires a spent newest legacy snapshot and merges into the older one the file still matches", () => {
    threeGroups();
    const [older, newest] = writeLegacyChain(
      settingsPath,
      { matcher: "Write|Edit", now: T1 },
      { matcher: "Bash", now: T2 },
    );
    // The operator put the newest snapshot's group back by hand: the file is back at its pre-disable state.
    writeSettings({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ command: "bash-hook" }] },
          { matcher: "Task", hooks: [{ command: "task-hook" }] },
        ],
      },
    });
    const r = gateDisable({ settingsPath, matcher: "Task", now: T3 });
    if (r.mode !== "remove") throw new Error("expected remove");
    expect(r.retired).toEqual([newest.replace(/\.json$/, ".restored.json")]);
    expect(r.merged).toBe(true);
    expect(r.snapshotPath).toBe(older);
    expect(liveSnapshotNames(settingsPath)).toEqual([path.basename(older)]);
  });

  it("records the settings path and backup as absolute paths when given a relative --settings", () => {
    threeGroups();
    const cwd = process.cwd();
    try {
      process.chdir(tmp);
      const r = gateDisable({ settingsPath: "settings.json", matcher: "Task", now: T1 });
      const merged = gateDisable({ settingsPath: "settings.json", matcher: "Bash", now: T2 });
      if (r.mode !== "remove" || merged.mode !== "remove") throw new Error("expected remove");
      expect(merged.merged).toBe(true);
      process.chdir(cwd);
      const read = readSnapshot(path.resolve(tmp, r.snapshotPath));
      if (!read.ok) throw new Error(read.reason);
      expect(read.snapshot.settingsPath).toBe(path.join(fs.realpathSync(tmp), "settings.json"));
      expect(path.isAbsolute(read.snapshot.settingsBackupPath)).toBe(true);
      expect(read.snapshot.merges?.map((m) => path.isAbsolute(m.settingsBackupPath))).toEqual([true]);
    } finally {
      process.chdir(cwd);
    }
  });

  it("an unreadable live snapshot refusal names the file and says to move it aside and run again", () => {
    threeGroups();
    const bad = path.join(tmp, "harness.gate-disable.2026-01-01T00-00-00.000Z.json");
    fs.writeFileSync(bad, "{ broken");
    expect(() => gateDisable({ settingsPath, matcher: "Task", now: T1 })).toThrow(`Move ${bad} aside`);
  });
});

describe("gateDisable: a `__proto__` event of the hooks map", () => {
  // The settings fixture is written as a JSON string: an object literal
  // cannot carry an own `__proto__` key, and only a parsed file reproduces
  // the shape `JSON.parse` gives the gate.
  const FOREIGN = { matcher: "Bash", hooks: [{ type: "command", command: "/proto-hook" }] };
  const GATED = { matcher: "Edit|Write", hooks: [{ type: "command", command: "harness pack hook pre-tool-use" }] };

  function writtenHookKeys(): { keys: string[]; hooks: Record<string, unknown> } {
    const doc = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { hooks?: Record<string, unknown> };
    return { keys: Object.keys(doc.hooks ?? {}), hooks: doc.hooks ?? {} };
  }

  it("keeps an unmatched __proto__ event in the written file and removes only the matched group beside it", () => {
    fs.writeFileSync(
      settingsPath,
      `{"hooks":{"__proto__":[${JSON.stringify(FOREIGN)}],"PreToolUse":[${JSON.stringify(GATED)}]}}\n`,
    );
    const r = gateDisable({ settingsPath, matcher: "Edit|Write" });
    if (r.mode !== "remove") throw new Error("expected the removal");
    expect(r.removed.map((g) => `${g.event}[${g.index}]`)).toEqual(["PreToolUse[0]"]);
    const written = writtenHookKeys();
    expect(written.keys).toEqual(["__proto__"]);
    expect(written.hooks["__proto__"]).toEqual([FOREIGN]);
  });

  it("removes a matched group of the __proto__ event like any other event's group", () => {
    fs.writeFileSync(
      settingsPath,
      `{"hooks":{"__proto__":[${JSON.stringify(GATED)},${JSON.stringify(FOREIGN)}],"SessionStart":[${JSON.stringify(GATED)}]}}\n`,
    );
    const r = gateDisable({ settingsPath, matcher: "Edit|Write" });
    if (r.mode !== "remove") throw new Error("expected the removal");
    expect(r.removed.map((g) => `${g.event}[${g.index}]`)).toEqual(["SessionStart[0]", "__proto__[0]"]);
    const written = writtenHookKeys();
    expect(written.keys).toEqual(["__proto__"]);
    expect(written.hooks["__proto__"]).toEqual([FOREIGN]);
  });

  it("drops the __proto__ key when the matcher removes all of its groups, as for any other event", () => {
    fs.writeFileSync(settingsPath, `{"hooks":{"__proto__":[${JSON.stringify(GATED)}]}}\n`);
    const r = gateDisable({ settingsPath, matcher: "Edit|Write" });
    if (r.mode !== "remove") throw new Error("expected the removal");
    expect(r.removed.map((g) => `${g.event}[${g.index}]`)).toEqual(["__proto__[0]"]);
    expect(writtenHookKeys().keys).toEqual([]);
  });
});

// The same temp file, at the disable: it is swept before the disable writes its
// backup, its snapshot or the settings file, and the disable keeps its result
// (`sweepStaleTempFiles`, `src/cli/retention.ts`).
describe("gateDisable and the temp file a killed write left", () => {
  it("removes it and keeps its own result", () => {
    writeSettings({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "harness pack hook pre-tool-use" }] }] },
    });
    const stale = plantStaleTempFile(settingsPath);
    const r = gateDisable({ settingsPath, matcher: "Bash" });
    expect(r.mode).toBe("remove");
    expect(fs.existsSync(stale)).toBe(false);
  });

  // `entry` (the file the link leads to) and `settingsPath` (the link) are two
  // directories: a disable sweeps both, so a temp file of either spelling of
  // the settings file goes before the disable writes. Sweeping only one leaves
  // the other.
  it("removes one beside a symlinked settings file and one beside the file it leads to", () => {
    const realDir = path.join(tmp, "dotfiles");
    fs.mkdirSync(realDir, { recursive: true });
    const real = path.join(realDir, "settings.json");
    fs.writeFileSync(
      real,
      `${JSON.stringify(
        { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "harness pack hook pre-tool-use" }] }] } },
        null,
        2,
      )}\n`,
    );
    fs.symlinkSync(real, settingsPath);
    const atLink = plantStaleTempFile(settingsPath);
    const atReal = plantStaleTempFile(real);
    const r = gateDisable({ settingsPath, matcher: "Bash" });
    expect(r.mode).toBe("remove");
    expect(fs.existsSync(atLink)).toBe(false);
    expect(fs.existsSync(atReal)).toBe(false);
  });
});
