import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { buildProbeEnv } from "../probes/probe-env.js";
import { HermeticSpawnViolationError } from "../runtime/hermetic-spawn-guard.js";
import { HarnessHomeEnvError } from "../runtime/home-dir.js";

// Production version probe for `harness doctor`: one synchronous version
// command with a 5s limit. Tests inject their own probe; the CLI
// entrypoint wires this default.
//
// The child gets the projected probe environment (`src/probes/probe-env.ts`),
// the same projection the MCP health probe uses; a version command has no
// declared `env:` behind it, so it sees the allowlist projection only.
//
// stdout goes to a temporary file, not a pipe: a version command is often a
// launcher (`npx`, `uvx`) whose grandchildren inherit an open pipe and keep
// it alive, and a pipe-backed `spawnSync` returns only when the grandchild
// exits, not at the timeout. A regular file holds no pipe, so `spawnSync`
// returns at the limit even when a grandchild ignores the kill. The pid is
// guarded because a failed spawn reports no usable pid, and `process.kill`
// of 0 or -1 would signal harness's own group or every process of the user.
//
// On POSIX the command runs detached (its own process group) and the whole
// group is SIGKILLed after the call (also after a success) because a
// launcher can leave a background grandchild running once the command itself
// printed its version and exited, and `spawnSync` reaps only the direct
// child. `killSignal: "SIGKILL"` with no grace: a version command has
// nothing to save. win32 has no process groups, so no detach and no group
// kill there; a failed spawn answers at once on both platforms.

const VERSION_PROBE_TIMEOUT_MS = 5_000;

export function defaultVersionProbe(cmd: readonly string[]): string | null {
  if (cmd.length === 0) return null;
  const { env } = buildProbeEnv();
  const posix = process.platform !== "win32";
  let dir: string | undefined;
  let out: number | undefined;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-version-probe-"));
    const outPath = path.join(dir, "out");
    out = fs.openSync(outPath, "w");
    const result = spawnSync(cmd[0]!, cmd.slice(1), {
      stdio: ["ignore", out, "ignore"],
      env,
      timeout: VERSION_PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL",
      ...(posix ? { detached: true } : {}),
    });
    if (posix && result.pid !== undefined && result.pid > 1) {
      try {
        process.kill(-result.pid, "SIGKILL");
      } catch {
        /* the group is already empty (ESRCH) */
      }
    }
    if (result.status !== 0 || result.error) return null;
    return fs.readFileSync(outPath, "utf8").trim() || null;
  } catch {
    return null;
  } finally {
    if (out !== undefined) {
      try {
        fs.closeSync(out);
      } catch {
        /* already closed */
      }
    }
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
  }
}
import { EX_USAGE, HarnessExitError } from "./exit-codes.js";
import { escapeControlCharsForDisplay, escapeControlCharsPerLineForDisplay } from "../io/display-text.js";
import { OverrideMergeError } from "../overrides/merge.js";
import { ManifestParseError } from "../schema/index.js";
import { formatManifestValidationIssues } from "./manifest-validation-text.js";
import { VERSION } from "../version.js";
import { registerRemove } from "./remove/register.js";
import { registerUninstall } from "./uninstall/register.js";
import { registerOperatorLifecycle } from "./register-operator-lifecycle.js";
import { registerInspectGroup } from "./register-inspect-group.js";
import { registerSetupGroup } from "./register-setup-group.js";
import { registerPackGroup } from "./register-pack-group.js";
import { refuseUnreadArguments, registerGateGroup } from "./register-gate-group.js";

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
      // Commander writes three kinds of text through writeErr: the help block
      // it prints when a command is missing or a parse fails (multi-line, the
      // line breaks are its layout), a parse error's `(Did you mean ...?)`
      // suggestion line, and the error line itself (via outputError below).
      // Escape one line at a time so every control character of every line is
      // rendered while the line breaks of a help block survive. The error line
      // that quotes an argv token arrives here already escaped (fully) by
      // outputError, and the escape is idempotent, so it passes through
      // unchanged.
      writeErr: (s: string) => stderr(escapeControlCharsPerLineForDisplay(s)),
      // outputError is used only for Commander's error messages, never for
      // help. The message quotes the offending argv token verbatim, so it is
      // escaped fully (not per line): an LF in the token becomes \u000A and
      // stays inside the error line. Commander may append its own
      // `\n(Did you mean ...?)` line for an unknown command or option; the
      // suggested names come from the registered command and option names,
      // never from argv, so that tail is split off first and kept as its own
      // line. A token cannot forge the tail: Commander quotes it, so the
      // quoted line always ends with a closing quote.
      outputError: (s: string, write: (s: string) => void) => {
        const trailing = s.endsWith("\n") ? "\n" : "";
        const body = trailing ? s.slice(0, -1) : s;
        const tail = /\n(\(Did you mean .*\))$/.exec(body);
        if (tail) {
          const head = body.slice(0, tail.index);
          write(`${escapeControlCharsForDisplay(head)}\n${escapeControlCharsForDisplay(tail[1]!)}${trailing}`);
          return;
        }
        write(`${escapeControlCharsForDisplay(body)}${trailing}`);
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

  program.hook("preAction", (_program, command) => {
    // The branch-protection hook answers unread arguments itself, with exit 2:
    // an exit 64 from here would let a host run the tool call.
    if (command.name() === "branch-protection" && command.parent?.name() === "hook") return;
    refuseUnreadArguments(command);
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

// A host runs `pack hook ...` before a tool call and reads only exit 2 as a
// block: any other non-zero code lets the call run. The value of an option the
// parser rejects is unknown, so the call is recognised by the registered command
// names: the first argument that names a command of the program is `pack`, and
// the first later one that names a command of `pack` is `hook`.
function isPackHookCall(program: Command, argv: readonly string[]): boolean {
  const named = (parent: Command, arg: string): Command | undefined =>
    parent.commands.find((c) => c.name() === arg || c.aliases().includes(arg));
  const at = argv.findIndex((arg) => named(program, arg) !== undefined);
  const top = named(program, argv[at] ?? "");
  if (top?.name() !== "pack") return false;
  const sub = argv.slice(at + 1).find((arg) => named(top, arg) !== undefined);
  return named(top, sub ?? "")?.name() === "hook";
}

const HOOK_CALL_FAILED =
  "harness pack hook: BLOCK: the hook did not finish (see above), so no tool call is judged " +
  "and every one is refused. Ask the operator to correct the hook line, or the cause of the error above.\n";

export async function run(opts: RunOptions = {}): Promise<number> {
  const argv = opts.argv ?? process.argv.slice(2);
  const stderr = opts.stderr ?? ((s: string) => process.stderr.write(s));
  const program = buildProgram(opts);
  const code = await parseAndReport(program, argv, stderr);
  if (code === 0 || code === 2 || !isPackHookCall(program, argv)) return code;
  stderr(HOOK_CALL_FAILED);
  return 2;
}

async function parseAndReport(
  program: Command,
  argv: string[],
  stderr: (s: string) => void,
): Promise<number> {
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
      // (a multi-line diagnostic stays a block). Keeping LF as a separator is
      // what lets a multi-line block through, and it makes per-site escaping
      // the load-bearing guarantee: a value interpolated WITHOUT escaping at
      // its own site could still split a line here, so every site that repeats
      // a value escapes it (the manifest-validation re-raises rebuild their
      // text from `err.issues` through the escaping formatter in
      // src/cli/manifest-validation-text.ts). Every such site has its own test
      // except the three whose value cannot carry an LF by construction: the
      // reseed available-entries list (src/cli/pack/reseed.ts:76) and the apply
      // policy-pack issue lines (src/cli/apply/apply.ts:828), whose pack names
      // a schema regex pins to [A-Za-z0-9._-] and whose free-text part is
      // JSON-quoted, and the init template label (src/cli/init/index.ts:98), a
      // code-side template name. Those escape as defence in depth and stay
      // untested. Already-escaped text passes through unchanged, so a message
      // whose site escaped the value is not escaped twice.
      if (err.exitCode !== 0 && err.message) stderr(`${escapeControlCharsPerLineForDisplay(err.message)}\n`);
      return err.exitCode;
    }
    // An unusable `$HARNESS_HOME` (relative, or a leading `~`) is the
    // operator's input, not a harness bug: exit 64 with the error's own
    // message, which already names the variable and carries the received value
    // escaped. Every verb resolves the state root through the shared resolver
    // (src/runtime/home-dir.ts), so this one mapping covers all of them.
    if (err instanceof HarnessHomeEnvError) {
      stderr(`${escapeControlCharsPerLineForDisplay(err.message)}\n`);
      return EX_USAGE;
    }
    // The unexpected-error branch (exit 70): two file-driven errors reach this
    // point unescaped. A ManifestParseError the caller did not wrap (adopt's
    // unwrapped `parseManifest`, src/cli/adopt/index.ts) joins its issues
    // verbatim, so it is rebuilt from the escaped issues exactly like the
    // HarnessExitError re-raises above; an OverrideMergeError the loader
    // rethrows as-is (src/cli/loader.ts) carries the conflicting file-supplied
    // key in its message, so it is escaped whole (one line). Their exit codes
    // stay 70: only the text is handled here.
    if (err instanceof ManifestParseError) {
      stderr(`${formatManifestValidationIssues(err)}\n`);
    } else if (err instanceof OverrideMergeError) {
      stderr(`${escapeControlCharsForDisplay(err.message)}\n`);
    } else {
      stderr(`${escapeControlCharsPerLineForDisplay(String((err as Error).message ?? err))}\n`);
    }
    return 70;
  }
}
