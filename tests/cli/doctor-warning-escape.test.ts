// The doctor renderer escapes the `⚠` lines it prints (manifest posture
// warnings, grounding warnings, Claude MCP warnings) while the report
// object it renders -- and with it `doctor --json` -- stays raw. A manifest
// posture warning quotes the hook's own name verbatim, and a hook name is
// any non-empty string by schema, so an unescaped newline in one could
// forge a second `⚠`-looking line and an ESC could write terminal escapes.
// Pattern: tests/cli/apply/apply-warning-escape.test.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { run } from "../../src/cli/index.js";
import { doctor } from "../../src/cli/doctor/index.js";
import { format } from "../../src/cli/doctor/format.js";
import type { DoctorReport } from "../../src/cli/doctor/types.js";
import { STUB_NPM_BIN_EXEC_UNKNOWN } from "../_helpers/npm-bin-exec.js";

// Built from escapes only (check:no-raw-control-bytes).
const EVIL = "evil\nwarning: fake\u001b[31m\u001b]8;;x\u0007\u009b";
const ESCAPED = "evil\\u000Awarning: fake\\u001B[31m\\u001B]8;;x\\u0007\\u009B";

let tmpHome: string;
let manifestPath: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-doctor-escape-"));
  manifestPath = path.join(tmpHome, "harness.yaml");
  // `bash_match` is a removed hook field: the load strips it and warns per
  // hook, quoting the hook name into the warning the renderer prints.
  fs.writeFileSync(
    manifestPath,
    yamlStringify({
      version: 1,
      tools: { mcp: [], cli: [], skills: { enabled: [], source_dirs: [] }, builtin: { known: [] } },
      memory: { directories: [] },
      hooks: [
        { name: EVIL, event: "PreToolUse", command: "true", blocking: false, bash_match: "Bash" },
      ],
      policies: [],
    }),
  );
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("harness doctor escapes control characters in the warning lines it renders", () => {
  // The payload's own `⚠` line, out of the rendered report. Only this line
  // is asserted on: the class is the `⚠` warning lines, and other sections
  // (the `✓` hook list, hook liveness) are success/error lines, out of
  // scope by the escape-at-the-warning-print-site decision, so they still
  // carry the raw name by design.
  const payloadWarnLine = (rendered: string): string => {
    const lines = rendered.split("\n").filter((line) => line.includes("hooks[0]: hook "));
    expect(lines).toHaveLength(1);
    return lines[0]!;
  };
  const assertLineIsSingleAndEscaped = (line: string): void => {
    expect(line.trimStart().startsWith("⚠ ")).toBe(true);
    expect(line).toContain(ESCAPED);
    expect(line).not.toContain("\u001b");
    expect(line).not.toContain("\u0007");
    expect(line).not.toContain("\u009b");
    expect(line).not.toContain(`  warning: fake\u001b[31m`);
  };

  // `--shallow` is required for the CLI path: without it doctor runs the
  // real `npm prefix -g`, which the hermetic spawn guard rejects under
  // vitest (src/cli/doctor/npm-bin-path.ts). It skips only the probes, not
  // the manifest section whose warning line carries the payload. The exit
  // code is not asserted: the report also carries an unrelated hook-liveness
  // error (no settings.json to compare against in this fixture).
  it("run() doctor --shallow: one `⚠` line, visible escapes, no raw control character", async () => {
    let out = "";
    await run({
      argv: ["doctor", "--config", manifestPath, "--shallow"],
      stdout: (s) => {
        out += s;
      },
      stderr: () => {
        /* swallow */
      },
    });
    assertLineIsSingleAndEscaped(payloadWarnLine(out));
  });

  it("run() doctor --json: the JSON keeps the raw hook name", async () => {
    let out = "";
    await run({
      argv: ["doctor", "--config", manifestPath, "--json", "--shallow"],
      stdout: (s) => {
        out += s;
      },
      stderr: () => {
        /* swallow */
      },
    });
    const parsed = JSON.parse(out) as { manifest: { warnings: string[] } };
    expect(parsed.manifest.warnings.some((w) => w.includes(EVIL))).toBe(true);
  });

  it("format() escapes the rendered line while the report object stays raw", async () => {
    const report = await doctor({ configPath: manifestPath, npmBinExec: STUB_NPM_BIN_EXEC_UNKNOWN });
    expect(report.manifest.warnings.some((w) => w.includes(EVIL))).toBe(true);
    expect(report.manifest.warnings.some((w) => w.includes("\\u000A"))).toBe(false);
    assertLineIsSingleAndEscaped(payloadWarnLine(format(report)));
  });
});

// Every remaining `⚠` / `warning:` line format() renders carries values the
// report author (a manifest, a probe, a .last-apply record, a directory
// listing) supplied, so each escapes the interpolated value while the
// report object and `doctor --json` stay raw. A hand-built report (base
// from `doctor()`, payload sections overridden) drives one payload per
// site through `format()`; each site keeps its own line, so removing the
// escape at any one site turns that payload's line into two (or leaks a
// raw ESC) and fails that site's count-and-escape assertion.
describe("harness doctor format() escapes every warning line it renders", () => {
  it("one escaped line each: hook host, missing memory dir, hook version, pack-expansion warning, version gap, ux drift, grounding, Claude MCP", async () => {
    const base = await doctor({ configPath: manifestPath, npmBinExec: STUB_NPM_BIN_EXEC_UNKNOWN });
    const report: DoctorReport = {
      ...base,
      guardedHookHost: { status: "warn", message: EVIL },
      memory: {
        ...base.memory,
        directories: [{ path: path.join(tmpHome, EVIL), scope: "project", exists: false, unresolved: false }],
      },
      hooks: [
        {
          name: "vcheck",
          event: "SessionStart",
          blocking: "false",
          status: "warn",
          version: { status: "warn", kind: "probe_failed", actualVersion: null, message: EVIL },
        },
      ],
      packExpansionRuntime: { runtime: "claude-code", source: "unrecorded", warning: EVIL },
      policyPacks: {
        unresolved: [],
        configIssues: [],
        versionGaps: [{ name: EVIL, declaredMinVersion: "1.0.0", actualVersion: null, message: EVIL }],
        uxDrift: [{ name: EVIL, fields: [EVIL], message: EVIL }],
      },
      grounding: { ledgerPath: "/tmp/ledger.db", ledgerPathWritable: true, envOverride: null, warnings: [EVIL] },
      claudeMcp: { listStatus: "ok", entries: [], deadSettingsBlockNames: [], warnings: [EVIL] },
    };
    const rendered = format(report);
    const lines = rendered.split("\n");

    const single = (prefix: string): string => {
      const hits = lines.filter((l) => l.trimStart().startsWith(prefix));
      expect(hits, `prefix ${JSON.stringify(prefix)}`).toHaveLength(1);
      return hits[0]!;
    };
    const assertEscaped = (line: string): void => {
      expect(line).toContain(ESCAPED);
      expect(line).not.toContain("\u001b");
      expect(line).not.toContain("\u0007");
      expect(line).not.toContain("\u009b");
    };

    // ⚠ branch-protection hook host (Environment section).
    assertEscaped(single("⚠ branch-protection hook host:"));
    // ⚠ memory directory missing (Memory section).
    assertEscaped(single("⚠ memory directory missing:"));
    // ⚠ hook version message (Hooks section).
    assertEscaped(single("⚠ version:"));
    // warning: pack-expansion runtime warning.
    assertEscaped(single("warning:"));
    // ⚠ pack min_version gap and ⚠ ux-drift message (Policy Packs section).
    const gaps = lines.filter((l) => l.includes(".min_version"));
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.trimStart().startsWith("⚠")).toBe(true);
    assertEscaped(gaps[0]!);
    const drift = lines.filter((l) => l.includes(".config."));
    expect(drift).toHaveLength(1);
    assertEscaped(drift[0]!);
    // ⚠ grounding warnings and ⚠ Claude MCP warnings render the identical
    // line (`  ⚠ ` + the same payload): both sections must contribute
    // exactly one escaped line each.
    const identical = lines.filter((l) => l === `  ⚠ ${ESCAPED}`);
    expect(identical).toHaveLength(2);
  });
});
