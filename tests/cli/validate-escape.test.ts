// `harness validate` prints every diagnostic on its own line through
// `formatReport` (src/cli/validate/index.ts). Each diagnostic's `path` and
// `message` are manifest-, lock- or schema-authored text: an MCP / CLI / hook
// entry name, a skills.required name, a builtin the runtime advertises, a
// policy-pack name or config key, a zod issue path or a message quoting a
// rejected key, a lock-drift asset path -- each any non-empty string by schema.
// A control character left raw in one could recolour the operator's terminal
// (ESC), reorder the rest of the line (the U+202E override) or, with an
// embedded LF, forge a second report line at the run() print site (which keeps
// LF as a separator). `formatReport` escapes each value once with
// `escapeControlCharsForDisplay`, so every diagnostic stays one visible line.
//
// `--json` keeps the raw values (JSON escapes on its own), and `harness add`
// escapes the one error site that interpolates a diagnostic itself. `escape-
// ControlCharsForDisplay` is idempotent, so the add site is single-escaped,
// never doubled.
//
// Every control character here is built from a JS escape, never a raw byte
// (check:no-raw-control-bytes). The expected visible forms are literal
// backslash sequences: "\\u000A" in this source is the six characters
// backslash-u-0-0-0-A.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { buildProgram, run } from "../../src/cli/index.js";
import { add } from "../../src/cli/add/index.js";
import { HarnessExitError } from "../../src/cli/exit-codes.js";
import {
  formatReport,
  validate,
  type ValidateOptions,
  type ValidateResult,
} from "../../src/cli/validate/index.js";
import { fmtDiagnostic } from "../../src/cli/validate/types.js";
import { escapeControlCharsForDisplay } from "../../src/io/display-text.js";
import { writeLock } from "../../src/io/harness-lock.js";

// The hostile payload: ESC (colour / terminal escapes), LF (line forgery) and
// U+202E (right-to-left override, reorders the rest of the line on screen).
const EVIL = "x\u001b\u000a\u202ey";
// Its display form after escapeControlCharsForDisplay: the same characters
// rendered as the six-character \uXXXX escapes.
const VIS = "x\\u001B\\u000A\\u202Ey";
// The control class escapeControlCharsForDisplay neutralises, mirrored here so
// the assertions can scan for a leak independently of the implementation.
const CONTROL_CLASS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** Every control character of `s` except the LF line separators it prints. */
function leakedControls(s: string): string[] {
  const leaked: string[] = [];
  for (const ch of s) {
    if (ch !== "\n" && CONTROL_CLASS.test(ch)) leaked.push(ch);
  }
  return leaked;
}

let cleanups: Array<() => void> = [];
let home: string;

function writeManifest(files: Record<string, string>): string {
  home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-validate-escape-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const [rel, contents] of Object.entries(files)) {
    const full = path.join(home, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents, "utf8");
  }
  return path.join(home, "harness.yaml");
}

/** Manifest text from an object, so a hostile key/value round-trips with no raw byte in this file. */
function yaml(obj: unknown): string {
  return yamlStringify(obj);
}

/** Run the real validate pipeline and render the prose report. */
function reportOf(opts: ValidateOptions): { report: string; result: ValidateResult } {
  const result = validate({ homeDir: home, ...opts });
  return { report: formatReport(result), result };
}

const NOOP_PROBES = { versionProbe: () => null, builtinRuntimeProbe: () => [] as string[] };

beforeEach(() => {
  cleanups = [];
});
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

describe("validate report escapes each diagnostic source on one line", () => {
  it("a zod issue message that quotes a hostile top-level key stays one line", () => {
    const configPath = writeManifest({ "harness.yaml": yaml({ version: 1, [EVIL]: 1 }) });
    const { report, result } = reportOf({ configPath, ...NOOP_PROBES });
    expect(result.errorCount).toBeGreaterThan(0);
    // The rejected key reaches the message verbatim, so it is escaped there.
    expect(report).toContain(VIS);
    expect(leakedControls(report)).toEqual([]);
    // <root> path (a top-level key) + blank + summary + trailing newline.
    expect(report.split("\n")).toHaveLength(result.diagnostics.length + 3);
    expect(report.split("\n")[0]!.startsWith("ERROR  <root>: ")).toBe(true);
  });

  it("a zod issue whose PATH carries a hostile MCP env key stays one line", () => {
    const configPath = writeManifest({
      "harness.yaml": yaml({
        version: 1,
        tools: { mcp: [{ name: "m", command: "x", env: { [EVIL]: 5 } }] },
        hooks: [],
        policies: [],
      }),
    });
    const { report, result } = reportOf({ configPath, ...NOOP_PROBES });
    expect(result.errorCount).toBeGreaterThan(0);
    expect(leakedControls(report)).toEqual([]);
    const line = report.split("\n")[0]!;
    expect(line.startsWith(`ERROR  tools.mcp.0.env.${VIS}: `)).toBe(true);
  });

  it("a removed-key warning whose note interpolates a hostile policy name stays one line", () => {
    // `policies` is a removed manifest path; its warning note lists each
    // policy `name`, so a control character in a name reaches the message.
    const configPath = writeManifest({ "harness.yaml": yaml({ version: 1, policies: [{ name: EVIL }] }) });
    const { report } = reportOf({ configPath, ...NOOP_PROBES });
    expect(report).toContain(VIS);
    expect(leakedControls(report)).toEqual([]);
    const line = report.split("\n").find((l) => l.startsWith("WARN  policies: "));
    expect(line).toBeDefined();
  });

  it("a layer warning whose text interpolates a hostile hook name stays one line", () => {
    // `bash_match` is a removed per-hook field; its warning names the hook,
    // and the strip runs on the override layer (the loader's layer warnings).
    const configPath = writeManifest({
      "harness.yaml": yaml({
        version: 1,
        hooks: [{ name: EVIL, event: "SessionStart", command: "true", blocking: false, bash_match: ["x"] }],
        policies: [],
      }),
    });
    const { report } = reportOf({ configPath, ...NOOP_PROBES });
    expect(report).toContain(VIS);
    expect(leakedControls(report)).toEqual([]);
    const line = report.split("\n").find((l) => l.startsWith("WARN  hooks[0]: "));
    expect(line).toBeDefined();
  });

  it("a lock-drift diagnostic whose asset PATH is hostile stays one line", () => {
    const configPath = writeManifest({ "harness.yaml": yaml({ version: 1 }) });
    const hostile = path.join(home, `${EVIL}.sh`);
    writeLock(path.join(home, "harness.lock"), [
      { kind: "asset", path: hostile, sha256: "0".repeat(64) },
    ]);
    const { report, result } = reportOf({ configPath, checkLock: true, ...NOOP_PROBES });
    expect(result.warningCount).toBeGreaterThan(0);
    expect(leakedControls(report)).toEqual([]);
    // The hostile asset path is the tail of the (clean) lock-file directory.
    const line = report.split("\n").find((l) => l.startsWith("WARN  ") && l.includes(`${VIS}.sh: asset `));
    expect(line).toBeDefined();
  });

  it("checkMcp: a hostile tool name in the PATH stays one line (message has no control)", () => {
    const configPath = writeManifest({
      "harness.yaml": yaml({
        version: 1,
        tools: { mcp: [{ name: EVIL, command: ["/nonexistent-harness-zzz/cmd"] }] },
        hooks: [],
        policies: [],
      }),
    });
    const { report, result } = reportOf({ configPath, pathEnv: "/nonexistent", ...NOOP_PROBES });
    expect(result.errorCount).toBe(1);
    expect(leakedControls(report)).toEqual([]);
    const line = report.split("\n")[0]!;
    expect(line.startsWith(`ERROR  tools.mcp[${VIS}].command: path does not exist: `)).toBe(true);
  });

  it("checkCli: hostile tool name and binary (PATH and message) stay one line", () => {
    const configPath = writeManifest({
      "harness.yaml": yaml({
        version: 1,
        tools: { cli: [{ name: EVIL, binary: EVIL, required: true }] },
        hooks: [],
        policies: [],
      }),
    });
    const { report, result } = reportOf({ configPath, pathEnv: "/nonexistent", ...NOOP_PROBES });
    expect(result.errorCount).toBe(1);
    expect(leakedControls(report)).toEqual([]);
    const line = report.split("\n")[0]!;
    expect(line.startsWith(`ERROR  tools.cli[${VIS}].binary: required binary not found: `)).toBe(true);
  });

  it("checkSkills: a hostile required skill name in the PATH stays one line", () => {
    const configPath = writeManifest({
      "harness.yaml": yaml({
        version: 1,
        tools: { skills: { enabled: [EVIL], required: [EVIL], source_dirs: [home] } },
        hooks: [],
        policies: [],
      }),
    });
    const { report, result } = reportOf({ configPath, ...NOOP_PROBES });
    expect(result.errorCount).toBe(1);
    expect(leakedControls(report)).toEqual([]);
    const line = report.split("\n")[0]!;
    expect(line.startsWith(`ERROR  tools.skills.required[${VIS}]: `)).toBe(true);
  });

  it("checkHooks: a hostile hook name and rooted command (PATH and message) stay one line", () => {
    const missing = path.join(home, EVIL);
    const configPath = writeManifest({
      "harness.yaml": yaml({
        version: 1,
        hooks: [{ name: EVIL, event: "SessionStart", command: missing, blocking: false }],
        policies: [],
      }),
    });
    const { report, result } = reportOf({ configPath, ...NOOP_PROBES });
    expect(result.errorCount).toBe(1);
    expect(leakedControls(report)).toEqual([]);
    const line = report.split("\n")[0]!;
    expect(line.startsWith(`ERROR  hooks[${VIS}].command: path does not exist: `)).toBe(true);
  });

  it("checkBuiltinDrift: a hostile advertised builtin in the MESSAGE stays one line (PATH is fixed)", () => {
    const configPath = writeManifest({
      "harness.yaml": yaml({ version: 1, tools: { builtin: { known: [] } }, hooks: [], policies: [] }),
    });
    const { report, result } = reportOf({
      configPath,
      versionProbe: () => null,
      builtinRuntimeProbe: () => [EVIL],
    });
    expect(result.warningCount).toBe(1);
    expect(leakedControls(report)).toEqual([]);
    const line = report.split("\n")[0]!;
    expect(line.startsWith(`WARN  tools.builtin.known: runtime advertises built-in "${VIS}" but`)).toBe(true);
  });

  it("checkPolicyPacks: a hostile pack source cannot leak a raw bidi override into the message", () => {
    // A pack `source` is a free string (schema does not constrain its shape);
    // the source-check message JSON.stringify's it, which escapes ESC and LF
    // but NOT the U+202E override, so the report escape is what keeps the raw
    // override off the line. (A hostile pack NAME is rejected by the schema
    // name pattern before this check, so it never reaches the message raw.)
    const configPath = writeManifest({
      "harness.yaml": yaml({ version: 1, policy_packs: [{ name: "branch-protection", source: EVIL }] }),
    });
    const { report, result } = reportOf({ configPath, ...NOOP_PROBES });
    expect(result.errorCount).toBeGreaterThan(0);
    expect(leakedControls(report)).toEqual([]);
    // The raw U+202E that JSON.stringify left through is now a visible escape.
    expect(report).toContain("\\u202E");
    expect(report).toContain("unknown source ");
    expect(report.split("\n").some((l) => l.startsWith("ERROR  policy_packs[0].source: "))).toBe(true);
  });

  it("checkPolicyPackConfigs: a hostile config key in the message stays one line", () => {
    const configPath = writeManifest({
      "harness.yaml": yaml({
        version: 1,
        policy_packs: [{ name: "branch-protection", config: { [EVIL]: true } }],
      }),
    });
    const { report, result } = reportOf({ configPath, ...NOOP_PROBES });
    expect(result.errorCount).toBeGreaterThan(0);
    // zod names the rejected config key verbatim in the message, so the escape
    // keeps the raw override off the line.
    expect(report).toContain(VIS);
    expect(leakedControls(report)).toEqual([]);
    expect(report.split("\n").some((l) => l.startsWith("ERROR  policy_packs[0].config: "))).toBe(true);
  });
});

describe("validate report postcondition (formatReport line frame)", () => {
  it("several hostile keys: exactly diagnostics lines + blank + summary, no raw control", () => {
    const configPath = writeManifest({
      "harness.yaml": yaml({
        version: 1,
        tools: {
          mcp: [{ name: EVIL, command: ["/nonexistent-a/cmd"] }],
          cli: [{ name: `${EVIL}b`, binary: "/nonexistent-b", required: true }],
        },
        hooks: [{ name: `${EVIL}c`, event: "SessionStart", command: "/nonexistent-c", blocking: false }],
        policies: [],
      }),
    });
    const { report, result } = reportOf({ configPath, pathEnv: "/nonexistent", ...NOOP_PROBES });
    expect(result.diagnostics.length).toBe(3);
    // The fixed frame: one line per diagnostic, then a blank line, then the
    // summary, then a trailing newline -> diagnostics + 3 split segments.
    const lines = report.split("\n");
    expect(lines).toHaveLength(result.diagnostics.length + 3);
    expect(lines[lines.length - 1]).toBe("");
    expect(lines[result.diagnostics.length]).toBe(""); // the blank separator
    expect(leakedControls(report)).toEqual([]);
    for (const l of lines.slice(0, result.diagnostics.length)) {
      expect(l.startsWith("ERROR  ") || l.startsWith("WARN  ")).toBe(true);
    }
  });

  it("the run() prose print site receives the escaped report on stderr", async () => {
    const configPath = writeManifest({
      "harness.yaml": yaml({
        version: 1,
        tools: { mcp: [{ name: EVIL, command: ["/nonexistent/cmd"] }] },
        hooks: [],
        policies: [],
      }),
    });
    let err = "";
    const code = await run({
      argv: ["validate", "--config", configPath],
      stdout: () => {},
      stderr: (s) => {
        err += s;
      },
    });
    expect(code).toBe(1);
    expect(err).toContain(VIS);
    expect(leakedControls(err)).toEqual([]);
  });
});

describe("raw values survive outside the prose report", () => {
  it("--json carries the raw hostile key (JSON escapes on its own)", async () => {
    const configPath = writeManifest({
      "harness.yaml": yaml({
        version: 1,
        tools: { mcp: [{ name: EVIL, command: ["/nonexistent/cmd"] }] },
        hooks: [],
        policies: [],
      }),
    });
    let out = "";
    const program = buildProgram({
      stdout: (s) => {
        out += s;
      },
      stderr: () => {},
    });
    // The action prints the JSON report first, then throws HarnessExitError for
    // the non-zero errorCount; the JSON is already captured by then.
    await expect(
      program.parseAsync(["validate", "--config", configPath, "--json"], { from: "user" }),
    ).rejects.toBeInstanceOf(HarnessExitError);
    const parsed = JSON.parse(out) as {
      diagnostics: Array<{ path: string; message: string }>;
      errorCount: number;
      warningCount: number;
    };
    const hit = parsed.diagnostics.find((d) => d.path.includes("tools.mcp["));
    expect(hit).toBeDefined();
    // The API/JSON value keeps the RAW control characters; escaping is
    // display-only (the prose report escaped them, JSON did its own escaping).
    expect(hit!.path).toContain("\u001b");
    expect(hit!.path).toContain("\u000a");
    expect(hit!.path).toContain("\u202e");
  });

  it("harness add escapes the one diagnostic it interpolates exactly once (:123)", async () => {
    const configPath = writeManifest({ "harness.yaml": yaml({ version: 1, hooks: [], policies: [] }) });
    const missing = path.join(home, "no-such-hook.sh");
    let thrown: unknown;
    try {
      await add(
        { type: "hook", entry: { name: EVIL, event: "SessionStart", command: missing, blocking: false } },
        { configPath, homeDir: home, dryRun: true },
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(HarnessExitError);
    const message = (thrown as HarnessExitError).message;
    expect(message.startsWith("proposed manifest fails asset validation:\n")).toBe(true);
    // One visible escape pass: the visible token is present, no raw control
    // character leaked, and the embedded LF did NOT forge a third line.
    expect(message).toContain(`hooks[${VIS}].command`);
    expect(leakedControls(message)).toEqual([]);
    expect(message.split("\n")).toHaveLength(2);
  });
});

describe("escapeControlCharsForDisplay is idempotent at the add choke point", () => {
  it("the add error site's single escape pass equals a double pass (never doubled)", () => {
    // `harness add` prints `escapeControlCharsForDisplay(fmtDiagnostic(d))`:
    // one escape pass over the raw diagnostic. Because the escape is
    // idempotent, wrapping it again (as the print choke point downstream does)
    // returns the identical bytes, so the value can never be double-escaped.
    const d = { severity: "error" as const, path: `hooks[${EVIL}].command`, message: "path does not exist" };
    const once = escapeControlCharsForDisplay(fmtDiagnostic(d));
    const twice = escapeControlCharsForDisplay(once);
    expect(once).toContain(VIS);
    expect(leakedControls(once)).toEqual([]);
    expect(twice).toBe(once);
  });
});
