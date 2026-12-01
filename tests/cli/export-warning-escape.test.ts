// `harness export` prints its posture warnings with control characters
// escaped. A removed-hook-field warning embeds the hook's own `name`
// verbatim (`stripRemovedHookFieldsFromHooks` in `src/schema/removed-keys.ts`
// quotes it into the message), and a hook name is any non-empty string by
// schema, so an unescaped newline in one could forge a second `warning:`
// line and an ESC could write terminal escapes to the operator's terminal.
// The CLI must print the visible \uXXXX form while `exportManifest()`'s
// result keeps the raw text (its `--json` output is the manifest itself).
// Pattern: tests/cli/apply/apply-warning-escape.test.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { exportManifest } from "../../src/cli/export.js";
import { run } from "../../src/cli/index.js";

// Built from escapes only (check:no-raw-control-bytes).
const EVIL = "evil\nwarning: fake\u001b[31m\u001b]8;;x\u0007\u009b";
const ESCAPED = "evil\\u000Awarning: fake\\u001B[31m\\u001B]8;;x\\u0007\\u009B";

let tmpHome: string;
let manifestPath: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-export-escape-"));
  manifestPath = path.join(tmpHome, "harness.yaml");
  // `bash_match` is a removed hook field, so the load warns per hook and
  // the warning quotes the hook name.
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

describe("harness export escapes control characters in printed warnings", () => {
  it("run() export: one warning line, visible escapes, no raw control character", async () => {
    let err = "";
    const code = await run({
      argv: ["export", "--config", manifestPath],
      stdout: () => {
        /* swallow (the manifest body is out of scope) */
      },
      stderr: (s) => {
        err += s;
      },
    });
    expect(code).toBe(0);
    const warningLines = err.split("\n").filter((line) => line.startsWith("warning:"));
    expect(warningLines).toHaveLength(1);
    expect(warningLines[0]).toContain("hooks[0]: hook ");
    expect(err).toContain(ESCAPED);
    expect(err).not.toContain("\u001b");
    expect(err).not.toContain("\u0007");
    expect(err).not.toContain("\u009b");
    expect(err).not.toContain(`\nwarning: fake\u001b[31m`);
  });

  it("exportManifest() keeps the raw hook name in its warnings (the API value is not escaped)", () => {
    const r = exportManifest({ configPath: manifestPath });
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain(EVIL);
    expect(r.warnings[0]).not.toContain("\\u000A");
  });
});
