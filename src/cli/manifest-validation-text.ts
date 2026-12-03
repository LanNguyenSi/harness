// Rebuilds a manifest-validation failure text from the published issues, with
// every value escaped, for the CLI sites that re-raise a ManifestParseError as
// a HarnessExitError (src/cli/loader.ts, src/cli/diff/index.ts,
// src/cli/pack/reseed.ts).
//
// Why not `err.message`: the schema builds it by joining the issues verbatim
// (src/schema/index.ts), and a zod issue message can carry a file-supplied key
// (`Unrecognized key: "<key>"`), so a manifest key containing an LF would
// forge a second stderr line at the `run()` choke point, which keeps LF as a
// line separator. Rebuilding here escapes the path segments and the message of
// every issue (src/io/display-text.ts), so the block keeps one line per issue
// and no line break or control character from the manifest survives. The
// layout matches the schema's summary: the header line, then two spaces, the
// path joined with `.` (or `<root>` for an empty path), a colon, the message.

import { escapeControlCharsForDisplay } from "../io/display-text.js";
import type { ManifestParseError } from "../schema/index.js";

/**
 * Returns the header line (`harness manifest failed validation:` unless the
 * caller passes its own) followed by exactly one line per issue in
 * `err.issues`, each line `  <escaped path>: <escaped message>` (a path
 * segment is a key from the file, so both sides are escaped whole: an LF
 * anywhere becomes `\u000A` and stays inside its line).
 */
export function formatManifestValidationIssues(
  err: ManifestParseError,
  header = "harness manifest failed validation:",
): string {
  const lines = err.issues.map(
    (i) =>
      `  ${escapeControlCharsForDisplay(i.path.map(String).join(".")) || "<root>"}: ${escapeControlCharsForDisplay(i.message)}`,
  );
  return [header, ...lines].join("\n");
}
