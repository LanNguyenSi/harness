import { Command } from "commander";
import * as fs from "node:fs";
import * as path from "node:path";
import { startProbeChild, within, type ProbeChild } from "../probes/probe-child.js";
import { buildProbeEnv } from "../probes/probe-env.js";
import {
  VERSION_PROBE_PROGRAM_NOT_FOUND,
  VERSION_PROBE_PROGRAM_UNSTARTABLE,
  type VersionProbeResult,
} from "../probes/version-probe.js";
import { HermeticSpawnViolationError } from "../runtime/hermetic-spawn-guard.js";
import { HarnessHomeEnvError } from "../runtime/home-dir.js";

// Production version probe for `harness doctor`: one version command with a
// 5s limit and at most 64 KiB of output;
// `VERSION_PROBE_PROGRAM_NOT_FOUND` when the command's program is not there,
// `VERSION_PROBE_PROGRAM_UNSTARTABLE` when it is there but its shebang
// interpreter is not, and `null` for every other failure
// (`src/probes/version-probe.ts`). Tests inject their own probe; the CLI
// entrypoint wires this default.
//
// The child gets the projected probe environment (`src/probes/probe-env.ts`),
// the same projection the MCP health probe uses; a version command has no
// declared `env:` behind it, so it sees the allowlist projection only. Its
// process group, what happens when harness is signalled, and the teardown are
// the shared helper's (`src/probes/probe-child.ts`): the group is SIGKILLed
// at once, also after a success, because a launcher (`npx`, `uvx`) can leave
// a grandchild running once the command itself printed its version.

const VERSION_PROBE_TIMEOUT_MS = 5_000;
const VERSION_PROBE_OUTPUT_BYTES = 64 * 1024;

/**
 * Would `spawn` resolve `exe` for a child with `env`? As the OS does: a name
 * containing a directory separator must itself be an executable file;
 * otherwise every entry of the PATH the child got is searched for an
 * executable file of that name (on win32, with each PATHEXT extension tried
 * too). This is the lookup that tells a spawn-time ENOENT between the two
 * causes it has: no program of that name exists, versus an existing script
 * whose shebang interpreter does not exist.
 */
function spawnResolvesToProgram(exe: string, env: NodeJS.ProcessEnv): boolean {
  const usable = (p: string): boolean => {
    try {
      return fs.statSync(p).isFile() && fs.accessSync(p, fs.constants.X_OK) === undefined;
    } catch {
      return false;
    }
  };
  const candidates = (base: string): string[] => {
    if (process.platform !== "win32" || path.extname(base) !== "") return [base];
    const exts = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((e) => e !== "");
    return [base, ...exts.map((ext) => base + ext.toLowerCase())];
  };
  if (exe.includes("/") || exe.includes("\\") || /^[a-zA-Z]:/.test(exe)) {
    return candidates(exe).some(usable);
  }
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    if (candidates(path.join(dir, exe)).some(usable)) return true;
  }
  return false;
}

export async function defaultVersionProbe(cmd: readonly string[]): Promise<VersionProbeResult> {
  const [exe, ...args] = cmd;
  if (exe === undefined) return null;
  const env = buildProbeEnv().env;
  let child: ProbeChild;
  try {
    child = startProbeChild({
      exe,
      args,
      env,
      kind: "command",
      stdoutLimit: VERSION_PROBE_OUTPUT_BYTES,
    });
  } catch {
    return null;
  }
  const exit = await within(VERSION_PROBE_TIMEOUT_MS, child.exited);
  await child.end();
  // `spawn` refused to start the program (ENOENT). Two causes answer here,
  // told apart by a lookup after the fact: no program of that name exists
  // (`spawn` reported it as an error event with no pid, never as an exit) —
  // a missing install, `VERSION_PROBE_PROGRAM_NOT_FOUND` — or an existing
  // script whose shebang interpreter is missing, `VERSION_PROBE_PROGRAM_
  // UNSTARTABLE`: the program is there, so this is not "not found", and the
  // interpreter, not the environment, is the finding. Every other failure
  // stays `null`; a command that reaches a shell and fails there exits 127
  // and stays `null`.
  if (exit?.kind === "spawn-error") {
    if (exit.error.code !== "ENOENT") return null;
    return spawnResolvesToProgram(exe, env)
      ? VERSION_PROBE_PROGRAM_UNSTARTABLE
      : VERSION_PROBE_PROGRAM_NOT_FOUND;
  }
  if (exit?.kind !== "exit" || exit.code !== 0) return null;
  // Empty once the output went over the limit, so that fails too.
  return child.stdoutText().trim() || null;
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
