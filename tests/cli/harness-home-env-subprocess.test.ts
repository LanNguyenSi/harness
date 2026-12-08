// $HARNESS_HOME refused by the REAL built binary (dist/cli/main.js).
//
// The in-process rows of tests/cli/harness-home-env.test.ts call run()
// directly and cannot see the binary's entry path: the
// `HARNESS_ALLOW_REAL_GENERATED_DIR=1` assignment and the `process.exit(code)`
// of src/cli/main.ts. These rows spawn `node dist/cli/main.js` so the whole
// chain is pinned end to end: the resolver of src/runtime/home-dir.ts throws
// on a non-absolute value, src/cli/index.ts maps it to one escaped stderr
// line and exit 64 (EX_USAGE), and main.ts drains stdio and exits 64.
//
// Each row spawns one child with an env built from scratch (PATH, HOME,
// HARNESS_HOME): no inherited HARNESS_HOME can leak in, and VITEST is left
// out on purpose so the child takes the ordinary production path (the
// hermetic per-site spawn guards are a test-parent mechanism, and none of
// these verbs spawns on these rows anyway). HOME and the working directory
// are a fresh empty temp dir, so the "nothing was created" assertion sees a
// wrong acceptance of a relative value.
//
// Every control character in these inputs is built from a JS escape, never a
// raw byte (check:no-raw-control-bytes).
//
// Build prerequisite: dist/cli/main.js must be up-to-date. Run
// `npm run build` before this suite if you are iterating on CLI code.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HARNESS_HOME_ENV } from "../../src/runtime/home-dir.js";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), "..", "..");
const MAIN_JS = path.join(REPO_ROOT, "dist", "cli", "main.js");

const EXPECTED_RELATIVE = `${HARNESS_HOME_ENV} must be an absolute path, got "state"`;

interface Spawned {
  status: number | null;
  stdout: string;
  stderr: string;
  cwd: string;
}

let scratch: string;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-home-env-subprocess-"));
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

function spawnBinary(harnessHome: string, argv: string[]): Spawned {
  const cwd = fs.mkdtempSync(path.join(scratch, "w-"));
  const result = spawnSync(process.execPath, [MAIN_JS, ...argv], {
    cwd,
    encoding: "utf8",
    timeout: 15_000,
    env: { PATH: process.env["PATH"], HOME: cwd, [HARNESS_HOME_ENV]: harnessHome },
  });
  return {
    status: result.status,
    stdout: result.stdout as string,
    stderr: result.stderr as string,
    cwd,
  };
}

describe("built binary: a relative $HARNESS_HOME exits 64 with one stderr line", () => {
  it("describe exits 64, empty stdout, one stderr line naming the variable and the value, nothing created", () => {
    const out = spawnBinary("state", ["describe"]);
    expect(out.status).toBe(64);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(EXPECTED_RELATIVE);
    // Exactly one line: one trailing newline, no other newline anywhere.
    expect(out.stderr.endsWith("\n")).toBe(true);
    expect(out.stderr.trimEnd().includes("\n")).toBe(false);
    // Nothing was created in the working directory (which is also the home).
    expect(fs.readdirSync(out.cwd)).toEqual([]);
  });

  it("validate exits 64 with the same one line", () => {
    const out = spawnBinary("state", ["validate"]);
    expect(out.status).toBe(64);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(EXPECTED_RELATIVE);
    expect(out.stderr.endsWith("\n")).toBe(true);
    expect(out.stderr.trimEnd().includes("\n")).toBe(false);
    expect(fs.readdirSync(out.cwd)).toEqual([]);
  });

  it("a value starting with ~ exits 64 too, and says why", () => {
    const out = spawnBinary("~/x", ["describe"]);
    expect(out.status).toBe(64);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(`${HARNESS_HOME_ENV} must be an absolute path, got "~/x"`);
    expect(out.stderr).toContain('a leading "~" is not expanded');
    expect(out.stderr.trimEnd().includes("\n")).toBe(false);
  });

  it("a value with an ESC and an LF is shown escaped: one stderr line, no raw control character", () => {
    const out = spawnBinary("st\u001bate\nx", ["describe"]);
    expect(out.status).toBe(64);
    expect(out.stdout).toBe("");
    // The value arrives escaped (\u001B, \u000A); the raw LF inside it must
    // not survive as a line separator, so the message stays one line even
    // though the index.ts choke point keeps LF as a separator per line.
    expect(out.stderr).toContain('got "st\\u001Bate\\u000Ax"');
    expect(out.stderr.endsWith("\n")).toBe(true);
    expect(out.stderr.trimEnd().includes("\n")).toBe(false);
    expect(out.stderr).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
  });

  it("an empty value counts as unset: the verb runs and fails on the missing manifest (66), not on the variable", () => {
    const out = spawnBinary("", ["describe"]);
    // 66 (EX_NOINPUT) also pins "not 64": a wrong read of an empty value as
    // invalid would take the HarnessHomeEnvError path instead.
    expect(out.status).toBe(66);
    expect(out.stderr).not.toContain(`${HARNESS_HOME_ENV} must be an absolute path`);
  });
});
