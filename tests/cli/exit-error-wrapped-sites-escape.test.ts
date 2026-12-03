// Companion to tests/cli/exit-error-sites-escape.test.ts: the exit sites that
// wrap a library error into a HarnessExitError whose message repeats the value
// that error already interpolated, and that had no test of their own, so
// deleting one of those escapes went unnoticed. Each
// test below drives a real route whose message repeats an operator-, argv- or
// file-supplied value, asserts the value renders in its visible \uXXXX form,
// that no raw control byte reaches the output and that no line starts with the
// text a raw LF would have forged.
//
// The payload carriers are: a settings/manifest path segment (the gate and
// uninstall sites name the file they refused), a manifest or lock file whose
// content the schema, the strict parse or the YAML parser quotes back, a git
// ref (argv), and a settings file whose parse error quotes its own text.
//
// Every control character in these inputs is built from a JS escape, never a
// raw byte (check:no-raw-control-bytes).
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli/index.js";
import { gateDisable } from "../../src/cli/gate/disable.js";
import { writeLegacyChain } from "../_helpers/claude-gate-legacy.js";

// BEL, an LF, ESC and a RLO override, as one path segment / name.
const RAW = "ev\u0007il\nfake\u001b[31m\u202e";
// The same value after escapeControlCharsForDisplay (upper-case hex escapes).
const ESC = "ev\\u0007il\\u000Afake\\u001B[31m\\u202E";

const MANIFEST = "version: 1\nhooks: []\npolicies: []\ntools:\n  builtin: { known: [] }\n";
const GATE_SETTINGS = JSON.stringify(
  { hooks: { PreToolUse: [{ matcher: "Write|Edit", hooks: [{ command: "blocker" }] }, { matcher: "Bash", hooks: [{ command: "other" }] }] } },
  null,
  2,
);

interface Out {
  stderr: string;
  stdout: string;
  code: number;
}

async function exec(argv: string[]): Promise<Out> {
  let stderr = "";
  let stdout = "";
  const code = await run({
    argv,
    stdout: (s: string) => {
      stdout += s;
    },
    stderr: (s: string) => {
      stderr += s;
    },
  });
  return { stderr, stdout, code };
}

/** No raw control byte anywhere, and no line beginning with a control char. */
function assertEscaped(stderr: string): void {
  for (const ch of ["\u0007", "\u001b", "\u202e"]) {
    expect(stderr).not.toContain(ch);
    expect(stderr).not.toContain(`\n${ch}`);
  }
}

let tmp: string;
/** A directory whose NAME carries the payload. */
function payloadDir(): string {
  const dir = path.join(tmp, RAW);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-exit-sites-2-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("gate group: the wrapped library errors escape the refused file", () => {
  it("gate disable wraps a GateDisableError with the refused path escaped (:129)", async () => {
    const settings = path.join(payloadDir(), "settings.json");
    fs.writeFileSync(settings, "not json at all\n");
    const r = await exec(["gate", "disable", "--matcher", "Bash", "--settings", settings]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(ESC);
    assertEscaped(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("gate enable wraps a GateEnableError with the refused path escaped (:311)", async () => {
    const dir = payloadDir();
    const settings = path.join(dir, "settings.json");
    fs.writeFileSync(settings, GATE_SETTINGS);
    gateDisable({ settingsPath: settings, matcher: "Bash", now: new Date("2026-01-01T00:00:00.000Z") });
    // A live snapshot exists, so `enable` must read the settings file, and it
    // is no longer JSON: the library error names the path.
    fs.writeFileSync(settings, "not json at all\n");
    const r = await exec(["gate", "enable", "--settings", settings]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(ESC);
    assertEscaped(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("the still-live-snapshots error escapes the target and the snapshot paths (:238)", async () => {
    const dir = payloadDir();
    const settings = path.join(dir, "settings.json");
    fs.writeFileSync(settings, GATE_SETTINGS);
    writeLegacyChain(
      settings,
      { matcher: "Write|Edit", now: new Date("2026-01-01T00:00:00.000Z") },
      { matcher: "Bash", now: new Date("2026-01-02T00:00:00.000Z") },
    );
    const r = await exec(["gate", "enable", "--settings", settings]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("more gate snapshot(s) are still live next to ");
    // The target AND the remaining snapshot names both carry the payload; each
    // renders escaped, so neither breaks the line.
    expect(r.stderr.match(/ev\\u0007il\\u000Afake\\u001B\[31m\\u202E/g)?.length).toBeGreaterThanOrEqual(2);
    assertEscaped(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("the foreign-snapshot note escapes the target and the other file (:344)", async () => {
    const dir = payloadDir();
    const settings = path.join(dir, "settings.json");
    fs.writeFileSync(settings, GATE_SETTINGS);
    // A snapshot taken for ANOTHER settings file in the same directory: this
    // call has none of its own, so the note is the whole error.
    const other = path.join(dir, "settings.local.json");
    fs.writeFileSync(other, GATE_SETTINGS);
    gateDisable({ settingsPath: other, matcher: "Bash", now: new Date("2026-01-01T00:00:00.000Z") });
    const r = await exec(["gate", "enable", "--settings", settings]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("gate snapshot(s) beside ");
    expect(r.stderr.match(/ev\\u0007il\\u000Afake\\u001B\[31m\\u202E/g)?.length).toBeGreaterThanOrEqual(2);
    assertEscaped(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });
});

describe("uninstall wraps an UninstallError with the refused file escaped", () => {
  it("the wrapped message escapes the settings path (:210)", async () => {
    const settings = path.join(payloadDir(), "settings.json");
    fs.writeFileSync(settings, "not json at all\n");
    const r = await exec(["uninstall", "--home", tmp, "--settings", settings]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(ESC);
    assertEscaped(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });
});

describe("pack remove escapes the declared-name list and the tracked-file list", () => {
  it("the available-entries list escapes a file-supplied pack name (:85)", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    // planPackRemove reads the YAML directly (no schema gate on the DECLARED
    // names), so a pack name with an LF reaches the available-entries list.
    fs.writeFileSync(manifest, 'version: 1\npolicy_packs:\n  - { name: "evil\\n\\u0007fake\\u202e", source: builtin }\n');
    const r = await exec(["pack", "remove", "not-declared", "--config", manifest]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Available entries:");
    expect(r.stderr).toContain("  - evil\\u000A\\u0007fake\\u202E");
    assertEscaped(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(3);
  });

  it("the applied-state list escapes a tracked file key with an LF (:133)", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    fs.writeFileSync(manifest, 'version: 1\npolicy_packs:\n  - { name: p, source: builtin }\n');
    const generated = path.join(tmp, "harness.generated");
    fs.mkdirSync(generated);
    // .last-apply is the operator-editable lock: its file keys are file-supplied.
    fs.writeFileSync(
      path.join(generated, ".last-apply"),
      JSON.stringify({
        files: { "policy-packs/p/evil\n\u0007fake\u202e.json": { sha256: "0".repeat(64), content: "x" } },
      }),
    );
    const r = await exec(["pack", "remove", "p", "--config", manifest]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("has applied state present in .last-apply:");
    expect(r.stderr).toContain("  - policy-packs/p/evil\\u000A\\u0007fake\\u202E.json");
    assertEscaped(r.stderr);
    // Header + the (escaped) entry line + the --force sentence: the key's LF
    // added no line.
    expect(r.stderr.split("\n")).toHaveLength(4);
  });
});

describe("diff escapes the git ref and the ref-side parse error", () => {
  let repo: string;
  function newRepo(): string {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-exit-sites-2-git-"));
    for (const args of [["init", "-q", "-b", "master"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"], ["config", "commit.gpgsign", "false"]]) {
      execFileSync("git", args, { cwd: dir });
    }
    return dir;
  }

  beforeEach(() => {
    repo = newRepo();
  });
  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("cannot-read-at-ref escapes the argv ref and git's own text (git.ts:57)", async () => {
    // The ref (argv) is the payload. git rejects it and quotes it back with
    // its raw control characters, so BOTH the ref and git's text carry the
    // payload here. (git silently exits 0 when the payload also carries an
    // ESC, which is why this one value omits it; the LF is the part that
    // would forge a line.)
    fs.writeFileSync(path.join(repo, "harness.yaml"), MANIFEST);
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: repo });
    const r = await exec(["diff", "--since", "ev\u0007il\nfake\u202e", "--config", path.join(repo, "harness.yaml")]);
    expect(r.code).toBe(64);
    expect(r.stderr).toContain("cannot read ");
    expect(r.stderr).toContain(` at git ref "ev\\u0007il\\u000Afake\\u202E"`);
    expect(r.stderr).toContain("invalid object name");
    assertEscaped(r.stderr);
    // The ref's LF and git's own trailing LF are both rendered: one line.
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("the ref-side YAML refusal escapes the parser text that quotes the file (index.ts:40)", async () => {
    // The committed manifest is invalid YAML, so the REF side fails to parse;
    // the parser's message quotes the offending line, control characters
    // included, and its own line breaks are part of that text.
    fs.writeFileSync(path.join(repo, "harness.yaml"), "version: a: b\u0007evil\u001b[31m\u202e\n");
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "bad ref manifest"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "harness.yaml"), MANIFEST);
    const r = await exec(["diff", "--since", "HEAD", "--config", path.join(repo, "harness.yaml")]);
    expect(r.code).toBe(66);
    expect(r.stderr.startsWith("manifest at git ref is not valid YAML: ")).toBe(true);
    expect(r.stderr).toContain("b\\u0007evil\\u001B[31m\\u202E");
    expect(r.stderr).toContain("\\u000A");
    assertEscaped(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });
});

describe("loader escapes the override-layer path in a layer-shape refusal", () => {
  it("the layer-shape error escapes the layer path the state root supplies (:196)", async () => {
    // The state root (HARNESS_HOME) is the payload carrier: it is joined into
    // the project layer's path, which the merge error quotes back.
    const home = path.join(tmp, "home");
    fs.mkdirSync(home);
    const stateRoot = path.join(home, RAW);
    const layerDir = path.join(stateRoot, "projects", "proj");
    fs.mkdirSync(layerDir, { recursive: true });
    fs.writeFileSync(path.join(layerDir, "harness.overrides.yaml"), "- a\n- b\n");
    const manifest = path.join(home, "harness.yaml");
    fs.writeFileSync(manifest, MANIFEST);
    const previous = process.env["HARNESS_HOME"];
    process.env["HARNESS_HOME"] = stateRoot;
    let r: Out;
    try {
      r = await exec(["validate", "--config", manifest, "--project", "proj"]);
    } finally {
      if (previous === undefined) delete process.env["HARNESS_HOME"];
      else process.env["HARNESS_HOME"] = previous;
    }
    expect(r.code).toBe(66);
    expect(r.stderr).toContain("an override layer must be a mapping");
    expect(r.stderr).toContain(ESC);
    assertEscaped(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });
});

describe("adopt escapes the JSON parse error that quotes the settings file", () => {
  it("the not-valid-JSON message escapes the path and the parser text (:147)", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    fs.writeFileSync(manifest, MANIFEST);
    const settings = path.join(payloadDir(), "settings.json");
    // Node's JSON parser quotes the offending token AND a snippet of the line
    // in its message, so the file's control characters reach the message.
    fs.writeFileSync(settings, `{ "hooks": \u001b[31m\u202e }\n`);
    const r = await exec(["adopt", settings, "--config", manifest]);
    expect(r.code).toBe(1);
    expect(r.stderr.startsWith("cannot adopt: ")).toBe(true);
    expect(r.stderr).toContain("is not valid JSON: ");
    // The path carries BEL + LF + ESC + RLO, the parse error ESC + RLO.
    expect(r.stderr).toContain(ESC);
    expect(r.stderr).toContain("\\u001B[31m\\u202E");
    assertEscaped(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });
});
