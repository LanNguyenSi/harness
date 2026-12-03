import { ManifestParseError, parseManifest } from "../schema/index.js";
import { escapeControlCharsForDisplay } from "./display-text.js";

export type ValidationResult =
  | { ok: true }
  | { ok: false; errors: ValidationError[] };

export interface ValidationError {
  path: string;
  message: string;
}

export function validateBeforeWrite(proposedRaw: unknown): ValidationResult {
  try {
    parseManifest(proposedRaw);
    return { ok: true };
  } catch (e) {
    if (e instanceof ManifestParseError) {
      return {
        ok: false,
        errors: e.issues.map((i) => ({
          path: i.path.length > 0 ? i.path.join(".") : "<root>",
          message: i.message,
        })),
      };
    }
    throw e;
  }
}

// Display-only escape of every file-supplied segment (a schema issue's path
// carries the manifest's own key names, its message the offending text), so a
// value with a control character cannot forge a line of the multi-line error
// block this returns. The `\n` between entries is the block's own layout and
// stays a line break; each entry's path and message are escaped in place.
export function formatValidationErrors(errors: ValidationError[]): string {
  return errors
    .map((e) => `  ${escapeControlCharsForDisplay(e.path)}: ${escapeControlCharsForDisplay(e.message)}`)
    .join("\n");
}
