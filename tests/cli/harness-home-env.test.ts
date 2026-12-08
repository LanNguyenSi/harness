// $HARNESS_HOME must be an absolute path (src/runtime/home-dir.ts). A relative
// value or one starting with "~" stops every verb that resolves the state root
// with exit 64, names the variable and the received value (control characters
// escaped), and stops the branch-protection hook on its existing failsafe
// refusal; `harness migrate-home` refuses the same way before it plans a move.
// `harness doctor` prints the state root it resolved and the tier that picked
// it. The unit rows of the resolver live in tests/runtime/home-dir.test.ts.
//
// Every control character in these inputs is built from a JS escape, never a
// raw byte (check:no-raw-control-bytes).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../../src/cli/index.js";
import { doctor } from "../../src/cli/doctor/index.js";
import { format } from "../../src/cli/doctor/format.js";
import { migrateHome } from "../../src/cli/migrate-home/index.js";
import { runPackHookBranchProtectionCli } from "../../src/cli/pack/hook-branch-protection.js";
import {
  HARNESS_HOME_DIRNAME,
  HARNESS_HOME_ENV,
  HarnessHomeEnvError,
  LEGACY_HARNESS_HOME_DIRNAME,
  _resetLegacyWarningForTests,
} from "../../src/runtime/home-dir.js";
import { STUB_NPM_BIN_EXEC_UNKNOWN } from "../_helpers/npm-bin-exec.js";

let tmp: string;
let savedCwd: string;
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [HARNESS_HOME_ENV, "HOME", "HARNESS_ALLOW_REAL_GENERATED_DIR"] as const;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-home-env-"));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env[HARNESS_HOME_ENV];
  // The binary sets this flag before run() (src/cli/main.ts); without it the
  // loader refuses to fall back to a real state root before the env value is
  // ever read. HOME points into the temp dir so no row can reach a real one.
  process.env["HOME"] = tmp;
  process.env["HARNESS_ALLOW_REAL_GENERATED_DIR"] = "1";
  // A relative value would resolve against the working directory, so the rows
  // run inside the temp dir: a verb that wrongly accepted one writes there, not
  // into the checkout, and the "nothing was created" rows can see it.
  savedCwd = process.cwd();
  process.chdir(tmp);
  _resetLegacyWarningForTests();
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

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

function capture(): { stream: Writable; output: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString("utf8"));
      cb();
    },
  });
  return { stream, output: () => chunks.join("") };
}

const EXPECTED_RELATIVE = `${HARNESS_HOME_ENV} must be an absolute path, got "state"`;

describe("every verb: an invalid $HARNESS_HOME exits 64 with a message that names it", () => {
  const verbs: Array<[string, string[]]> = [
    ["describe", ["describe"]],
    ["validate", ["validate"]],
    ["doctor", ["doctor", "--shallow"]],
    ["list", ["list", "mcp"]],
    ["diff", ["diff", "--since-apply"]],
    ["export", ["export"]],
    ["init", ["init", "--template", "solo"]],
    ["apply", ["apply"]],
    ["remove", ["remove", "mcp", "x"]],
    ["pack list", ["pack", "list"]],
    ["pack add", ["pack", "add", "branch-protection"]],
    ["pack remove", ["pack", "remove", "branch-protection"]],
    ["pack reseed", ["pack", "reseed", "branch-protection"]],
    ["uninstall", ["uninstall"]],
    ["migrate-home", ["migrate-home"]],
  ];

  it.each(verbs)("%s", async (_name, argv) => {
    process.env[HARNESS_HOME_ENV] = "state";
    const out = await exec(argv);
    expect(out.code).toBe(64);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(EXPECTED_RELATIVE);
    expect(out.stderr.trimEnd().split("\n")).toHaveLength(1);
    // Nothing was created in the working directory, which is the temp dir and the temp home.
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it("adopt", async () => {
    process.env[HARNESS_HOME_ENV] = "state";
    const settings = path.join(tmp, "settings.json");
    fs.writeFileSync(settings, "{}\n");
    const out = await exec(["adopt", settings]);
    expect(out.code).toBe(64);
    expect(out.stderr).toContain(EXPECTED_RELATIVE);
  });

  it("a value starting with ~ exits 64 too, and says why", async () => {
    process.env[HARNESS_HOME_ENV] = "~/harness";
    const out = await exec(["describe"]);
    expect(out.code).toBe(64);
    expect(out.stderr).toContain(`${HARNESS_HOME_ENV} must be an absolute path, got "~/harness"`);
    expect(out.stderr).toContain('a leading "~" is not expanded');
  });

  it("the received value is escaped: one stderr line, no raw control character", async () => {
    process.env[HARNESS_HOME_ENV] = "rel\u001b[31m\nfake\u202e";
    const out = await exec(["describe"]);
    expect(out.code).toBe(64);
    expect(out.stderr).toContain('got "rel\\u001B[31m\\u000Afake\\u202E"');
    expect(out.stderr.trimEnd().split("\n")).toHaveLength(1);
    expect(out.stderr).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
  });

  it("an empty value counts as unset: the verb runs and fails on the missing manifest (66), not on the variable", async () => {
    process.env[HARNESS_HOME_ENV] = "";
    const out = await exec(["describe"]);
    expect(out.code).toBe(66);
    expect(out.stderr).not.toContain(HARNESS_HOME_ENV);
  });

  it("an absolute value is used as written: the verb fails on the missing manifest under it (66)", async () => {
    const root = path.join(tmp, "state");
    process.env[HARNESS_HOME_ENV] = root;
    const out = await exec(["describe"]);
    expect(out.code).toBe(66);
    expect(out.stderr).toContain(path.join(root, "harness.yaml"));
  });
});

describe("harness migrate-home: an invalid $HARNESS_HOME refuses before planning", () => {
  function seedLegacy(): string {
    const legacy = path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME);
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "harness.yaml"), "version: 1\n");
    return legacy;
  }

  it("--apply exits 64 with the resolver's message and moves nothing", async () => {
    const legacy = seedLegacy();
    process.env[HARNESS_HOME_ENV] = "./state";
    const out = await exec(["migrate-home", "--apply"]);
    expect(out.code).toBe(64);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(`${HARNESS_HOME_ENV} must be an absolute path, got "./state"`);
    expect(fs.existsSync(path.join(legacy, "harness.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, HARNESS_HOME_DIRNAME))).toBe(false);
  });

  it("the library throws HarnessHomeEnvError before writing a line or touching the disk", () => {
    const legacy = seedLegacy();
    process.env[HARNESS_HOME_ENV] = "~";
    const stdout = capture();
    const stderr = capture();
    expect(() => migrateHome({ userHome: tmp, apply: true, stdout: stdout.stream, stderr: stderr.stream })).toThrow(
      HarnessHomeEnvError,
    );
    expect(stdout.output()).toBe("");
    expect(stderr.output()).toBe("");
    expect(fs.readdirSync(legacy)).toEqual(["harness.yaml"]);
    expect(fs.existsSync(path.join(tmp, HARNESS_HOME_DIRNAME))).toBe(false);
  });
});

describe("branch-protection hook: an invalid $HARNESS_HOME refuses on the failsafe", () => {
  async function runHook(): Promise<{ exitCode: number; blocked: boolean; diagnostic: string; stdout: string; stderr: string }> {
    const out = capture();
    const err = capture();
    const event = {
      hook_event_name: "PreToolUse",
      session_id: "sess-1",
      tool_name: "Write",
      cwd: tmp,
      tool_input: { file_path: path.join(tmp, "x.ts"), content: "x" },
    };
    const result = await runPackHookBranchProtectionCli({
      stdin: Readable.from([JSON.stringify(event)]),
      stdout: out.stream,
      stderr: err.stream,
    });
    return { ...result, stdout: out.output(), stderr: err.output() };
  }

  it("the tool call is denied and the reason carries the message naming the variable and the value", async () => {
    process.env[HARNESS_HOME_ENV] = "state";
    const run = await runHook();
    expect(run.blocked).toBe(true);
    expect(run.exitCode).toBe(0);
    const env = JSON.parse(run.stdout) as { decision: string; reason: string; hookSpecificOutput: Record<string, string> };
    expect(env.decision).toBe("block");
    expect(env.hookSpecificOutput["permissionDecision"]).toBe("deny");
    expect(env.reason).toMatch(/^branch-protection: refusing Write: the harness manifest could not be loaded \(/);
    expect(env.reason).toContain(EXPECTED_RELATIVE);
    expect(run.diagnostic).toContain(EXPECTED_RELATIVE);
    expect(run.diagnostic).toMatch(/; refusing on failsafe$/);
  });

  it("a control character in the value reaches neither the envelope, the diagnostic nor stderr raw", async () => {
    process.env[HARNESS_HOME_ENV] = "rel\u001b[31m\u0007\u202e";
    const run = await runHook();
    expect(run.blocked).toBe(true);
    expect(run.stdout + run.diagnostic + run.stderr).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
    expect(run.diagnostic).toContain('got "rel\\u001B[31m\\u0007\\u202E"');
  });
});

describe("harness doctor: the resolved state root and the tier that picked it", () => {
  function writeManifest(dir: string): string {
    fs.mkdirSync(dir, { recursive: true });
    const manifest = path.join(dir, "harness.yaml");
    fs.writeFileSync(manifest, "version: 1\nhooks: []\npolicies: []\n");
    return manifest;
  }

  const base = {
    shallow: true,
    pathEnv: "",
    versionProbe: () => null,
    npmBinExec: STUB_NPM_BIN_EXEC_UNKNOWN,
  } as const;

  function stateRootLine(text: string): string[] {
    return text.split("\n").filter((l) => l.trimStart().startsWith("state root:"));
  }

  it("explicit homeDir: tier explicit, one text line in the Manifest section, a field in the JSON", async () => {
    const home = path.join(tmp, "explicit");
    writeManifest(home);
    const report = await doctor({ ...base, homeDir: home, homeOverride: home });
    expect(report.stateRoot).toEqual({ path: home, source: "explicit" });
    const text = format(report);
    expect(stateRootLine(text)).toEqual([`  state root: ${home} (source: explicit)`]);
    expect(text.indexOf("Manifest\n")).toBeLessThan(text.indexOf("state root:"));
    expect(text.indexOf("state root:")).toBeLessThan(text.indexOf("\nTools\n"));
    const parsed = JSON.parse(JSON.stringify(report)) as { stateRoot: { path: string; source: string } };
    expect(parsed.stateRoot).toEqual({ path: home, source: "explicit" });
  });

  it("$HARNESS_HOME: tier env", async () => {
    const home = path.join(tmp, "from-env");
    const manifest = writeManifest(home);
    process.env[HARNESS_HOME_ENV] = home;
    const report = await doctor({ ...base, configPath: manifest, homeOverride: tmp });
    expect(report.stateRoot).toEqual({ path: home, source: "env" });
    expect(stateRootLine(format(report))).toEqual([`  state root: ${home} (source: env)`]);
  });

  it("explicit homeDir and an invalid $HARNESS_HOME: the explicit root wins and the env value is not validated", async () => {
    const home = path.join(tmp, "explicit");
    writeManifest(home);
    process.env[HARNESS_HOME_ENV] = "relative";
    const report = await doctor({ ...base, homeDir: home, homeOverride: home });
    expect(report.stateRoot).toEqual({ path: home, source: "explicit" });
  });

  it("existing ~/.harness/: tier new", async () => {
    const manifest = writeManifest(path.join(tmp, "elsewhere"));
    fs.mkdirSync(path.join(tmp, HARNESS_HOME_DIRNAME), { recursive: true });
    const report = await doctor({ ...base, configPath: manifest, homeOverride: tmp });
    expect(report.stateRoot).toEqual({ path: path.join(tmp, HARNESS_HOME_DIRNAME), source: "new" });
    expect(stateRootLine(format(report))).toEqual([`  state root: ${path.join(tmp, HARNESS_HOME_DIRNAME)} (source: new)`]);
  });

  it("legacy ~/.claude/ with harness state: tier legacy", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const manifest = writeManifest(path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME));
    const report = await doctor({ ...base, configPath: manifest, homeOverride: tmp });
    expect(report.stateRoot).toEqual({ path: path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME), source: "legacy" });
    expect(stateRootLine(format(report))).toEqual([
      `  state root: ${path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME)} (source: legacy)`,
    ]);
  });

  it("nothing on disk: tier default-new", async () => {
    const manifest = writeManifest(path.join(tmp, "elsewhere"));
    const report = await doctor({ ...base, configPath: manifest, homeOverride: tmp });
    expect(report.stateRoot).toEqual({ path: path.join(tmp, HARNESS_HOME_DIRNAME), source: "default-new" });
    expect(stateRootLine(format(report))).toEqual([
      `  state root: ${path.join(tmp, HARNESS_HOME_DIRNAME)} (source: default-new)`,
    ]);
  });

  it("an invalid $HARNESS_HOME stops doctor before any report is built", async () => {
    const manifest = writeManifest(path.join(tmp, "elsewhere"));
    process.env[HARNESS_HOME_ENV] = "relative";
    await expect(doctor({ ...base, configPath: manifest })).rejects.toBeInstanceOf(HarnessHomeEnvError);
  });

  it("the text line escapes control characters of the path; the JSON keeps the raw value", async () => {
    const home = path.join(tmp, "explicit");
    writeManifest(home);
    const report = await doctor({ ...base, homeDir: home, homeOverride: home });
    const evil = { ...report, stateRoot: { path: "/s\u001b[31m\nfake\u202e", source: "env" as const } };
    const text = format(evil);
    const lines = stateRootLine(text);
    expect(lines).toEqual(["  state root: /s\\u001B[31m\\u000Afake\\u202E (source: env)"]);
    expect(text.split("\n").some((l) => l.startsWith("fake"))).toBe(false);
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
    const json = JSON.stringify(evil, null, 2);
    expect(JSON.parse(json).stateRoot.path).toBe("/s\u001b[31m\nfake\u202e");
  });
});
