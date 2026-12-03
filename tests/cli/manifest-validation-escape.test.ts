// The three sites that re-raise a ManifestParseError as a HarnessExitError
// (src/cli/loader.ts, src/cli/diff/index.ts, src/cli/pack/reseed.ts) rebuild
// their text from `err.issues` through formatManifestValidationIssues
// (src/cli/manifest-validation-text.ts): one line per issue, with the escaped
// path and the escaped message. They do not print `err.message`, which joins
// the issues verbatim, and a zod issue quotes a rejected key (`Unrecognized
// key: "<key>"`), so a manifest key carrying an LF would otherwise forge a
// stderr line at the run() choke point (which keeps LF as a separator).
//
// Each test drives a real CLI route with a manifest whose file-supplied key
// carries an LF, a BEL and a RLO override (a top-level key for the re-raise
// cases, an MCP `env` key where the schema reports the key in the issue PATH),
// written as YAML double-quoted escapes, so the file itself holds no raw
// control byte, and asserts one
// stderr line per issue, the escaped key inside its own line, and no output
// line starting with the text the raw LF would have forged.
//
// Every control character in these inputs is built from a JS escape, never a
// raw byte (check:no-raw-control-bytes).
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { run } from "../../src/cli/index.js";
import { ManifestParseError, parseManifestWithWarnings } from "../../src/schema/index.js";

// The file-supplied key: LF, BEL, RLO. YAML decodes the escapes on parse, so
// the parsed key carries them raw and the strict schema rejects it verbatim.
const KEY_YAML = '"evil\\n\\u0007fake\\u202e"';
const KEY_ESCAPED = "evil\\u000A\\u0007fake\\u202E";
const BAD_MANIFEST = `version: 1\n${KEY_YAML}: 1\n`;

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

/**
 * Asserts the printed block is the header plus exactly `issues` content lines
 * (plus run()'s trailing newline), that the escaped key reached the block
 * inside one of those lines, and that no line starts with the text a raw LF
 * in the key would have forged, nor with any control character.
 */
function assertOneLinePerIssue(stderr: string, header: RegExp, issues: number): void {
  for (const ch of ["\n\u0007", "\n\u001b", "\n\u202e", "\u0007", "\u001b", "\u202e"]) {
    expect(stderr).not.toContain(ch);
  }
  const lines = stderr.split("\n");
  // Header + one line per issue + the newline run() appends.
  expect(lines).toHaveLength(issues + 2);
  expect(lines[0]).toMatch(header);
  for (const line of lines.slice(1, -1)) {
    expect(line.startsWith("  ")).toBe(true);
  }
  expect(stderr).toContain(KEY_ESCAPED);
  // An unrecognized top-level key is reported at the root, so the path part of
  // the line is the <root> marker the formatter falls back to.
  expect(stderr).toContain("  <root>: ");
  // The forged line would have started with the characters after the LF.
  expect(stderr).not.toMatch(/^fake/m);
}

/** The issue count the schema reports for the same text, read independently. */
function issueCount(text: string): number {
  try {
    parseManifestWithWarnings(parseYaml(text));
  } catch (err) {
    if (err instanceof ManifestParseError) return err.issues.length;
    throw err;
  }
  throw new Error("expected the manifest to fail validation");
}

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-manifest-validation-escape-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("loader.ts rebuilds the validation failure from the escaped issues", () => {
  it("describe names the escaped key once, on its own line (:212)", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    fs.writeFileSync(manifest, BAD_MANIFEST);
    const expected = issueCount(BAD_MANIFEST);
    expect(expected).toBeGreaterThan(0);
    // `describe` reads the merged manifest through loadManifest, so the
    // loader's re-raise is what reaches run(); `validate` formats its own
    // diagnostics from `err.issues` instead.
    const r = await exec(["describe", "--config", manifest]);
    expect(r.code).toBe(66);
    assertOneLinePerIssue(r.stderr, /^harness manifest failed validation:$/, expected);
    expect(r.stderr).toContain(`Unrecognized key: "${KEY_ESCAPED}"`);
  });

  it("a nested issue prints its path joined with dots", async () => {
    // Not a payload case: this pins the other half of the path formatter, a
    // non-empty path rendered as `hooks.0.command` rather than `<root>`.
    const manifest = path.join(tmp, "harness.yaml");
    const text = 'version: 1\nhooks:\n  - { name: h, event: Stop, blocking: false, command: 5 }\n';
    fs.writeFileSync(manifest, text);
    const expected = issueCount(text);
    const r = await exec(["describe", "--config", manifest]);
    expect(r.code).toBe(66);
    const lines = r.stderr.split("\n");
    expect(lines).toHaveLength(expected + 2);
    expect(lines[0]).toBe("harness manifest failed validation:");
    expect(lines[1]!.startsWith("  hooks.0.command: ")).toBe(true);
  });

  it("a file-supplied key inside a non-empty path is escaped too (tools.mcp[].env)", async () => {
    // The path, not just the message, is file-supplied: a zod issue for a bad
    // `env` VALUE names the env KEY in its path, and an MCP env key is any
    // non-empty string by schema (src/schema/tools.ts:18), so it can carry the
    // payload. Dropping the path escape of the formatter puts the key's LF into
    // the line and forges a second stderr line.
    const manifest = path.join(tmp, "harness.yaml");
    const text = `version: 1\ntools:\n  mcp:\n    - name: m\n      command: x\n      env: { ${KEY_YAML}: 5 }\n`;
    fs.writeFileSync(manifest, text);
    const expected = issueCount(text);
    expect(expected).toBeGreaterThan(0);
    const r = await exec(["describe", "--config", manifest]);
    expect(r.code).toBe(66);
    for (const ch of ["\n\u0007", "\n\u001b", "\n\u202e", "\u0007", "\u001b", "\u202e"]) {
      expect(r.stderr).not.toContain(ch);
    }
    const lines = r.stderr.split("\n");
    // Header + one line per issue + the newline run() appends.
    expect(lines).toHaveLength(expected + 2);
    expect(lines[0]).toBe("harness manifest failed validation:");
    for (const line of lines.slice(1, -1)) {
      expect(line.startsWith("  ")).toBe(true);
    }
    // The escaped key sits inside the dotted path of its own issue line.
    expect(lines[1]!.startsWith(`  tools.mcp.0.env.${KEY_ESCAPED}: `)).toBe(true);
    // The forged line would have started with the characters after the LF.
    expect(r.stderr).not.toMatch(/^fake/m);
  });
});

describe("diff/index.ts rebuilds the ref-side validation failure from the escaped issues", () => {
  it("diff --since names the escaped ref-side key once, on its own line (:56)", async () => {
    // A repo whose committed manifest is the bad one: the ref side of
    // `--since HEAD` is what fails schema validation here.
    execFileSync("git", ["init", "-q", "-b", "master"], { cwd: tmp });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: tmp });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: tmp });
    const manifest = path.join(tmp, "harness.yaml");
    fs.writeFileSync(manifest, BAD_MANIFEST);
    execFileSync("git", ["add", "-A"], { cwd: tmp });
    execFileSync("git", ["commit", "-q", "-m", "bad manifest"], { cwd: tmp });
    const expected = issueCount(BAD_MANIFEST);
    const r = await exec(["diff", "--since", "HEAD", "--config", manifest]);
    expect(r.code).toBe(66);
    assertOneLinePerIssue(r.stderr, /^manifest at git ref failed schema validation:$/, expected);
  });
});

describe("pack/reseed.ts rebuilds the validation failure from the escaped issues", () => {
  it("pack reseed names the escaped key once, on its own line (:99)", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    fs.writeFileSync(manifest, BAD_MANIFEST);
    const expected = issueCount(BAD_MANIFEST);
    const r = await exec(["pack", "reseed", "branch-protection", "--config", manifest]);
    expect(r.code).toBe(1);
    assertOneLinePerIssue(
      r.stderr,
      /^manifest at .* fails schema validation; fix it with `harness validate` before reseeding:$/,
      expected,
    );
  });
});
