// `harness apply` prints its warnings with control characters escaped.
// A warning embeds manifest
// authorship -- the opencode hook warning lists hook names -- and a hook
// name is any non-empty string, so an unescaped newline in one could
// forge a second `warning:` line and an ESC could write terminal escapes
// to the operator's terminal. The CLI must print the visible \uXXXX form
// while `ApplyResult.warnings` and the `--json` output keep the raw text.
// Pattern: tests/cli/apply/apply-posture-warnings.test.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { apply } from "../../../src/cli/apply/index.js";
import { run } from "../../../src/cli/index.js";
import { CODEX_SNAPSHOT_BASENAME_PREFIX } from "../../../src/cli/gate/codex-snapshot.js";

// Built from escapes only (check:no-raw-control-bytes): the real newline
// and ESC characters exist only in memory, never in this source file.
const EVIL_HOOK_NAME = "evil\nwarning: fake\u001b[31m";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-apply-escape-"));
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function writeHookManifest(): string {
  const manifest = {
    version: 1,
    tools: {
      mcp: [],
      cli: [],
      skills: { enabled: [], source_dirs: [] },
      builtin: { known: [] },
    },
    memory: { directories: [] },
    hooks: [
      { name: EVIL_HOOK_NAME, event: "PreToolUse", command: "true", blocking: false },
    ],
    policies: [],
  };
  const target = path.join(tmpHome, "harness.yaml");
  fs.writeFileSync(target, yamlStringify(manifest));
  return target;
}

// The opencode adapter does not project hooks and warns with their names
// (generate-opencode-config.ts), so this is the raw-manifest-text path.
const ESCAPED_WARNING =
  "warning: 1 hook(s) not projected (evil\\u000Awarning: fake\\u001B[31m): " +
  "opencode has no declarative hook wiring, so they do not run under opencode";

describe("harness apply escapes control characters in printed warnings", () => {
  it("run() apply --runtime opencode: one warning line, visible escapes, no raw LF or ESC", async () => {
    const manifestPath = writeHookManifest();
    let err = "";
    const code = await run({
      argv: ["apply", "--runtime", "opencode", "--config", manifestPath],
      stdout: () => {
        /* swallow */
      },
      stderr: (s) => {
        err += s;
      },
    });
    expect(code).toBe(0);
    const warningLines = err.split("\n").filter((line) => line.startsWith("warning:"));
    // Exactly one: the embedded newline must not have opened a second
    // `warning:` line.
    expect(warningLines).toEqual([ESCAPED_WARNING]);
    // The escapes are printed AS TEXT...
    expect(err).toContain("\\u000A");
    expect(err).toContain("\\u001B");
    // ...and no raw control byte of the name is on the terminal.
    expect(err).not.toContain("\u001b");
    expect(err).not.toContain(`\nwarning: fake\u001b[31m`);
  });

  it("apply() keeps the raw hook name in result.warnings (the API value is not escaped)", async () => {
    writeHookManifest();
    const result = await apply({ homeDir: tmpHome, runtime: "opencode" });
    expect(result.outcome).toBe("applied");
    expect(result.warnings.some((w) => w.includes(EVIL_HOOK_NAME))).toBe(true);
  });

  it("run() apply --json: the JSON parses and its warnings hold the raw name", async () => {
    const manifestPath = writeHookManifest();
    let out = "";
    const code = await run({
      argv: ["apply", "--runtime", "opencode", "--config", manifestPath, "--json"],
      stdout: (s) => {
        out += s;
      },
      stderr: () => {
        /* swallow */
      },
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as { warnings: string[] };
    expect(parsed.warnings.some((w) => w.includes(EVIL_HOOK_NAME))).toBe(true);
  });

  it("run() apply --install: a snapshot warning naming a control-character path prints as one escaped line", async () => {
    // The snapshot warning embeds the codex config directory, which is
    // operator-supplied text: LF + ESC in its name must not forge a line.
    const codexConfig = path.join(tmpHome, "co\nwarning: forged\u001b[31m", "config.toml");
    fs.mkdirSync(path.dirname(codexConfig), { recursive: true });
    fs.writeFileSync(codexConfig, 'model = "x"\n');
    const manifestPath = path.join(tmpHome, "harness.yaml");
    const writeCodexManifest = (command: string): void => {
      fs.writeFileSync(
        manifestPath,
        yamlStringify({
          version: 1,
          tools: { mcp: [], cli: [], skills: { enabled: [], source_dirs: [] }, builtin: { known: [] } },
          memory: { directories: [] },
          hooks: [{ name: "g", event: "PreToolUse", match: "Bash", command, blocking: "hard", budget_ms: 2000 }],
          policies: [],
          policy_packs: [],
        }),
      );
    };
    const cli = async (): Promise<{ err: string; code: number }> => {
      let err = "";
      const code = await run({
        argv: ["apply", "--config", manifestPath, "--runtime", "codex", "--install", "--codex-config", codexConfig],
        stdout: () => {
          /* swallow */
        },
        stderr: (s) => {
          err += s;
        },
      });
      return { err, code };
    };
    writeCodexManifest("/usr/bin/true one");
    expect((await cli()).code).toBe(0);
    fs.writeFileSync(
      path.join(path.dirname(codexConfig), `${CODEX_SNAPSHOT_BASENAME_PREFIX}2026-10-02T00-30-00.000Z.json`),
      "{ not json",
    );
    writeCodexManifest("/usr/bin/true two");
    const r = await cli();
    expect(r.code).toBe(0);
    const warningLines = r.err.split("\n").filter((line) => line.startsWith("warning:"));
    expect(warningLines).toHaveLength(1);
    expect(r.err).toContain("\\u000Awarning: forged\\u001B[31m");
    expect(r.err).not.toContain("\u001b");
    expect(r.err).not.toContain("\nwarning: forged");
  });
});
