import { spawnSync } from "node:child_process";
import { Command } from "commander";
import { HermeticSpawnViolationError } from "../runtime/hermetic-spawn-guard.js";

// Production version probe for `harness doctor`: synchronous --version
// invocation with a 5s timeout. Tests inject their own probe; the CLI
// entrypoint wires this default. Same shape as `cli/doctor/codex.ts`.
export function defaultVersionProbe(cmd: readonly string[]): string | null {
  if (cmd.length === 0) return null;
  try {
    const result = spawnSync(cmd[0]!, cmd.slice(1), {
      encoding: "utf8",
      timeout: 5_000,
    });
    if (result.status !== 0 || result.error) return null;
    return (result.stdout ?? "").trim() || null;
  } catch {
    return null;
  }
}
import { EX_USAGE, HarnessExitError } from "./exit-codes.js";
import { escapeControlCharsForDisplay, escapeControlCharsPerLineForDisplay } from "../io/display-text.js";
import { VERSION } from "../version.js";
import { registerRemove } from "./remove/register.js";
import { registerUninstall } from "./uninstall/register.js";
import { registerOperatorLifecycle } from "./register-operator-lifecycle.js";
import { registerInspectGroup } from "./register-inspect-group.js";
import { registerSetupGroup } from "./register-setup-group.js";
import { registerPackGroup } from "./register-pack-group.js";
import { registerGateGroup } from "./register-gate-group.js";

export interface RunOptions {
  argv?: string[];
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
}

export function buildProgram(opts: RunOptions = {}): Command {
  const stdout = opts.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = opts.stderr ?? ((s: string) => process.stderr.write(s));

  const program = new Command();
  program
    .name("harness")
    .description("Declarative control plane for agent harnesses")
    .version(VERSION)
    .configureOutput({
      writeOut: stdout,
      // Commander's own parse errors (unknown option, unknown command, missing
      // argument) write a single `error: <text>` line that quotes the offending
      // argv token verbatim, so that token can carry a control character --
      // including an LF that would split the line. Escape the whole line here
      // (not per line: a parse error is one logical line, and its quoted value
      // must stay inside it), then keep the single trailing newline Commander
      // wrote so the message still ends as one line. Help and version text go
      // through writeOut, which stays untouched.
      writeErr: (s: string) => {
        const trailing = s.endsWith("\n") ? "\n" : "";
        const body = trailing ? s.slice(0, -1) : s;
        stderr(`${escapeControlCharsForDisplay(body)}${trailing}`);
      },
    })
    .exitOverride((err) => {
      // Commander exits with code 0 + writes the help/version text itself for
      // --help and --version. Suppress our re-throw on those so we don't get
      // a duplicate stderr line + a non-zero exit on a successful display.
      if (err.exitCode === 0) {
        throw new HarnessExitError("", 0);
      }
      // unknownOption / unknownCommand / missingArgument exit 1 by default.
      // Map them to EX_USAGE per ARCHITECTURE §9 sysexits, and pass empty
      // message because Commander already wrote the human-readable text.
      const code = err.exitCode === 1 ? EX_USAGE : (err.exitCode ?? EX_USAGE);
      throw new HarnessExitError("", code);
    });

  registerInspectGroup(program, { stdout, stderr }, opts);

  registerSetupGroup(program, { stdout, stderr });

  registerRemove(program, { stdout, stderr });

  registerPackGroup(program, { stdout, stderr });

  registerGateGroup(program, { stdout, stderr });

  registerUninstall(program, { stdout, stderr });

  registerOperatorLifecycle(program, { stdout, stderr });

  return program;
}

export async function run(opts: RunOptions = {}): Promise<number> {
  const argv = opts.argv ?? process.argv.slice(2);
  const stderr = opts.stderr ?? ((s: string) => process.stderr.write(s));
  const program = buildProgram(opts);
  try {
    await program.parseAsync(argv, { from: "user" });
    return 0;
  } catch (err) {
    // Defense-in-depth (task 325ace29): a hermetic-spawn-guard violation
    // must always propagate out of run() as a hard failure, never be
    // folded into the generic "return 70" branch below. Without this,
    // any test that merely asserts "exit code != 0" (rather than the
    // specific message) would mask a future real spawn slipping past a
    // guarded call site. This is production-neutral: the guard
    // (src/runtime/hermetic-spawn-guard.ts) only ever throws when
    // `process.env.VITEST` is set, which a real, standalone `harness`
    // invocation never has — so this branch is unreachable outside of
    // vitest and changes no production behavior.
    if (err instanceof HermeticSpawnViolationError) throw err;
    if (err instanceof HarnessExitError) {
      // The one choke point every exit message passes: each line is escaped
      // (src/io/display-text.ts), so every control, bidi and line-separator
      // character is neutralised while the message's own line breaks survive
      // (a multi-line diagnostic stays a block). A value interpolated into a
      // message escapes itself at its own site (LF becomes \u000A there), so
      // no value can break a line here even though this pass keeps LF as a
      // separator. Already-escaped text passes through unchanged, so a message
      // whose site escaped the value is not escaped twice.
      if (err.exitCode !== 0 && err.message) stderr(`${escapeControlCharsPerLineForDisplay(err.message)}\n`);
      return err.exitCode;
    }
    stderr(`${escapeControlCharsPerLineForDisplay(String((err as Error).message ?? err))}\n`);
    return 70;
  }
}
