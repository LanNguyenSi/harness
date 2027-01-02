// `harness gate disable` — operator escape hatch for hard-blocking hooks.
//
// Reads the operator's `~/.claude/settings.json` (or `--settings <path>`),
// finds hook groups whose `matcher` substring-matches the supplied
// `--matcher`, removes them, writes a snapshot of the removed groups to
// `<settings-dir>/harness.gate-disable.<ISO>.json`, backs up the original
// to `<settings.json>.bak.<ISO>`, and atomically rewrites settings.json
// without the matching groups. There is one live snapshot per settings.json:
// when one already exists and the file is exactly the state it left, the
// newly removed groups are merged into it (and the backup of this call is
// added to its audit trail) instead of starting a second one, so a single
// `gate enable` brings every removed group back. A live snapshot that is
// spent (the file is back at its pre-disable state, or holds every group it
// names unchanged) is retired first and a fresh one is started; a live
// snapshot the file has drifted from while a group is still missing, or is
// there only with other content, makes this verb refuse, writing nothing but
// the retire of the spent snapshots it walked past, and points at
// `gate enable --force`. A settings.json that is itself a symlink is written
// through: the link stays a link, and the backup and snapshot sit beside the
// file it leads to (`resolveSettingsEntry`).
//
// With NO `--matcher`, this verb is a pure listing — it prints the
// candidate groups and exits without writing. That's the no-args
// "what would be removed" probe the task spec calls out.
//
// Refuses to operate on a settings.json that isn't a JSON object so
// a malformed file is surfaced rather than silently overwritten with
// something "cleaner".

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { assertUnchanged, atomicWriteFile, removeOwnFile, type WrittenFile } from "../../io/atomic-write.js";
import { liveBaseline, LiveFileChangedError, newFile } from "../apply/live-file.js";
import { sweepStaleTempFiles } from "../retention.js";
import { shellQuote } from "../shell-quote.js";
import {
  backupPath,
  changedLabel,
  copyOverLinkCommand,
  type GateDisableSnapshot,
  groupCommands,
  isReadOnlyWriteError,
  keepSnapshotLive,
  listLiveSnapshots,
  type LiveSnapshot,
  missingLabel,
  parseSettingsHooks,
  planRestore,
  readOnlyLinkTargetText,
  readOnlyWritablePlace,
  type RemovedGroup,
  resolveSettingsEntry,
  retireSnapshot,
  settingsFlag,
  settingsHooksRefusal,
  settingsLack,
  settingsOwnEntry,
  sha256Hex,
  SNAPSHOT_VERSION,
  snapshotPath,
  supersedeSnapshot,
  unretireSnapshot,
} from "./snapshot.js";

const DEFAULT_SETTINGS_REL = path.join(".claude", "settings.json");

export interface GateDisableOptions {
  /** Receives each retention problem (`../retention.ts`) as it happens, so a caller that prints it keeps it when this call throws later; the result's `warnings` carries the same raw lines. */
  onWarning?: (message: string) => void;
  /** `~/.claude/settings.json` override (test injection / non-default install). */
  settingsPath?: string;
  /**
   * Test-injectable home dir; falls back to `os.homedir()` when computing
   * the default settings.json path. Ignored when `settingsPath` is set.
   */
  homeDir?: string;
  /**
   * Matcher pattern. When present, hook groups whose `matcher` field
   * substring-matches this string are removed (literal substring, not
   * regex — operators block-paste the exact matcher they see in the
   * gate's deny message, which is what we want to match against). When
   * absent, the call is a dry-run listing.
   */
  matcher?: string;
  /** Override "now" for deterministic timestamps in tests. */
  now?: Date;
}

export interface GateDisableCandidate {
  event: string;
  index: number;
  matcher: string | null;
  /** Compact one-line description of the group's commands, for the listing UI. */
  description: string;
}

export type GateDisableResult =
  | {
      mode: "list";
      settingsPath: string;
      candidates: GateDisableCandidate[];
    }
  | {
      mode: "remove";
      settingsPath: string;
      backupPath: string;
      snapshotPath: string;
      removed: RemovedGroup[];
      /** True when the groups were merged into an already live snapshot. */
      merged: boolean;
      /** Spent snapshots this call retired, under their retired names. */
      retired: string[];
      /** A merge into a snapshot beside the settings path moved the snapshot beside the file the path leads to; the old one, under its retired name. */
      carriedFrom?: { from: string; to: string };
      /** Raw retention lines this call reported (the sweep of what a killed write left, and the retires' prunes; `../retention.ts`); the CLI prints them through its own io. */
      warnings: string[];
    };

export class GateDisableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateDisableError";
  }
}

function resolveSettingsPath(opts: GateDisableOptions): string {
  if (settingsPathGiven(opts)) {
    return opts.settingsPath as string;
  }
  const home = opts.homeDir ?? os.homedir();
  return path.join(home, DEFAULT_SETTINGS_REL);
}

interface ParsedSettings {
  /** The bytes read; the settings write goes ahead only while the file still holds them. */
  bytes: Buffer;
  raw: string;
  obj: Record<string, unknown>;
  /** `hooks` block with each event's group array copied; no `hooks` key reads as no groups at all (the empty record). */
  hooks: Record<string, unknown[]>;
}

function readSettings(settingsPath: string): ParsedSettings {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(settingsPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new GateDisableError(
        `settings file not found: ${settingsPath} — nothing to disable`,
      );
    }
    throw new GateDisableError(`cannot read ${settingsPath}: ${(err as Error).message}`);
  }
  const raw = bytes.toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new GateDisableError(
      `${settingsPath} is not valid JSON (${(err as Error).message}); refusing to operate. ` +
        `Fix the file by hand or restore from a backup before re-running.`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new GateDisableError(`${settingsPath} is not a JSON object; refusing to operate.`);
  }
  const obj = parsed as Record<string, unknown>;
  // One shared walk of the `hooks` field (the same parser `gate enable` and the
  // doctor read): a `hooks` key that is absent is its "no groups at all" case,
  // which is all this verb ever made of it (no candidate to list, and a matcher
  // that matches nothing); the two failure reasons become this verb's own error
  // with its own message.
  const parsedHooks = parseSettingsHooks(obj);
  if (!parsedHooks.ok) throw new GateDisableError(settingsHooksRefusal(settingsPath, parsedHooks));
  return { bytes, raw, obj, hooks: parsedHooks.hooks };
}

function summarizeGroup(group: unknown): string {
  if (group === null || typeof group !== "object" || Array.isArray(group)) {
    return "<malformed group>";
  }
  const cmds = groupCommands(group);
  if (cmds.length === 0) return "<no commands>";
  // Truncate aggressively — operators reading the list want to scan
  // matchers, not full command paths.
  return cmds.map((c) => (c.length > 80 ? `${c.slice(0, 77)}...` : c)).join("; ");
}

function groupMatcher(group: unknown): string | null {
  if (group === null || typeof group !== "object" || Array.isArray(group)) return null;
  const m = (group as Record<string, unknown>)["matcher"];
  return typeof m === "string" ? m : null;
}

function collectCandidates(hooks: Record<string, unknown[]>): GateDisableCandidate[] {
  const out: GateDisableCandidate[] = [];
  for (const event of Object.keys(hooks).sort()) {
    const groups = hooks[event] ?? [];
    groups.forEach((group, index) => {
      out.push({
        event,
        index,
        matcher: groupMatcher(group),
        description: summarizeGroup(group),
      });
    });
  }
  return out;
}

function matcherMatches(group: unknown, pattern: string): boolean {
  const m = groupMatcher(group);
  if (m === null) return false;
  // Substring match. Operators copy/paste the exact `matcher` string from
  // settings.json or from the gate's deny output (e.g. "Edit|Write|Bash"),
  // and a literal substring match is the principle of least surprise.
  // A future iteration can add a `--regex` mode if real-world usage shows
  // demand for it.
  return m.includes(pattern);
}

/**
 * Whether two existing directories are the same one, however each was spelled:
 * the native `realpath` takes `d/..` through the real location of `d`, as the
 * kernel does when it lists the directory.
 */
function sameDirectory(a: string, b: string): boolean {
  return fs.realpathSync.native(a) === fs.realpathSync.native(b);
}

/**
 * The refusal for a write that a read-only directory turned down while the
 * settings path is a symlink into it, or null when the failure is anything
 * else. `effect` says what was and was not written, so the message can say
 * truthfully that settings.json was not changed.
 *
 * Making the directory writable always works. A copy of the file in place of
 * the link is offered only when the link sits in another directory (the copy
 * is written there) and no live snapshot sits beside the file: an enable
 * through the copy looks only beside the copy, so it would report nothing to
 * restore while the groups those snapshots removed are still missing. Such
 * snapshots are named instead, with the enable that restores them first.
 *
 * `written` is the snapshot this call wrote before the refusal (the file is
 * unchanged, so the snapshot describes a removal that never happened). The
 * same reason applies: once the link is a copy, an enable or a disable run
 * again through the settings path looks only beside the copy and leaves it
 * live beside the original file. The copy is therefore offered only after
 * the enable through the link, which retires it, or after it is moved aside.
 */
function readOnlyTargetError(
  settingsPath: string,
  own: string,
  entry: string,
  matcher: string,
  live: LiveSnapshot[],
  err: unknown,
  effect: string,
  written?: string,
): GateDisableError | null {
  if (entry === own || !isReadOnlyWriteError(err)) return null;
  const again = `then run \`harness gate disable --matcher ${shellQuote(matcher)} ${settingsFlag(settingsPath)}\` again.`;
  const writable = `make ${readOnlyWritablePlace(entry, err)} writable`;
  const besideFile = live.filter((l) => sameDirectory(path.dirname(l.path), path.dirname(entry))).map((l) => l.path);
  const wayOut =
    besideFile.length > 0
      ? `To disable anyway, ${writable}, ${again} Do not replace the link with a copy of its file while the live ` +
        `snapshot(s) beside that file are there (${besideFile.join(", ")}): they hold groups an earlier disable ` +
        `removed, and an enable through the copy would not look for them. To switch to a copy, first ${writable} ` +
        `and run \`harness gate enable ${settingsFlag(settingsPath)}\`, which restores them, then replace the link.`
      : sameDirectory(path.dirname(own), path.dirname(entry))
        ? `To disable anyway, ${writable}, ${again}`
        : written !== undefined
          ? `To disable anyway, first run \`harness gate enable ${settingsFlag(settingsPath)}\` (it retires that snapshot) ` +
            `or move ${written} aside: once the link is a copy, an enable through it looks only beside the copy and ` +
            `would leave the snapshot live beside ${entry}. Then replace the link with a copy of its file ` +
            `(\`${copyOverLinkCommand(settingsPath, entry)}\`) or ${writable}, ${again}`
          : `To disable anyway, replace the link with a copy of its file ` +
            `(\`${copyOverLinkCommand(settingsPath, entry)}\`) or ${writable}, ${again}`;
  return new GateDisableError(`${readOnlyLinkTargetText(settingsPath, entry, err)} ${effect} ${wayOut}`);
}

export function gateDisable(opts: GateDisableOptions = {}): GateDisableResult {
  const settingsPath = resolveSettingsPath(opts);
  const parsed = readSettings(settingsPath);
  const hooks = parsed.hooks;
  const allCandidates = collectCandidates(hooks);

  if (typeof opts.matcher !== "string" || opts.matcher.length === 0) {
    return { mode: "list", settingsPath, candidates: allCandidates };
  }

  const matcherPattern = opts.matcher;
  const removed: RemovedGroup[] = [];
  // Null-prototype, like `parseSettingsHooks`: a kept `__proto__` event must
  // stay an own key of this map so it survives into the settings.json written.
  const keptHooks: Record<string, unknown[]> = Object.create(null) as Record<string, unknown[]>;
  for (const event of Object.keys(hooks).sort()) {
    const groups = hooks[event] ?? [];
    const kept: unknown[] = [];
    groups.forEach((group, index) => {
      if (matcherMatches(group, matcherPattern)) {
        removed.push({ event, index, group });
      } else {
        kept.push(group);
      }
    });
    if (kept.length > 0) keptHooks[event] = kept;
  }

  if (removed.length === 0) {
    throw new GateDisableError(
      `no hook groups matched matcher substring ${JSON.stringify(matcherPattern)} in ${settingsPath}. ` +
        `Run \`harness gate disable ${settingsFlag(settingsPath)}\` (no --matcher) to list the available candidates.` + applyTargetHint(opts, matcherPattern),
    );
  }

  const beforeSha = sha256Hex(parsed.raw);
  const now = opts.now ?? new Date();
  // Every write goes to the file itself: a settings.json that is a symlink
  // (dotfiles) stays a symlink, and its backup and snapshot sit beside the
  // file it leads to, where an enable through either spelling looks. A
  // spelling with `..` is taken through its real directory, so no path built
  // from it is folded into another directory.
  const own = settingsOwnEntry(settingsPath);
  const entry = resolveSettingsEntry(settingsPath);
  const backup = backupPath(entry, now);
  // Raw retention lines this call reports (the sweep below and the retires'
  // prunes, `../retention.ts`), for the result; the CLI caller prints them
  // through its own io.
  const warnings: string[] = [];
  const warn = (m: string): void => {
    warnings.push(m);
    opts.onWarning?.(m);
  };
  // A write a signal ended between its temp file and its rename left that temp
  // file beside the file it was writing, holding what that write carried: the
  // settings file, its dated backups and its snapshots all carry MCP env
  // values. Remove the ones of a process that is gone, before this disable
  // writes anything (`../retention.ts`). Best effort: a problem is one warning
  // line, and the disable keeps its result.
  sweepStaleTempFiles([entry, settingsPath], { warn });

  const found = listLiveSnapshots(settingsPath);
  if (!found.ok) {
    throw new GateDisableError(
      `${found.reason}. A live snapshot beside ${settingsPath} that cannot be read would be left out of this ` +
        `disable; nothing was changed. Move ${found.path} aside (or rename it to *.restored.json once its groups ` +
        `are back; if it names groups that are still removed, put them back by hand first, the snapshot's ` +
        `settingsBackupPath names the file as it was before the disable) and run this again.`,
    );
  }
  const { target, spent } = chooseSnapshot(found.live, parsed, beforeSha, settingsPath, warn);
  const step =
    target === undefined ? 0 : Math.max(...target.snapshot.removed.map((r) => r.step ?? 0), 0) + 1;
  const stepped: RemovedGroup[] = removed.map((r) => ({ ...r, step }));
  // A merge keeps the snapshot beside the file it describes. One found beside
  // the settings path while the path is a symlink to a file elsewhere is moved
  // there: an enable through the file's own path looks only in its directory.
  const relocated = target !== undefined && !sameDirectory(path.dirname(target.path), path.dirname(entry));
  const snapPath =
    target === undefined
      ? snapshotPath(entry, now)
      : relocated
        ? path.join(path.dirname(entry), path.basename(target.path))
        : target.path;
  const retired = retireSpent(spent, settingsPath, warn);
  // A failed write disabled nothing, so the snapshots just retired are live again.
  const unretire = (): void => retired.forEach((to, i) => unretireSnapshot(spent[i]!.path, to));
  // The snapshots still live after that retire, for a refusal that names the ones beside the file.
  const stillLive = found.live.filter((l) => !spent.includes(l));

  // Backup BEFORE we touch the live file. If the backup write fails we
  // bail without having mutated anything.
  try {
    atomicWriteFile(backup, parsed.raw);
  } catch (err) {
    unretire();
    throw readOnlyTargetError(settingsPath, own, entry, matcherPattern, stillLive, err, `${settingsPath} was not changed.`) ?? err;
  }

  const newObj: Record<string, unknown> = { ...parsed.obj };
  if (Object.keys(keptHooks).length === 0) {
    // Preserve the operator's choice to omit the key when there are no
    // kept hooks: dropping it entirely keeps re-applies clean rather
    // than emitting `"hooks": {}`.
    delete newObj["hooks"];
  } else {
    newObj["hooks"] = keptHooks;
  }
  const newSettings = `${JSON.stringify(newObj, null, 2)}\n`;
  const afterSha = sha256Hex(newSettings);

  // A merge keeps the original pre-disable state (sha, backup, filter) and
  // moves only the post-disable sha forward; the snapshot is upgraded to the
  // current version because the stepped positions are not readable by a
  // release that only knows version 1.
  const snapshot: GateDisableSnapshot =
    target === undefined
      ? {
          version: SNAPSHOT_VERSION,
          createdAt: now.toISOString(),
          settingsPath: path.resolve(entry),
          settingsBackupPath: path.resolve(backup),
          settingsBeforeSha256: beforeSha,
          settingsAfterSha256: afterSha,
          filter: { matcher: matcherPattern },
          removed: stepped,
        }
      : {
          ...target.snapshot,
          version: SNAPSHOT_VERSION,
          ...(relocated ? { settingsPath: path.resolve(entry) } : {}),
          settingsAfterSha256: afterSha,
          removed: [...target.snapshot.removed, ...stepped],
          merges: [
            ...(target.snapshot.merges ?? []),
            {
              step,
              createdAt: now.toISOString(),
              matcher: matcherPattern,
              settingsBackupPath: path.resolve(backup),
            },
          ],
        };

  // Snapshot lands BEFORE the live settings.json rewrite: the snapshot
  // is the operator's reversibility insurance, so we don't want to be
  // left in a "settings.json mutated but snapshot missing" state if the
  // process dies between the two writes.
  // The bytes the merge above was built from, not a second read of the file.
  const priorSnapshot = target === undefined || relocated ? undefined : target.bytes;
  // Written by this call alone: nothing earlier to put back if the settings write fails.
  const freshSnapshot = !relocated && priorSnapshot === undefined;
  const snapshotBody = `${JSON.stringify(snapshot, null, 2)}\n`;
  let written: WrittenFile;
  try {
    // The copy below is built from the earlier snapshot, which must still be there.
    if (relocated && target !== undefined) assertUnchanged(target.path, liveBaseline(target.path, target.bytes));
    // The joined snapshot must still be the one read; a new one (fresh, or the
    // relocated copy) must not be there yet: a parallel disable takes the same name.
    written = atomicWriteFile(
      snapPath,
      snapshotBody,
      priorSnapshot === undefined ? newFile(snapPath) : { baseline: liveBaseline(snapPath, priorSnapshot) },
    );
  } catch (err) {
    unretire();
    throw (
      readOnlyTargetError(
        settingsPath,
        own,
        entry,
        matcherPattern,
        stillLive,
        err,
        `The backup ${backup} was written; ${settingsPath} and the snapshots were not changed.`,
      ) ?? err
    );
  }
  try {
    atomicWriteFile(entry, newSettings, { baseline: liveBaseline(entry, parsed.bytes) });
  } catch (err) {
    const refused = err instanceof LiveFileChangedError;
    // A refusal leaves no snapshot of a removal that did not happen. This call's
    // own file goes first, so that a retired one can have its name back.
    if (refused && freshSnapshot) removeOwnFile(written);
    unretire();
    if (relocated || priorSnapshot !== undefined) {
      // The merged snapshot now describes a removal that never happened to
      // the file. Put the live snapshot back to what it was (a relocated
      // merge: remove the copy, the earlier snapshot was never touched); if
      // that fails too, `gate enable` still restores it, because it leaves a
      // group the file still holds unchanged alone, and the operator is told so.
      try {
        // Only over this call's own merge: another disable's write is newer.
        if (priorSnapshot !== undefined) {
          atomicWriteFile(snapPath, priorSnapshot.toString("utf8"), {
            baseline: liveBaseline(snapPath, Buffer.from(snapshotBody)),
          });
        } else removeOwnFile(written);
      } catch (rollbackErr) {
        if (rollbackErr instanceof LiveFileChangedError) throw err;
        throw new GateDisableError(
          `cannot write ${settingsPath}: ${(err as Error).message}; and the snapshot ${snapPath}, already merged, ` +
            `could not be put back (${(rollbackErr as Error).message}). ${settingsPath} still holds the groups this ` +
            `disable meant to remove. Run \`harness gate enable ${settingsFlag(settingsPath)}\` to put back what the earlier ` +
            `disables removed (add --force if it refuses; a group the file still holds is left alone), then run ` +
            `this disable again.`,
        );
      }
    }
    throw (
      readOnlyTargetError(
        settingsPath,
        own,
        entry,
        matcherPattern,
        stillLive,
        err,
        `${settingsPath} was not changed (the backup ${backup} was written` +
          `${freshSnapshot ? `, and the snapshot ${snapPath}, which an enable or this disable run again through ${settingsPath} retires` : ""}).`,
        freshSnapshot ? snapPath : undefined,
      ) ?? err
    );
  }

  // An enable that ran meanwhile may have retired the snapshot before the write above took the groups out.
  keepSnapshotLive(
    snapPath,
    snapshotBody,
    {},
    () => settingsLack(entry, { ...snapshot, removed: stepped }, false),
    (reason) =>
      new GateDisableError(
        `removed ${removed.length} hook group(s) from ${settingsPath}, but a \`gate enable\` retired the snapshot ` +
          `${snapPath} meanwhile and it cannot be written back (${reason}). Put the groups back by hand from ` +
          `${backup}, the file as it was before this disable.`,
      ),
  );

  // The earlier snapshot's groups now live in the one beside the file; retire it
  // under a name that says so, never as restored.
  let carriedFrom: { from: string; to: string } | undefined;
  if (relocated && target !== undefined) {
    try {
      carriedFrom = { from: target.path, to: supersedeSnapshot(target.path, warn) };
    } catch (err) {
      throw new GateDisableError(
        `removed ${removed.length} hook group(s) from ${settingsPath} and merged the live snapshot into ${snapPath}, ` +
          `but cannot retire the earlier snapshot ${target.path} (${(err as Error).message}). Move it out of the ` +
          `directory by hand (or rename it to *.superseded.json) so it is never offered again; until then ` +
          `\`harness gate enable ${settingsFlag(settingsPath)}\` exits non-zero on it.`,
      );
    }
  }

  return {
    mode: "remove",
    settingsPath,
    backupPath: backup,
    snapshotPath: snapPath,
    removed,
    merged: target !== undefined,
    retired,
    warnings,
    ...(carriedFrom !== undefined ? { carriedFrom } : {}),
  };
}

/**
 * Retires the spent snapshots a disable walked past, returning their retired
 * names. A failed rename stops the disable before it writes anything, naming
 * the snapshot and the way out instead of a bare errno. Retention problems
 * the retire's prune reports (`../retention.ts`) go to `warn`.
 */
function retireSpent(spent: LiveSnapshot[], settingsPath: string, warn: (message: string) => void): string[] {
  return spent.map((l) => {
    try {
      return retireSnapshot(l.path, warn);
    } catch (err) {
      throw new GateDisableError(
        `the live gate snapshot ${l.path} is spent (${settingsPath} holds every group it names, enable would only ` +
          `retire it) but cannot be retired (${(err as Error).message}). Move it out of the directory by hand (or ` +
          `rename it to *.restored.json) and run this again. ${settingsPath} was not changed.`,
      );
    }
  });
}

/**
 * Which live snapshot a new disable joins, and which spent ones it retires
 * first. Newest first, for each live snapshot:
 * - the file is exactly the state it left (post-disable sha): join it;
 * - the file already holds every group it names unchanged, which includes
 *   being back at its pre-disable state: it is spent, `gate enable` would
 *   only retire it, so retire it here and look at the next older one;
 * - otherwise the file has drifted while a group is still missing, or is
 *   there only with other content (which may be another hook sharing the
 *   matcher): retire the spent snapshots walked past, so the way out stays
 *   `gate enable --force` and this disable again, then refuse before
 *   writing anything else.
 * No live snapshot left to join means a fresh snapshot.
 */
function chooseSnapshot(
  live: LiveSnapshot[],
  parsed: ParsedSettings,
  beforeSha: string,
  settingsPath: string,
  warn: (message: string) => void,
): { target: LiveSnapshot | undefined; spent: LiveSnapshot[] } {
  const spent: LiveSnapshot[] = [];
  for (const candidate of live) {
    const snap = candidate.snapshot;
    if (snap.settingsAfterSha256 === beforeSha) return { target: candidate, spent };
    const plan = planRestore(parsed.hooks, snap);
    if (plan.restored.length === 0 && plan.changed.length === 0) {
      spent.push(candidate);
      continue;
    }
    const retired = retireSpent(spent, settingsPath, warn);
    const problems = [
      ...(plan.restored.length > 0
        ? [
            `${plan.restored.length} hook group(s) it removed are still missing ` +
              `(${plan.restored.map(missingLabel).join("; ")})`,
          ]
        : []),
      ...(plan.changed.length > 0
        ? [
            `${plan.changed.length} hook group(s) of the file have the event and matcher of one it removed but other ` +
              `content, so they do not count as back (${plan.changed.map(changedLabel).join("; ")})`,
          ]
        : []),
    ];
    // A group that only shares the matcher may be another hook: --force takes
    // it for the snapshot's and leaves the snapshot's out, so the refusal also
    // names the way that puts the snapshot's group back instead.
    const wayOut =
      plan.changed.length > 0
        ? `If the file's group stands in for the snapshot's, run \`harness gate enable --force ${settingsFlag(settingsPath)}\`: ` +
          `it takes it as back (the snapshot's group is not put back), puts the missing groups back and keeps every ` +
          `other edit. Otherwise make the file hold the snapshot's group (${snap.settingsBackupPath} has it) and run ` +
          `\`harness gate enable ${settingsFlag(settingsPath)}\`. Then run this again.`
        : `Run \`harness gate enable --force ${settingsFlag(settingsPath)}\`: it puts the missing groups back, leaves a group ` +
          `that is already there alone and keeps every other edit. Then run this again.`;
    throw new GateDisableError(
      `${settingsPath} is not the state the live snapshot ${candidate.path} left, and ${problems.join("; ")}; ` +
        `merging this disable into it would lose track of them. ` +
        (retired.length > 0
          ? `Retired the spent snapshot(s) walked past first (${retired.join(", ")}); nothing else was changed. `
          : `Nothing was changed. `) +
        wayOut,
    );
  }
  return { target: undefined, spent };
}

/**
 * The extra sentence of the no-match error when no `--settings` was given: hooks wired with
 * `harness apply --target <file>` live in that file, not in the default settings file searched.
 * Empty when the operator already chose the file.
 */
function applyTargetHint(opts: GateDisableOptions, matcher: string): string {
  if (settingsPathGiven(opts)) return "";
  return (
    ` Hooks wired with \`harness apply --target <file>\` live in that file, not here: ` +
    `run \`harness gate disable --matcher ${shellQuote(matcher)} --settings <file>\`.`
  );
}

/** Whether an explicit settings path was given; an empty string counts as not given. One predicate for the path choice and the hint. */
function settingsPathGiven(opts: GateDisableOptions): boolean {
  return typeof opts.settingsPath === "string" && opts.settingsPath.length > 0;
}
