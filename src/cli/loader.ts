import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { mergeLayersStrippingRemovedPaths } from "../overrides/merge-layers.js";
import { OverrideLayerShapeError } from "../overrides/merge.js";
import {
  machineOverrideCandidates,
  resolveMachineDiscriminators,
  type DiscriminatorOptions,
} from "../overrides/machines.js";
import {
  ManifestParseError,
  parseManifestWithWarnings,
  type Manifest,
  type ManifestPostureWarning,
  type StrippedIndexMaps,
} from "../schema/index.js";
import { readTextFileBoundedOrThrow } from "../io/read-regular-file.js";
import { escapeControlCharsForDisplay } from "../io/display-text.js";
import { resolveHomeDir } from "../runtime/home-dir.js";
import { isValidProjectName } from "../io/project-name.js";
import { EX_NOINPUT, HarnessExitError } from "./exit-codes.js";
import { formatManifestValidationIssues } from "./manifest-validation-text.js";

export interface LoaderOptions {
  configPath?: string;
  project?: string;
  homeDir?: string;
  discriminator?: DiscriminatorOptions;
}

export interface ResolvedPaths {
  base: string;
  machineLayers: string[];
  projectLayer: string | null;
}

export interface LoadedManifest {
  manifest: Manifest;
  resolved: ResolvedPaths;
  /**
   * Removed manifest keys, removed hook fields and removed packs the load
   * stripped and ignored, and sites that still call a removed command
   * (src/schema/removed-keys.ts).
   * `harness doctor` and `harness apply` print them.
   */
  warnings: ManifestPostureWarning[];
  /**
   * Original positions of the policy_packs[] entries that
   * survived the load-time drop (`parseManifestWithWarnings`); absent when
   * nothing was dropped. Used to name an index as written in a diagnostic.
   */
  indexMaps?: StrippedIndexMaps;
}

export interface LoadedRaw {
  mergedRaw: unknown;
  resolved: ResolvedPaths;
  warnings: ManifestPostureWarning[];
}

const DEFAULT_BASENAME = "harness.yaml";

function defaultHome(opts: LoaderOptions): string {
  // resolveHomeDir handles flag > $HARNESS_HOME > ~/.harness/ (new) >
  // ~/.claude/ (legacy fallback with deprecation warning) >
  // ~/.harness/ (create-on-first-use). See runtime/home-dir.ts.
  return resolveHomeDir({ ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}) }).path;
}

export function resolvePaths(opts: LoaderOptions = {}): ResolvedPaths {
  if (
    opts.homeDir === undefined &&
    opts.configPath === undefined &&
    process.env["HARNESS_ALLOW_REAL_GENERATED_DIR"] !== "1"
  ) {
    // Defense against the recurring test-isolation class (v0.21.1 preflight
    // stage leak, v0.22.0 approveUnderstanding marker leak, latent
    // operator-state read leak): without an explicit `homeDir` or
    // `configPath`, this resolver would silently fall back to the
    // operator's real `~/.harness/` (or legacy `~/.claude/`) and the
    // caller would read/write that real state dir. The harness CLI
    // binary sets the env var before `run()`; tests don't, so this
    // throw surfaces leak sites at assertion time instead of as silent
    // operator-state mutation.
    throw new Error(
      "resolvePaths refused to fall back to the real harness home dir, set { homeDir } or { configPath } on LoaderOptions, " +
        "or (for the real harness binary) set HARNESS_ALLOW_REAL_GENERATED_DIR=1",
    );
  }
  const home = defaultHome(opts);
  const base = opts.configPath ?? path.join(home, DEFAULT_BASENAME);
  const machinesDir = path.join(home, "machines");

  const candidates = machineOverrideCandidates(
    resolveMachineDiscriminators(opts.discriminator ?? {}),
  );
  const machineLayers: string[] = [];
  for (const c of candidates) {
    const candidatePath = path.join(machinesDir, `${c}.harness.overrides.yaml`);
    if (fs.existsSync(candidatePath)) machineLayers.push(candidatePath);
  }

  // Defense in depth (task c88461c1; task `1c4eb3ea` of the batch-44
  // follow-up run): this check guards the sink itself, for an
  // `opts.project` that reaches `resolvePaths` from
  // the explicit `--project` flag, a caller building `LoaderOptions` by
  // hand, or a future producer that feeds an unvalidated string, so a
  // name like `".."` or one containing a path separator can never be
  // joined into `<home>/projects/<name>/harness.overrides.yaml`
  // regardless of where it came from. An invalid name is treated exactly
  // like "no project layer on disk" (`projectLayer: null`), matching the
  // existing "file does not exist" degrade below, not a thrown error.
  let projectLayer: string | null = null;
  if (opts.project && isValidProjectName(opts.project)) {
    const projectPath = path.join(
      home,
      "projects",
      opts.project,
      "harness.overrides.yaml",
    );
    if (fs.existsSync(projectPath)) projectLayer = projectPath;
  }

  return { base, machineLayers, projectLayer };
}

function readYamlFile(filePath: string, label: string): unknown {
  let raw: string;
  try {
    // Bounded (1 MiB, far past any manifest) and non-blocking: every hook
    // loads the manifest and its override layers through here, so a FIFO or
    // a sparse oversized file at one of these paths must fail the load (each
    // hook then applies its own load-failure posture) instead of holding the
    // hook past its budget, which the runtime treats as an allow. A symlinked
    // manifest (a dotfiles checkout) is followed, as before.
    raw = readTextFileBoundedOrThrow(filePath, { followSymlinks: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      // First-run DX (task 24ec07a6): a fresh machine's first command is
      // often a read verb (doctor/describe/validate), which previously
      // dead-ended here with no pointer to init. Only the BASE manifest
      // gets the hint; a missing override layer mid-read is a race, not
      // a first-run, and "run init" would be wrong advice for it.
      const hint =
        label === "manifest"
          ? ". No harness.yaml on this machine yet: run `harness init --interactive` (or `harness init --template solo`) to create one"
          : "";
      throw new HarnessExitError(
        `${label} not found: ${escapeControlCharsForDisplay(filePath)}${hint}`,
        EX_NOINPUT,
      );
    }
    throw new HarnessExitError(
      `${label} could not be read: ${escapeControlCharsForDisplay((err as Error).message)}`,
      EX_NOINPUT,
    );
  }
  try {
    return parseYaml(raw);
  } catch (err) {
    throw new HarnessExitError(
      `${label} is not valid YAML (${escapeControlCharsForDisplay(filePath)}): ${escapeControlCharsForDisplay((err as Error).message)}`,
      EX_NOINPUT,
    );
  }
}

export function loadMergedRaw(opts: LoaderOptions = {}): LoadedRaw {
  const resolved = resolvePaths(opts);

  const baseRaw = readYamlFile(resolved.base, "manifest");
  const machineLayers = resolved.machineLayers.map((p, i) =>
    readYamlFile(p, `machine override layer ${i + 1}`),
  );
  const projectLayer = resolved.projectLayer
    ? readYamlFile(resolved.projectLayer, "project override layer")
    : undefined;

  // One merge in load order. Removed manifest paths are stripped from the base
  // and from each layer first, so a stale key with a shape the merge cannot
  // reconcile fails nothing (the warnings come back with the merged manifest).
  // A layer root that is not a mapping leaves this library as a clean CLI
  // failure: EX_NOINPUT with the error's own message, which already names
  // the layer file. A shape conflict at a path (any other OverrideMergeError)
  // is not a missing input and propagates, as it did before the merge's
  // domain error existed: run() reports it as an unexpected failure (exit 70).
  let mergedRaw: unknown;
  let warnings: ManifestPostureWarning[];
  try {
    ({ merged: mergedRaw, warnings } = mergeLayersStrippingRemovedPaths(baseRaw, [
      ...machineLayers.map((raw, i) => ({ raw, label: `machine override layer ${i + 1} (${resolved.machineLayers[i]})` })),
      ...(resolved.projectLayer ? [{ raw: projectLayer, label: `project override layer (${resolved.projectLayer})` }] : []),
    ]));
  } catch (err) {
    if (err instanceof OverrideLayerShapeError) {
      throw new HarnessExitError(escapeControlCharsForDisplay(err.message), EX_NOINPUT);
    }
    throw err;
  }
  return { mergedRaw, resolved, warnings };
}

export function loadManifest(opts: LoaderOptions = {}): LoadedManifest {
  const { mergedRaw, resolved, warnings: layerWarnings } = loadMergedRaw(opts);
  let manifest: Manifest;
  let warnings: ManifestPostureWarning[];
  let indexMaps: StrippedIndexMaps | undefined;
  try {
    ({ manifest, warnings, indexMaps } = parseManifestWithWarnings(mergedRaw));
  } catch (err) {
    if (err instanceof ManifestParseError) {
      // Rebuilt from the escaped issues, not `err.message`: a zod issue names
      // an unrecognized key verbatim, so a file-supplied key with an LF would
      // forge a stderr line at the run() choke point.
      throw new HarnessExitError(formatManifestValidationIssues(err), EX_NOINPUT);
    }
    throw err;
  }

  return {
    manifest,
    resolved,
    warnings: [...layerWarnings, ...warnings],
    ...(indexMaps !== undefined ? { indexMaps } : {}),
  };
}
