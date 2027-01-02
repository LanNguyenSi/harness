// `harness apply [--dry-run] [--overwrite-drift]`.
//
// Pipeline:
//   1. Load the effective manifest.
//   2. Generate expected runtime files: settings.json (Phase 3 #2),
//      MEMORY.md index (Phase 3 #3).
//   3. Read `harness.generated/.last-apply` (Phase 3 #1) if present.
//   4. Read on-disk `harness.generated/<file>` if present.
//   5. If `harness.lock` exists, hash every locked asset / memory-dir
//      Merkle and surface mismatches as `lockDrift` (Phase 3 #6,
//      warn-only). Drift is reported on every code path including
//      --dry-run so users can preview without writing.
//   6. Three-state-compare per file (Phase 3 #1):
//        no-drift       → write expected (overwrite is safe)
//        safe-overwrite → write expected (no on-disk file existed)
//        drift-refuse   → refuse with diff + adopt-or-overwrite hint
//   7. `--overwrite-drift` requires literal `yes` confirmation before
//      discarding on-disk changes; on confirm, treat refusals as
//      safe-overwrite.
//   8. `--dry-run` prints the would-be diff + would-emit hints, exits 0
//      without writing.
//   9. After successful write: refresh `.last-apply` (with a manifest
//      snapshot for the next apply's restart-hint comparison), write
//      `harness.lock` next to `harness.yaml`, emit restart hints. The
//      idempotent no-op path also refreshes the lock when asset drift
//      was detected so the drift report is not "sticky".

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { assertUnchanged, atomicWriteFile, readFileState, type FileState, type ReadBaseline } from "../../io/atomic-write.js";
import {
  LOCK_BASENAME,
  buildLockEntriesWithWarnings,
  computeDrift,
  readLock,
  writeLock,
  type DriftedAsset,
  type LockEntry,
} from "../../io/harness-lock.js";
import { mergeSettings, summarizeMerge } from "../../io/merge-settings.js";
import {
  LAST_APPLY_BASENAME,
  buildLastApply,
  lastApplyPath,
  readLastApply,
  sha256Hex,
  verifyLastApplyIntegrity,
  writeLastApply,
  type LastApplyRecord,
} from "../../io/last-apply.js";
import { unifiedDiff } from "../../io/patch.js";
import { emitRestartHints } from "../../io/restart-hints.js";
import { compare, type ThreeStateVerdict } from "../../io/three-state.js";
import {
  checkPolicyPackSources,
  expandPolicyPacks,
  DEFAULT_RUNTIME,
  KNOWN_RUNTIMES,
  isRuntime,
  type Runtime,
} from "../../policy-packs/index.js";
import {
  guardedHookHostWarning,
  guardedPackNames,
  isGuardedHarnessCommand,
} from "../../policy-packs/builtin/guarded-harness-command.js";
import { parseManifest, type Manifest } from "../../schema/index.js";
import { formatPostureWarning, originalIndex } from "../../schema/removed-keys.js";
import { EX_FAIL, EX_NOINPUT, HarnessExitError } from "../exit-codes.js";
import { escapeControlCharsForDisplay, escapeControlCharsPerLineForDisplay } from "../../io/display-text.js";
import { loadManifest } from "../loader.js";
import { GENERATED_DIRNAME, resolveGeneratedDir } from "../../io/generated-dir.js";
import { resolveHomeDir } from "../../runtime/home-dir.js";
import {
  CODEX_GENERATED_HEADER_LINE,
  generateCodexConfig,
} from "./generate-codex-config.js";
import { generateOpencodeConfig } from "./generate-opencode-config.js";
import { generateMemoryIndex } from "./generate-memory-index.js";
import { generateSettingsWithWarnings } from "./generate-settings.js";
import {
  planCodexConfigInstall,
  writeCodexConfigInstall,
  type CodexConfigInstallPlan,
  type CodexConfigInstallResult,
} from "./install-codex-config.js";
import { backupTargetBeforeOverwrite } from "./target-backup.js";
import { sweepStaleTempFiles } from "../retention.js";
import { liveBaseline } from "./live-file.js";

export { GENERATED_DIRNAME };
export const SETTINGS_BASENAME = "settings.json";
export const MEMORY_BASENAME = "MEMORY.md";
export const MANIFEST_BASENAME = "harness.yaml";
export const CODEX_CONFIG_BASENAME = "codex/config.toml";
export const OPENCODE_CONFIG_BASENAME = "opencode/opencode.json";

export interface ApplyOptions {
  configPath?: string;
  homeDir?: string;
  project?: string;
  dryRun?: boolean;
  overwriteDrift?: boolean;
  /**
   * `--yes`: skip the `--overwrite-drift` confirmation prompt, as if the
   * operator had typed `yes`. The non-interactive escape hatch: without
   * it, a triggered confirmation under a non-TTY stdin (CI, agent
   * shells) refuses instead of prompting.
   */
  yes?: boolean;
  /** Receives the target backup's and the Codex install's retention problems as they happen, so a caller that prints them keeps them when a later write throws; `warnings` and `codexConfigInstall.snapshotWarnings` carry the same raw lines. */
  onWarning?: (message: string) => void;
  /**
   * Test seam: overrides the
   * `process.stdin.isTTY` read that decides whether the default
   * confirmation prompt may run, so the non-TTY refusal can be
   * exercised hermetically.
   */
  stdinIsTTY?: boolean;
  /**
   * Test seam: overrides `process.platform` for the one check that depends on
   * it, the native-Windows warning for a guarded hook line. Generated files
   * never depend on it.
   */
  platform?: NodeJS.Platform;
  /**
   * Phase 3 follow-up: when set, any non-empty `lockDrift` causes apply
   * to refuse with the `lock-drift-refuse` outcome before writing,
   * prompting, or regenerating the lock (no on-disk side effects). The
   * user must either re-run without `--strict-lock` to acknowledge and
   * refresh the lock, or revert the upstream asset edit.
   *
   * Dry-run wins: `--strict-lock --dry-run` reports the would-be drift
   * and exits 0, leaving the existing dry-run scope intact.
   */
  strictLock?: boolean;
  /**
   * `--target <path>`: also write the generated settings.json to <path>
   * (in addition to harness.generated/). Resolved relative to cwd if not
   * absolute; `~` is expanded. Pairs with `--merge` (3-way merge into an
   * existing target file) or `--force` (overwrite existing target).
   */
  target?: string;
  /**
   * `--merge`: when --target points at a file that already exists, do a
   * 3-way merge: replace the keys harness owns (whichever appear in the
   * generated output, today: `hooks`); preserve every other top-level
   * key in the existing file verbatim.
   */
  merge?: boolean;
  /**
   * `--force`: overwrite an existing target file with the generated
   * settings as-is. Mutually exclusive with --merge.
   */
  force?: boolean;
  /**
   * Phase 6 #6: `--runtime <claude-code|codex|opencode>`. Selects which
   * adapter shape policy-pack hooks expand into and which artefacts
   * apply writes. When omitted, `target` implies `claude-code`;
   * otherwise the runtime recorded in `.last-apply` by the previous
   * apply is reused (inferred from its files map for a record that
   * predates the field); with no recorded or inferable runtime it
   * defaults to `claude-code` (settings.json output unchanged from
   * previous releases). When set to `codex`, settings.json is NOT
   * written; instead `harness.generated/codex/config.toml` carries the
   * Codex adapter configuration. When set to `opencode`, settings.json
   * is likewise NOT written; instead
   * `harness.generated/opencode/opencode.json` carries the opencode
   * adapter configuration (see `generate-opencode-config.ts`). The
   * runtimes are mutually exclusive in a single apply for v1;
   * cross-runtime applies are a future enhancement.
   */
  runtime?: Runtime;
  /**
   * `--install` with `--runtime codex`: merge the generated Codex hook
   * stanzas into the active Codex config as a marked harness-managed
   * block. The installer preserves every byte outside that block.
   */
  installCodex?: boolean;
  /** Override the active Codex config path for --runtime codex --install. */
  codexConfigPath?: string;
  /** Test-injectable clock for the timestamped Codex config and target backups. */
  now?: Date;
  /** Test-injectable confirmation prompt; defaults to a stdin readline. */
  prompt?: (message: string) => Promise<string>;
}

export type ApplyOutcome =
  | "no-changes"
  | "applied"
  | "drift-refuse"
  | "drift-discarded"
  | "would-apply"
  | "lock-drift-refuse"
  | "target-exists-refuse";

export interface FileApplyOutcome {
  basename: string;
  path: string;
  verdict: ThreeStateVerdict;
  /** Unified diff, present when verdict is `drift-refuse`. */
  diff?: string;
  /** True when `expected !== onDiskCurrent` (whether or not we wrote). */
  changed: boolean;
}

export interface CodexConfigInstallOutcome {
  /** The regular file the install read and wrote; for a symlinked config,
   * the link's resolved target (task 1637fbc8). */
  configPath: string;
  /** The requested config path when it is a symlink, absent otherwise
   * (task 1637fbc8). A backup of a symlinked config sits beside it. */
  linkPath?: string;
  changed: boolean;
  written: boolean;
  summary: string;
  backupPath?: string;
  /** Hook ids present in the old managed block but absent from the new
   * one (task 6a037359). */
  removedHookIds: string[];
  /** Foreign table headers preserved from a stray-END drift cleanup
   * (task 6a037359). */
  foreignSectionsPreserved: string[];
  /** Live Codex gate snapshots of this config the write retired as
   * `*.superseded.json` (the retired paths). */
  supersededSnapshots?: string[];
  /** A snapshot the write could not retire or read: what to do by hand. */
  snapshotWarnings?: string[];
}

export interface ApplyResult {
  manifestPath: string;
  generatedDir: string;
  files: FileApplyOutcome[];
  warnings: string[];
  restartHints: string[];
  /**
   * Locked assets whose on-disk SHA-256 has drifted since the lock was last
   * written. Computed on every apply (when a lock exists), reported but
   * not enforced: apply proceeds, the drift is surfaced as warning-style
   * output, and the lock is rewritten with current SHAs at the end of the
   * run. Wrap apply in a script that greps for `asset drift detected:` to
   * upgrade to enforcement.
   */
  lockDrift: DriftedAsset[];
  outcome: ApplyOutcome;
  written: boolean;
  dryRun: boolean;
  /** Path of the harness.lock that was (or would be) written. */
  lockPath: string;
  /**
   * Set when --target was passed: the absolute resolved target path.
   * Present on every outcome (including target-exists-refuse and dry-run)
   * so the CLI layer can include it in user-facing messages.
   */
  targetPath?: string;
  /** Whether the target file was written this run. */
  targetWritten?: boolean;
  /**
   * Set when --target was passed: whether the target file holds the
   * merged/generated settings after this run. True when the file was
   * written this run OR was already byte-identical (an idempotent
   * re-apply); false only when the target exists and apply refused to
   * touch it (`target-exists-refuse`). Distinct from `targetWritten`,
   * which is false in BOTH the already-in-sync and the refused cases —
   * callers that need "is the target correctly wired?" must read this,
   * not `!targetWritten`.
   */
  targetInSync?: boolean;
  /**
   * Human-readable one-liner describing the merge outcome, e.g.
   * `merged into /path: replaced 1 owned key (hooks), preserved 4 other keys`.
   * Present when --merge succeeded against an existing target.
   */
  targetMergeSummary?: string;
  /**
   * Set when the apply changed an existing target: the path of the
   * `<target>.bak.<timestamp>` copy taken before anything was written (the
   * gate's `backupPath` naming, `src/cli/gate/snapshot.ts`). Absent when the
   * target was created (there was nothing to protect), when it already held
   * the bytes apply would write (no rewrite), and on every refusal or dry-run
   * path (nothing was written).
   */
  targetBackupPath?: string;
  /** Present when --runtime codex --install was requested. */
  codexConfigInstall?: CodexConfigInstallOutcome;
  /** Adapter runtime this apply generated (or would generate) for. */
  runtime: Runtime;
  /**
   * Where `runtime` came from: `explicit` (`--runtime` was passed),
   * `target` (no `--runtime`, `--target` implies `claude-code`),
   * `last-apply` (reused from the runtime `.last-apply` recorded),
   * `inferred` (reused from a `.last-apply` that predates the field, read
   * off its files map), `unrecorded` (such a record whose files map names
   * no single runtime, so the default is used), or `default` (no
   * `.last-apply` at all).
   */
  runtimeSource: RuntimeSource;
  /**
   * The runtime the previous apply recorded in `.last-apply`, or inferred
   * from its files map when it predates the field. Absent when there is
   * none.
   */
  previousRuntime?: Runtime;
  /**
   * `unrecorded` only: the runtimes the record's files map names (adapter
   * artefacts and policy-pack instructions.md `## Runtime` sections) when
   * they do not settle on one. Absent when the map names none.
   */
  runtimeCandidates?: Runtime[];
}

export type RuntimeSource =
  | "explicit"
  | "target"
  | "last-apply"
  | "inferred"
  | "unrecorded"
  | "default";

/**
 * One line naming the runtime whenever it did not come from an explicit
 * `--runtime` matching the last apply: a reused or inferred runtime, the
 * default used for a record without one, the runtime `--target` implies,
 * or an explicit switch away from the previous one. `null` when there is
 * nothing to say (first apply, or an explicit `--runtime` equal to the
 * previous one).
 */
export function formatRuntimeLine(
  result: Pick<ApplyResult, "runtime" | "runtimeSource" | "previousRuntime" | "runtimeCandidates">,
): string | null {
  if (result.runtimeSource === "last-apply") {
    return `runtime: ${result.runtime} (from last apply; pass --runtime to change)`;
  }
  if (result.runtimeSource === "inferred") {
    return `runtime: ${result.runtime} (inferred from the last apply's generated files; pass --runtime to change)`;
  }
  if (result.runtimeSource === "unrecorded") {
    const candidates = result.runtimeCandidates ?? [];
    const others = candidates.filter((r) => r !== result.runtime);
    if (others.length > 0) {
      const keep = others.length === 1 ? others[0] : "one of them";
      return `runtime: ${result.runtime} (default; the last apply did not record a runtime and generated files for ${joinRuntimes(candidates)}; pass --runtime ${others.join(" or --runtime ")} to keep ${keep})`;
    }
    return `runtime: ${result.runtime} (default; the last apply did not record a runtime, pass --runtime to choose)`;
  }
  if (result.runtimeSource === "target") {
    if (result.previousRuntime !== undefined && result.previousRuntime !== result.runtime) {
      return `runtime: ${result.previousRuntime} -> ${result.runtime} (--target implies claude-code)`;
    }
    return `runtime: ${result.runtime} (implied by --target)`;
  }
  if (
    result.runtimeSource === "explicit" &&
    result.previousRuntime !== undefined &&
    result.previousRuntime !== result.runtime
  ) {
    return `runtime: ${result.previousRuntime} -> ${result.runtime} (switching from the last apply's runtime)`;
  }
  return null;
}

function joinRuntimes(runtimes: readonly Runtime[]): string {
  if (runtimes.length <= 1) return runtimes.join("");
  return `${runtimes.slice(0, -1).join(", ")} and ${runtimes[runtimes.length - 1]}`;
}

export interface RuntimeSelection {
  runtime: Runtime;
  runtimeSource: RuntimeSource;
  previousRuntime?: Runtime;
  runtimeCandidates?: Runtime[];
}

interface RuntimeInference {
  runtime?: Runtime;
  /** Every runtime the files map names, in KNOWN order; for the unrecorded line. */
  candidates: Runtime[];
}

const PACK_INSTRUCTIONS_KEY_RE = /^policy-packs\/([^/]+)\/instructions\.md$/;
// Every builtin pack's instructions.md opens its body with this section and
// names the runtime it was generated for as the first word, e.g.
// "## Runtime\n\ncodex" or "## Runtime\n\ncodex (UNSUPPORTED ...)".
const RUNTIME_SECTION_RE = /^## Runtime\n\n([a-z-]+)/m;

interface PackInstructionsRuntimes {
  /** Every known runtime a recorded pack instructions.md names. */
  named: Set<Runtime>;
  /** Some pack instructions.md entry lacks the section or names an unknown runtime. */
  unreadable: boolean;
}

// The policy packs the last apply generated: the enabled `policy_packs[]`
// names in the record's own manifest snapshot. `undefined` when the record
// has no snapshot or it does not parse; the caller then counts every
// recorded pack entry.
function snapshotPackNames(record: LastApplyRecord): Set<string> | undefined {
  const content = record.manifest?.content;
  if (content === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  const packs = (parsed as { policy_packs?: unknown } | null)?.policy_packs;
  if (!Array.isArray(packs)) return undefined;
  const names = new Set<string>();
  for (const pack of packs) {
    if (pack === null || typeof pack !== "object") continue;
    const { name, enabled } = pack as { name?: unknown; enabled?: unknown };
    if (typeof name === "string" && enabled !== false) names.add(name);
  }
  return names;
}

// What the recorded policy-pack instructions.md entries name in their
// `## Runtime` section. With a readable manifest snapshot only the packs
// it lists count: the map keeps entries of packs a later apply no longer
// had, and those still name the runtime of an older apply.
function packInstructionsRuntimes(record: LastApplyRecord): PackInstructionsRuntimes {
  const listed = snapshotPackNames(record);
  const named = new Set<Runtime>();
  let unreadable = false;
  for (const [key, entry] of Object.entries(record.files)) {
    const pack = PACK_INSTRUCTIONS_KEY_RE.exec(key)?.[1];
    if (pack === undefined) continue;
    if (listed !== undefined && !listed.has(pack)) continue;
    const runtime = RUNTIME_SECTION_RE.exec(entry.content)?.[1];
    if (isRuntime(runtime)) named.add(runtime);
    else unreadable = true;
  }
  return { named, unreadable };
}

// The runtime every recorded pack instructions.md entry agrees on, or
// `undefined` when there is none, one is unreadable, or two disagree.
function agreedPackRuntime(packs: PackInstructionsRuntimes): Runtime | undefined {
  if (packs.unreadable || packs.named.size !== 1) return undefined;
  return [...packs.named][0];
}

function soleAdapterRuntime(found: readonly Runtime[]): Runtime | undefined {
  return found.length === 1 ? found[0] : undefined;
}

// A `.last-apply` written before the `runtime` field existed still names
// the runtime through its files map: each runtime writes its own adapter
// artefact (`settings.json`, `codex/config.toml`, `opencode/opencode.json`).
// Exactly one of them present means that runtime. The map keeps entries
// from earlier applies, so a machine that applied claude-code and later
// codex carries both adapter artefacts; the recorded policy-pack
// instructions.md entries then settle it, since each apply rewrites them
// with the runtime it generated for (only the packs the record's manifest
// snapshot lists, when it has a readable one). They count only when every
// entry names the same runtime and that runtime is one of the adapter
// artefacts' (or there are none); anything else is ambiguous.
function inferRuntimeFromFiles(record: LastApplyRecord): RuntimeInference {
  const { files } = record;
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(files, key);
  const found: Runtime[] = [];
  if (has(SETTINGS_BASENAME)) found.push("claude-code");
  if (has(CODEX_CONFIG_BASENAME)) found.push("codex");
  if (has(OPENCODE_CONFIG_BASENAME)) found.push("opencode");
  const packs = packInstructionsRuntimes(record);
  const candidates = KNOWN_RUNTIMES.filter((r) => found.includes(r) || packs.named.has(r));
  const fromAdapter = soleAdapterRuntime(found);
  if (fromAdapter !== undefined) return { runtime: fromAdapter, candidates };
  const fromPacks = agreedPackRuntime(packs);
  if (fromPacks !== undefined && (found.length === 0 || found.includes(fromPacks))) {
    return { runtime: fromPacks, candidates };
  }
  return { candidates };
}

// `--runtime` omitted: reuse the runtime the previous apply recorded, so a
// plain `harness apply` after `harness apply --runtime codex` keeps
// generating the Codex variant instead of silently switching every
// runtime-specific file back to the default (agent-tasks b9e6d63c).
// `--target` wires Claude Code's settings.json, so it implies claude-code
// instead of reusing another runtime. A record without the field (or with
// an unknown value) falls back to inferring from its files map, then to
// the default; the caller names every non-explicit choice in its output.
export function selectRuntime(
  explicit: Runtime | undefined,
  lastApply: LastApplyRecord | null,
  hasTarget: boolean,
): RuntimeSelection {
  const recorded = lastApply?.runtime;
  const recordedRuntime = isRuntime(recorded) ? recorded : undefined;
  const inference =
    recordedRuntime === undefined && lastApply !== null
      ? inferRuntimeFromFiles(lastApply)
      : undefined;
  const inferredRuntime = inference?.runtime;
  const previousRuntime = recordedRuntime ?? inferredRuntime;
  const base = previousRuntime !== undefined ? { previousRuntime } : {};
  if (explicit !== undefined) {
    return { runtime: explicit, runtimeSource: "explicit", ...base };
  }
  if (hasTarget) {
    return { runtime: "claude-code", runtimeSource: "target", ...base };
  }
  if (inferredRuntime !== undefined) {
    return { runtime: inferredRuntime, runtimeSource: "inferred", ...base };
  }
  if (previousRuntime !== undefined) {
    return { runtime: previousRuntime, runtimeSource: "last-apply", ...base };
  }
  if (lastApply !== null) {
    const runtimeCandidates = inference?.candidates ?? [];
    if (runtimeCandidates.length > 0) {
      return { runtime: DEFAULT_RUNTIME, runtimeSource: "unrecorded", runtimeCandidates };
    }
    return { runtime: DEFAULT_RUNTIME, runtimeSource: "unrecorded" };
  }
  return { runtime: DEFAULT_RUNTIME, runtimeSource: "default" };
}

const DRIFT_HINT_MESSAGE =
  'run "harness adopt <file>" to capture changes, or re-run with --overwrite-drift to discard them';

// Pinned to the same literal the Codex generator emits as line 1.
// Single source of truth lives in generate-codex-config.ts so a future
// banner re-word can't silently disable last-apply baseline recovery.
const CODEX_GENERATED_HEADER = CODEX_GENERATED_HEADER_LINE;

function resolveManifestPath(opts: ApplyOptions): string {
  if (opts.configPath) return path.resolve(opts.configPath);
  const home = resolveHomeDir({
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
  }).path;
  return path.join(home, MANIFEST_BASENAME);
}

function resolveTargetPath(target: string, homeDir?: string): string {
  let p = target;
  if (p === "~") p = homeDir ?? os.homedir();
  else if (p.startsWith("~/")) p = path.join(homeDir ?? os.homedir(), p.slice(2));
  return path.resolve(p);
}

/**
 * The Codex config path handed to the installer, and the one apply's next
 * steps print for a relative `--codex-config`. A `..` after a directory link
 * leads elsewhere than a lexical fold of the spelling (`via/..` is the parent
 * of where `via` leads), so a path with a `..` segment is made absolute without
 * folding and the installer takes it through the directory the kernel reaches.
 * A leading `~/` is expanded by concatenation, not `path.join` (which folds):
 * a shell passes `--codex-config=~/x` literally, so this expansion is the
 * normal route for a `~` spelling. A path without a `..` (a bare `~` included)
 * resolves as `resolveTargetPath` does.
 */
export function resolveCodexConfigPath(target: string): string {
  let spelled = target;
  if (target.startsWith("~/")) spelled = `${os.homedir()}${path.sep}${target.slice(2)}`;
  if (!spelled.split(path.sep).includes("..")) return resolveTargetPath(spelled);
  return path.isAbsolute(spelled) ? spelled : `${process.cwd()}${path.sep}${spelled}`;
}

function parseTargetJson(state: FileState): {
  parsed: Record<string, unknown> | null;
  parseError: string | null;
} {
  // An unreadable file is reported by the backup the write phase takes first.
  if (typeof state === "string") return { parsed: null, parseError: null };
  const raw = state.toString("utf8");
  if (raw.trim() === "") return { parsed: {}, parseError: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { parsed: null, parseError: (e as Error).message };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { parsed: null, parseError: "target file is not a JSON object" };
  }
  return { parsed: parsed as Record<string, unknown>, parseError: null };
}

function serializeJson(obj: Record<string, unknown>): string {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

function codexInstallOutcome(
  result: CodexConfigInstallPlan | CodexConfigInstallResult,
): CodexConfigInstallOutcome {
  return {
    configPath: result.configPath,
    ...(result.linkPath !== undefined ? { linkPath: result.linkPath } : {}),
    changed: result.changed,
    written: "written" in result ? result.written : false,
    summary: result.summary,
    removedHookIds: result.removedHookIds,
    foreignSectionsPreserved: result.foreignSectionsPreserved,
    ...("backupPath" in result && result.backupPath !== undefined
      ? { backupPath: result.backupPath }
      : {}),
    ...("supersededSnapshots" in result && result.supersededSnapshots !== undefined
      ? { supersededSnapshots: result.supersededSnapshots }
      : {}),
    ...("snapshotWarnings" in result && result.snapshotWarnings !== undefined
      ? { snapshotWarnings: result.snapshotWarnings }
      : {}),
  };
}

// Prompts must survive `harness apply | tee log` (the user still needs to
// see the question even when stdout is piped), so we write to stderr and
// read from stdin. Don't "fix" this back to stdout. Callers must guard
// non-TTY stdin BEFORE invoking this (see the overwrite-drift block):
// readline on a non-TTY stdin blocks forever waiting for input that
// never comes.
async function readlinePrompt(message: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(message);
  } finally {
    rl.close();
  }
}

interface ExpectedFile {
  basename: string;
  content: string;
}

function buildExpectedFiles(
  manifest: Manifest,
  opts: ApplyOptions,
  manifestPath: string,
  generatedDir: string,
): { files: ExpectedFile[]; warnings: string[] } {
  // Phase 6 #2: expand policy_packs[] into hook contributions + extra
  // generated files BEFORE settings projection. Pack hooks flow through
  // generate-settings unchanged (they're just additional Hook entries
  // in the in-memory manifest), and pack files flow through the same
  // three-state-compare + lock pipeline as settings.json / MEMORY.md.
  const runtime: Runtime = opts.runtime ?? DEFAULT_RUNTIME;
  const packExpansion = expandPolicyPacks(manifest, runtime);
  const augmentedManifest: Manifest =
    packExpansion.hooks.length === 0
      ? manifest
      : { ...manifest, hooks: [...manifest.hooks, ...packExpansion.hooks] };
  // A guarded hook line needs a POSIX /bin/sh; on native Windows it may not
  // run and the gate would fail open. The warning changes no generated file.
  // Only the claude-code and codex results below carry it: opencode wires no
  // hooks, so it has nothing to warn about.
  const guardedCommands = [...manifest.hooks, ...packExpansion.hooks]
    .map((h) => h.command)
    .filter(isGuardedHarnessCommand);
  const hostWarning =
    guardedCommands.length === 0
      ? null
      : guardedHookHostWarning(opts.platform ?? process.platform, guardedPackNames(guardedCommands));
  const hostWarnings = hostWarning === null ? [] : [hostWarning];
  const indexResult = generateMemoryIndex(manifest, {
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
    ...(opts.project !== undefined ? { projectName: opts.project } : {}),
  });
  // Pack files emit in stable order (sorted by relativePath) so two
  // applies of the same manifest write byte-identical .last-apply.
  const packFiles: ExpectedFile[] = [...packExpansion.files]
    .sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0))
    .map((f) => ({ basename: f.relativePath, content: f.content }));

  if (runtime === "codex") {
    // Codex apply: emit Codex config artefact instead of settings.json.
    // settings.json is Claude Code's contract and meaningless to Codex.
    // MEMORY.md is runtime-agnostic and ships unchanged. Pack
    // instructions.md ships too, but its content differs per runtime
    // (builtin packs' buildInstructions() branch on the runtime), which is
    // why a re-apply under another runtime rewrites it.
    const codexConfig = generateCodexConfig(augmentedManifest);
    return {
      files: [
        { basename: CODEX_CONFIG_BASENAME, content: codexConfig.content },
        { basename: MEMORY_BASENAME, content: indexResult.content },
        ...packFiles,
      ],
      warnings: [...codexConfig.warnings, ...indexResult.warnings, ...packExpansion.warnings, ...hostWarnings],
    };
  }

  if (runtime === "opencode") {
    // opencode apply: emit the opencode config artefact instead of
    // settings.json, same reasoning as the codex branch above --
    // settings.json is Claude Code's contract and meaningless to
    // opencode. MEMORY.md ships unchanged. Pack instructions.md files
    // are NOT runtime-agnostic (batch18 fix-round, task
    // f34eb233): each builtin pack's buildInstructions() branches on
    // `runtime` and, under opencode, documents that its hooks are
    // UNSUPPORTED/not-wired (opencode has no declarative hook/event
    // field, so `packExpansion.hooks` computed below is never
    // projected into the opencode artefact either) -- the file still
    // ships either way, its CONTENT differs per runtime.
    const opencodeConfig = generateOpencodeConfig(augmentedManifest);
    return {
      files: [
        { basename: OPENCODE_CONFIG_BASENAME, content: opencodeConfig.content },
        { basename: MEMORY_BASENAME, content: indexResult.content },
        ...packFiles,
      ],
      warnings: [...opencodeConfig.warnings, ...indexResult.warnings, ...packExpansion.warnings],
    };
  }

  const settingsResult = generateSettingsWithWarnings(augmentedManifest);
  const settings = `${JSON.stringify(settingsResult.root, null, 2)}\n`;
  return {
    files: [
      { basename: SETTINGS_BASENAME, content: settings },
      { basename: MEMORY_BASENAME, content: indexResult.content },
      ...packFiles,
    ],
    warnings: [...settingsResult.warnings, ...indexResult.warnings, ...packExpansion.warnings, ...hostWarnings],
  };
}

function readOnDisk(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/** The file's bytes as they are, or null when they cannot be read: the undo
 * set of a failed write phase keeps and restores these undecoded, so a file
 * that is not valid UTF-8 comes back byte-identical. */
function readRawBytes(filePath: string): Buffer | null {
  try {
    return fs.readFileSync(filePath);
  } catch {
    return null;
  }
}

function buildPrevManifestForHints(record: LastApplyRecord | null): Manifest | null {
  if (!record?.manifest) return null;
  // Reject a snapshot whose stored sha256 disagrees with the recorded
  // content. Treats integrity failure as "no prev manifest" (silent: same
  // surface as a baseline record without a manifest field), so a corrupted
  // .last-apply does not produce confidently-wrong restart hints.
  const integrity = verifyLastApplyIntegrity({
    files: { manifest: record.manifest },
  });
  if (integrity.length > 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(record.manifest.content);
  } catch {
    return null;
  }
  try {
    // The snapshot stores the manifest exactly as the current load parses
    // it, so parsing the stored content here yields the SAME view the
    // restart-hint comparison runs against on the live side.
    return parseManifest(parsed);
  } catch {
    return null;
  }
}

function recoverMissingLastApplyContent(
  basename: string,
  onDisk: string | null,
): string | null {
  // Runtime-specific applies share one harness.generated/.last-apply file.
  // A default claude-code apply from older versions can leave an existing
  // harness-generated Codex artefact on disk while dropping its last-apply
  // entry. Treat only the Codex generator's own DO-NOT-EDIT artefact as a
  // recoverable baseline; arbitrary files without a last-apply record still
  // refuse as operator-owned drift.
  if (basename !== CODEX_CONFIG_BASENAME || onDisk === null) return null;
  return onDisk.startsWith(CODEX_GENERATED_HEADER) ? onDisk : null;
}

/**
 * `harness.generated/` (with `.last-apply` in it) can hold the env values of
 * MCP servers, and a file that is not rewritten keeps the mode an earlier
 * write gave it. Restrict every regular file under `dir` to its owner.
 * Symlinks are neither followed nor changed. Best effort: a failure is
 * reported through `warn`.
 */
function restrictToOwner(dir: string, warn: (message: string) => void): void {
  const attempt = (target: string, step: () => void): void => {
    try {
      step();
    } catch (err) {
      warn(`cannot restrict ${target} to its owner (${(err as Error).message})`);
    }
  };
  attempt(dir, () => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) restrictToOwner(target, warn);
      else if (entry.isFile()) attempt(target, () => fs.chmodSync(target, 0o600));
    }
  });
}

function buildMergedLastApplyRecord(
  expected: ExpectedFile[],
  previous: LastApplyRecord | null,
  manifest: Manifest,
  memoryDirSnapshots: Record<string, { sha256: string; fileHashes: Record<string, string> }>,
  runtime: string,
): LastApplyRecord {
  const next: LastApplyRecord = buildLastApply(
    Object.fromEntries(expected.map((f) => [f.basename, f.content])),
  );
  if (previous !== null) {
    for (const [relPath, entry] of Object.entries(previous.files)) {
      if (next.files[relPath] === undefined) next.files[relPath] = entry;
    }
  }
  // Serialise the manifest as loaded: `buildPrevManifestForHints` parses
  // the stored content with the same schema, so both sides of
  // `emitRestartHints` compare the same view of the manifest.
  const manifestSnapshotJson = JSON.stringify(manifest);
  next.manifest = {
    sha256: sha256Hex(manifestSnapshotJson),
    content: manifestSnapshotJson,
  };
  if (Object.keys(memoryDirSnapshots).length > 0) {
    next.memoryDirs = memoryDirSnapshots;
  }
  next.runtime = runtime;
  return next;
}

export async function apply(opts: ApplyOptions = {}): Promise<ApplyResult> {
  const manifestPath = resolveManifestPath(opts);
  if (!fs.existsSync(manifestPath)) {
    throw new HarnessExitError(
      `harness manifest not found at ${escapeControlCharsForDisplay(manifestPath)}; run \`harness init\` first`,
      EX_NOINPUT,
    );
  }

  const generatedDir = resolveGeneratedDir({ homeDir: opts.homeDir, manifestPath });
  const lockPath = path.join(path.dirname(manifestPath), LOCK_BASENAME);

  const loaderOpts: Parameters<typeof loadManifest>[0] = {
    configPath: manifestPath,
  };
  if (opts.homeDir !== undefined) loaderOpts.homeDir = opts.homeDir;
  if (opts.project !== undefined) loaderOpts.project = opts.project;
  const { manifest, warnings: postureWarnings, indexMaps } = loadManifest(loaderOpts);

  // Fail loud on unknown pack source / builtin name BEFORE expansion.
  // Without this, `expandPolicyPacks` silently skips the bad entry and
  // apply reports success, masking the misconfigured pack until
  // someone runs `harness validate` or `doctor`. See
  // policy-packs/source-check.ts for the shared check shared with validate.
  const packSourceIssues = checkPolicyPackSources(manifest);
  if (packSourceIssues.length > 0) {
    const lines = packSourceIssues.map(
      (i) => escapeControlCharsForDisplay(`policy_packs[${originalIndex(indexMaps?.policy_packs, i.packIndex)}] (${i.packName}).${i.field}: ${i.message}`),
    );
    throw new HarnessExitError(
      `harness apply: ${lines.length} policy pack issue${
        lines.length === 1 ? "" : "s"
      }; run \`harness validate\` for the full report\n${lines.join("\n")}`,
      EX_FAIL,
    );
  }

  const lastApply = readLastApply(generatedDir);
  const runtimeInfo = selectRuntime(opts.runtime, lastApply, Boolean(opts.target));
  const { runtime } = runtimeInfo;
  const { files: expected, warnings: expectedWarnings } = buildExpectedFiles(
    manifest,
    { ...opts, runtime },
    manifestPath,
    generatedDir,
  );
  // Manifest posture warnings (removed keys, hook fields and packs, table from
  // task a4d8adc5; printed by apply since task 2ce6933f):
  // the loader strips them and `harness validate` / `harness doctor` print
  // them; `harness apply` prints them too so an operator applying a stale
  // manifest sees why a pack they still name did not generate anything. The
  // same list carries every hook command or pack producer / ux.run line that
  // still calls a removed command (task f3f15290): apply re-renders those
  // hooks as they stand, so the warning is the only place an apply run names
  // them.
  const warnings = [...postureWarnings.map(formatPostureWarning), ...expectedWarnings];
  // The recorded runtime is missing or differs from this apply's runtime:
  // persist it on the next .last-apply write even when no generated file
  // changed, so the next plain apply reuses it.
  const runtimeRecordStale = lastApply !== null && lastApply.runtime !== runtime;
  const reusedHint =
    runtimeInfo.runtimeSource === "last-apply" || runtimeInfo.runtimeSource === "inferred"
      ? ` (runtime ${runtime} ${runtimeInfo.runtimeSource === "inferred" ? "inferred from the last apply's generated files" : "reused from the last apply"}; pass --runtime codex to change)`
      : runtimeInfo.runtimeSource === "target"
        ? " (--target implies claude-code)"
        : "";

  if (opts.installCodex && runtime !== "codex") {
    throw new HarnessExitError(`--install requires --runtime codex${reusedHint}`, EX_NOINPUT);
  }

  // Asset-content drift detection (Phase 3 #6): if a previous apply wrote
  // harness.lock, re-hash every locked asset / memory-dir Merkle and report
  // mismatches. Warn-only: apply still proceeds and the lock is rewritten
  // at the end of the run. Users wanting enforcement wrap apply in a script
  // that greps for `asset drift detected:`.
  //
  // We compute against the *previous* lock (read here, before the manifest
  // is consulted to build the new lock). An asset removed from the manifest
  // in this same apply still surfaces if it drifted — the reportable event
  // is "the file on disk diverged from what was last-known", regardless of
  // whether the manifest still references it.
  const previousLock = readLock(lockPath);
  const lockDrift: DriftedAsset[] = previousLock !== null ? computeDrift(previousLock) : [];

  // Phase 3 follow-up (strict-lock): when --strict-lock is set and any
  // locked asset has drifted, refuse with a distinct outcome before we
  // write anything, prompt, or regenerate the lock. (buildExpectedFiles
  // ran above; that is pure computation against the in-memory manifest
  // and produces no on-disk side effects, so running it pre-gate is
  // harmless and keeps the order independent of strict-lock.) Dry-run
  // wins per the task spec: `--strict-lock --dry-run` falls through to
  // the regular dry-run path so the user can preview the would-be
  // drift without exiting non-zero.
  if (opts.strictLock && lockDrift.length > 0 && !opts.dryRun) {
    return {
      manifestPath,
      generatedDir,
      ...runtimeInfo,
      files: [],
      warnings,
      restartHints: [],
      outcome: "lock-drift-refuse",
      lockDrift,
      written: false,
      dryRun: false,
      lockPath,
    };
  }

  // --target precondition: validate up front so we don't half-apply (write
  // harness.generated/, then refuse on the target). The settings.json
  // expected content is the manifest's projection — so the merge inputs
  // are already known here.
  const targetPath = opts.target ? resolveTargetPath(opts.target, opts.homeDir) : undefined;
  if (!targetPath && (opts.merge || opts.force)) {
    throw new HarnessExitError(
      `--${opts.merge ? "merge" : "force"} requires --target`,
      EX_NOINPUT,
    );
  }
  // Phase 6 #6: --target wires the generated settings.json into a
  // Claude Code path. The runtime=codex branch does not produce
  // settings.json at all, so the combination is incoherent. Reject
  // early instead of writing a half-broken state. Only an explicit
  // --runtime reaches this: without one, --target implies claude-code.
  if (targetPath && runtime === "codex") {
    throw new HarnessExitError(
      "--target is incompatible with --runtime codex (target wires Claude Code's settings.json)",
      EX_NOINPUT,
    );
  }
  // Batch 18 / task f34eb233: same incoherence for --runtime opencode --
  // see generate-opencode-config.ts's header for why it does not produce
  // settings.json (or write into any operator-owned opencode config at
  // all). Reject symmetrically to the codex branch above.
  if (targetPath && runtime === "opencode") {
    throw new HarnessExitError(
      "--target is incompatible with --runtime opencode (target wires Claude Code's settings.json)",
      EX_NOINPUT,
    );
  }
  let targetContent: string | undefined;
  let targetMergeSummary: string | undefined;
  let targetChanged = false;
  // The read of the target everything below is computed from.
  let targetBaseline: ReadBaseline | undefined;
  if (targetPath) {
    if (opts.merge && opts.force) {
      throw new HarnessExitError(
        "--merge and --force are mutually exclusive",
        EX_NOINPUT,
      );
    }
    const settingsExpected = expected.find((f) => f.basename === SETTINGS_BASENAME);
    if (!settingsExpected) {
      throw new HarnessExitError(
        "internal: settings.json missing from expected files",
        EX_NOINPUT,
      );
    }
    const generatedSettings = JSON.parse(settingsExpected.content) as Record<string, unknown>;
    let targetStat: fs.Stats | null = null;
    try {
      targetStat = fs.statSync(targetPath);
    } catch {
      targetStat = null;
    }
    if (targetStat !== null && !targetStat.isFile()) {
      throw new HarnessExitError(
        `target ${escapeControlCharsForDisplay(targetPath)} exists but is not a regular file (e.g. directory or device)`,
        EX_NOINPUT,
      );
    }
    const targetExists = targetStat !== null;
    // One read, before any prompt: the merge, the change decision and the
    // write all go by these bytes.
    const targetState = readFileState(targetPath);
    targetBaseline = liveBaseline(targetPath, targetState);
    if (targetExists) {
      const { parsed, parseError } = parseTargetJson(targetState);
      if (opts.merge) {
        if (parseError !== null) {
          throw new HarnessExitError(
            `cannot --merge into ${escapeControlCharsForDisplay(targetPath)}: ${escapeControlCharsForDisplay(parseError)}`,
            EX_NOINPUT,
          );
        }
        // Provenance for the mcpServers deep merge: the server names
        // harness wrote on the PREVIOUS apply. A name that was
        // harness-written then but is absent from the current generated
        // output was removed / disabled in the manifest and must leave
        // the target too (enabled:false stays a kill switch); a name
        // never harness-written is an operator hand-add and survives.
        let previouslyGeneratedMcpNames: ReadonlySet<string> | undefined;
        const priorGenerated = lastApply?.files[SETTINGS_BASENAME]?.content;
        if (priorGenerated !== undefined) {
          try {
            const prior = JSON.parse(priorGenerated) as Record<string, unknown>;
            const mcp = prior["mcpServers"];
            if (mcp !== null && typeof mcp === "object" && !Array.isArray(mcp)) {
              previouslyGeneratedMcpNames = new Set(Object.keys(mcp));
            } else {
              previouslyGeneratedMcpNames = new Set();
            }
          } catch {
            // Corrupt .last-apply record: provenance unknown, fall back
            // to preserving unknown names (the conservative reading).
          }
        }
        const mergeResult = mergeSettings(parsed, generatedSettings, {
          ...(previouslyGeneratedMcpNames !== undefined
            ? { previouslyGeneratedMcpNames }
            : {}),
        });
        targetContent = serializeJson(mergeResult.merged);
        targetMergeSummary = summarizeMerge(targetPath, mergeResult);
      } else if (opts.force) {
        targetContent = settingsExpected.content;
      } else if (
        Buffer.isBuffer(targetState) &&
        targetState.equals(Buffer.from(settingsExpected.content, "utf8"))
      ) {
        // The target already holds exactly the bytes this apply would write:
        // it is in sync, not something to refuse. This is what lets the retry
        // of an apply that failed after writing the target finish the job
        // instead of meeting "target exists"; every other existing target is
        // refused as before.
        targetContent = settingsExpected.content;
      } else {
        return {
          manifestPath,
          generatedDir,
          ...runtimeInfo,
          files: [],
          warnings,
          restartHints: [],
          outcome: "target-exists-refuse",
          lockDrift,
          written: false,
          dryRun: opts.dryRun ?? false,
          lockPath,
          targetPath,
          targetWritten: false,
          targetInSync: false,
        };
      }
    } else {
      targetContent = settingsExpected.content;
    }
    if (targetContent !== undefined) {
      targetChanged = typeof targetState === "string" || targetState.toString("utf8") !== targetContent;
    }
  }

  let codexInstallPlan: CodexConfigInstallPlan | undefined;
  let codexInstallChanged = false;
  if (opts.installCodex) {
    const codexExpected = expected.find(
      (f) => f.basename === CODEX_CONFIG_BASENAME,
    );
    if (!codexExpected) {
      throw new HarnessExitError(
        "internal: codex/config.toml missing from expected files",
        EX_NOINPUT,
      );
    }
    codexInstallPlan = planCodexConfigInstall({
      ...(opts.codexConfigPath !== undefined
        ? { configPath: resolveCodexConfigPath(opts.codexConfigPath) }
        : {}),
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
      generatedPath: path.join(generatedDir, CODEX_CONFIG_BASENAME),
      generatedContent: codexExpected.content,
      ...(opts.now !== undefined ? { now: opts.now } : {}),
    });
    codexInstallChanged = codexInstallPlan.changed;
  }

  const fileOutcomes: FileApplyOutcome[] = [];
  let anyDriftRefuse = false;
  let anyChanged = false;
  let recoveredMissingLastApply = false;

  for (const f of expected) {
    const target = path.join(generatedDir, f.basename);
    const onDisk = readOnDisk(target);
    let lastAppliedContent = lastApply?.files[f.basename]?.content ?? null;
    if (lastAppliedContent === null) {
      const recovered = recoverMissingLastApplyContent(f.basename, onDisk);
      if (recovered !== null) {
        lastAppliedContent = recovered;
        recoveredMissingLastApply = true;
      }
    }
    const verdict = compare({
      manifestExpected: f.content,
      lastApplied: lastAppliedContent,
      onDiskCurrent: onDisk,
    });
    const outcome: FileApplyOutcome = {
      basename: f.basename,
      path: target,
      verdict,
      changed: f.content !== onDisk,
    };
    if (verdict === "drift-refuse") {
      anyDriftRefuse = true;
      outcome.diff = unifiedDiff({
        fileName: f.basename,
        oldText: lastAppliedContent ?? "",
        newText: onDisk ?? "",
        oldHeader: "last-apply",
        newHeader: "on-disk",
      });
    }
    if (outcome.changed) anyChanged = true;
    fileOutcomes.push(outcome);
  }

  if (anyDriftRefuse && !opts.overwriteDrift) {
    const result: ApplyResult = {
      manifestPath,
      generatedDir,
      ...runtimeInfo,
      files: fileOutcomes,
      warnings,
      restartHints: [],
      outcome: "drift-refuse",
      lockDrift,
      written: false,
      dryRun: opts.dryRun ?? false,
      lockPath,
    };
    if (codexInstallPlan) result.codexConfigInstall = codexInstallOutcome(codexInstallPlan);
    return result;
  }

  if (anyDriftRefuse && opts.overwriteDrift) {
    // `--yes` stands in for the typed confirmation (non-interactive runs).
    let confirmed = opts.yes === true;
    if (!confirmed) {
      // Non-TTY stdin (CI, agent-driven shells) cannot answer the default
      // readline prompt; refuse loudly and name the escape hatch instead
      // of blocking forever (harness-discovery H4). Injected prompts are
      // exempt: they answer without stdin.
      if (opts.prompt === undefined && !(opts.stdinIsTTY ?? process.stdin.isTTY)) {
        throw new HarnessExitError(
          "confirmation required but stdin is not a TTY; re-run with --yes to confirm non-interactively",
          EX_FAIL,
        );
      }
      const promptFn = opts.prompt ?? readlinePrompt;
      const answer = await promptFn(
        "Type 'yes' to discard on-disk hand-edits and overwrite with manifest-expected content: ",
      );
      // Case-insensitive comparison: a user typing `YES` or `Yes` is clearly
      // confirming. We still reject `y` per spec ("literal yes, not y").
      confirmed = answer.trim().toLowerCase() === "yes";
    }
    if (!confirmed) {
      const result: ApplyResult = {
        manifestPath,
        generatedDir,
        ...runtimeInfo,
        files: fileOutcomes,
        warnings,
        restartHints: [],
        outcome: "drift-discarded",
        lockDrift,
        written: false,
        dryRun: opts.dryRun ?? false,
        lockPath,
      };
      if (codexInstallPlan) result.codexConfigInstall = codexInstallOutcome(codexInstallPlan);
      return result;
    }
    // Confirmed: continue to the write phase. The per-file `verdict` field
    // remains `drift-refuse` so callers can still see which files would
    // have been refused; the wrapper outcome is `applied` post-write.
  }

  // Restart hints: compare the previous-apply's manifest snapshot to the
  // current effective manifest.
  const prevManifest = buildPrevManifestForHints(lastApply);
  const restartHints = prevManifest ? emitRestartHints(prevManifest, manifest) : [];

  if (opts.dryRun) {
    const result: ApplyResult = {
      manifestPath,
      generatedDir,
      ...runtimeInfo,
      files: fileOutcomes,
      warnings,
      restartHints,
      outcome: anyChanged || targetChanged || codexInstallChanged ? "would-apply" : "no-changes",
      lockDrift,
      written: false,
      dryRun: true,
      lockPath,
    };
    if (targetPath) {
      result.targetPath = targetPath;
      result.targetWritten = false;
      // Dry run writes nothing, so "in sync" reflects the current
      // on-disk state: in sync iff the merge would be a no-op.
      result.targetInSync = !targetChanged;
      if (targetMergeSummary !== undefined) result.targetMergeSummary = targetMergeSummary;
    }
    if (codexInstallPlan) result.codexConfigInstall = codexInstallOutcome(codexInstallPlan);
    return result;
  }

  // A write that a signal ended between its temp file and its rename left
  // that temp file beside the file it was writing, holding the content of a
  // file that can carry MCP env values. Remove those of every directory this
  // command writes, whatever else this apply does: the dry run returned above,
  // so a dry run removes nothing, and a refusal that comes later has already
  // swept. Best effort: what it reports joins `warnings`, never the process
  // (see `../retention.ts`).
  sweepStaleTempFiles(
    [
      manifestPath,
      lockPath,
      path.join(generatedDir, LAST_APPLY_BASENAME),
      ...expected.map((f) => path.join(generatedDir, f.basename)),
      ...(targetPath === undefined ? [] : [targetPath]),
      ...(codexInstallPlan === undefined
        ? []
        : codexInstallPlan.linkPath === undefined
          ? [codexInstallPlan.configPath]
          : [codexInstallPlan.configPath, codexInstallPlan.linkPath]),
    ],
    {
      warn: (m) => {
        warnings.push(m);
        opts.onWarning?.(m);
      },
    },
  );

  if (!anyChanged && !targetChanged && !codexInstallChanged && lastApply !== null) {
    // Idempotent no-op for generated files. If asset-content drift was
    // detected against harness.lock, rewrite the lock now with current
    // SHAs so the drift is not "sticky": the user sees the drift line
    // once, the next apply is clean. Without this, every subsequent
    // apply re-reports the same drift forever until something else in
    // the manifest changes.
    // Build the lock entries on every no-changes apply, drift or not, so an
    // unreadable managed file is named again each run until it is readable.
    // The lock is only rewritten below when drift or a recovery needs it.
    const noChangeBuild = buildLockEntriesWithWarnings(manifest, {
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
      ...(opts.project !== undefined ? { projectName: opts.project } : {}),
    });
    warnings.push(...noChangeBuild.warnings);
    // Rewrite the lock on asset drift (so the drift is not "sticky"), when
    // there is no lock at all, and when this run passed --target but the lock
    // holds no entry for it or none with the sha of the content this run
    // found in the target: a `harness.lock` a late failure of an earlier
    // apply left behind or out of date (or an operator deleted) would
    // otherwise never catch up, because nothing else on this path writes one.
    const lockEntriesWithTarget = appendTargetEntry(
      noChangeBuild.entries,
      targetPath,
      targetContent,
      previousLock,
    );
    const targetSha =
      targetContent !== undefined
        ? crypto.createHash("sha256").update(targetContent).digest("hex")
        : undefined;
    const lockLacksCurrentTargetEntry =
      targetPath !== undefined &&
      targetSha !== undefined &&
      !(previousLock ?? []).some(
        (e) => e.kind === "target" && e.path === targetPath && e.sha256 === targetSha,
      );
    if (lockDrift.length > 0) {
      writeLock(lockPath, lockEntriesWithTarget);
    } else if (previousLock === null || lockLacksCurrentTargetEntry) {
      // The repair adds and never removes: the entries of the other targets
      // stay as recorded, so a hand edit of one is still reported.
      const otherTargetEntries = (previousLock ?? []).filter(
        (e) => e.kind === "target" && e.path !== targetPath,
      );
      // The only reason to write here is repairing what a late failure of an
      // earlier apply left out, not recording a change this run makes: when
      // the lock cannot be written, nothing of this run's outcome changes -
      // a warning names the lock and the cause, and the next apply writes it
      // again. A rewrite after asset drift keeps its posture.
      try {
        writeLock(lockPath, [...lockEntriesWithTarget, ...otherTargetEntries]);
      } catch (err) {
        const why = escapeControlCharsPerLineForDisplay(
          err instanceof Error ? err.message : String(err),
        );
        warnings.push(
          `cannot write ${escapeControlCharsForDisplay(lockPath)} (${why}); the next apply writes the lock again`,
        );
      }
    }
    if (recoveredMissingLastApply) {
      const refreshedMemoryDirs = collectMemoryDirSnapshots(noChangeBuild.entries);
      writeLastApply(
        generatedDir,
        buildMergedLastApplyRecord(expected, lastApply, manifest, refreshedMemoryDirs, runtime),
      );
    } else if (runtimeRecordStale) {
      // Nothing else to refresh: only stamp the runtime so the next plain
      // apply reuses it.
      writeLastApply(generatedDir, { ...lastApply, runtime });
    }
    // Nothing is rewritten on this path, so tighten what harness owns. The
    // --target file is the operator's and stays as it is.
    restrictToOwner(generatedDir, (m) => warnings.push(m));
    const result: ApplyResult = {
      manifestPath,
      generatedDir,
      ...runtimeInfo,
      files: fileOutcomes,
      warnings,
      restartHints,
      outcome: "no-changes",
      lockDrift,
      written: false,
      dryRun: false,
      lockPath,
    };
    if (targetPath) {
      result.targetPath = targetPath;
      result.targetWritten = false;
      // `no-changes` is reached only when targetChanged is false, i.e.
      // the target already holds the merged content: in sync.
      result.targetInSync = true;
    }
    if (codexInstallPlan) result.codexConfigInstall = codexInstallOutcome(codexInstallPlan);
    return result;
  }

  // Back the target up BEFORE anything is written this run. When the
  // target exists and this apply is about to change it, the current bytes
  // go to `<target>.bak.<timestamp>` (see target-backup.ts); whatever the
  // lock records, an overwrite that changes an existing target always
  // leaves a copy. Doing this here, ahead of the harness.generated/
  // writes, is what makes a backup failure cheap: the apply aborts with
  // nothing touched, so after fixing the blocker the next apply sees the
  // same state it saw now - no half-written tree to meet as drift. The
  // target path, its pending content and the targetChanged decision are
  // all already known; nothing the backup needs is computed below.
  let targetBackupPath: string | undefined;
  if (targetPath && targetContent !== undefined && targetChanged) {
    // A target that no longer holds what was read gets no backup either.
    if (targetBaseline !== undefined) assertUnchanged(targetPath, targetBaseline);
    // The prune's problems join `warnings` (printed through the CLI's io,
    // and carried in `--json`), never the process stderr directly.
    targetBackupPath = backupTargetBeforeOverwrite(targetPath, opts.now ?? new Date(), (m) => {
      warnings.push(m);
      opts.onWarning?.(m);
    });
  }

  // The live files (the target, the Codex config) are written first. A write
  // refused because the file changed since it was read
  // (`LiveFileChangedError`) then leaves no generated file without its record.
  // Being ahead of the lock + .last-apply records also makes the recorded sha
  // match what's actually on disk (and a crash between target-write and
  // lock-write produces a re-applyable state, not a permanently-drifted lock).
  //
  // Every live file this run has written, with where the bytes it replaced
  // are (absent when the write created the file). A step after the first of
  // them that fails - the other live write, a `harness.generated/` file,
  // `.last-apply`, `harness.lock` - leaves live config changed without its
  // records, so `lateApplyFailure` names them, their backups or their
  // newness, the cause, and the way forward.
  const writtenLiveFiles: LiveFileWrite[] = [];
  // What this run wrote into `harness.generated/`, with what each file held
  // before and what the write left behind, so a failure further down can put
  // them back (`undoGeneratedWrites`). The previous bytes are kept as they
  // are, not decoded: a file that is not valid UTF-8 comes back undamaged.
  const generatedWrites: {
    path: string;
    wasThere: boolean;
    previous: Buffer | null;
    wrote: Buffer | null;
  }[] = [];
  let targetWritten = false;
  let codexInstallResult: CodexConfigInstallResult | undefined;
  try {
    if (targetPath && targetContent !== undefined && targetChanged) {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      // A target holding bytes a hand edit (or any earlier state) left behind
      // was already copied to `<target>.bak.<timestamp>` above, before any
      // write, so a hand-maintained hook group or a `--force` run never loses
      // the file it replaces without a copy. A backup that could not be
      // written aborted the apply before this point (see target-backup.ts).
      atomicWriteFile(targetPath, targetContent, { baseline: targetBaseline });
      targetWritten = true;
      writtenLiveFiles.push({
        filePath: targetPath,
        ...(targetBackupPath !== undefined ? { backupPath: targetBackupPath } : {}),
      });
    }

    if (codexInstallPlan && codexInstallPlan.changed) {
      codexInstallResult = writeCodexConfigInstall(codexInstallPlan, {
        ...(opts.now !== undefined ? { now: opts.now } : {}),
        ...(opts.onWarning !== undefined ? { onWarning: opts.onWarning } : {}),
      });
      if (codexInstallResult.written) {
        // Named as the operator spelled it, the way its backup is named.
        writtenLiveFiles.push({
          filePath: codexInstallResult.linkPath ?? codexInstallResult.configPath,
          ...(codexInstallResult.backupPath !== undefined
            ? { backupPath: codexInstallResult.backupPath }
            : {}),
        });
      }
    } else if (codexInstallPlan) {
      codexInstallResult = { ...codexInstallPlan, written: false };
    }

    // Only write generated files if anything in harness.generated/ actually
    // changed. When the user passed --target on an otherwise-clean tree,
    // anyChanged may be false but targetChanged true: we still want to write
    // the target without re-touching harness.generated/ files (and without
    // re-stamping .last-apply, which would invalidate the no-changes
    // shortcut on the very next apply).
    if (anyChanged) {
      fs.mkdirSync(generatedDir, { recursive: true });
      for (const f of expected) {
        const target = path.join(generatedDir, f.basename);
        // What the file held before this write, so a failure further down can
        // put it back (`undoGeneratedWrites`): a generated file whose content
        // is not what `.last-apply` records reads as an operator's hand-edit
        // to the next apply, which would refuse instead of finishing the job.
        const prev = { wasThere: fs.existsSync(target), previous: readRawBytes(target) };
        atomicWriteFile(target, f.content);
        generatedWrites.push({ path: target, ...prev, wrote: readRawBytes(target) });
      }
    }

    // Compute lock + memory-dir snapshot BEFORE writing .last-apply so the
    // record is built once and persisted atomically. A previous version of
    // this code wrote .last-apply twice (once without memoryDirs, then again
    // with it), which produced a half-state if the process died between
    // writes: the next `--memory-detail` diff would have seen every on-disk
    // .md as "added" against an empty index. Single write closes that gap.
    const lockBuild = buildLockEntriesWithWarnings(manifest, {
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
      ...(opts.project !== undefined ? { projectName: opts.project } : {}),
    });
    const lockEntries = lockBuild.entries;
    // Assets the lock could not read are left out of it; name them in the
    // result's warnings so apply does not drop drift detection silently.
    warnings.push(...lockBuild.warnings);

    const lockEntriesWithTarget = appendTargetEntry(
      lockEntries,
      targetPath,
      targetContent,
      previousLock,
    );

    if (anyChanged || recoveredMissingLastApply || runtimeRecordStale) {
      const memoryDirSnapshots = collectMemoryDirSnapshots(lockEntries);
      const recordPath = lastApplyPath(generatedDir);
      const prevRecord = { wasThere: fs.existsSync(recordPath), previous: readRawBytes(recordPath) };
      writeLastApply(
        generatedDir,
        buildMergedLastApplyRecord(expected, lastApply, manifest, memoryDirSnapshots, runtime),
      );
      // Part of the undo set like the files it records: a `.last-apply` that
      // describes rolled-back content would make the next apply refuse on it.
      generatedWrites.push({ path: recordPath, ...prevRecord, wrote: readRawBytes(recordPath) });
    }
    writeLock(lockPath, lockEntriesWithTarget);
  } catch (err) {
    undoGeneratedWrites(generatedWrites, (m) => {
      warnings.push(m);
      opts.onWarning?.(m);
    });
    // `--strict-lock` would refuse the retry only over a live file the
    // previous lock records.
    const strictRetryRefused =
      opts.strictLock === true &&
      (previousLock ?? []).some((e) => writtenLiveFiles.some((w) => w.filePath === e.path));
    throw lateApplyFailure(writtenLiveFiles, err, strictRetryRefused);
  }

  const result: ApplyResult = {
    manifestPath,
    generatedDir,
    ...runtimeInfo,
    files: fileOutcomes,
    warnings,
    restartHints,
    outcome: "applied",
    lockDrift,
    written: anyChanged || codexInstallResult?.written === true,
    dryRun: false,
    lockPath,
  };
  if (codexInstallResult) result.codexConfigInstall = codexInstallOutcome(codexInstallResult);
  if (targetPath) {
    result.targetPath = targetPath;
    result.targetWritten = targetWritten;
    // Reached the write phase without refusing the target: the file now
    // holds the merged content, whether written this run (targetChanged)
    // or already byte-identical.
    result.targetInSync = true;
    if (targetMergeSummary !== undefined) result.targetMergeSummary = targetMergeSummary;
    if (targetBackupPath !== undefined) result.targetBackupPath = targetBackupPath;
  }
  return result;
}

/** A live file (the `--target` settings file, the Codex config) this apply
 * wrote. `backupPath` is where the bytes it replaced are; absent when the
 * write created the file, so there was nothing to back up. */
interface LiveFileWrite {
  filePath: string;
  backupPath?: string;
}

/**
 * Puts the `harness.generated/` files a failed write phase wrote back to the
 * bytes they held, and removes the ones it created (`.last-apply` included,
 * which is the record of exactly those bytes). A file is touched only when
 * its current bytes were read and equal the bytes this run wrote: one that
 * someone else changed or removed since, that cannot be read, or whose
 * written bytes could not be read back is left as it is and named in a
 * warning (a file this run created and that is gone needs none). Leaving the new content behind would make the
 * next apply read a harness-written file as an operator's hand-edit and
 * refuse on it instead of finishing the job it started. The live file is not
 * touched: the operator is told about it, and the bytes it replaced are in
 * the backup that message names.
 *
 * Best effort, like the retention prunes: a file this cannot put back is a
 * warning naming it (the next apply refuses on it and names
 * `--overwrite-drift`); the failure that brought us here is what the caller
 * throws.
 */
function undoGeneratedWrites(
  writes: readonly {
    path: string;
    wasThere: boolean;
    previous: Buffer | null;
    wrote: Buffer | null;
  }[],
  warn: (message: string) => void,
): void {
  for (const w of writes) {
    const refused = "the next apply will refuse on it until --overwrite-drift";
    try {
      const current = readFileState(w.path);
      const holdsWrittenBytes =
        typeof current !== "string" && w.wrote !== null && current.equals(w.wrote);
      if (w.previous !== null) {
        if (holdsWrittenBytes) atomicWriteFile(w.path, w.previous);
        else {
          warn(`cannot put ${escapeControlCharsForDisplay(w.path)} back: it no longer holds what harness apply wrote, so ${refused}`);
        }
      } else if (w.wasThere) warn(`cannot put ${escapeControlCharsForDisplay(w.path)} back: harness apply did not read its previous content, so ${refused}`);
      else if (holdsWrittenBytes) fs.rmSync(w.path, { force: true });
      else if (current !== "absent") warn(`cannot remove ${escapeControlCharsForDisplay(w.path)}: it no longer holds what harness apply wrote, so ${refused}`);
    } catch (err) {
      const why = escapeControlCharsPerLineForDisplay(err instanceof Error ? err.message : String(err));
      warn(`cannot put ${escapeControlCharsForDisplay(w.path)} back (${why}); ${refused}`);
    }
  }
}

/**
 * The failure of an apply step that ran after a live file was written (the
 * other live write, a `harness.generated/` file, `.last-apply`,
 * `harness.lock`). The live file is changed and nothing records the run, so
 * the message names every live file it wrote and where its previous bytes are
 * (or that the file is new), the cause, and says to run the same command
 * again with the same options: a bare `harness apply` would reuse neither the
 * omitted `--target` nor `--runtime`/`--install`/`--overwrite-drift`, and
 * with the cause removed that same command writes what is missing and ends
 * in the same files as an undisturbed one. With `strictRetryRefused` (a run
 * started with `--strict-lock` that rewrote a live file `harness.lock` still
 * records as it was) the operator is told to drop the flag for the retry,
 * which would otherwise refuse on that drift. A failure that left no live file written has nothing
 * to add, so the cause is returned as it is.
 */
function lateApplyFailure(
  written: readonly LiveFileWrite[],
  cause: unknown,
  strictRetryRefused: boolean,
): unknown {
  if (written.length === 0) return cause;
  const named = written
    .map((w) =>
      w.backupPath === undefined
        ? `${escapeControlCharsForDisplay(w.filePath)} (new file, there was nothing to back up)`
        : `${escapeControlCharsForDisplay(w.filePath)} (previous content backed up to ${escapeControlCharsForDisplay(w.backupPath)})`,
    )
    .join("; ");
  const causeText = escapeControlCharsPerLineForDisplay(cause instanceof Error ? cause.message : String(cause));
  const retry = strictRetryRefused
    ? "run the same command again with the same options, but without --strict-lock: harness.lock still records the live file named as it was before this run, and --strict-lock would refuse the retry on that drift"
    : "run the same command again with the same options";
  return new HarnessExitError(
    `harness apply failed after a live write: ${named}. Cause: ${causeText}. ` +
      `The live files named are already changed: fix the cause and ${retry}.`,
    EX_FAIL,
  );
}

function appendTargetEntry(
  entries: LockEntry[],
  targetPath: string | undefined,
  targetContent: string | undefined,
  previousLock: LockEntry[] | null,
): LockEntry[] {
  // Current invocation passed --target: emit an entry hashing the content
  // we're writing this run.
  if (targetPath && targetContent !== undefined) {
    return [
      ...entries,
      {
        kind: "target",
        path: targetPath,
        sha256: crypto.createHash("sha256").update(targetContent).digest("hex"),
      },
    ];
  }
  // No --target this run, but a prior apply set one up: carry every prior
  // target entry forward, re-hashing the on-disk content so the lock
  // remains an accurate drift baseline. A target file deleted out-of-band
  // is dropped from the lock here (the next `validate --check-lock` would
  // otherwise report it as missing forever); this matches the existing
  // asset-handling at the same layer.
  if (!previousLock) return entries;
  const carried: LockEntry[] = [];
  for (const e of previousLock) {
    if (e.kind !== "target") continue;
    let content: Buffer;
    try {
      content = fs.readFileSync(e.path);
    } catch {
      continue;
    }
    carried.push({
      kind: "target",
      path: e.path,
      sha256: crypto.createHash("sha256").update(content).digest("hex"),
    });
  }
  return [...entries, ...carried];
}

function sha256OfFile(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function collectMemoryDirSnapshots(
  lockEntries: LockEntry[],
): Record<string, { sha256: string; fileHashes: Record<string, string> }> {
  const out: Record<string, { sha256: string; fileHashes: Record<string, string> }> = {};
  for (const e of lockEntries) {
    if (e.kind !== "memory-dir") continue;
    const fileHashes: Record<string, string> = {};
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(e.path, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      if (!d.isFile() || !d.name.endsWith(".md")) continue;
      fileHashes[d.name] = sha256OfFile(path.join(e.path, d.name));
    }
    out[e.path] = { sha256: e.sha256, fileHashes };
  }
  return out;
}

export { DRIFT_HINT_MESSAGE };
