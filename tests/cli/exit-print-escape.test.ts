// `run()` in src/cli/index.ts is the one choke point every exit message
// passes: the branch that prints a `HarnessExitError` message and the branch
// that prints an unexpected error's message. Both escape the message ONE LINE
// AT A TIME (src/io/display-text.ts), so a control, bidi or line-separator
// character a message carries cannot forge a terminal control sequence, while
// the line breaks the message was written with survive (a multi-line
// validation or wizard diagnostic stays a block), and text that is already
// escaped is printed unchanged (a site that escaped its own value is not
// escaped twice).
//
// Routes are real CLI paths whose message is NOT escaped at its own site, so
// only the choke point can escape it: `validate --config <payload path>`
// (loader.ts names the missing file), and `apply --target <name>/<file>` where
// `<name>` is an existing file (an fs error that is not a HarnessExitError,
// so run()'s generic branch prints it with exit 70).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli/index.js";

// Built from escapes only (check:no-raw-control-bytes).
// BEL, ESC, a RLO override and a line separator, no LF.
const CTRL = "a\u0007b\u001bc\u202Ed\u2028e";
const CTRL_ESCAPED = "a\\u0007b\\u001Bc\\u202Ed\\u2028e";
// An LF that is part of the message's layout, plus an ESC sequence.
const MULTI = "evil\nwarning: fake\u001b[31m";
const MULTI_ESCAPED = "evil\nwarning: fake\\u001B[31m";
// Already-escaped text: the six characters backslash-u-0-0-0-7 as plain text.
const ALREADY = "evil\\u0007fake";

async function exec(argv: string[]): Promise<{ stderr: string; code: number }> {
  let stderr = "";
  const code = await run({
    argv,
    stdout: () => {},
    stderr: (s: string) => {
      stderr += s;
    },
  });
  return { stderr, code };
}

const noRaw = (text: string): void => {
  expect(text).not.toContain("\u0007");
  expect(text).not.toContain("\u001b");
  expect(text).not.toContain("\u202E");
  expect(text).not.toContain("\u2028");
};

let tmpRoot: string;
const MANIFEST = "version: 1\nhooks: []\npolicies: []\ntools:\n  builtin: { known: [] }\n";

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-exit-print-escape-"));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("run() escapes the exit message it prints, per line", () => {
  it("a HarnessExitError message carrying a control character prints escaped on one line", async () => {
    const r = await exec(["validate", "--config", path.join(tmpRoot, CTRL, "harness.yaml")]);
    expect(r.code).toBe(66);
    expect(r.stderr).toContain(path.join(tmpRoot, CTRL_ESCAPED, "harness.yaml"));
    noRaw(r.stderr);
    // One line (plus the trailing newline run() adds): nothing was forged.
    expect(r.stderr.split("\n")).toHaveLength(2);
    expect(r.stderr.split("\n")[0]!.startsWith("manifest not found: ")).toBe(true);
  });

  it("a multi-line HarnessExitError message keeps its line breaks and escapes each line", async () => {
    const r = await exec(["validate", "--config", path.join(tmpRoot, MULTI, "harness.yaml")]);
    expect(r.code).toBe(66);
    expect(r.stderr).toContain(path.join(tmpRoot, MULTI_ESCAPED, "harness.yaml"));
    noRaw(r.stderr);
    // The message's own LF survives as a line break: two content lines plus
    // run()'s trailing newline. Whole-message escaping would have folded them
    // into one line with a visible \u000A.
    const lines = r.stderr.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]!.startsWith("warning: fake\\u001B[31m")).toBe(true);
  });

  it("an already-escaped exit message is printed unchanged", async () => {
    const r = await exec(["validate", "--config", path.join(tmpRoot, ALREADY, "harness.yaml")]);
    expect(r.code).toBe(66);
    expect(r.stderr).toContain(path.join(tmpRoot, ALREADY, "harness.yaml"));
    // Exactly one line, and the \u0007 text is neither shortened nor doubled.
    expect(r.stderr.split("\n")).toHaveLength(2);
    expect(r.stderr.match(/\\u0007/g)).toHaveLength(1);
  });

  it("a generic Error message prints escaped and keeps its line breaks (exit 70)", async () => {
    fs.writeFileSync(path.join(tmpRoot, "harness.yaml"), MANIFEST);
    const blocker = path.join(tmpRoot, MULTI);
    fs.writeFileSync(blocker, "not a directory\n");
    const r = await exec(["apply", "--config", path.join(tmpRoot, "harness.yaml"), "--target", path.join(blocker, "settings.json")]);
    expect(r.code).toBe(70);
    expect(r.stderr).toContain("EEXIST");
    expect(r.stderr).toContain(path.join(tmpRoot, MULTI_ESCAPED));
    noRaw(r.stderr);
    const lines = r.stderr.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]!.startsWith("warning: fake\\u001B[31m")).toBe(true);
  });
});
