// Visible escaping of control characters for CLI display text: one line at a
// time (warning lines printed by `harness apply` and its siblings, and every
// interpolated value of a wizard prompt or exit message), with
// `escapeControlCharsPerLineForDisplay` for a message whose own line breaks
// are part of its layout.
//
// Why this exists and how it differs from `sanitizeProjectForDisplay`
// (`src/io/project-name.ts`, which this module deliberately does NOT reuse
// or extend): project names are screened at the SOURCE
// (`isValidProjectName` rejects a control character, so an accepted name
// never reaches a renderer with one) and only a REJECTED name is echoed,
// stripped of the offending characters. Warning texts are the other shape:
// they embed manifest-authored strings (hook names, MCP entry names and
// env values, policy-pack paths) that are any non-empty string by schema
// (`src/schema/hooks.ts` pins a hook name only as `z.string().min(1)`),
// they are shown verbatim as the operator's own text, and the API value
// (`ApplyResult.warnings`, and through it the `--json` output, which JSON
// escapes on its own) keeps the raw characters. So the display form must
// keep the text readable AND single-line: every control character is
// REPLACED BY A VISIBLE `\uXXXX` escape rather than dropped, so a name
// carrying a newline can neither forge a second `warning:` line nor send
// terminal escapes to the operator's terminal, while the operator still
// sees what the manifest actually says. The class also covers the
// directional-formatting characters and the Unicode line and paragraph
// separators: a bidi override or isolate can reorder the characters of the
// rest of the line on screen, and U+2028 / U+2029 start a new line in some
// viewers, so each is rendered as an escape too.
//
// LIVES IN src/io/ because the print sites are in the cli/ layer and the
// helper must stay importable from below it (io-no-upward-imports,
// `.dependency-cruiser.cjs`: io/ imports nothing from the upper layers;
// the same relocation pattern the header of that file documents).

/**
 * Every C0 control character (U+0000 to U+001F, so NUL, TAB, LF, CR and
 * ESC among them), DEL (U+007F), and every C1 control character (U+0080 to
 * U+009F, NEL included) -- the control class `src/io/project-name.ts`
 * screens for project names, rendered rather than stripped here -- plus
 * the Arabic letter mark U+061C, the bidirectional marks U+200E and U+200F, the embedding and override
 * controls U+202A to U+202E, the isolate controls U+2066 to U+2069, and
 * the line and paragraph separators U+2028 and U+2029. A single `g`-flagged regex is safe with
 * `String.prototype.replace` (which resets `lastIndex`); it is the
 * `test`/`exec` pairing that needs the stateless twin there.
 */
const CONTROL_CHARS_GLOBAL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * Returns `text` with every control character (the class above) replaced
 * by its visible escaped form: backslash, lower-case `u`, then the code
 * point as FOUR UPPER-CASE HEX DIGITS (LF becomes the six characters
 * `\u000A`, DEL `\u007F`, NEL `\u0085`). Everything else -- printable
 * ASCII, non-ASCII letters, emoji, a literal backslash, an already-
 * escaped-looking `\u0041` -- passes through byte-for-byte, and an empty
 * string stays empty.
 *
 * Display-only by contract: callers escape at the PRINT site and keep the
 * raw value in their data (the `harness apply` loops in
 * `src/cli/register-setup-group.ts` print `warning: ${escapeControlCharsForDisplay(w)}`
 * while `ApplyResult.warnings` and the `--json` output keep `w` raw).
 *
 * Callers (the warning / hint / drift / status print lines that carry
 * operator-, manifest- or config-supplied text, the wizard prompt and choice
 * texts that interpolate a path, the exit messages that repeat a rejected
 * argv value, the exit print, and the lines that wrap the exit print; the
 * exceptions that stay raw are listed after the callers):
 * `src/cli/register-setup-group.ts` (add, export, adopt, apply drift and
 * lock drift, the prose result lines of `harness apply` (the target-exists
 * refusal, the dry-run and applied file lists, the merge summary, wrote
 * target, already in sync, backup and lock lines, and the Codex install
 * lines), restart hints, the adopt declined and success lines, and the
 * `HarnessExitError` messages that repeat a rejected argv value: the unknown
 * `--template`, the invalid `--blocking`, integer-flag and `--enabled`
 * values), `src/cli/register-inspect-group.ts`
 * (`harness diff --since-apply` warnings, `diff` override warnings),
 * `src/cli/uninstall/register.ts` (inventory warnings, the Codex block
 * warning), `src/cli/apply/next-steps.ts` (the paths and names of the
 * post-apply next steps, and an installer refusal of `apply`, in prose and in
 * the `error` of its `--json` form), `src/cli/init/interactive.ts` (restart hints, snapshot
 * warnings, MCP and composer warnings, the not-valid-JSON note, the wire-now
 * failure and retry lines, the MCP registration lines, the environment
 * probe, the Codex install lines, the bridge message, the validate
 * diagnostics, the no-runtimes hint, the `Overwrite it?`,
 * `Write harness.yaml to ...?` and `Write composed harness.yaml to ...?`
 * confirm messages with the manifest path, the runtime checkbox choice names
 * with the settings and config paths, and the `detection failed before
 * wizard could start` message with the caught error text),
 * `src/cli/doctor/format.ts` (every line `format()` returns, escaped once at
 * the join; the report object stays raw), `src/cli/validate/index.ts`
 * (`formatReport`, the `harness validate` prose report and the single choke
 * point for it: it escapes each diagnostic's `path` and `message` once, so a
 * manifest-, lock- or schema-authored control character stays one visible line
 * while `fmtDiagnostic`, the `--json` output and the `harness add`
 * pre-existing-error warning list keep them raw, and `harness add`'s own error
 * site escapes the value it interpolates) and `src/cli/retention.ts` (the default warn sink; an
 * injected `warn` callback receives the raw message).
 *
 * The last print site, `src/cli/index.ts`'s `run()` catch: the
 * `HarnessExitError` line and the unexpected-error fallback escape with
 * `escapeControlCharsPerLineForDisplay` below, a `ManifestParseError` that
 * reaches the unexpected-error branch is rebuilt from its escaped issues by
 * `formatManifestValidationIssues` (`src/cli/manifest-validation-text.ts`)
 * and an `OverrideMergeError` message there is escaped whole with this
 * function (one line), while `buildProgram`
 * escapes Commander's error messages fully in its `outputError` hook (the one
 * text that quotes an argv token, so its LF must not stay a separator) and its
 * writeErr sink per line (help-on-error keeps its line layout). That per-line
 * pass neutralises every control, bidi and separator character while keeping
 * each message's own line breaks, WHICH MAKES PER-SITE ESCAPING THE LOAD-
 * BEARING GUARANTEE: a value interpolated into a message WITHOUT escaping at
 * its own site can still split a line at the choke point, because LF is kept
 * there as a separator. Every site that repeats a value therefore escapes it
 * (the manifest-validation re-raises in `src/cli/loader.ts`,
 * `src/cli/diff/index.ts` and `src/cli/pack/reseed.ts` rebuild their text from
 * `err.issues` through the escaping formatter in
 * `src/cli/manifest-validation-text.ts`, since a zod issue message quotes a
 * file-supplied key), and every such site has a test that drives it with an
 * LF-carrying value, except the sites whose value cannot carry an LF by
 * construction (the reseed available-entries list
 * `src/cli/pack/reseed.ts:76` and the apply policy-pack issue lines
 * `src/cli/apply/apply.ts:828`, whose pack names a schema regex pins to
 * `[A-Za-z0-9._-]`, and the init template label
 * `src/cli/init/index.ts:98`, a code-side template name): those escape as
 * defence in depth and are not tested.
 *
 * Printed raw on purpose: the merge summary `apply` returns, which the
 * init wizard relays as a multi-line block (the prose `harness apply`
 * itself escapes it at the print site, as it does its other result
 * lines); the diff text of a drift refusal, which is file content with
 * its own line breaks printed under the escaped `drift detected in ...`
 * heading; fixed text and enum values such as package names and probe
 * kinds; and the plain result lines of `harness add` and `export`
 * (written file paths and diffs), whose warning lines are escaped above; the
 * `value` of each wizard checkbox choice (the runtime id the wizard reads
 * back, never displayed); and every `--json` payload and returned library
 * value (JSON escapes their C0 controls on its own), except the `error` of
 * apply's `codex-install-refuse` outcome, which is the escaped refusal text.
 */
export function escapeControlCharsForDisplay(text: string): string {
  return text.replace(
    CONTROL_CHARS_GLOBAL,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`,
  );
}

/**
 * Returns `text` escaped with {@link escapeControlCharsForDisplay} ONE LINE
 * AT A TIME (every control character except LF is rendered; an LF stays a
 * line break): split on `\n`, each line escaped, the lines joined back with
 * `\n`. A message that was written with line breaks of its own (a
 * multi-line validation or wizard diagnostic reaching
 * `src/cli/index.ts`'s `run()` catch) therefore keeps its layout, while
 * every other control character of every line is rendered rather than
 * echoed (the `\n` separators themselves stay separators, and a `\r` before
 * one is still escaped). Escaping a lone `\n` would fold such a message
 * onto one line and lose the layout the message was written with; escaping
 * the whole string in one pass is what this avoids.
 *
 * Idempotent for text that is already escaped (or has no control
 * characters): the escape output is printable ASCII and `\n` is preserved
 * as the separator, so a second pass returns the same string, which lets a
 * message that was escaped per value upstream (the wizard prompts, the
 * rejected-argv exit messages) pass through the print choke point
 * unchanged.
 */
export function escapeControlCharsPerLineForDisplay(text: string): string {
  return text.split("\n").map(escapeControlCharsForDisplay).join("\n");
}
