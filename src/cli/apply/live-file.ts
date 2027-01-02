// The refusal of a write to a live runtime file (`settings.json`,
// `config.toml`) that changed since the command read it, and the baseline the
// command hands to `atomicWriteFile` for it. Used by `apply`, the Codex
// install, both gates, `uninstall` and `init`. The comparison itself is
// `assertUnchanged` (`../../io/atomic-write.js`).

import type { FileState, ReadBaseline } from "../../io/atomic-write.js";
import { escapeControlCharsForDisplay } from "../../io/display-text.js";
import { EX_FAIL, HarnessExitError } from "../exit-codes.js";

export class LiveFileChangedError extends HarnessExitError {
  /** `left` says what stayed out of the file: a later step of one run cannot say "nothing". */
  constructor(filePath: string, left = "nothing was written to it") {
    super(
      `${escapeControlCharsForDisplay(filePath)} changed since harness read it; ${left}, run the command again`,
      EX_FAIL,
    );
    this.name = "LiveFileChangedError";
  }
}

/** `state` is what the command read at `filePath`, the path it is about to write. */
export function liveBaseline(filePath: string, state: FileState, left?: string): ReadBaseline {
  return { state, changed: () => new LiveFileChangedError(filePath, left) };
}

/** Write options for a record or snapshot that must be new: another run may take the same name. */
export function newFile(filePath: string): { exclusive: () => LiveFileChangedError } {
  return { exclusive: () => new LiveFileChangedError(filePath) };
}
