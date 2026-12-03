// The unexpected-error branch of run()'s catch (src/cli/index.ts): the two
// file-driven errors that reach it WITHOUT being wrapped in a HarnessExitError,
// because their sites re-raise them as-is. `harness adopt` parses the manifest
// with the unwrapped `parseManifest` (src/cli/adopt/index.ts), so a schema
// failure leaves run() a ManifestParseError whose `message` joins the issues
// verbatim and a zod issue quotes a rejected key; the loader rethrows every
// OverrideMergeError that is not a layer-root shape failure
// (src/cli/loader.ts), so a working-side shape conflict reaches run() with the
// conflicting key of the file in its message. run() handles both: a
// ManifestParseError is rebuilt from the escaped issues through
// formatManifestValidationIssues (one line per issue), an OverrideMergeError
// message is escaped whole (one line). The exit codes stay 70 either way; only
// the text is handled there.
//
// Each test drives a real CLI route with a manifest whose file-supplied key
// carries an LF plus ESC and a RLO override (written as YAML double-quoted
// escapes, so the files themselves hold no raw control byte) and asserts no
// output line starts with the text the raw LF would have forged and no raw
// control byte reaches stderr.
//
// Every control character in these inputs is built from a JS escape, never a
// raw byte (check:no-raw-control-bytes).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli/index.js";

// The file-supplied key: LF, `fake`, ESC and a RLO override, as a
// YAML double-quoted scalar and as it reads after escaping.
const KEY_YAML = '"evil\\nfake\\u001b[31m\\u202e"';
const KEY_ESCAPED = "evil\\u000Afake\\u001B[31m\\u202E";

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

/** Runs `argv` with HARNESS_HOME pointed at `home` for the call only. */
async function execWithHome(home: string, argv: string[]): Promise<Out> {
  const previous = process.env["HARNESS_HOME"];
  process.env["HARNESS_HOME"] = home;
  try {
    return await exec(argv);
  } finally {
    if (previous === undefined) delete process.env["HARNESS_HOME"];
    else process.env["HARNESS_HOME"] = previous;
  }
}

/** No raw control byte, and no line starting with the forged `fake` text. */
function assertEscaped(stderr: string): void {
  for (const ch of ["\n\u0007", "\n\u001b", "\n\u202e", "\u0007", "\u001b", "\u202e"]) {
    expect(stderr).not.toContain(ch);
  }
  expect(stderr).not.toMatch(/^fake/m);
}

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-unexpected-error-escape-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("adopt's unwrapped parseManifest reaches run() as a ManifestParseError", () => {
  it("the manifest-validation block is rebuilt from the escaped issues (:139)", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    fs.writeFileSync(manifest, `version: 1\n${KEY_YAML}: 1\n`);
    const settings = path.join(tmp, "settings.json");
    fs.writeFileSync(settings, JSON.stringify({ hooks: {} }));
    const r = await exec(["adopt", settings, "--config", manifest]);
    // Still the unexpected-error exit code: only the text is handled here.
    expect(r.code).toBe(70);
    const lines = r.stderr.split("\n");
    // Header + one line per issue + the newline run() appends. The raw key's
    // LF would have made that two lines per issue.
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("harness manifest failed validation:");
    expect(lines[1]!.startsWith(`  <root>: `)).toBe(true);
    expect(r.stderr).toContain(`Unrecognized key: "${KEY_ESCAPED}"`);
    assertEscaped(r.stderr);
  });
});

describe("the loader rethrows a working-side shape conflict as an OverrideMergeError", () => {
  it("the merge message is escaped whole, on one line (loader.ts:199 rethrows it)", async () => {
    // The home (HARNESS_HOME) holds the project layer, so `--project p`
    // resolves it; the base repeats the same key with the other list shape, so
    // the working-side merge throws before any schema validation runs.
    const home = path.join(tmp, "home");
    const layerDir = path.join(home, "projects", "p");
    fs.mkdirSync(layerDir, { recursive: true });
    fs.writeFileSync(path.join(layerDir, "harness.overrides.yaml"), `${KEY_YAML}: [ bare ]\n`);
    const manifest = path.join(home, "harness.yaml");
    fs.writeFileSync(manifest, `version: 1\n${KEY_YAML}: [ { name: a } ]\n`);
    const r = await execWithHome(home, ["describe", "--config", manifest, "--project", "p"]);
    expect(r.code).toBe(70);
    expect(r.stderr.startsWith(`override merge failed at ${KEY_ESCAPED}: `)).toBe(true);
    expect(r.stderr).toContain("cannot merge override plain-list onto base named-list");
    // The key's LF is rendered, so the message stays the single line it is.
    assertEscaped(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });
});
