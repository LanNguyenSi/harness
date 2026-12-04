import * as path from "node:path";
import {
  ManifestParseError,
  parseManifestWithWarnings,
  type Manifest,
} from "../../schema/index.js";
import { remapDiagnosticPath, type StrippedIndexMaps } from "../../schema/removed-keys.js";
import { escapeControlCharsForDisplay } from "../../io/display-text.js";
import { LOCK_BASENAME, readLock } from "../../io/harness-lock.js";
import { diffAssets } from "../diff/since-apply.js";
import { loadMergedRaw, type LoaderOptions } from "../loader.js";
import { runAssetChecks, type CheckOptions } from "./checks.js";
import { fmtDiagnostic, type Diagnostic } from "./types.js";

export interface ValidateOptions extends LoaderOptions, CheckOptions {
  strict?: boolean;
  /**
   * Phase 3 follow-up: when set, also read the sibling `harness.lock`
   * file and surface any drifted-asset entries as warnings (errors with
   * `--strict`). When the lock file is absent, emits a single info-warn
   * pointing to `harness apply`. Off by default so existing CI gates
   * keep their current scope.
   */
  checkLock?: boolean;
}

export interface ValidateResult {
  diagnostics: Diagnostic[];
  manifest: Manifest | null;
  errorCount: number;
  warningCount: number;
}

function fromZodIssues(err: ManifestParseError): Diagnostic[] {
  return err.issues.map((i) => ({
    severity: "error",
    path: i.path.length === 0 ? "<root>" : i.path.join("."),
    message: i.message,
  }));
}

export function validate(opts: ValidateOptions = {}): ValidateResult {
  const { mergedRaw, resolved, warnings: layerWarnings } = loadMergedRaw(opts);

  let manifest: Manifest | null = null;
  let diagnostics: Diagnostic[] = [];
  let indexMaps: StrippedIndexMaps | undefined;
  try {
    const parsed = parseManifestWithWarnings(mergedRaw);
    manifest = parsed.manifest;
    indexMaps = parsed.indexMaps;
    // Removed keys and removed packs load as warnings (and as errors under
    // --strict below), never as a parse failure; so does every site that
    // still calls a removed command: src/schema/removed-keys.ts.
    diagnostics.push(
      ...parsed.warnings.map((w): Diagnostic => ({
        severity: "warning",
        path: w.path,
        message: w.message,
      })),
    );
  } catch (err) {
    if (err instanceof ManifestParseError) {
      diagnostics = fromZodIssues(err);
    } else {
      throw err;
    }
  }

  diagnostics.push(
    ...layerWarnings.map((w): Diagnostic => ({ severity: "warning", path: w.path, message: w.message })),
  );

  if (manifest) {
    // The checks index the parsed manifest, where a dropped pack no
    // longer holds its slot: report the index the operator wrote.
    diagnostics.push(
      ...runAssetChecks(manifest, opts).map((d) => ({ ...d, path: remapDiagnosticPath(d.path, indexMaps) })),
    );
  }

  if (opts.checkLock) {
    diagnostics.push(...checkLockDrift(resolved.base));
  }

  if (opts.strict) {
    for (const d of diagnostics) {
      if (d.severity === "warning") d.severity = "error";
    }
  }

  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length;

  return { diagnostics, manifest, errorCount, warningCount };
}

/**
 * Phase 3 follow-up: read the sibling `harness.lock` and surface every
 * drifted-asset entry as a warning. Uses `diffAssets` (re-exported from
 * `harness diff --since-apply`); the comparison is `sha256(read(path))`
 * vs the recorded `sha256` per asset, bit-identical to the `computeDrift`
 * call apply performs at the same gate. This CLI just rewords each
 * drift entry as a Diagnostic so it shows up next to schema/asset
 * findings in the validate report.
 */
function checkLockDrift(manifestPath: string): Diagnostic[] {
  const lockPath = path.join(path.dirname(manifestPath), LOCK_BASENAME);
  const entries = readLock(lockPath);
  if (entries === null) {
    return [
      {
        severity: "warning",
        path: lockPath,
        message: "no lock file; run `harness apply` to populate",
      },
    ];
  }
  const drifted = diffAssets(entries);
  return drifted.map((d) => ({
    severity: "warning",
    path: d.path,
    message:
      d.reason === "missing"
        ? `asset ${d.reason}; expected sha ${d.expectedSha.slice(0, 12)}…`
        : `asset ${d.reason}; expected sha ${d.expectedSha.slice(0, 12)}…, on-disk ${d.currentSha?.slice(0, 12) ?? "?"}…`,
  }));
}

/**
 * Render the validate report the `harness validate` prose path prints (the
 * `--json` route never calls this and keeps every `Diagnostic` raw). Each
 * diagnostic's `path` and `message` are manifest-, lock- or schema-authored
 * text: an MCP/CLI/hook name, a removed-key path, a lock-drift path, a zod
 * issue path or message quoting a rejected key, each any non-empty string by
 * schema. A control character left raw in one could recolour the terminal
 * (ESC), reorder the rest of the line (a bidi override) or, with an embedded
 * LF, forge a second report line at the run() print site (which keeps LF as a
 * separator). This is the single choke point for the validate report: each
 * value is escaped once with `escapeControlCharsForDisplay` (see
 * `src/io/display-text.ts`), so every diagnostic stays one visible line and no
 * terminal escape reaches the operator. `fmtDiagnostic` stays the pure layout
 * formatter so the raw `path`/`message` remain available to the `--json`
 * output and to the `harness add` callers, which escape at their own sites.
 */
export function formatReport(result: ValidateResult): string {
  if (result.diagnostics.length === 0) return "no validation findings\n";
  const lines = result.diagnostics.map((d) =>
    fmtDiagnostic({
      severity: d.severity,
      path: escapeControlCharsForDisplay(d.path),
      message: escapeControlCharsForDisplay(d.message),
    }),
  );
  lines.push("");
  lines.push(
    `${result.errorCount} error${result.errorCount === 1 ? "" : "s"}, ${result.warningCount} warning${result.warningCount === 1 ? "" : "s"}.`,
  );
  return `${lines.join("\n")}\n`;
}

export type { Diagnostic } from "./types.js";
export { fmtDiagnostic } from "./types.js";
export { runAssetChecks } from "./checks.js";
