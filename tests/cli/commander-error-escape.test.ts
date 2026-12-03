// Commander's own parse errors (unknown option, unknown command, missing
// argument) reach stderr through the outputError hook in src/cli/index.ts,
// which escapes the message FULLY: the error line quotes the offending argv
// token verbatim, so a token carrying a control character -- including an LF
// that would split the line -- is escaped before it reaches stderr and the
// line stays a single line. Commander's own `\n(Did you mean ...?)` tail (its
// names come from the registered commands and options, never from argv) is
// split off first and stays a line of its own. Everything else reaches stderr
// through the writeErr wrapper, which escapes ONE LINE AT A TIME so the help
// block Commander prints on such an error keeps its layout. writeOut (help,
// version) is the unwrapped sink, so --help and --version are byte-for-byte
// unchanged.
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

describe("help-on-error and the did-you-mean line keep their line layout", () => {
  // Commander prints the help block through writeErr when a command needs an
  // argument or a subcommand, so escaping that sink as ONE LINE (the earlier
  // draft) folded the whole block onto a single line with a visible \u000A
  // between every pair of its lines. The error line itself is escaped fully in
  // outputError, so this layout survives while an argv token still stays
  // inside its own line.
  it("harness with no arguments keeps the multi-line help block on stderr", async () => {
    const r = await exec([]);
    expect(r.code).toBe(64);
    const help = await exec(["--help"]);
    // Same block as --help on stdout, line for line (the base behaviour).
    expect(r.stderr).toBe(help.stdout);
    expect(r.stderr.startsWith("Usage: harness [options] [command]\n")).toBe(true);
    expect(r.stderr.split("\n").length).toBeGreaterThan(6);
    expect(r.stderr).not.toContain("\\u000A");
  });

  it("harness gate with no subcommand keeps its multi-line help block on stderr", async () => {
    const r = await exec(["gate"]);
    expect(r.code).toBe(64);
    const help = await exec(["gate", "--help"]);
    expect(r.stderr).toBe(help.stdout);
    expect(r.stderr.startsWith("Usage: harness gate [options] [command]\n")).toBe(true);
    expect(r.stderr.split("\n").length).toBeGreaterThan(6);
    expect(r.stderr).not.toContain("\\u000A");
  });

  it("a typo'd subcommand prints the error and the suggestion on two lines", async () => {
    const r = await exec(["gatee"]);
    expect(r.code).toBe(64);
    const lines = r.stderr.split("\n");
    // Error line + suggestion line + the newline Commander wrote.
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("error: unknown command 'gatee'");
    expect(lines[1]).toBe("(Did you mean gate?)");
    noRaw(r.stderr);
  });

  it("a typo'd option prints the error and the suggestion on two lines", async () => {
    const r = await exec(["validate", "--configg"]);
    expect(r.code).toBe(64);
    const lines = r.stderr.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("error: unknown option '--configg'");
    expect(lines[1]).toBe("(Did you mean --config?)");
    noRaw(r.stderr);
  });

  it("the error line is escaped whole even when a suggestion line follows", async () => {
    // `ga\nte` is one edit from `gate`, so Commander adds its suggestion; the
    // token's LF belongs to the error line and must not survive the full
    // escape that branch applies (only the suggestion's own break stays).
    const r = await exec(["ga\u000Ate"]);
    expect(r.code).toBe(64);
    const lines = r.stderr.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("error: unknown command 'ga\\u000Ate'");
    expect(lines[1]).toBe("(Did you mean gate?)");
    noRaw(r.stderr);
  });

  it("an argv token cannot forge the suggestion line", async () => {
    // The token carries Commander's own tail shape; because Commander quotes
    // it, the quoted line still ends with a quote, the tail is not split off,
    // and the whole payload stays escaped inside one line.
    const r = await exec(["gate'\n(Did you mean uninstall?)"]);
    expect(r.code).toBe(64);
    expect(r.stderr.split("\n")).toHaveLength(2);
    expect(r.stderr.startsWith("error: unknown command 'gate")).toBe(true);
    expect(r.stderr).toContain("\\u000A(Did you mean uninstall?)");
    noRaw(r.stderr);
  });
});
