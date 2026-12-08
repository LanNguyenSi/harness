// A retention warning that `apply` collects before a later write throws is
// not lost: (a) in `--json` mode the target backup's prune warning is
// buffered and flushed to the CLI's injected stderr when the apply throws
// (on success the buffer is dropped, the result's `warnings` carries the
// line); (b) the Codex install's snapshot warnings (the unreadable-snapshot
// line and the retire's prune line) reach the same stderr as they happen, in
// prose and in `--json`, when the lock write after the install fails, and
// are printed exactly once when it does not. The write failure is a mock of
// `node:fs` whose `renameSync` refuses a destination while
// `hoisted.failRenameTo` lists it (a spy on the module namespace is not
// possible in ESM). Both writes are `atomicWriteFile` (temp file plus rename).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { EX_OK } from "../../../src/cli/exit-codes.js";
import { run } from "../../../src/cli/index.js";

const hoisted = vi.hoisted(() => ({ failRenameTo: [] as string[] }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync = (from: import("node:fs").PathLike, to: import("node:fs").PathLike): void => {
    if (hoisted.failRenameTo.includes(String(to))) {
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    }
    actual.renameSync(from, to);
  };
  return { ...actual, renameSync, default: { ...actual, renameSync } };
});

const stampOf = (n: number): string => `2026-03-0${n}T08-00-00.000Z`;
/** The stamp form of a Codex install backup (`config.toml.harness-backup-<stamp>`). */
const installStampOf = (n: number): string => `2026-03-0${n}T08-00-00-000Z`;

type Captured = { stdout: string; stderr: string; thrown: unknown; code: number | undefined };

async function cli(...argv: string[]): Promise<Captured> {
  let stdout = "";
  let stderr = "";
  try {
    const code = await run({
      argv,
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
    });
    return { stdout, stderr, thrown: undefined, code };
  } catch (err) {
    return { stdout, stderr, thrown: err, code: undefined };
  }
}

const warningLines = (stderr: string): string[] => stderr.split("\n").filter((l) => l.startsWith("warning:"));

let tmpHome: string;
let manifestPath: string;
let dir: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-apply-warn-json-codex-"));
  manifestPath = path.join(tmpHome, "harness.yaml");
  dir = path.join(tmpHome, "cfg");
  fs.mkdirSync(dir);
});

afterEach(() => {
  hoisted.failRenameTo = [];
  vi.restoreAllMocks();
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function writeManifest(command?: string): void {
  fs.writeFileSync(
    manifestPath,
    yamlStringify({
      version: 1,
      tools: { mcp: [], cli: [], skills: { enabled: [], source_dirs: [] }, builtin: { known: [] } },
      memory: { directories: [] },
      hooks:
        command === undefined
          ? []
          : [{ name: "shell-guard", event: "PreToolUse", match: "Bash", command, blocking: "hard", budget_ms: 2000 }],
      policies: [],
      policy_packs: [],
    }),
  );
}

describe("apply --target --json: the backup prune's warning survives a later write failure", () => {
  let target: string;

  const applyTarget = (...extra: string[]): Promise<Captured> =>
    cli("apply", "--config", manifestPath, "--target", target, "--force", ...extra);

  beforeEach(async () => {
    writeManifest();
    target = path.join(dir, "settings.json");
    fs.writeFileSync(target, '{"hand": 1}\n');
    expect((await applyTarget()).code).toBe(EX_OK);
    for (let n = 1; n <= 6; n++) fs.writeFileSync(path.join(dir, `settings.json.bak.${stampOf(n)}`), "old\n");
    fs.writeFileSync(path.join(dir, "harness.gate-disable.2026-03-07T09-00-00.000Z.json"), "{ not json\n");
    fs.writeFileSync(target, '{"hand": 2}\n');
  });

  it("flushes the buffered line to the injected stderr once, with empty stdout, and fails", async () => {
    hoisted.failRenameTo = [target];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let out: Captured;
    try {
      out = await applyTarget("--json");
    } finally {
      spy.mockRestore();
    }
    expect(out.code === EX_OK).toBe(false);
    const lines = warningLines(out.stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("no backup was removed");
    expect(out.stdout).toBe("");
    expect(spy).not.toHaveBeenCalled();
  });

  it("without a failure keeps the line in `warnings` only: one JSON object on stdout, no `warning:` on stderr", async () => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let out: Captured;
    try {
      out = await applyTarget("--json");
    } finally {
      spy.mockRestore();
    }
    expect(out.code).toBe(EX_OK);
    const parsed = JSON.parse(out.stdout) as { warnings: string[] };
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toContain("no backup was removed");
    expect(out.stderr).not.toContain("warning:");
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("apply --runtime codex --install: the install's warnings survive a failing lock write", () => {
  let codexConfig: string;
  let lockPath: string;

  const installArgs = (...extra: string[]): string[] => [
    "apply",
    "--config",
    manifestPath,
    "--runtime",
    "codex",
    "--install",
    "--codex-config",
    codexConfig,
    ...extra,
  ];

  /** A live gate snapshot of the config, re-rendered hooks, six dated backups and an unreadable snapshot: the install retires the snapshot and its prune warns. */
  async function seedRetireWarning(withUnreadableSnapshot: boolean): Promise<void> {
    writeManifest("/usr/bin/true one");
    expect((await cli(...installArgs())).code).toBe(EX_OK);
    const off = await cli("gate", "disable", "--runtime", "codex", "--config", codexConfig, "--matcher", "Bash");
    expect(off.code).toBe(EX_OK);
    for (let n = 1; n <= 6; n++) fs.writeFileSync(path.join(dir, `config.toml.bak.${stampOf(n)}`), "old\n");
    fs.writeFileSync(path.join(dir, "harness.gate-disable.2026-03-07T09-00-00.000Z.json"), "{ not json\n");
    if (withUnreadableSnapshot) {
      fs.writeFileSync(path.join(dir, "harness.gate-disable-codex.2026-03-07T09-30-00.000Z.json"), "{ not json\n");
    }
    writeManifest("/usr/bin/true two");
  }

  beforeEach(() => {
    codexConfig = path.join(dir, "config.toml");
    fs.writeFileSync(codexConfig, 'model = "gpt-5.5"\n');
    lockPath = path.join(tmpHome, "harness.lock");
  });

  it.each([
    ["prose", [] as string[], false],
    ["--json", ["--json"], false],
    ["prose, with an unreadable snapshot", [] as string[], true],
    ["--json, with an unreadable snapshot", ["--json"], true],
  ])("%s: every snapshot warning is on the injected stderr exactly once when the lock write fails", async (_mode, extra, unreadable) => {
    await seedRetireWarning(unreadable);
    hoisted.failRenameTo = [lockPath];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let out: Captured;
    try {
      out = await cli(...installArgs(...extra));
    } finally {
      spy.mockRestore();
    }
    expect(out.code === EX_OK).toBe(false);
    const lines = warningLines(out.stderr);
    expect(lines.filter((l) => l.includes("no backup was removed"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("the Codex gate snapshot") && l.includes("cannot be read"))).toHaveLength(
      unreadable ? 1 : 0,
    );
    expect(lines).toHaveLength(unreadable ? 2 : 1);
    if (extra.includes("--json")) expect(out.stdout).toBe("");
    expect(spy).not.toHaveBeenCalled();
  });

  it("prose mode, no failure: every snapshot warning (unreadable snapshot and retire prune) is printed exactly once", async () => {
    await seedRetireWarning(true);
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let out: Captured;
    try {
      out = await cli(...installArgs());
    } finally {
      spy.mockRestore();
    }
    expect(out.code).toBe(EX_OK);
    const lines = warningLines(out.stderr);
    expect(lines.filter((l) => l.includes("the Codex gate snapshot") && l.includes("cannot be read"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("no backup was removed"))).toHaveLength(1);
    expect(new Set(lines).size).toBe(lines.length);
    expect(spy).not.toHaveBeenCalled();
  });

  it("--json mode, no failure: the lines are in `snapshotWarnings` only, nothing on stderr", async () => {
    await seedRetireWarning(true);
    const out = await cli(...installArgs("--json"));
    expect(out.code).toBe(EX_OK);
    const parsed = JSON.parse(out.stdout) as { codexConfigInstall: { snapshotWarnings: string[] } };
    expect(parsed.codexConfigInstall.snapshotWarnings).toHaveLength(2);
    expect(out.stderr).not.toContain("warning:");
  });

  it("a failed retire's line and the install's own dated-backup prune line reach the stderr when the lock write fails", async () => {
    // The retire fails (its move-aside rename is refused) and is a warning, not a failure.
    writeManifest("/usr/bin/true one");
    expect((await cli(...installArgs())).code).toBe(EX_OK);
    expect((await cli("gate", "disable", "--runtime", "codex", "--config", codexConfig, "--matcher", "Bash")).code).toBe(EX_OK);
    const live = fs.readdirSync(dir).filter((n) => n.startsWith("harness.gate-disable-codex.") && n.endsWith(".json"));
    expect(live).toHaveLength(1);
    const snap = path.join(dir, live[0]!);
    writeManifest("/usr/bin/true two");
    hoisted.failRenameTo = [snap.replace(/\.json$/, ".superseded.json"), lockPath];
    const out = await cli(...installArgs());
    expect(out.code === EX_OK).toBe(false);
    const lines = warningLines(out.stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("the config was installed, but cannot retire the snapshot");
  });

  it("the install's own dated-backup prune line reaches the stderr when the lock write fails", async () => {
    writeManifest("/usr/bin/true one");
    expect((await cli(...installArgs())).code).toBe(EX_OK);
    for (let n = 1; n <= 6; n++) fs.writeFileSync(path.join(dir, `config.toml.harness-backup-${installStampOf(n)}`), "old\n");
    fs.writeFileSync(path.join(dir, "harness.gate-disable.2026-03-07T09-00-00.000Z.json"), "{ not json\n");
    writeManifest("/usr/bin/true two");
    hoisted.failRenameTo = [lockPath];
    const out = await cli(...installArgs());
    expect(out.code === EX_OK).toBe(false);
    const lines = warningLines(out.stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("no backup was removed");
  });
});
