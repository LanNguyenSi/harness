import * as fs from "node:fs";
import { parse as parseYaml } from "yaml";
import { OverrideMergeError } from "../../overrides/merge.js";
import { mergeLayersStrippingRemovedPaths } from "../../overrides/merge-layers.js";
import { ManifestParseError, parseManifest, type Manifest } from "../../schema/index.js";
import { EX_NOINPUT, EX_USAGE, HarnessExitError } from "../exit-codes.js";
import { escapeControlCharsForDisplay } from "../../io/display-text.js";
import { loadManifest, resolvePaths, type LoaderOptions } from "../loader.js";
import { formatManifestValidationIssues } from "../manifest-validation-text.js";
import { diffManifests, formatDiff, type Change } from "./engine.js";
import {
  locateGitContext,
  readFileAtRefOrNull,
  readManifestAtRef,
  repoRelativePath,
} from "./git.js";

export interface DiffOptions extends LoaderOptions {
  since?: string;
}

export interface DiffResult {
  changes: Change[];
  output: string;
  before: Manifest;
  after: Manifest;
  /**
   * Override-layer diagnostics (task b2660f9e): one entry per active
   * layer that is not versioned in the manifest's repo and was therefore
   * treated as constant on both sides of the comparison. Callers print
   * these to stderr so the diff on stdout stays clean.
   */
  warnings: string[];
}

function parseRefYaml(raw: string, label: string): unknown {
  try {
    return parseYaml(raw);
  } catch (err) {
    throw new HarnessExitError(
      `${escapeControlCharsForDisplay(label)} is not valid YAML: ${escapeControlCharsForDisplay((err as Error).message)}`,
      EX_NOINPUT,
    );
  }
}

/**
 * Parse the ref-side manifest into the SAME view the working side gets
 * from `loadManifest`: removed keys are stripped the same way, so an
 * unchanged manifest never diffs as a change.
 */
function parseRefSchema(parsed: unknown): Manifest {
  try {
    return parseManifest(parsed);
  } catch (err) {
    if (err instanceof ManifestParseError) {
      // The issues (not `err.message`, which joins them verbatim) so a
      // file-supplied key inside an issue message cannot forge a stderr line.
      throw new HarnessExitError(
        formatManifestValidationIssues(err, "manifest at git ref failed schema validation:"),
        EX_NOINPUT,
      );
    }
    throw err;
  }
}

/**
 * Build the "before" manifest for `--since <ref>` with the SAME override
 * layers the working side gets from loadManifest (task b2660f9e). Without
 * this the ref side was override-naive while the working side was
 * override-merged, so every override key appeared as a phantom diff.
 *
 * Per-layer ref semantics:
 * - versioned in this repo and present at the ref → read at the ref
 *   (true history of the layer);
 * - versioned but absent at the ref → the layer was added since; the ref
 *   side goes without it, which IS a real effective-config change;
 * - not versioned in this repo (e.g. a ~/.harness home outside the
 *   manifest's repo) → current content is applied to BOTH sides: the
 *   layer is constant across the comparison and cancels out. A base
 *   change masked by such an override does not change effective config,
 *   so not reporting it is correct for an effective-config diff. Surfaced
 *   via `warnings` so the operator knows the layer has no history here.
 *
 * Known limitation: a versioned layer REMOVED since the ref is not
 * detected — only layers resolvable on the current filesystem are
 * enumerated, so the removed layer's keys do not show as effective-config
 * changes. Closing it needs at-ref layer enumeration (git ls-tree) and is
 * consciously out of scope here.
 */
function buildRefManifest(
  ctx: ReturnType<typeof locateGitContext>,
  since: string,
  refRaw: string,
  layerPaths: string[],
  warnings: string[],
): Manifest {
  // Label each ref-side layer with its file path, so a layer root that is
  // not a mapping names the file in the error, as on the working side.
  const refLayers: Array<{ raw: unknown; label: string }> = [];
  for (const layerPath of layerPaths) {
    const rel = repoRelativePath(ctx, layerPath);
    if (rel === null) {
      warnings.push(
        `override layer ${layerPath} is not versioned in this repo; ` +
          `treating its current content as constant on both sides of the comparison`,
      );
      let raw: string;
      try {
        raw = fs.readFileSync(layerPath, "utf8");
      } catch (err) {
        // Mirror the working-side loader's clean failure instead of a bare
        // Node error: resolvePaths saw the file, but it can vanish or turn
        // unreadable between that existsSync and this read.
        throw new HarnessExitError(
          `override layer could not be read: ${escapeControlCharsForDisplay(layerPath)}: ${escapeControlCharsForDisplay((err as Error).message)}`,
          EX_NOINPUT,
        );
      }
      refLayers.push({ raw: parseRefYaml(raw, `override layer ${layerPath}`), label: `override layer ${layerPath}` });
      continue;
    }
    const atRef = readFileAtRefOrNull(ctx, since, rel);
    if (atRef === null) continue; // layer added since <ref>: a real change
    refLayers.push({ raw: parseRefYaml(atRef, `override layer ${rel} at git ref "${since}"`), label: `override layer ${layerPath}` });
  }
  const baseRaw = parseRefYaml(refRaw, "manifest at git ref");
  if (refLayers.length === 0) return parseRefSchema(baseRaw);
  try {
    // Removed keys are stripped from the ref-time base and layers before the
    // merge, as the working side does (the ref-side warnings are not reported).
    return parseRefSchema(
      mergeLayersStrippingRemovedPaths(baseRaw, refLayers).merged,
    );
  } catch (err) {
    // A shape conflict between the REF-time base and a layer is a new
    // error surface the override-naive ref path never had (e.g. the base's
    // name-keyed list became plain since the ref). Scope the message to
    // the ref so the operator knows it is the historical merge, not the
    // working manifest, that failed.
    if (err instanceof OverrideMergeError) {
      throw new HarnessExitError(
        `override merge at git ref "${escapeControlCharsForDisplay(since)}" failed: ${escapeControlCharsForDisplay(err.message)}`,
        EX_NOINPUT,
      );
    }
    throw err;
  }
}

export function diff(opts: DiffOptions): DiffResult {
  if (!opts.since) {
    throw new HarnessExitError(
      "harness diff requires --since <ref> or --since-apply",
      EX_USAGE,
    );
  }
  const resolved = resolvePaths(opts);
  const ctx = locateGitContext(resolved.base);
  const refRaw = readManifestAtRef(ctx, opts.since);
  const warnings: string[] = [];
  const layerPaths = [
    ...resolved.machineLayers,
    ...(resolved.projectLayer ? [resolved.projectLayer] : []),
  ];
  const before = buildRefManifest(ctx, opts.since, refRaw, layerPaths, warnings);
  const { manifest: after } = loadManifest(opts);
  const changes = diffManifests(before, after);
  const output = formatDiff(changes);
  return { changes, output, before, after, warnings };
}

export { diffManifests, formatDiff } from "./engine.js";
export type { Change, ChangeKind } from "./engine.js";
