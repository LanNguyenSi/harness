// The answer contract of ONE version command run by `harness doctor`
// (`defaultVersionProbe` in `src/cli/index.ts`) and what the four surfaces
// that declare one (`tools.cli[]`, `tools.mcp[]`, `hooks[]`,
// `memory.router`) make of it.
//
// Three answers, not two:
//   - a string: the command's stdout, parsed by the caller into a version;
//   - `VERSION_PROBE_PROGRAM_NOT_FOUND`: the program the command names is not
//     there (`spawn` reported ENOENT and a lookup after it found nothing).
//     That is a missing install, not a probe problem, so the line says it is
//     not found and says NOTHING about the environment the probe runs with —
//     a reduced environment never makes a program absent;
//   - `VERSION_PROBE_PROGRAM_UNSTARTABLE`: `spawn` reported ENOENT but the
//     program IS there (as the given path, or on the PATH the child gets).
//     The only such case is a script whose shebang interpreter is missing:
//     the line says the program exists but could not be started for that
//     reason, and says nothing about the environment either — the interpreter,
//     not a withheld variable, is the whole finding;
//   - `null`: every other failure (a non-zero exit, a timeout, output over
//     the limit, a program that exists but cannot be executed). Those lines
//     do name the reduced environment, because for them a withheld variable
//     is a candidate cause.
//
// A missing program reached through a shell (`sh -c "no-such-bin --version"`)
// answers with exit 127, which is indistinguishable from any other non-zero
// exit of that shell, so it stays in the `null` bucket and keeps the
// environment sentence.

/** The probe's answer when the program the command names does not exist. */
export const VERSION_PROBE_PROGRAM_NOT_FOUND: unique symbol = Symbol(
  "harness:version-probe-program-not-found",
);

/**
 * The probe's answer when the program the command names EXISTS (as the given
 * path, or on the PATH the child gets) but `spawn` still reported ENOENT: the
 * interpreter named by the program's shebang is not there, so an existing
 * program could not be started.
 */
export const VERSION_PROBE_PROGRAM_UNSTARTABLE: unique symbol = Symbol(
  "harness:version-probe-program-unstartable",
);

/** One version probe's answer: stdout, a marker, or `null`. */
export type VersionProbeResult =
  | string
  | typeof VERSION_PROBE_PROGRAM_NOT_FOUND
  | typeof VERSION_PROBE_PROGRAM_UNSTARTABLE
  | null;

/** Runs one version command; may answer with the value or a promise of it. */
export type VersionProbe = (cmd: readonly string[]) => VersionProbeResult | Promise<VersionProbeResult>;

/**
 * The line a version check says instead of the failed-probe line when the
 * probe reported a program that is not there. No environment sentence: the
 * program's absence is the whole finding.
 */
export function programNotFoundMessage(command: readonly string[]): string {
  return `version command not found: ${command.join(" ")}`;
}

/**
 * The line a version check says when the program exists but `spawn` could not
 * start it because its shebang interpreter is missing. Like the not-found
 * line it carries no environment sentence: the missing interpreter is the
 * whole finding.
 */
export function programUnstartableMessage(command: readonly string[]): string {
  return (
    `version command could not be started: ${command.join(" ")} ` +
    "(the program exists but could not be run: its interpreter was not found)"
  );
}
