// The `harness diff` class prints override-layer diagnostics with control
// characters escaped: `--since-apply` prefixes its warnings with
// `warning: ` and plain `--since` with `harness diff: `, and both
// interpolate paths (a locked memory directory path from the lock file, an
// override layer path from the state root). A path is arbitrary text, so an
// embedded newline could forge a second diagnostic line and an ESC could
// write terminal escapes. The CLI must print the visible \uXXXX form while
// the `--json` output and the API result keep the raw value.
// Pattern: tests/cli/apply/apply-warning-escape.test.ts.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { apply, GENERATED_DIRNAME } from "../../src/cli/apply/index.js";
import { diff } from "../../src/cli/diff/index.js";
import { diffSinceApply } from "../../src/cli/diff/since-apply.js";
import { run } from "../../src/cli/index.js";

// Built from escapes only (check:no-raw-control-bytes).
const EVIL = "evil\nwarning: fake\u001b[31m\u001b]8;;x\u0007\u009b";
const ESCAPED = "evil\\u000Awarning: fake\\u001B[31m\\u001B]8;;x\\u0007\\u009B";

function assertNoRawControlChars(captured: string): void {
  expect(captured).not.toContain("\u001b");
  expect(captured).not.toContain("\u0007");
  expect(captured).not.toContain("\u009b");
  expect(captured).not.toContain(`\nwarning: fake\u001b[31m`);
}

let tmpHome: string;
let savedHarnessHome: string | undefined;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-diff-escape-"));
  savedHarnessHome = process.env.HARNESS_HOME;
});

afterEach(() => {
  if (savedHarnessHome === undefined) delete process.env.HARNESS_HOME;
  else process.env.HARNESS_HOME = savedHarnessHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const MEMO_FILE = "---\nname: A\ndescription: a\ntype: user\n---\nv1\n";

describe("harness diff --since-apply escapes control characters in its warnings", () => {
  let manifestPath: string;
  let memDir: string;

  beforeEach(async () => {
    // A locked memory directory whose path carries the payload. With
    // --memory-detail and a `.last-apply` lacking the per-file index,
    // `diffMemoryDirs` warns with exactly that path.
    memDir = path.join(tmpHome, EVIL);
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(memDir, "a.md"), MEMO_FILE);
    manifestPath = path.join(tmpHome, "harness.yaml");
    fs.writeFileSync(
      manifestPath,
      yamlStringify({
        version: 1,
        tools: { mcp: [], cli: [], skills: { enabled: [], source_dirs: [] }, builtin: { known: [] } },
        memory: { directories: [{ path: memDir, scope: "user" }] },
        hooks: [],
        policies: [],
      }),
    );
    await apply({ homeDir: tmpHome });
    const lastApplyPath = path.join(tmpHome, GENERATED_DIRNAME, ".last-apply");
    const record = JSON.parse(fs.readFileSync(lastApplyPath, "utf8")) as { memoryDirs?: unknown };
    delete record.memoryDirs;
    fs.writeFileSync(lastApplyPath, `${JSON.stringify(record, null, 2)}\n`);
    fs.writeFileSync(path.join(memDir, "a.md"), MEMO_FILE.replace("v1", "v2"));
  });

  it("run() diff --since-apply --memory-detail: one warning line, visible escapes, no raw control character", async () => {
    let err = "";
    const code = await run({
      argv: ["diff", "--since-apply", "--memory-detail", "--config", manifestPath],
      stdout: () => {
        /* swallow (the report body is data, out of scope) */
      },
      stderr: (s) => {
        err += s;
      },
    });
    // Memory drift alone exits EX_FAIL for the diff itself; the warning is
    // printed before the exit, so the payload reaches the terminal either way.
    expect(code).toBe(1);
    const warningLines = err.split("\n").filter((line) => line.startsWith("warning:"));
    expect(warningLines).toHaveLength(1);
    expect(warningLines[0]).toContain("no per-file index");
    expect(err).toContain(ESCAPED);
    assertNoRawControlChars(err);
  });

  it("run() diff --since-apply --memory-detail --json: the JSON keeps the raw path", async () => {
    let out = "";
    await run({
      argv: ["diff", "--since-apply", "--memory-detail", "--json", "--config", manifestPath],
      stdout: (s) => {
        out += s;
      },
      stderr: () => {
        /* swallow */
      },
    });
    const parsed = JSON.parse(out) as { memories: { path: string }[] };
    expect(parsed.memories.some((m) => m.path.includes(EVIL))).toBe(true);
  });

  it("diffSinceApply() keeps the raw path in its warnings (the API value is not escaped)", () => {
    const r = diffSinceApply({ configPath: manifestPath, memoryDetail: true });
    expect(r.warnings.some((w) => w.includes(EVIL))).toBe(true);
    expect(r.warnings.some((w) => w.includes("\\u000A"))).toBe(false);
  });
});

describe("harness diff --since escapes control characters in its layer warnings", () => {
  const plainBase = `version: 1
hooks: []
policies: []
tools:
  mcp: []
`;
  const overrideLayer = `grounding:
  evidence_ledger:
    path: /machine/ledger-30.db
`;

  function gitInit(dir: string): void {
    execFileSync("git", ["init", "-q", "-b", "master"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir });
  }

  it("run() diff --since: one `harness diff:` line, visible escapes, no raw control character", async () => {
    // The manifest lives in a committed git repo; the state root (and so
    // the machine override layer) lives outside it, in a directory whose
    // name carries the payload. An outside-repo layer is exactly the case
    // `buildRefManifest` warns about, naming the layer path.
    const repo = path.join(tmpHome, "repo");
    fs.mkdirSync(repo, { recursive: true });
    gitInit(repo);
    const manifestPath = path.join(repo, "harness.yaml");
    fs.writeFileSync(manifestPath, plainBase);
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: repo });
    const evilHome = path.join(tmpHome, EVIL);
    fs.mkdirSync(path.join(evilHome, "machines"), { recursive: true });
    const layerPath = path.join(evilHome, "machines", "default.harness.overrides.yaml");
    fs.writeFileSync(layerPath, overrideLayer);
    process.env.HARNESS_HOME = evilHome;

    let err = "";
    const code = await run({
      argv: ["diff", "--since", "master", "--config", manifestPath],
      stdout: () => {
        /* swallow */
      },
      stderr: (s) => {
        err += s;
      },
    });
    expect(code).toBe(0);
    const warnLines = err.split("\n").filter((line) => line.startsWith("harness diff:"));
    expect(warnLines).toHaveLength(1);
    expect(warnLines[0]).toContain("is not versioned in this repo");
    expect(err).toContain(ESCAPED);
    assertNoRawControlChars(err);
  });

  it("diff() keeps the raw layer path in its warnings (the API value is not escaped)", () => {
    const repo = path.join(tmpHome, "repo2");
    fs.mkdirSync(repo, { recursive: true });
    gitInit(repo);
    const manifestPath = path.join(repo, "harness.yaml");
    fs.writeFileSync(manifestPath, plainBase);
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: repo });
    const evilHome = path.join(tmpHome, EVIL);
    fs.mkdirSync(path.join(evilHome, "machines"), { recursive: true });
    fs.writeFileSync(path.join(evilHome, "machines", "default.harness.overrides.yaml"), overrideLayer);

    const r = diff({ configPath: manifestPath, since: "master", homeDir: evilHome });
    expect(r.warnings.some((w) => w.includes(evilHome))).toBe(true);
    expect(r.warnings.some((w) => w.includes("\\u000A"))).toBe(false);
  });
});
