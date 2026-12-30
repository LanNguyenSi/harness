// The command line a blocking PreToolUse hook runs, and the one place that
// recognises it again.
//
// A hook command is resolved through PATH when the agent process spawns it.
// When `harness` is not on that PATH (the usual way: an nvm switch left the
// npm global bin directory off the agent's PATH) the shell exits 127. Both
// runtimes read only exit 2 on a PreToolUse hook as a block: Claude Code
// treats any other non-zero exit as a non-blocking error and runs the tool,
// and Codex reports the hook as failed and runs the tool. A bare
// `harness pack hook ...` therefore turned a missing binary into "no
// protection installed", silently. So does a `harness` that is found but
// cannot start or crashes (`#!/usr/bin/env node` with node off the PATH exits
// 127, a bad interpreter or a module load error exits 1).
//
// The guarded form therefore does two things. It checks for the binary first
// and answers exit 2 with a reason on stderr (the reason is what both runtimes
// show for a block; Codex treats exit 2 without a stderr reason as a failure
// again). It then runs the hook as a child, not through `exec`, and maps its
// exit code: 0 (allow, or Claude Code's JSON deny envelope on stdout) and 2
// (the hook's own block) pass through unchanged, every other code (a crash,
// a signal, 127, a load error) becomes exit 2 with a reason. stdin and stdout
// are inherited, so the hook sees the event and writes its envelope exactly as
// before. The difference from `exec`: when the runtime kills the hook at its
// timeout it kills the shell, and the hook process is orphaned. It keeps the
// inherited pipes and runs to completion within its own bounds (about 3 s),
// so its stdout can still arrive after the shell was killed; only a block can
// be late, because the hook writes nothing to stdout when it allows. A
// timeout kill is read as an allow either way, which is why the hook bounds
// itself below its budget.
//
// It is wrapped in `/bin/sh -c '...'` because the runtimes do not all start a
// hook with a POSIX shell: Codex runs the command with the user's `$SHELL -c`
// (fish before 4.0 has no `{ ...; }` group, so the guard would be a syntax
// error and exit non-2). The outer line is only a single-quoted word, which
// every shell parses the same way; the guard itself always runs under sh.
// The script holds no single quote or backslash, so the quoting stays
// trivially correct; its `$` and `"` sit inside the outer single quotes.
//
// The line needs a POSIX `/bin/sh` on the host that starts the hook (linux,
// darwin, WSL2). On native Windows the runtime may start hooks through
// cmd.exe or PowerShell, where `/bin/sh` does not resolve and both runtimes
// read a failed spawn as an allow; apply and doctor warn there instead of
// leaving the gate looking active (`guardedHookHostWarning`).

/** The command word every guarded line runs and the PATH lookup targets. */
const HARNESS_BINARY = "harness";

// Both reasons are shown to the guarded agent as the block reason. They state
// the diagnosis and send the agent to the operator; they must never tell the
// agent how to switch the gate off (disabling is operator-only, from an
// un-hooked shell), so the hand-removal recovery lives in the docs only.

/** What the guard writes to stderr when the binary is missing. `gate` takes no quote, `$` or backslash. */
function missingBinaryReason(gate: string): string {
  return (
    `harness not found on PATH: ${gate} cannot run, so this tool call is blocked. ` +
    "Ask the operator to fix the harness install or PATH; do not edit hook settings yourself."
  );
}

/** The reason of the branch-protection line. */
export const MISSING_BINARY_REASON = missingBinaryReason("branch protection");

/** What the guard writes to stderr when the hook ended with a code other than 0 or 2. `$rc` is expanded by sh. */
export const COULD_NOT_RUN_REASON =
  "harness hook could not run (exit $rc), so this tool call is blocked. " +
  "Ask the operator to fix the harness install or PATH; do not edit hook settings yourself.";

// The builtin packs that ship a guarded line, and what stays refused while
// that line cannot run, so apply and doctor name what each one really blocks.
const GUARDED_PACKS = [
  { pack: "branch-protection", blocked: "edits", refused: "every Write/Edit" },
  { pack: "merge-guard", blocked: "shell calls", refused: "every shell call" },
] as const;

/** The builtin packs whose hook a guarded line among `commands` runs, each once, in a fixed order. */
export function guardedPackNames(commands: readonly string[]): string[] {
  const verbs = commands.map((c) => /^harness pack hook (\S+)/.exec(unwrapGuardedHarnessCommand(c) ?? "")?.[1]);
  return GUARDED_PACKS.filter((p) => verbs.includes(p.pack)).map((p) => p.pack);
}

/**
 * What a `harness` that cannot be found means for the installed guarded lines.
 * `packs` is empty when the only guarded lines are hand-written ones.
 */
export function guardedOutageText(packs: readonly string[]): string {
  const known = GUARDED_PACKS.filter((p) => packs.includes(p.pack));
  if (known.length === 0) {
    return "a guarded harness hook is installed: the tool calls it matches stay blocked until PATH is fixed.";
  }
  const installed = `${known.map((p) => p.pack).join(" and ")} hook${known.length > 1 ? "s are" : " is"} installed`;
  const blocked = known.map((p) => p.blocked).join(" and ");
  const refused = known.map((p) => p.refused).join(" and ");
  return `the ${installed}: ${blocked} stay blocked (${refused} is refused) until PATH is fixed.`;
}

function hostWarningText(packs: readonly string[]): string {
  const many = packs.length > 1;
  const subject = packs.length === 0 ? "a guarded" : packs.join(" and ");
  return (
    `${subject} hook ${many ? "lines need" : "line needs"} a POSIX sh (/bin/sh); on native Windows ` +
    `${many ? "they" : "it"} may not run and the ${many ? "gates" : "gate"} would fail open; run harness under WSL2`
  );
}

/**
 * What apply and doctor say on a host without a POSIX `/bin/sh` when the
 * branch-protection line is the guarded one. The line itself is not changed
 * for that host.
 */
export const GUARDED_HOOK_HOST_WARNING = hostWarningText(["branch-protection"]);

/**
 * The host warning for `platform` and the guarded packs that are wired, or
 * `null` where `/bin/sh` is expected to exist.
 */
export function guardedHookHostWarning(platform: NodeJS.Platform, packs: readonly string[]): string | null {
  return platform === "win32" ? hostWarningText(packs) : null;
}

/**
 * The line a blocking harness hook runs. `subcommand` is everything after the
 * `harness` word (`pack hook branch-protection --runtime codex`); it must not
 * contain a single quote or a semicolon. `gate` names, in the missing-binary
 * reason, what cannot run.
 */
export function guardedHarnessCommand(subcommand: string, gate = "branch protection"): string {
  if (subcommand.includes("'") || subcommand.includes(";")) {
    throw new Error("guardedHarnessCommand: the subcommand must not contain a single quote or a semicolon");
  }
  const script =
    `command -v ${HARNESS_BINARY} >/dev/null 2>&1 || ` +
    `{ echo "${missingBinaryReason(gate)}" >&2; exit 2; }; ` +
    `${HARNESS_BINARY} ${subcommand}; rc=$?; ` +
    `[ "$rc" -eq 0 ] || [ "$rc" -eq 2 ] || ` +
    `{ echo "${COULD_NOT_RUN_REASON}" >&2; exit 2; }; ` +
    `exit "$rc"`;
  return `/bin/sh -c '${script}'`;
}

// Matches any release's guarded line of this shape: the reason texts are not
// pinned, so a line whose wording later changes is still recognised. The
// earlier `exec` form was never released, so only the bare line and this
// form need recognising.
const GUARDED_LINE =
  /^\/bin\/sh -c 'command -v harness >\/dev\/null 2>&1 \|\| \{ echo "[^"'\\$]*" >&2; exit 2; \}; (harness [^';]+); rc=\$\?; \[ "\$rc" -eq 0 \] \|\| \[ "\$rc" -eq 2 \] \|\| \{ echo "[^"'\\]*" >&2; exit 2; \}; exit "\$rc"'$/;

/**
 * The plain `harness <subcommand>` command a guarded line runs, or `null`
 * when `command` is not a guarded line.
 */
export function unwrapGuardedHarnessCommand(command: string): string | null {
  const m = GUARDED_LINE.exec(command.trim());
  return m === null ? null : (m[1] as string);
}

/**
 * `command` as a plain harness invocation: the inner `harness <subcommand>`
 * for a guarded line, the trimmed command otherwise. Every recogniser of
 * harness's own hook entries (uninstall, the Codex install's kept-table scan,
 * doctor) goes through this, so the old bare form and the guarded form are
 * both recognised.
 */
export function asPlainHarnessCommand(command: string): string {
  return unwrapGuardedHarnessCommand(command) ?? command.trim();
}

/** True when `command` is a guarded line (the form this release generates). */
export function isGuardedHarnessCommand(command: string): boolean {
  return unwrapGuardedHarnessCommand(command) !== null;
}
