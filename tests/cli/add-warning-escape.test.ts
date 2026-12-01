// `harness add` prints its warnings with control characters escaped. The
// pre-existing-asset-error warning embeds the manifest's own text: the
// diagnostic path carries the `tools.cli[]` entry name and the message
// carries its `binary`, both any non-empty string by schema
// (`src/schema/tools.ts`), so an unescaped newline in one could forge a
// second `warning:` line and an ESC could write terminal escapes to the
// operator's terminal. The CLI must print the visible \uXXXX form while
// `add()`'s result keeps the raw text (no `--json` exists for `add`).
// Pattern: tests/cli/apply/apply-warning-escape.test.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { add } from "../../src/cli/add/index.js";
import { run } from "../../src/cli/index.js";

// Built from escapes only (check:no-raw-control-bytes): the real control
// characters exist only in memory, never in this source file. The payload
// carries LF, CSI-style colour, an OSC hyperlink and a C1 control.
const EVIL = "evil\nwarning: fake\u001b[31m\u001b]8;;x\u0007\u009b";
const ESCAPED = "evil\\u000Awarning: fake\\u001B[31m\\u001B]8;;x\\u0007\\u009B";

let tmpHome: string;
let manifestPath: string;
let hookScript: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-add-escape-"));
  manifestPath = path.join(tmpHome, "harness.yaml");
  // A required CLI entry the asset gate cannot resolve: its error predates
  // the add, so `add` reports it as a warning instead of refusing.
  fs.writeFileSync(
    manifestPath,
    yamlStringify({
      version: 1,
      tools: {
        mcp: [],
        cli: [{ name: EVIL, binary: EVIL, required: true }],
        skills: { enabled: [], source_dirs: [] },
        builtin: { known: [] },
      },
      memory: { directories: [] },
      hooks: [],
      policies: [],
    }),
  );
  hookScript = path.join(tmpHome, "clean.sh");
  fs.writeFileSync(hookScript, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(hookScript, 0o755);
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("harness add escapes control characters in printed warnings", () => {
  it("run() add hook: header and diagnostic on their own escaped lines, no raw control character", async () => {
    let err = "";
    const code = await run({
      argv: [
        "add",
        "hook",
        "clean",
        "--event",
        "SessionStart",
        "--command",
        hookScript,
        "--config",
        manifestPath,
        "--dry-run",
      ],
      stdout: () => {
        /* swallow */
      },
      stderr: (s) => {
        err += s;
      },
    });
    expect(code).toBe(0);
    // One entry per line: the header is its own `warning:` line and the
    // single diagnostic is the second. The payload's embedded newline
    // stays INSIDE the diagnostic's line as visible `\u000A` text, so the
    // count is 2 (header + 1 diagnostic), not 1 joined line and not 3.
    const warningLines = err.split("\n").filter((line) => line.startsWith("warning:"));
    expect(warningLines).toHaveLength(2);
    expect(warningLines[0]).toContain("1 pre-existing asset error");
    expect(warningLines[1]).toContain(ESCAPED);
    // The escapes are printed AS TEXT...
    expect(err).toContain(ESCAPED);
    // ...and no raw control character of the name or binary reached the
    // terminal (LF is excluded: the two `warning:` lines are joined by
    // the printer's own line breaks, never by an embedded one).
    expect(err).not.toContain("\u001b");
    expect(err).not.toContain("\u0007");
    expect(err).not.toContain("\u009b");
    expect(err).not.toContain("\r");
    expect(err).not.toContain(`\nwarning: fake\u001b[31m`);
  });

  it("run() add hook with two clean pre-existing errors: three own-line warnings, no \\u000A at all", async () => {
    // Clean input (no control characters anywhere): the deliberate line
    // breaks between the header and the diagnostics are real line breaks,
    // one `warning:` line per entry, and the collapsed-display form
    // `\u000A` appears nowhere.
    fs.writeFileSync(
      manifestPath,
      yamlStringify({
        version: 1,
        tools: {
          mcp: [],
          cli: [
            { name: "definitely-not-installed-a", binary: "definitely-not-installed-a", required: true },
            { name: "definitely-not-installed-b", binary: "definitely-not-installed-b", required: true },
          ],
          skills: { enabled: [], source_dirs: [] },
          builtin: { known: [] },
        },
        memory: { directories: [] },
        hooks: [],
        policies: [],
      }),
    );
    let err = "";
    const code = await run({
      argv: [
        "add", "hook", "clean3", "--event", "SessionStart", "--command", hookScript,
        "--config", manifestPath, "--dry-run",
      ],
      stdout: () => {
        /* swallow */
      },
      stderr: (s) => {
        err += s;
      },
    });
    expect(code).toBe(0);
    const warningLines = err.split("\n").filter((line) => line.startsWith("warning:"));
    expect(warningLines).toHaveLength(3);
    expect(warningLines[0]).toContain("2 pre-existing asset error");
    expect(warningLines[1]).toContain("definitely-not-installed-a");
    expect(warningLines[2]).toContain("definitely-not-installed-b");
    expect(err).not.toContain("\\u000A");
  });

  it("add() keeps one raw entry per line in result.warnings (the API value is not escaped)", async () => {
    const result = await add(
      {
        type: "hook",
        entry: { name: "clean2", event: "SessionStart", command: hookScript, blocking: false },
      },
      { configPath: manifestPath, homeDir: tmpHome, dryRun: true },
    );
    // Header + one diagnostic = two entries: the diagnostic entry keeps
    // the raw payload bytes inside ITS OWN entry (never the collapsed
    // `\u000A` form; the single-line shape for clean input is pinned in
    // the case above).
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toContain("1 pre-existing asset error");
    expect(result.warnings[1]).toContain(EVIL);
    expect(result.warnings[1]).not.toContain("\\u000A");
    expect(result.warnings[0]!.includes("\n")).toBe(false);
  });
});
