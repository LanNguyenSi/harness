// Three `harness init` / `harness add` validators repeat a rejected argv
// value in the HarnessExitError message they throw: the unknown `--template`,
// the invalid `--blocking`, and the invalid integer flag (`--budget-ms`,
// `--health-timeout-ms`) and `--enabled` values. Each escapes the repeated
// value with the visible \uXXXX form, so a BEL, an ESC sequence, a bidi
// override or a line separator typed on the command line cannot forge an
// extra stderr line or send terminal escapes when run() prints the message.
// Each message is checked as thrown (the site's own text, before run()'s
// print choke point, which tests/cli/exit-print-escape.test.ts pins
// separately); the expected-value list and the flag label are fixed text and
// stay unchanged.
import { describe, expect, it } from "vitest";
import { buildProgram } from "../../src/cli/index.js";
import { EX_USAGE, HarnessExitError } from "../../src/cli/exit-codes.js";

// Built from escapes only (check:no-raw-control-bytes): BEL, ESC, a RLO
// override, a line separator and an LF.
const EVIL = "evil\nwarning: fake\u0007\u001b[31m\u202E\u2028x";
const ESCAPED = "evil\\u000Awarning: fake\\u0007\\u001B[31m\\u202E\\u2028x";

/** Runs one argv through the real CLI wiring and returns the thrown message. */
async function thrownMessage(argv: string[]): Promise<HarnessExitError> {
  let thrown: unknown;
  try {
    await buildProgram({
      stdout: () => {},
      stderr: () => {},
    }).parseAsync(argv, { from: "user" });
  } catch (err) {
    thrown = err;
  }
  expect(thrown, `no throw for ${JSON.stringify(argv)}`).toBeInstanceOf(HarnessExitError);
  return thrown as HarnessExitError;
}

const noRaw = (text: string): void => {
  expect(text).not.toContain("\u0007");
  expect(text).not.toContain("\u001b");
  expect(text).not.toContain("\u202E");
  expect(text).not.toContain("\u2028");
};

describe("the setup group escapes the rejected argv value it repeats", () => {
  it("`init --template <payload>` names the value escaped and keeps the expected list", async () => {
    const err = await thrownMessage(["init", "--template", EVIL]);
    expect(err.exitCode).toBe(EX_USAGE);
    expect(err.message).toBe(
      `unknown template "${ESCAPED}"; expected one of minimal, solo, team, full`,
    );
    noRaw(err.message);
    // One line: the payload's own LF is not a line break in the message.
    expect(err.message.split("\n")).toHaveLength(1);
  });

  it("`add hook --blocking <payload>` names the value escaped and keeps the expected list", async () => {
    const err = await thrownMessage([
      "add",
      "hook",
      "h",
      "--event",
      "SessionStart",
      "--command",
      "c",
      "--blocking",
      EVIL,
    ]);
    expect(err.exitCode).toBe(EX_USAGE);
    expect(err.message).toBe(
      `invalid --blocking value "${ESCAPED}"; expected one of false, soft, hard`,
    );
    noRaw(err.message);
    expect(err.message.split("\n")).toHaveLength(1);
  });

  it("`add hook --budget-ms <payload>` names the value escaped and keeps the flag label", async () => {
    const err = await thrownMessage([
      "add",
      "hook",
      "h",
      "--event",
      "SessionStart",
      "--command",
      "c",
      "--budget-ms",
      EVIL,
    ]);
    expect(err.exitCode).toBe(EX_USAGE);
    expect(err.message).toBe(`invalid --budget-ms value "${ESCAPED}"; expected an integer`);
    noRaw(err.message);
    expect(err.message.split("\n")).toHaveLength(1);
  });

  it("`add mcp --health-timeout-ms <payload>` shares the integer validator and escapes", async () => {
    const err = await thrownMessage([
      "add",
      "mcp",
      "n",
      "--command",
      "c",
      // The timeout flag is only parsed when a health verb was given.
      "--health-verb",
      "ping",
      "--health-timeout-ms",
      EVIL,
    ]);
    expect(err.exitCode).toBe(EX_USAGE);
    expect(err.message).toBe(
      `invalid --health-timeout-ms value "${ESCAPED}"; expected an integer`,
    );
    noRaw(err.message);
    expect(err.message.split("\n")).toHaveLength(1);
  });

  it("`add mcp --enabled <payload>` names the value escaped and keeps the expected list", async () => {
    const err = await thrownMessage(["add", "mcp", "n", "--command", "c", "--enabled", EVIL]);
    expect(err.exitCode).toBe(EX_USAGE);
    expect(err.message).toBe(`invalid --enabled value "${ESCAPED}"; expected true or false`);
    noRaw(err.message);
    expect(err.message.split("\n")).toHaveLength(1);
  });

  it("a plain-text rejected value is unchanged by the escape", async () => {
    const err = await thrownMessage(["init", "--template", "minima1"]);
    expect(err.message).toBe(
      'unknown template "minima1"; expected one of minimal, solo, team, full',
    );
  });
});
