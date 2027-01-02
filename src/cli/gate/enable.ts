// `harness gate enable`: restore the live `gate disable` snapshot.
//
// There is one live `harness.gate-disable.*.json` per settings.json (a
// second disable merges into it). Enable puts every removed group back at
// its recorded index and atomically rewrites settings.json, then retires the
// snapshot (renamed to `*.restored.json`, never applied again; the newest 5
// retired snapshots stay for audit, see `../retention.ts`). A group the file
// already holds unchanged is never spliced in a second time. A group with the
// same event and matcher but other content may be another hook that shares
// the matcher, so enable refuses while there is
// one and names both groups' commands; `--force` takes it as back. When
// settings.json has been edited since the snapshot was taken (the recorded
// `settingsAfterSha256` no longer matches the on-disk content), the groups
// that are still missing are put back only if that gives exactly the
// pre-disable file (what a crash between the two disable writes leaves
// behind); otherwise enable refuses, and `--force` puts them back into the
// file as it is and keeps the edits. A file that already matches the
// pre-disable state, or already holds every group unchanged, has nothing to
// restore: the snapshot is retired. A directory holding several live
// snapshots (version 1 releases left one per disable) is handled one
// snapshot per call, newest first; the result names the ones still live, and
// the live snapshots of other settings files beside it, so the caller can
// refuse an all-clear.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicWriteFile } from "../../io/atomic-write.js";
import { liveBaseline } from "../apply/live-file.js";
import { sweepStaleTempFiles } from "../retention.js";
import {
  changedLabel,
  claudeEnableRefusal,
  disableRanMeanwhileText,
  type ForeignSnapshot,
  giveNameBack,
  groupLabel,
  isReadOnlyWriteError,
  listLiveSnapshots,
  missingLabel,
  nextEnableSnapshots,
  parseSettingsHooks,
  planRestore,
  readOnlyLinkTargetText,
  readOnlyWritablePlace,
  readSnapshot,
  resolveSettingsEntry,
  restoredSettingsText,
  retireSnapshot,
  settingsFlag,
  settingsLack,
  settingsOwnEntry,
  sha256Hex,
} from "./snapshot.js";

const DEFAULT_SETTINGS_REL = path.join(".claude", "settings.json");

export interface GateEnableOptions {
  /** Receives each retention problem (`../retention.ts`) as it happens, so a caller that prints it keeps it when this call throws later; the result's `warnings` carries the same raw lines. */
  onWarning?: (message: string) => void;
  /** `~/.claude/settings.json` override. */
  settingsPath?: string;
  /** Override the home dir used to compute the default settings path. */
  homeDir?: string;
  /**
   * `--force`: restore even when the on-disk settings.json sha differs
   * from the snapshot's recorded post-disable sha and putting the missing
   * groups back would not give the pre-disable file. Without it, that case
   * refuses (the operator edited the file between disable and enable).
   * Every group that is still missing is spliced into the file as it is, one
   * that is already there unchanged is left alone and reported, and the
   * edits stay. A group with the same event and matcher but other content is
   * taken as back (not spliced in) and reported with both groups' commands.
   */
  force?: boolean;
}

export type GateEnableResult =
  | {
      mode: "no-snapshots";
      settingsPath: string;
      /** Live snapshots beside the file that name another settings file; their groups are not restored. */
      foreign: ForeignSnapshot[];
    }
  | {
      mode: "already-restored";
      settingsPath: string;
      /** The snapshot under its retired name. */
      snapshotPath: string;
      /** Snapshots still live after this call (version 1 leftovers), newest first. */
      remaining: string[];
      foreign: ForeignSnapshot[];
      /** Groups the file already held unchanged, left alone. Empty when the file matched the pre-disable state. */
      alreadyBack: string[];
      /** `--force` only: groups of the file taken as back for a snapshot group with the same event and matcher, with both groups' commands. */
      accepted: string[];
      /** Raw retention lines this call reported (the sweep of what a killed write left, and the retire's prune; `../retention.ts`); the CLI prints them through its own io. */
      warnings: string[];
    }
  | {
      mode: "restored";
      settingsPath: string;
      /** The snapshot under its retired name. */
      snapshotPath: string;
      restoredCount: number;
      /** Snapshots still live after this call (version 1 leftovers), newest first. */
      remaining: string[];
      foreign: ForeignSnapshot[];
      /** Groups the file already held unchanged, left alone instead of spliced in a second time. */
      alreadyBack: string[];
      /** `--force` only: groups of the file taken as back for a snapshot group with the same event and matcher, with both groups' commands. */
      accepted: string[];
      /** Raw retention lines this call reported (the sweep of what a killed write left, and the retire's prune; `../retention.ts`); the CLI prints them through its own io. */
      warnings: string[];
    };

export class GateEnableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateEnableError";
  }
}

function resolveSettingsPath(opts: GateEnableOptions): string {
  if (typeof opts.settingsPath === "string" && opts.settingsPath.length > 0) {
    return opts.settingsPath;
  }
  const home = opts.homeDir ?? os.homedir();
  return path.join(home, DEFAULT_SETTINGS_REL);
}

interface CurrentSettings {
  /** The bytes read; the restore is written only while the file still holds them. */
  bytes: Buffer;
  raw: string;
  obj: Record<string, unknown>;
  hooks: Record<string, unknown[]>;
}

/** `missingWayOut` ends the message when the file is not there: what to do with the live snapshot waiting for it. */
function readCurrentSettings(settingsPath: string, missingWayOut: string): CurrentSettings {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(settingsPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new GateEnableError(
        `settings file not found: ${settingsPath}; cannot restore into a missing target. ${missingWayOut}`,
      );
    }
    throw new GateEnableError(`cannot read ${settingsPath}: ${(err as Error).message}`);
  }
  const raw = bytes.toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new GateEnableError(
      `${settingsPath} is not valid JSON (${(err as Error).message}); refusing to operate.`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new GateEnableError(`${settingsPath} is not a JSON object; refusing to operate.`);
  }
  const obj = parsed as Record<string, unknown>;
  // One shared walk of the `hooks` field (the doctor reads the same shape
  // through it); the two failure reasons keep their exact messages here.
  const parsedHooks = parseSettingsHooks(obj);
  if (!parsedHooks.ok) {
    const event = parsedHooks.reason === "event-not-array" ? parsedHooks.event : "";
    throw new GateEnableError(
      parsedHooks.reason === "hooks-not-object"
        ? `${settingsPath} \`hooks\` field is not an object.`
        : `${settingsPath} \`hooks.${event}\` is not an array; refusing to operate.`,
    );
  }
  return { bytes, raw, obj, hooks: parsedHooks.hooks };
}

export function gateEnable(opts: GateEnableOptions = {}): GateEnableResult {
  const settingsPath = resolveSettingsPath(opts);
  // Raw retention lines this call reports (`../retention.ts`), for the result;
  // the CLI caller prints them through its own io (never to the process stderr).
  const warnings: string[] = [];
  const warn = (m: string): void => {
    warnings.push(m);
    opts.onWarning?.(m);
  };
  const retire = (snapPath: string, restoredCount: number): string =>
    retireApplied(
      snapPath,
      settingsPath,
      restoredCount,
      warn,
      // Judged by the retired file, not by the snapshot read above: a merged disable may have replaced it.
      (retired) => {
        const onDisk = readSnapshot(retired);
        return !onDisk.ok || settingsLack(entry, onDisk.snapshot, opts.force === true);
      },
      // The command to run again. With --force this time when it had it this time: the file may need it again.
      `harness gate enable${opts.force ? " --force" : ""} ${settingsFlag(settingsPath)}`,
    );

  // Reads and writes go to the file itself, so a settings.json that is a
  // symlink stays one; the snapshots of either spelling are found by the listing.
  const entry = resolveSettingsEntry(settingsPath);
  // A write a signal ended between its temp file and its rename left that temp
  // file beside the file it was writing, holding what that write carried: the
  // settings file, its dated backups and its snapshots all carry MCP env
  // values. Remove the ones of a process that is gone, whatever else this call
  // finds (`../retention.ts`). Best effort: a problem is one warning line.
  sweepStaleTempFiles([entry, settingsPath], { warn });

  const found = listLiveSnapshots(settingsPath);
  if (!found.ok) {
    throw new GateEnableError(
      `${found.reason}. Nothing was restored: a live snapshot that cannot be read, or that records no target, may ` +
        `name groups still removed from ${settingsPath}. Move ${found.path} aside (or rename it to ` +
        `*.restored.json once its groups are back; if it names groups that are still removed, put them back by ` +
        `hand first, the snapshot's settingsBackupPath names the file as it was before the disable) and run ` +
        `\`harness gate enable ${settingsFlag(settingsPath)}\` again.`,
    );
  }
  const foreign = found.skippedForeign;
  const [newest] = nextEnableSnapshots(found.live);
  const older = found.live.filter((l) => l !== newest);
  if (newest === undefined) {
    return { mode: "no-snapshots", settingsPath, foreign };
  }
  const snapshot = newest.snapshot;
  const remaining = older.map((l) => l.path);

  const current = readCurrentSettings(
    entry,
    `The snapshot ${newest.path} stays live. Restore the file from ${snapshot.settingsBackupPath} (the file as it ` +
      `was before the disable), then run \`harness gate enable ${settingsFlag(settingsPath)}\` again.`,
  );
  const currentSha = sha256Hex(current.raw);

  if (currentSha === snapshot.settingsBeforeSha256) {
    // The current file already matches the pre-disable state: nothing to
    // restore. The snapshot is spent, so retire it and never offer it again.
    return {
      mode: "already-restored",
      settingsPath,
      snapshotPath: retire(newest.path, 0),
      remaining,
      foreign,
      alreadyBack: [],
      accepted: [],
      warnings,
    };
  }

  const plan = planRestore(current.hooks, snapshot);
  const alreadyBack = plan.alreadyBack.map((r) => groupLabel(r.event, r.group));
  const accepted = plan.changed.map(changedLabel);
  const refusal = claudeEnableRefusal(currentSha, current.obj, plan, snapshot);
  if (refusal === "changed-group" && !opts.force) {
    // A group with the matcher of the gate's but other content may be another
    // hook entirely: taking it for the gate's would leave the gate off.
    throw new GateEnableError(
      `${settingsPath} holds ${accepted.length} hook group(s) with the event and matcher of a group the snapshot ` +
        `${newest.path} removed but with other content (${accepted.join("; ")}). Such a group may be another hook ` +
        `that shares the matcher, so it does not count as back.` +
        (plan.restored.length > 0
          ? ` ${plan.restored.length} more hook group(s) it removed are missing ` +
            `(${plan.restored.map(missingLabel).join("; ")}).`
          : "") +
        ` Nothing was changed and the snapshot stays live. If the file's group stands in for the snapshot's, run ` +
        `\`harness gate enable --force ${settingsFlag(settingsPath)}\`: it takes it as back (the snapshot's group is not put back), puts the ` +
        `missing groups back and keeps every other edit. Otherwise make the file hold the snapshot's group ` +
        `(${snapshot.settingsBackupPath} has it) and run \`harness gate enable ${settingsFlag(settingsPath)}\` again.`,
    );
  }
  if (plan.restored.length === 0) {
    // Every group the snapshot names is back in the file (by hand, or an
    // apply re-rendered it): the snapshot is spent whatever else was edited.
    return {
      mode: "already-restored",
      settingsPath,
      snapshotPath: retire(newest.path, 0),
      remaining,
      foreign,
      alreadyBack,
      accepted,
      warnings,
    };
  }

  const newSettings = restoredSettingsText(current.obj, plan.hooks);

  // The file is not the state the snapshot left, and the groups still missing
  // do not add up to the pre-disable file: an edit would be written over
  // without the operator having seen it.
  if (refusal === "edited-settings" && !opts.force) {
    throw new GateEnableError(
      `settings.json has been edited since the snapshot was taken (current sha ${currentSha.slice(0, 12)}..., ` +
        `snapshot's post-disable sha ${snapshot.settingsAfterSha256.slice(0, 12)}...), and ` +
        `${plan.restored.length} hook group(s) it removed are still missing ` +
        `(${plan.restored.map(missingLabel).join("; ")}). Nothing was changed and the ` +
        `snapshot ${newest.path} stays live. Inspect the diff against ${snapshot.settingsBackupPath}, then run ` +
        `\`harness gate enable --force ${settingsFlag(settingsPath)}\`: it puts the missing groups back, leaves a group that is already ` +
        `there alone and keeps every other edit.`,
    );
  }

  try {
    atomicWriteFile(entry, newSettings, { baseline: liveBaseline(entry, current.bytes) });
  } catch (err) {
    if (entry === settingsOwnEntry(settingsPath) || !isReadOnlyWriteError(err)) throw err;
    // A copy in place of the link would not find the snapshot, which sits beside the file. Moving the snapshot
    // aside needs the directory writable too, so the by-hand way defers that step.
    throw new GateEnableError(
      `${readOnlyLinkTargetText(settingsPath, entry, err)} Nothing was changed and the snapshot ${newest.path} stays ` +
        `live. Make ${readOnlyWritablePlace(entry, err)} writable and run \`harness gate enable${opts.force ? " --force" : ""} ` +
        `${settingsFlag(settingsPath)}\` again; or by hand: put the groups back (the snapshot lists them; ` +
        `${snapshot.settingsBackupPath} is the file as it was before the disable), then move the snapshot aside ` +
        `(rename it to *.restored.json) once you can write its directory.`,
    );
  }

  return {
    mode: "restored",
    settingsPath,
    snapshotPath: retire(newest.path, plan.restored.length),
    restoredCount: plan.restored.length,
    remaining,
    foreign,
    alreadyBack,
    accepted,
    warnings,
  };
}

/**
 * Retires the snapshot this call applied (or found applied). A failed rename
 * is reported with what was done and the way out instead of a bare errno: a
 * snapshot left live is harmless (the next enable finds its groups back and
 * retires it), but the operator must know it is still there. `warn` receives
 * the retention problems the retire's prune reports, for the caller's result.
 * When `stillOff` finds groups of the retired snapshot missing after the
 * rename (a disable ran meanwhile), the snapshot gets its name back, nothing
 * is pruned and the call fails.
 */
function retireApplied(
  snapPath: string,
  settingsPath: string,
  restoredCount: number,
  warn: (message: string) => void,
  stillOff: (retired: string) => boolean,
  again: string,
): string {
  const done =
    restoredCount > 0 ? `restored ${restoredCount} hook group(s) into ${settingsPath}` : `${settingsPath} needed no write`;
  try {
    return retireSnapshot(snapPath, warn, (retired) => {
      if (!stillOff(retired)) return;
      throw new GateEnableError(
        disableRanMeanwhileText(done, snapPath, retired, giveNameBack(snapPath, retired), again),
      );
    });
  } catch (err) {
    if (err instanceof GateEnableError) throw err;
    throw new GateEnableError(
      `${done}, but cannot retire the snapshot ${snapPath} (${(err as Error).message}). Move it out of the directory by ` +
        `hand (or rename it to *.restored.json) so it is never applied again.`,
    );
  }
}
