// Commander's own parse errors (unknown option, unknown command, missing
// argument) print through the writeErr wrapper in src/cli/index.ts: the error
// line quotes the offending argv token verbatim, so a token carrying a control
// character -- including an LF that would split the line -- is escaped before
// it reaches stderr, and the line stays a single line. writeOut (help, version)
// is the unwrapped sink, so --help and --version are byte-for-byte unchanged.
//
// Every control character in these inputs is built from a JS escape, never a
// raw byte (check:no-raw-control-bytes).
import { describe, expect, it } from "vitest";
import { run } from "../../src/cli/index.js";
import { VERSION } from "../../src/version.js";

const RAW = "ev\u0007il\nfake\u001b[31m\u202e";
const ESC = "ev\\u0007il\\u000Afake\\u001B[31m\\u202E";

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

function noRaw(text: string): void {
  for (const ch of ["\u0007", "\u001b", "\u202e"]) {
    expect(text).not.toContain(ch);
  }
}

describe("Commander parse errors print escaped, on one line", () => {
  it("an unknown option with an LF+ESC+U+202E token prints escaped on one line", async () => {
    const r = await exec(["validate", `--${RAW}`]);
    expect(r.code).toBe(64);
    expect(r.stderr.startsWith("error: unknown option '")).toBe(true);
    expect(r.stderr).toContain(ESC);
    noRaw(r.stderr);
    // One error line plus its terminating newline; the payload's LF stayed in.
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("an unknown command with an LF+ESC+U+202E token prints escaped on one line", async () => {
    const r = await exec([RAW]);
    expect(r.code).toBe(64);
    expect(r.stderr.startsWith("error: unknown command '")).toBe(true);
    expect(r.stderr).toContain(ESC);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("a missing argument still prints on one line via the same wrapper", async () => {
    // Commander names the missing argument (a fixed label), so the payload is
    // not echoed; the wrapper still runs on this error and the line stays one.
    const r = await exec(["remove", RAW]);
    expect(r.code).toBe(64);
    expect(r.stderr).toContain("missing required argument");
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });
});

describe("writeOut stays the unwrapped sink (help and version unchanged)", () => {
  it("--help prints the normal multi-line usage with nothing on stderr", async () => {
    const r = await exec(["--help"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout.startsWith("Usage: harness")).toBe(true);
    expect(r.stdout).toContain("Commands:");
    // A real help block: many lines, so the trailing-newline split is large.
    expect(r.stdout.split("\n").length).toBeGreaterThan(6);
  });

  it("--version prints the raw version line", async () => {
    const r = await exec(["--version"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe(`${VERSION}\n`);
  });
});
