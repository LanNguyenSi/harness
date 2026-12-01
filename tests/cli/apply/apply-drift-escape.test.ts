// The apply print block of `harness apply` prints the lock-drift lines and
// the restart hints with control characters escaped. A drift line names the
// locked asset path, which is operator- or manifest-authored text (a locked
// path arrives in `harness.lock`, one JSON entry per line), so an
// unescaped newline in one could forge a second `asset drift detected:`
// line and an ESC could write terminal escapes. The restart hints are fixed
// strings today; the site escapes them the same way so a future hint that
// carries text cannot regress this. The `ApplyResult` and the `--json`
// output keep the raw path (apply-warning-escape.test.ts pins the raw
// `--json` warnings path). Pattern: tests/cli/apply/apply-warning-escape.test.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { GENERATED_DIRNAME, SETTINGS_BASENAME, apply } from "../../../src/cli/apply/index.js";
import { run } from "../../../src/cli/index.js";
import {
  LOCK_BASENAME,
  computeAssetEntry,
  readLock,
  writeLock,
  type LockEntry,
} from "../../../src/io/harness-lock.js";
import { RESTART_HINT_HOOKS } from "../../../src/io/restart-hints.js";

// Built from escapes only (check:no-raw-control-bytes).
const EVIL = "evil\nwarning: fake\u001b[31m\u001b]8;;x\u0007\u009b";
const ESCAPED = "evil\\u000Awarning: fake\\u001B[31m\\u001B]8;;x\\u0007\\u009B";

let tmpHome: string;
let manifestPath: string;
let lockPath: string;
let hookScript: string;

function writeManifest(extraHooks: unknown[] = []): void {
  fs.writeFileSync(
    manifestPath,
    yamlStringify({
      version: 1,
      tools: { mcp: [], cli: [], skills: { enabled: [], source_dirs: [] }, builtin: { known: [] } },
      memory: { directories: [] },
      hooks: [
        { name: "clean", event: "SessionStart", command: hookScript, blocking: false, budget_ms: 30000 },
        ...extraHooks,
      ],
      policies: [],
    }),
  );
}

/** Adds one locked entry with a control-character path to the lock file, as
 * the "previous apply" would have left it: a vanished memory directory
 * (`reason: missing`) or a stale hash of an existing file (`modified`). */
function injectLockedPath(p: string, kind: "missing" | "modified"): void {
  const entries = readLock(lockPath) ?? [];
  const entry: LockEntry =
    kind === "missing"
      ? { kind: "memory-dir", path: p, sha256: "0".repeat(64), file_count: 1 }
      : { ...computeAssetEntry(p), sha256: "0".repeat(64) };
  writeLock(lockPath, [...entries, entry]);
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-drift-escape-"));
  manifestPath = path.join(tmpHome, "harness.yaml");
  lockPath = path.join(tmpHome, LOCK_BASENAME);
  hookScript = path.join(tmpHome, "clean.sh");
  fs.writeFileSync(hookScript, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(hookScript, 0o755);
  writeManifest();
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

async function runApply(extraArgs: string[] = []): Promise<{ err: string; code: number }> {
  let err = "";
  const code = await run({
    argv: ["apply", "--config", manifestPath, ...extraArgs],
    stdout: () => {
      /* swallow */
    },
    stderr: (s) => {
      err += s;
    },
  });
  return { err, code };
}

describe("harness apply escapes control characters in its drift and hint lines", () => {
  it("run() apply with a vanished locked path: one drift line, visible escapes", async () => {
    await apply({ homeDir: tmpHome });
    injectLockedPath(path.join(tmpHome, EVIL), "missing");
    const { err, code } = await runApply();
    expect(code).toBe(0);
    const driftLines = err.split("\n").filter((line) => line.startsWith("asset drift detected:"));
    expect(driftLines).toHaveLength(1);
    const line = driftLines[0]!;
    expect(line).toContain(" missing since last apply");
    expect(line).toContain(ESCAPED);
    expect(line).not.toContain("\u001b");
    expect(line).not.toContain("\u0007");
    expect(line).not.toContain("\u009b");
    expect(err).not.toContain(`\nwarning: fake\u001b[31m`);
  });

  it("run() apply --strict-lock with a stale locked path: one drift line, visible escapes, exit 1", async () => {
    const stale = path.join(tmpHome, EVIL);
    fs.writeFileSync(stale, "v1\n");
    await apply({ homeDir: tmpHome });
    injectLockedPath(stale, "modified");
    const { err, code } = await runApply(["--strict-lock"]);
    expect(code).toBe(1);
    const driftLines = err.split("\n").filter((line) => line.startsWith("asset drift detected:"));
    expect(driftLines).toHaveLength(1);
    const line = driftLines[0]!;
    expect(line).toContain(" changed since last apply");
    expect(line).toContain(ESCAPED);
    expect(line).not.toContain("\u001b");
    expect(line).not.toContain("\u009b");
    expect(err).not.toContain(`\nwarning: fake\u001b[31m`);
  });

  it("run() apply --strict-lock with a VANISHED locked path: the refuse-branch missing line is escaped", async () => {
    // The --strict-lock refuse branch prints its own `missing` line (the
    // other two cases pin the post-apply loop's `missing` and the
    // refuse branch's `changed`), so this combination gets its own case.
    await apply({ homeDir: tmpHome });
    injectLockedPath(path.join(tmpHome, EVIL), "missing");
    const { err, code } = await runApply(["--strict-lock"]);
    expect(code).toBe(1);
    const driftLines = err.split("\n").filter((line) => line.startsWith("asset drift detected:"));
    expect(driftLines).toHaveLength(1);
    const line = driftLines[0]!;
    expect(line).toContain(" missing since last apply");
    expect(line).toContain(ESCAPED);
    expect(line).not.toContain("\u001b");
    expect(line).not.toContain("\u0007");
    expect(line).not.toContain("\u009b");
    expect(err).not.toContain(`\nwarning: fake\u001b[31m`);
  });

  it("run() apply without --strict-lock and a CHANGED locked path: the post-apply loop line is escaped", async () => {
    // The acknowledgement path (drift reported, apply proceeds) prints
    // its own `changed` line from the post-apply loop, separate from the
    // refuse branch's.
    const stale = path.join(tmpHome, EVIL);
    fs.writeFileSync(stale, "v1\n");
    await apply({ homeDir: tmpHome });
    injectLockedPath(stale, "modified");
    const { err, code } = await runApply();
    expect(code).toBe(0);
    const driftLines = err.split("\n").filter((line) => line.startsWith("asset drift detected:"));
    expect(driftLines).toHaveLength(1);
    const line = driftLines[0]!;
    expect(line).toContain(" changed since last apply");
    expect(line).toContain(ESCAPED);
    expect(line).not.toContain("\u001b");
    expect(line).not.toContain("\u0007");
    expect(line).not.toContain("\u009b");
    expect(err).not.toContain(`\nwarning: fake\u001b[31m`);
  });

  it("apply() keeps the raw locked path in result.lockDrift (the API value is not escaped)", async () => {
    const evil = path.join(tmpHome, EVIL);
    await apply({ homeDir: tmpHome });
    injectLockedPath(evil, "missing");
    const r = await apply({ homeDir: tmpHome });
    const drifted = r.lockDrift.find((d) => d.entry.path.includes(EVIL));
    expect(drifted).toBeDefined();
    expect(drifted?.reason).toBe("missing");
    expect(drifted?.entry.path).not.toContain("\\u000A");
  });

  it("run() apply with a hand-edited generated file: the drift header names the control-character path escaped", async () => {
    // `drift detected in <path>:` names the generated file, whose directory
    // is the home the operator passed, so an LF there could forge a second
    // header line. Only the header is escaped; the diff body it prints next
    // is the file content and stays raw.
    const evilHome = path.join(tmpHome, EVIL);
    fs.mkdirSync(evilHome, { recursive: true });
    const evilManifest = path.join(evilHome, "harness.yaml");
    fs.copyFileSync(manifestPath, evilManifest);
    await apply({ homeDir: evilHome, configPath: evilManifest });
    const generatedDir = path.join(evilHome, GENERATED_DIRNAME);
    // A hand edit of the generated settings file (the same shape
    // apply.test.ts's drift test uses): content neither expected nor
    // last-applied, so the verdict is `drift-refuse`.
    fs.writeFileSync(path.join(generatedDir, SETTINGS_BASENAME), '{"hand_edited": true}\n');

    let err = "";
    const code = await run({
      argv: ["apply", "--config", evilManifest],
      stdout: () => {
        /* swallow */
      },
      stderr: (s) => {
        err += s;
      },
    });
    expect(code).toBe(1);
    const headers = err.split("\n").filter((line) => line.startsWith("drift detected in "));
    expect(headers).toHaveLength(1);
    const line = headers[0]!;
    expect(line.endsWith(":")).toBe(true);
    expect(line).toContain(ESCAPED);
    expect(line).not.toContain("\u001b");
    expect(line).not.toContain("\u0007");
    expect(line).not.toContain("\u009b");
    expect(err).not.toContain(`\nwarning: fake\u001b[31m`);
  });

  it("run() apply prints each restart hint as one line, escaping the fixed text unchanged", async () => {
    await apply({ homeDir: tmpHome });
    // A hooks-section change on the next apply emits the hooks restart hint.
    const hookScript2 = path.join(tmpHome, "clean2.sh");
    fs.writeFileSync(hookScript2, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(hookScript2, 0o755);
    writeManifest([
      { name: "second", event: "SessionStart", command: hookScript2, blocking: false, budget_ms: 30000 },
    ]);
    const { err, code } = await runApply();
    expect(code).toBe(0);
    const hintLines = err.split("\n").filter((line) => line.startsWith("restart hint:"));
    expect(hintLines).toEqual([`restart hint: ${RESTART_HINT_HOOKS}`]);
  });
});
