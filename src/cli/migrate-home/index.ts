// Phase 7 / v0.24.0 — `harness migrate-home` command.
//
// Moves harness operator-state from the legacy `~/.claude/` root to the
// runtime-neutral `~/.harness/` introduced in task e65decef. Default
// behaviour is dry-run (plan + report, no writes); `--apply` performs
// the move. Re-running on already-migrated state is a no-op.
//
// What gets moved:
//   - `~/.claude/harness.yaml`              → `~/.harness/harness.yaml`
//   - `~/.claude/harness.generated/`        → `~/.harness/harness.generated/`
//   - `~/.claude/.understanding-gate/`      → `~/.harness/.understanding-gate/`
//   - `~/.claude/harness.lock`              → `~/.harness/harness.lock`
//   - `~/.claude/machines/<d>.harness.overrides.yaml`
//                                           → `~/.harness/machines/<d>.harness.overrides.yaml`
//   - `~/.claude/projects/<p>/harness.overrides.yaml`
//                                           → `~/.harness/projects/<p>/harness.overrides.yaml`
//
// Override layers move one file at a time, never as a directory:
// `~/.claude/projects/` is also Claude Code's own session-transcript
// directory, so only the harness-owned layer files are picked up and
// everything else beside them stays put. The loader resolves layers under
// the state root, so a layer left behind would silently stop applying.
//
// Symlinked override layers are never moved. A layer file that is a
// symlink, a `projects/<name>` directory that is a symlink, and
// `machines/` or `projects/` being a symlink are reported as `move by
// hand: <path> (symlink to <target>)` and left untouched; nothing inside a
// link target is moved or removed. When the link points into an item this
// run moved, the line also says where that target now lives. Such an item
// stops counting as open once every layer it holds resolves, following
// links, to a regular file at its destination under `~/.harness/` (the
// operator recreated it there), the way the loader reads layers: the
// command then prints an `already at` line instead. That line never
// advises removing the legacy link without the caveat that nothing may
// still read through it: the destination can itself be a link to the
// legacy link. A destination that exists but does not resolve to a
// regular file (a dangling link, a directory) keeps the item open with a
// line of its own.
//
// The four top-level items are not covered by that rule and are never
// moved as links either: one that is itself a symlink (say `harness.yaml`
// linked into a dotfiles checkout) would move as a link and a relative link
// target would then no longer resolve from `~/.harness/`, while skipping
// only the link would leave the new root without its manifest (the override
// layers are discovered and moved first). So the plan phase refuses the
// whole run before anything moves when any top-level item is a symlink
// (dangling or not, relative or absolute target): the message names the
// item, its link target and the manual step, `--apply` exits `EX_DATAERR`
// and the dry run reports the same refusal and exits 0. An item whose
// destination already exists under `~/.harness/` is the one exception and
// is not a refusal at all: "move it there by hand" would overwrite that
// item (a `mv` of the link lands a self-link on the real manifest), so the
// existing destination wins and the item goes through the ordinary
// classification as the `target-conflict` it is, with the existing message
// and exit codes. Refusal lines of the other linked items are still
// printed, and the run still moves nothing.
//
// What is NOT touched (operator-owned, runtime config, not harness state):
//   - `~/.claude/settings.json`             (Claude Code's runtime config)
//   - any other operator-authored content under `~/.claude/`
//
// Atomicity contract:
//   - Each item is moved with `fs.renameSync` first. If that fails with
//     `EXDEV` (cross-filesystem rename), the command falls back to a
//     copy-then-delete sequence so the source side is removed only
//     after the destination side is fully written.
//   - The N items (override layers first, then the four top-level
//     items, `harness.yaml` first among them) are moved in sequence.
//   - A move that fails before `harness.yaml` has moved rolls the run
//     back: every item it moved is moved back and every directory it
//     created under `~/.harness/` (`~/.harness/` itself included) is
//     removed, so nothing is changed and the outcome is `rolled-back`.
//     A rollback step that fails is reported line by line, together with
//     what now sits where, and the outcome is `partial`. When its
//     leftovers (items still under `~/.harness/`, or a `~/.harness/` this
//     run created) leave harness reading a `~/.harness/` without
//     `harness.yaml`, one more line says so and how to recover.
//   - A move that fails after `harness.yaml` has moved is not rolled
//     back: the outcome is `partial`, the command says what is under
//     which root, and the recovery path is an explicit re-run of
//     `harness migrate-home --apply` after fixing the error. Do not rely
//     on the deprecation warning: it only fires while the legacy root
//     still holds harness.yaml or harness.generated/.
//   - Subsequent passes are idempotent: items already missing on the
//     source side are skipped.
//
// On `--apply` that leaves anything moved (`applied`, or `partial` after
// `harness.yaml` moved), a small marker `MOVED_TO_~_DOT_HARNESS.txt` is
// written into `~/.claude/` so an operator who later runs an old command
// from muscle memory has a paper trail pointing at the new location. The
// marker is plain text and does not block any other `~/.claude/` consumer
// (e.g. Claude Code itself).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  HARNESS_HOME_DIRNAME,
  LEGACY_HARNESS_HOME_DIRNAME,
  readHarnessHomeEnv,
} from "../../runtime/home-dir.js";
import { isValidProjectName, sanitizeProjectForDisplay } from "../../io/project-name.js";
import { EX_FAIL, HarnessExitError } from "../exit-codes.js";
import { escapeControlCharsForDisplay } from "../../io/display-text.js";

export const MIGRATION_MARKER_BASENAME = "MOVED_TO_~_DOT_HARNESS.txt";

interface MigrateHomeItem {
  /** Basename in the legacy root. */
  basename: string;
  /** True for directories that should move via recursive copy on EXDEV. */
  isDir: boolean;
}

const ITEMS: MigrateHomeItem[] = [
  { basename: "harness.yaml", isDir: false },
  { basename: "harness.generated", isDir: true },
  { basename: ".understanding-gate", isDir: true },
  { basename: "harness.lock", isDir: false },
];

const MACHINE_LAYER_SUFFIX = ".harness.overrides.yaml";
const PROJECT_LAYER_BASENAME = "harness.overrides.yaml";

/** A layer behind a symlink: reported, never moved. */
interface ManualItem {
  /** The symlink under the legacy root. */
  path: string;
  /** Its link target as stored, or `?` when it cannot be read. */
  target: string;
  /** Where it belongs under the new root. */
  dst: string;
  /**
   * The layer files under the new root that must each resolve, following
   * links, to a regular file for the item to be done.
   */
  layers: string[];
}

interface LayerDiscovery {
  /** Regular layer files, moved one by one. */
  items: MigrateHomeItem[];
  /** Symlinked layers the command leaves for the operator. */
  manual: ManualItem[];
}

/** A top-level item that is itself a symlink: never moved. */
interface LinkedTopLevel {
  /** Basename under the legacy root. */
  basename: string;
  /** The symlink under the legacy root. */
  path: string;
  /** Its stored link target, or `?` when it cannot be read. */
  target: string;
  /** Where it would have moved under the new root. */
  dst: string;
  /**
   * True when `dst` is already taken (its own lstat succeeds, so a dangling
   * link at the destination counts). Such an item is not a link refusal:
   * moving it by hand would overwrite what is there, so it is classified as
   * the target conflict it is.
   */
  dstExists: boolean;
  /** True for the two directory items, so the advice names the right kind. */
  isDir: boolean;
}

/** Control characters in a path taken from disk never reach the terminal raw. */
function safe(s: string): string {
  return sanitizeProjectForDisplay(s);
}

/**
 * Override-layer files under the legacy root, as forward-slash relative
 * paths. Only regular files are moved; a project directory or machine
 * file whose name the loader would refuse is skipped. A layer file that
 * is a symlink, a `projects/<name>` directory that is a symlink, and
 * `machines/` or `projects/` being a symlink come back as `manual`
 * items instead.
 */
function discoverOverrideLayers(legacyPath: string, newPath: string): LayerDiscovery {
  const items: MigrateHomeItem[] = [];
  const manual: ManualItem[] = [];
  const lstat = (p: string): fs.Stats | null => {
    try {
      return fs.lstatSync(p);
    } catch {
      return null;
    }
  };
  /** A file the loader would read as a layer: a regular file or a symlink. */
  const isLayerFile = (p: string): boolean => {
    const st = lstat(p);
    return st !== null && (st.isFile() || st.isSymbolicLink());
  };
  const list = (dir: string): fs.Dirent[] => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    } catch {
      return [];
    }
  };
  const byHand = (link: string, dst: string, layers: string[]): void => {
    let target = "?";
    try {
      target = fs.readlinkSync(link);
    } catch {
      /* keep "?" */
    }
    manual.push({ path: link, target, dst, layers });
  };
  /** Queue a layer file for the move; a layer file that is a symlink is reported instead. */
  const addFile = (rel: string): void => {
    const src = path.join(legacyPath, rel);
    const dst = path.join(newPath, rel);
    if (lstat(src)?.isSymbolicLink()) {
      byHand(src, dst, [dst]);
      return;
    }
    items.push({ basename: rel, isDir: false });
  };
  const isMachineLayer = (e: fs.Dirent): boolean =>
    e.name.endsWith(MACHINE_LAYER_SUFFIX) &&
    e.name.length > MACHINE_LAYER_SUFFIX.length &&
    safe(e.name) === e.name;

  const machinesDir = path.join(legacyPath, "machines");
  const machineLayers = list(machinesDir).filter(
    (e) => isMachineLayer(e) && isLayerFile(path.join(machinesDir, e.name)),
  );
  if (lstat(machinesDir)?.isSymbolicLink()) {
    if (machineLayers.length > 0) {
      byHand(
        machinesDir,
        path.join(newPath, "machines"),
        machineLayers.map((e) => path.join(newPath, "machines", e.name)),
      );
    }
  } else {
    for (const e of machineLayers) {
      addFile(`machines/${e.name}`);
    }
  }

  const projectsDir = path.join(legacyPath, "projects");
  const projectLayers: Array<{ name: string; dirIsLink: boolean }> = [];
  for (const e of list(projectsDir)) {
    if (!isValidProjectName(e.name)) continue;
    const dir = path.join(projectsDir, e.name);
    const dirStat = lstat(dir);
    const dirIsLink = dirStat?.isSymbolicLink() === true;
    if (dirIsLink ? !pathIsDir(dir) : !dirStat?.isDirectory()) continue;
    if (!isLayerFile(path.join(dir, PROJECT_LAYER_BASENAME))) continue;
    projectLayers.push({ name: e.name, dirIsLink });
  }
  const projectLayerDst = (name: string): string =>
    path.join(newPath, "projects", name, PROJECT_LAYER_BASENAME);
  if (lstat(projectsDir)?.isSymbolicLink()) {
    if (projectLayers.length > 0) {
      byHand(
        projectsDir,
        path.join(newPath, "projects"),
        projectLayers.map((p) => projectLayerDst(p.name)),
      );
    }
  } else {
    for (const e of projectLayers) {
      if (e.dirIsLink) {
        byHand(path.join(projectsDir, e.name), path.join(newPath, "projects", e.name), [
          projectLayerDst(e.name),
        ]);
      } else {
        addFile(`projects/${e.name}/${PROJECT_LAYER_BASENAME}`);
      }
    }
  }
  return { items, manual };
}

function pathIsDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The four top-level items that are themselves symlinks under the legacy
 * root. A dangling link counts (its own lstat succeeds); its target may be
 * relative or absolute. `dstExists` tells the caller which of them can
 * still be a refusal: the ones whose destination is free.
 */
function linkedTopLevelItems(legacyPath: string, newPath: string): LinkedTopLevel[] {
  const linked: LinkedTopLevel[] = [];
  for (const it of ITEMS) {
    const p = path.join(legacyPath, it.basename);
    if (isSymlink(p)) {
      const dst = path.join(newPath, it.basename);
      linked.push({
        basename: it.basename,
        path: p,
        target: linkTarget(p),
        dst,
        dstExists: pathExists(dst),
        isDir: it.isDir,
      });
    }
  }
  return linked;
}

/**
 * The refusal line for one symlinked top-level item, naming the manual
 * step. Only a relative target can break on the move, so only then is that
 * the stated reason; an absolute target resolves from anywhere and the rule
 * needs no justification beyond itself. The `move it to <dst> by hand`
 * advice is safe because a caller passes only items whose destination is
 * free.
 */
function topLevelLinkRefusal(tl: LinkedTopLevel, newPath: string): string {
  const kind = tl.isDir ? "directory" : "file";
  const why = path.isAbsolute(tl.target)
    ? "harness never moves a symlinked top-level item"
    : `a symlinked top-level item is never moved, because a relative link target would no longer resolve under ${safe(newPath)}`;
  return (
    `refuses to move ${safe(tl.path)} (symlink to ${safe(tl.target)}): ${why}. Replace ${safe(tl.path)} with the real ${kind}, or move it to ${safe(tl.dst)} by hand, then re-run \`harness migrate-home --apply\`.`
  );
}

export interface MigrateHomeOptions {
  /** If true, perform the move; otherwise dry-run. */
  apply?: boolean;
  /** Test injection for `os.homedir()`. */
  userHome?: string;
  /** Test injection for stdout. */
  stdout?: NodeJS.WritableStream;
  /** Test injection for stderr. */
  stderr?: NodeJS.WritableStream;
  /**
   * Test injection for the single-item move, used both forward and for
   * the rollback. Defaults to a rename with a copy-then-delete fallback
   * across filesystems.
   */
  move?: (src: string, dst: string) => void;
}

export interface MigrateHomeResult {
  legacyPath: string;
  newPath: string;
  /** Per-item plan: what was found, what would be moved, what was moved. */
  items: MigrateHomeItemResult[];
  /**
   * Outcome of the run:
   *   - `no-op`: nothing to migrate (legacy dir empty, or already moved).
   *   - `would-apply`: dry-run; the listed items would move.
   *   - `applied`: items moved this run.
   *   - `rolled-back`: a move failed before `harness.yaml` moved; every
   *     move of this run was undone, nothing was changed.
   *   - `partial`: a move failed after `harness.yaml` moved, or a
   *     rollback could not undo every step; items are split across both
   *     roots and stderr says which is where.
   *   - `target-conflict`: a corresponding item already exists at the
   *     new path; the run refuses to overwrite. Operator must resolve. A
   *     symlinked top-level item whose destination already exists lands
   *     here, not in `top-level-link`, so the advice never points at a
   *     taken path.
   *   - `top-level-link`: one of the four top-level items is itself a
   *     symlink whose destination is still free; the run refuses before
   *     anything moves (a relative link target would dangle at the new
   *     root, and skipping only the link would leave the new root without
   *     its manifest). `--apply` exits `EX_DATAERR`; the dry run reports
   *     the same refusal and exits 0. When such an item sits beside one
   *     whose destination is taken, the conflict decides the outcome and
   *     this is not reported, though the refusal lines are still printed.
   */
  outcome:
    | "no-op"
    | "would-apply"
    | "applied"
    | "rolled-back"
    | "partial"
    | "target-conflict"
    | "top-level-link";
  /**
   * Open `move by hand` lines: symlinked layers (a layer file, a
   * `projects/<name>` directory, `machines/` or `projects/` being a link)
   * that are not yet at their destination, each followed by an `exists
   * but does not resolve to a file` line for every destination layer that
   * exists but is not a regular file once links are followed. A non-empty
   * list means the migration is not complete even when `outcome` is
   * `applied`.
   */
  manual: string[];
  /**
   * `already at` lines: symlinked layers whose every destination layer
   * resolves to a regular file. Informational; they do not keep the
   * migration open.
   */
  manualDone: string[];
  /** Path of the breadcrumb marker, present when anything stayed moved. */
  markerPath?: string;
}

export interface MigrateHomeItemResult {
  basename: string;
  legacyExists: boolean;
  newExists: boolean;
  /** What the run did (or would do) with this item. */
  action: "skip" | "would-move" | "moved" | "moved-back" | "target-exists";
  /** Error message if `target-exists` or a move failed. */
  detail?: string;
}

export function migrateHome(opts: MigrateHomeOptions = {}): MigrateHomeResult {
  const userHome = opts.userHome ?? os.homedir();
  const legacyPath = path.join(userHome, LEGACY_HARNESS_HOME_DIRNAME);
  const newPath = path.join(userHome, HARNESS_HOME_DIRNAME);
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const apply = opts.apply === true;
  const move = opts.move ?? moveSync;

  // The state root harness actually reads: $HARNESS_HOME wins when set.
  // An empty value counts as unset, the way the loader treats it; the
  // comparison resolves both sides so a trailing slash on an otherwise
  // equal value is not read as a different root.
  // `readHarnessHomeEnv` refuses a relative value or a leading `~` (the CLI
  // maps it to exit 64) before anything is planned.
  const envValue = readHarnessHomeEnv();
  const envHome = envValue !== null ? path.resolve(envValue) : null;
  const envHomeElsewhere = envHome !== null && envHome !== path.resolve(newPath);
  const stateRoot = envHomeElsewhere ? envHome : newPath;
  if (envHomeElsewhere) {
    stderr.write(
      `harness migrate-home: HARNESS_HOME is set to ${safe(stateRoot)}; harness reads layers under ${safe(stateRoot)}; this command only moves ~/.claude items into ${safe(newPath)} and does not touch ${safe(stateRoot)}; point HARNESS_HOME at ${safe(newPath)} (or unset it) only if ${safe(newPath)} should become the live state root.\n`,
    );
  }

  // Plan phase, first refusal: a symlinked top-level item is never moved
  // (see the header comment), and the override layers are discovered and
  // moved first, so skipping only the link would leave the new root without
  // its manifest while moving it as-is dangles a relative target. The whole
  // run is refused before anything is read for a move. Reported on dry-run
  // too; the caller maps `--apply` to a non-zero exit code.
  //
  // An item whose destination is already taken is not part of this refusal,
  // because the advice below would tell the operator to move the link onto
  // the item that is already there (a `mv` of `~/.claude/harness.yaml`, a
  // compat link into `~/.harness/harness.yaml`, onto that very file leaves
  // a self-link where the manifest was). Such an item falls through to the
  // (legacy, new) classification and gets the existing target-conflict
  // outcome, message and exit codes; a linked item with a free destination
  // still gets its refusal line, and the conflict decides the run.
  const linked = linkedTopLevelItems(legacyPath, newPath);
  const linkRefusals = linked.filter((tl) => !tl.dstExists);
  for (const tl of linkRefusals) {
    stderr.write(`harness migrate-home: ${topLevelLinkRefusal(tl, newPath)}\n`);
  }
  if (linkRefusals.length > 0 && linked.length === linkRefusals.length) {
    stderr.write(
      `harness migrate-home: nothing was moved; resolve every symlinked top-level item above, then re-run \`harness migrate-home --apply\`.\n`,
    );
    return {
      legacyPath,
      newPath,
      items: [],
      manual: [],
      manualDone: [],
      outcome: "top-level-link",
    };
  }

  // Plan phase: classify each item by (legacy exists, new exists).
  const layers = discoverOverrideLayers(legacyPath, newPath);
  const manual: string[] = [];
  const manualDone: string[] = [];
  // Layers first: a layer failure must stop the run before harness.yaml
  // moves, so a failed run never leaves the manifest at the new root with
  // its layers stranded at the old one.
  const items: MigrateHomeItemResult[] = [...layers.items, ...ITEMS].map((it) => {
    const legacyItem = path.join(legacyPath, it.basename);
    const newItem = path.join(newPath, it.basename);
    const legacyExists = pathExists(legacyItem);
    const newExists = pathExists(newItem);
    if (!legacyExists) {
      return { basename: it.basename, legacyExists, newExists, action: "skip" };
    }
    if (newExists) {
      return {
        basename: it.basename,
        legacyExists,
        newExists,
        action: "target-exists",
        detail: `${newItem} already present; refuse to overwrite. Inspect, then remove one side and re-run.`,
      };
    }
    return {
      basename: it.basename,
      legacyExists,
      newExists,
      action: "would-move",
    };
  });

  const movable = items.filter((i) => i.action === "would-move");
  const conflicts = items.filter((i) => i.action === "target-exists");
  const base = { legacyPath, newPath, items, manual, manualDone };

  /** Where a link's target sits now when it lies inside an item this run moved. */
  const movedTargetNote = (m: ManualItem): string => {
    const target = path.resolve(path.dirname(m.path), m.target);
    for (const it of items) {
      if (it.action !== "moved") continue;
      const from = path.join(legacyPath, it.basename);
      if (target === from || target.startsWith(from + path.sep)) {
        const now = path.join(newPath, it.basename, path.relative(from, target));
        return `; that target now lives at ${safe(now)}`;
      }
    }
    return "";
  };
  /**
   * The `already at` advice: never suggest removing a whole legacy
   * directory, and never suggest removing a legacy link without the
   * caveat, because the destination may itself be a link to it. The
   * root named is the state root harness reads, not necessarily the
   * destination of this move.
   */
  const doneNote = (m: ManualItem): string => {
    if (m.path === path.join(legacyPath, "projects")) {
      return `keep the legacy ${safe(m.path)}: Claude Code uses it for its session transcripts`;
    }
    if (m.path === path.join(legacyPath, "machines")) {
      return `keep the legacy ${safe(m.path)} while anything under ${safe(stateRoot)} resolves through it`;
    }
    return `the legacy ${safe(m.path)} can go once nothing under ${safe(stateRoot)} resolves through it`;
  };
  /**
   * Classify and print the symlinked layers. Called once per run, after
   * any move, so a link whose target this run moved can say where it is.
   * Done is decided the way the loader reads a layer: the destination
   * must resolve, following links, to a regular file.
   */
  const reportManual = (): void => {
    for (const m of layers.manual) {
      if (m.layers.every((p) => resolvesToFile(p))) {
        manualDone.push(`already at ${safe(m.dst)}; ${doneNote(m)}`);
        continue;
      }
      manual.push(`move by hand: ${safe(m.path)} (symlink to ${safe(m.target)}${movedTargetNote(m)})`);
      for (const p of m.layers) {
        if (pathExists(p) && !resolvesToFile(p)) {
          manual.push(
            `${safe(p)} exists but does not resolve to a file, so harness cannot read it as a layer; replace it with the layer file or a link that resolves to it`,
          );
        }
      }
    }
    for (const line of manual) stderr.write(`harness migrate-home: ${line}\n`);
    if (manual.length > 0) {
      stderr.write(
        `harness migrate-home: symlinked layers are never moved; recreate each \`move by hand\` item under ${newPath} (copy the file, or a link that resolves to the same file), then re-run \`harness migrate-home --apply\`.\n`,
      );
    }
    for (const line of manualDone) stdout.write(`harness migrate-home: ${line}\n`);
  };

  if (!apply || conflicts.length > 0 || movable.length === 0) reportManual();

  if (conflicts.length > 0) {
    for (const c of conflicts) {
      stderr.write(`harness migrate-home: ${c.basename}: ${c.detail}\n`);
    }
    return { ...base, outcome: "target-conflict" };
  }

  if (movable.length === 0) {
    stdout.write(
      `harness migrate-home: nothing to migrate (no movable harness state under ${legacyPath}).\n`,
    );
    return { ...base, outcome: "no-op" };
  }

  if (!apply) {
    stdout.write(
      `harness migrate-home: would move ${movable.length} item(s) from ${legacyPath} to ${newPath}:\n`,
    );
    for (const m of movable) {
      stdout.write(`  ${path.join(legacyPath, m.basename)}\n`);
    }
    stdout.write(
      "Re-run with --apply to perform the move. After moving, run `harness apply` to regenerate any embedded paths; a leftover UNDERSTANDING_GATE_REPORT_DIR entry in settings.json is unused and can be deleted.\n",
    );
    return { ...base, outcome: "would-apply" };
  }

  // Apply phase. Every directory this run creates under the new root is
  // recorded, shallowest first, so a rollback can remove exactly those.
  const createdDirs: string[] = [];
  const trackMkdir = (dir: string): void => {
    const first = fs.mkdirSync(dir, { recursive: true });
    if (first === undefined) return;
    const below: string[] = [];
    for (let d = dir; d !== first && d.startsWith(first + path.sep); d = path.dirname(d)) {
      below.unshift(d);
    }
    createdDirs.push(first, ...below);
  };
  try {
    trackMkdir(newPath);
  } catch (err) {
    reportManual();
    throw new HarnessExitError(
      `failed to create ${escapeControlCharsForDisplay(newPath)}: ${escapeControlCharsForDisplay((err as Error).message)}`,
      EX_FAIL,
    );
  }

  let anyError: string | null = null;
  for (const m of movable) {
    const src = path.join(legacyPath, m.basename);
    const dst = path.join(newPath, m.basename);
    try {
      trackMkdir(path.dirname(dst));
      move(src, dst);
      m.action = "moved";
      stdout.write(`moved ${src} to ${dst}\n`);
    } catch (err) {
      const msg = (err as Error).message;
      m.detail = msg;
      anyError = msg;
      stderr.write(`harness migrate-home: failed to move ${m.basename}: ${msg}\n`);
      break;
    }
  }

  const manifestMoved = items.some((i) => i.basename === "harness.yaml" && i.action === "moved");
  if (anyError !== null && !manifestMoved) {
    // The manifest is still at the legacy root: undo this run so the
    // operator is back where they started instead of half-migrated.
    const failures: string[] = [];
    for (const m of [...items].reverse()) {
      if (m.action !== "moved") continue;
      const src = path.join(legacyPath, m.basename);
      const dst = path.join(newPath, m.basename);
      try {
        move(dst, src);
        m.action = "moved-back";
      } catch (err) {
        failures.push(`could not move ${dst} back to ${src}: ${(err as Error).message}`);
      }
    }
    for (const dir of [...createdDirs].reverse()) {
      try {
        fs.rmdirSync(dir);
      } catch (err) {
        failures.push(`could not remove ${dir}, which this run created: ${(err as Error).message}`);
      }
    }
    reportManual();
    if (failures.length === 0) {
      stderr.write(
        `harness migrate-home: undid every move of this run; nothing was changed under ${legacyPath} or ${newPath}.\n`,
      );
      return { ...base, outcome: "rolled-back" };
    }
    for (const f of failures) stderr.write(`harness migrate-home: ROLLBACK FAILED: ${f}\n`);
    reportWhere(stderr, items, legacyPath, newPath);
    reportStrandedRoot(stderr, items, legacyPath, newPath, createdDirs.includes(newPath));
    return { ...base, outcome: "partial" };
  }
  reportManual();

  // Prune legacy layer directories the moves emptied. Deferred until no
  // rollback can follow, so a rollback finds every legacy directory.
  const moved = items.filter((i) => i.action === "moved");
  for (const m of moved) {
    const src = path.join(legacyPath, m.basename);
    removeEmptyParents(src, legacyPath);
  }

  // Breadcrumb: drop a small text file so an operator who later recalls
  // the old path knows where to look.
  const markerPath = path.join(legacyPath, MIGRATION_MARKER_BASENAME);
  try {
    const body = [
      `harness state was migrated to ${newPath} on ${new Date().toISOString()}.`,
      "",
      "If you are looking for harness.yaml, harness.generated/, .understanding-gate/,",
      `or the override layers (machines/, projects/), they now live under ${newPath}.`,
      "",
      "Files moved this run:",
      ...moved.map((m) => `  - ${m.basename}`),
      "",
      "Note: this marker is harness-owned. Your Claude Code settings.json and any",
      "other ~/.claude/ contents were not touched.",
      "",
    ].join("\n");
    fs.writeFileSync(markerPath, body);
  } catch {
    /* best-effort breadcrumb; failure to write the marker does not unwind the move */
  }

  if (anyError !== null) {
    reportWhere(stderr, items, legacyPath, newPath);
    return { ...base, outcome: "partial", markerPath };
  }

  stdout.write(
    "Run `harness apply` to regenerate any embedded paths and re-emit hook command strings against the new home dir; a leftover UNDERSTANDING_GATE_REPORT_DIR entry in settings.json is unused and can be deleted.\n",
  );
  return { ...base, outcome: "applied", markerPath };
}

/** After a partial run: which items sit under which root. */
function reportWhere(
  stderr: NodeJS.WritableStream,
  items: MigrateHomeItemResult[],
  legacyPath: string,
  newPath: string,
): void {
  const atNew = items.filter((i) => i.action === "moved").map((i) => i.basename);
  const atLegacy = items
    .filter((i) => i.action === "would-move" || i.action === "moved-back")
    .map((i) => i.basename);
  if (atNew.length > 0) {
    stderr.write(`harness migrate-home: now under ${newPath}: ${atNew.join(", ")}\n`);
  }
  if (atLegacy.length > 0) {
    stderr.write(`harness migrate-home: still under ${legacyPath}: ${atLegacy.join(", ")}\n`);
  }
}

/**
 * After a rollback that could not undo every step: the resolver reads
 * `~/.harness/` whenever it is a directory, and `harness.yaml` is still
 * under the legacy root (a rollback runs only before it moves, and it was
 * not at the new root before, or the run would have been a
 * target-conflict), so harness finds no manifest until the operator
 * recovers.
 */
function reportStrandedRoot(
  stderr: NodeJS.WritableStream,
  items: MigrateHomeItemResult[],
  legacyPath: string,
  newPath: string,
  createdRoot: boolean,
): void {
  if (!pathIsDir(newPath)) return;
  const atNew = items.filter((i) => i.action === "moved").map((i) => i.basename);
  const steps: string[] = [];
  if (atNew.length > 0) steps.push(`move ${atNew.join(", ")} from ${newPath} back to ${legacyPath}`);
  if (createdRoot) steps.push(`remove ${newPath}, which this run created`);
  if (steps.length === 0) return; // the run did not change which root harness reads
  stderr.write(
    `harness migrate-home: harness now reads ${newPath}, which has no harness.yaml, so it does not find your manifest under ${legacyPath}; to recover, ${steps.join(", then ")}, and re-run \`harness migrate-home --apply\`.\n`,
  );
}

/** Remove now-empty directories above a moved layer file, stopping at the legacy root. */
function removeEmptyParents(movedSrc: string, legacyPath: string): void {
  let dir = path.dirname(movedSrc);
  while (dir !== legacyPath && dir.startsWith(legacyPath + path.sep)) {
    try {
      fs.rmdirSync(dir);
    } catch {
      return; // not empty (e.g. Claude Code's own files): leave it
    }
    dir = path.dirname(dir);
  }
}

/** A layer the loader can read: the path resolves, following links, to a regular file. */
function resolvesToFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function pathExists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** True when the path itself is a symlink (its target need not resolve). */
function isSymlink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The stored target of a link, or `?` when it cannot be read. */
function linkTarget(p: string): string {
  try {
    return fs.readlinkSync(p);
  } catch {
    return "?";
  }
}

function moveSync(src: string, dst: string): void {
  try {
    fs.renameSync(src, dst);
    return;
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code !== "EXDEV") throw err;
  }
  // Cross-filesystem fallback: recursive copy then delete. fs.cpSync
  // is in Node 16.7+, below every Node version harness supports.
  fs.cpSync(src, dst, { recursive: true });
  fs.rmSync(src, { recursive: true, force: true });
}
