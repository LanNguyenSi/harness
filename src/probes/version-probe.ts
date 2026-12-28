// The answer contract of ONE version command run by `harness doctor`
// (`defaultVersionProbe` in `src/cli/index.ts`) and what the four surfaces
// that declare one (`tools.cli[]`, `tools.mcp[]`, `hooks[]`,
// `memory.router`) make of it.
//
// Three answers, not two:
//   - a string: the command's stdout, parsed by the caller into a version;
//   - `VERSION_PROBE_PROGRAM_NOT_FOUND`: the program the command names could
//     not be started because it is not there (`spawn` reported ENOENT). That
//     is a missing install, not a probe problem, so the line says it is not
//     found and says NOTHING about the environment the probe runs with —
//     a reduced environment never makes a program absent;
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

/** One version probe's answer: stdout, the missing-program marker, or `null`. */
export type VersionProbeResult = string | typeof VERSION_PROBE_PROGRAM_NOT_FOUND | null;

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
