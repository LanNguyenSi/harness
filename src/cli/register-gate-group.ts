import type { Command } from "commander";
import { EX_FAIL, EX_USAGE, HarnessExitError } from "./exit-codes.js";
import { escapeControlCharsForDisplay } from "../io/display-text.js";
import { boundUtf8 } from "../runtime/bounded-text.js";
import { codexGateDisable } from "./gate/codex-disable.js";
import { codexGateEnable } from "./gate/codex-enable.js";
import { codexConfigFlag, foreignCodexExit } from "./gate/codex-snapshot.js";
import { gateDisable, GateDisableError } from "./gate/disable.js";
import { gateEnable, GateEnableError } from "./gate/enable.js";
import { type ForeignSnapshot, settingsFlag } from "./gate/snapshot.js";

const RUNTIME_HELP =
  "which runtime's hook config to edit: claude (default, ~/.claude/settings.json) or codex " +
  "(~/.codex/config.toml, the harness-managed block). With codex, a unit is neutralised in place " +
  "(its `hooks` array becomes empty, so other hooks keep their trust because positions do not move). " +
  "A later `harness apply --runtime codex --install` re-renders that block and brings disabled units back";

/**
 * Refuses a path option given with an empty value (most often an unset shell
 * variable), which would otherwise fall back to a default the caller did not
 * ask for and edit or tear down the default install. Call it where the option
 * is read, before the first file access. `fallback` names what the option
 * falls back to when it is left out, so this one rule reads the same for every
 * path option of every verb.
 */
export function refuseEmptyPathOption(value: string | undefined, flag: string, fallback: string): void {
  if (value !== "") return;
  throw new HarnessExitError(
    `${flag} got an empty value; give it a path, or leave ${flag} out for ${fallback}`,
    EX_USAGE,
  );
}

/** What `--config` falls back to on every command that reads or edits the manifest. */
export const MANIFEST_FALLBACK = "~/.harness/harness.yaml (legacy fallback ~/.claude/harness.yaml)";

/** Cap on the listed unread arguments, so the sentences around the list are never cut. */
const UNREAD_ARGUMENTS_MAX_BYTES = 512;

/**
 * Refuses a call with arguments the command did not read (everything after a
 * `--`, or a stray word): the ones beyond its registered positional arguments.
 * An option lost that way would leave the command on its defaults, editing or
 * tearing down the default install. `buildProgram` runs it before every action
 * except the branch-protection hook's, so no command calls it itself.
 */
export function refuseUnreadArguments(command: Command): void {
  const unread = command.args.slice(command.registeredArguments.length);
  if (unread.length === 0) return;
  const list = boundUtf8(escapeControlCharsForDisplay(JSON.stringify(unread)), UNREAD_ARGUMENTS_MAX_BYTES);
  throw new HarnessExitError(
    `this command did not read these arguments: ${list.replace("\n", " ")}. A "--" or a stray word on the command line causes this, so nothing was done. ` +
      `Without them the command uses its default for every path that no option names; a path needs its flag, and options go before any "--".`,
    EX_USAGE,
  );
}

/** Validates the path options and `--runtime`, refusing an empty path first. */
function parseGateRuntime(
  options: { runtime?: string; settings?: string; config?: string },
): "claude" | "codex" {
  const fallback = "the file the rest of the call names, by default ~/.claude/settings.json (--runtime codex: ~/.codex/config.toml)";
  for (const name of ["settings", "config"] as const) refuseEmptyPathOption(options[name], `--${name}`, fallback);
  const runtime = options.runtime ?? "claude";
  if (runtime !== "claude" && runtime !== "codex") {
    throw new HarnessExitError(
      `unknown --runtime ${JSON.stringify(runtime)}; expected claude or codex`,
      EX_USAGE,
    );
  }
  if (runtime === "claude" && options.config) {
    throw new HarnessExitError("--config only applies to --runtime codex; use --settings", EX_USAGE);
  }
  if (runtime === "codex" && options.settings) {
    throw new HarnessExitError("--settings only applies to --runtime claude; use --config", EX_USAGE);
  }
  return runtime;
}

export function registerGateGroup(
  program: Command,
  io: { stdout: (s: string) => void; stderr: (s: string) => void },
): void {
  const { stdout, stderr } = io;
  // One retention line (`../retention.ts`), raw from the command, printed
  // through this io in the setup group's warning form (display escaping).
  const printPruneWarning = (w: string): void => {
    stderr(`warning: ${escapeControlCharsForDisplay(w)}\n`);
  };
  // `harness gate` — operator escape hatch for hard-blocking hooks.
  // A hard-blocking PreToolUse hook can lock a Claude session out of every
  // Bash call, and any recovery that is itself a Bash invocation gets caught
  // by the same gate. `gate disable` strips the offending hook group out of
  // settings.json with a reversible snapshot.
  const gate = program
    .command("gate")
    .description("Operator escape hatch: disable/restore hook groups in ~/.claude/settings.json");
  gate
    .command("disable")
    .description(
      "Remove hook groups from ~/.claude/settings.json whose `matcher` substring-matches " +
        "`--matcher <pattern>`. Writes a snapshot of the removed groups next to settings.json " +
        "(`harness.gate-disable.<ts>.json`) and backs up the original to `settings.json.bak.<ts>` " +
        "so `harness gate enable` can restore them; a later disable while that snapshot is live " +
        "is merged into it. A settings.json that is a symlink is written through, never replaced: " +
        "the snapshot and the backup sit beside the file settings.json leads to. With `--runtime codex` the matching hook units " +
        "of the harness-managed block in ~/.codex/config.toml are neutralised in place instead " +
        "(`hooks = []`, so the position of every other hook stays) and their original lines go " +
        "to `harness.gate-disable-codex.<ts>.json` (a later disable joins the live snapshot, or retires it " +
        "first when it has nothing left to restore). " +
        "With no `--matcher` flag, lists the candidate " +
        "groups without writing.",
    )
    .option("--matcher <pattern>", "remove groups whose matcher includes this substring")
    .option("--settings <path>", "override ~/.claude/settings.json (--runtime claude)")
    .option("--config <path>", "override ~/.codex/config.toml (--runtime codex)")
    .option("--runtime <runtime>", RUNTIME_HELP)
    .action(async (options: { matcher?: string; settings?: string; config?: string; runtime?: string }) => {
      const runtime = parseGateRuntime(options);
      // The restore command the output prints has to reach the same settings file as this call.
      const enableTarget = options.settings ? ` ${settingsFlag(options.settings)}` : "";
      try {
        // Retention problems from this call's retires (`../retention.ts`)
        // are printed as they happen, so a refusal after a retire still
        // shows them; the display escaping is the terminal print, same form
        // as the setup group's warning loop.
        const result = runGateDisable(runtime, options, printPruneWarning);
        const plural = runtime === "codex" ? "hook units" : "hook groups";
        if (result.mode === "list") {
          if (result.candidates.length === 0) {
            stdout(`no ${plural} in ${result.path}; nothing to disable.\n`);
            return;
          }
          stdout(`candidate ${plural} in ${result.path}:\n`);
          for (const c of result.candidates) {
            const matcherLabel = c.matcher === null ? "(no matcher)" : JSON.stringify(c.matcher);
            stdout(`  ${c.event}[${c.index}] matcher=${matcherLabel}: ${c.description}${c.disabled ? " [disabled]" : ""}\n`);
          }
          stdout(
            runtime === "codex"
              ? "\nPass --matcher <substring> to disable a unit (its `hooks` array is emptied in place; " +
                  "nothing is removed). This is reversible via " +
                  `\`harness gate enable --runtime codex${codexConfigFlag(options.config ? result.path : null)}\`.\n`
              : `\nPass --matcher <substring> to remove a group. Removal is reversible via \`harness gate enable${enableTarget}\`.\n`,
          );
          return;
        }
        stdout(
          `disabled ${result.removed.length} ${runtime === "codex" ? "hook unit(s)" : "hook group(s)"} in ${result.path}:\n`,
        );
        for (const r of result.removed) {
          stdout(`  ${r.event}[${r.index}] matcher=${JSON.stringify(r.matcher)}\n`);
        }
        if (result.retired !== undefined) {
          stdout(
            retiredLine(result.retired, "it had nothing left to restore", "; this disable starts a fresh snapshot"),
          );
        }
        for (const r of result.retiredSpent) {
          stdout(`retired a spent snapshot as ${r}: its groups were already back in ${result.path}.\n`);
        }
        if (result.carriedFrom !== undefined) {
          stdout(
            `retired ${result.carriedFrom.from} as ${result.carriedFrom.to}: its groups were carried into ` +
              `${result.snapshotPath}, beside the file ${result.path} leads to.\n`,
          );
        }
        stdout(`backup:   ${result.backupPath}\n`);
        stdout(
          result.merged
            ? `snapshot: ${result.snapshotPath} (merged into the snapshot that was already live)\n`
            : `snapshot: ${result.snapshotPath}\n`,
        );
        stdout(
          `This is reversible: run \`harness gate enable${
            runtime === "codex" ? ` --runtime codex${codexConfigFlag(options.config ? result.path : null)}` : enableTarget
          }\` to restore.\n`,
        );
      } catch (err) {
        if (err instanceof GateDisableError) {
          throw new HarnessExitError(escapeControlCharsForDisplay(err.message), EX_FAIL);
        }
        throw err;
      }
    });
  gate
    .command("enable")
    .description(
      "Restore the hook groups of the live `harness.gate-disable.*.json` snapshot next to " +
        "settings.json (every `gate disable` since the last restore is merged into it) and retire " +
        "it as `*.restored.json`. A group settings.json already holds unchanged is left alone, " +
        "never added twice; one with the same event and matcher but other content makes it refuse " +
        "and name both groups' commands, and `--force` takes it as back. If settings.json has been " +
        "edited since the snapshot was taken, the groups still missing are put back only when that " +
        "gives exactly the pre-disable file; otherwise it refuses and `--force` puts them back into " +
        "the edited file (edits stay). If settings.json already matches the pre-disable state, or " +
        "holds every group unchanged, it only retires the snapshot. Older releases left one snapshot " +
        "per disable: each call handles the newest, and exits non-zero while another stays live. It " +
        "also exits non-zero while a live snapshot beside settings.json was taken for another " +
        "settings file, naming the `--settings` that restores it. With `--runtime codex` there is at most one " +
        "live `harness.gate-disable-codex.*.json` snapshot per config (another config's is skipped, named with " +
        "the `--config` that restores it, and keeps the exit non-zero; exit 0 means no live snapshot remains " +
        "beside the config): " +
        "a later disable merges its units into it, and one enable applies it. A snapshot it applies, " +
        "or the config already matches, is renamed to `*.restored.json`; one taken before a later " +
        "`harness apply --runtime codex --install`, or whose units are all enabled again (not deleted), " +
        "is renamed to `*.superseded.json`; neither is applied again. It exits non-zero and names the " +
        "units when any hook unit stays disabled, and names how many live snapshots remain when an " +
        "earlier build left several (it handles the newest per run). A config edited since is " +
        "restored without `--force` only when skipping the units that are back already rebuilds " +
        "the pre-disable bytes; otherwise it refuses, and `--force` restores every unit the snapshot " +
        "names that is still disabled (found by id), leaves a unit that is enabled again as it is " +
        "and keeps every other edit. A unit that is missing, or changed while still disabled, refuses " +
        "with or without `--force` and the message names the ways out.",
    )
    .option("--settings <path>", "override ~/.claude/settings.json (--runtime claude)")
    .option("--config <path>", "override ~/.codex/config.toml (--runtime codex)")
    .option("--runtime <runtime>", RUNTIME_HELP)
    .option("--force", "restore even when the config has been edited since the snapshot")
    .action(async (options: { settings?: string; config?: string; runtime?: string; force?: boolean }) => {
      const runtime = parseGateRuntime(options);
      try {
        const result =
          runtime === "codex"
            ? codexGateEnable({
                ...(options.config ? { configPath: options.config } : {}),
                ...(options.force ? { force: true } : {}),
                onWarning: printPruneWarning,
              })
            : gateEnable({
                ...(options.settings ? { settingsPath: options.settings } : {}),
                ...(options.force ? { force: true } : {}),
                onWarning: printPruneWarning,
              });
        const target = "configPath" in result ? result.configPath : result.settingsPath;
        const stillDisabled = "stillDisabled" in result ? result.stillDisabled : [];
        const liveLeft = "remaining" in result ? result.remaining : [];
        const missing = "missing" in result ? result.missing : [];
        const alreadyBack = "alreadyBack" in result ? result.alreadyBack : [];
        const accepted = "accepted" in result ? result.accepted : [];
        const foreign = "foreign" in result ? result.foreign : [];
        // Codex only: another config's snapshots, each with the `--config` that restores it.
        const skippedForeign = "skippedForeign" in result ? result.skippedForeign : [];
        if (result.mode === "no-snapshots") {
          if (stillDisabled.length === 0 && foreign.length === 0 && skippedForeign.length === 0) {
            stdout(`no gate-disable snapshots found next to ${target}; nothing to restore.\n`);
          }
        } else if (result.mode === "already-restored") {
          if (stillDisabled.length === 0 && missing.length === 0) {
            stdout(
              (runtime === "codex"
                ? `no hook unit of the harness-managed block in ${target} is disabled; no write needed. `
                : accepted.length > 0
                  ? `nothing to put back into ${target}: each hook group the snapshot removed is there unchanged or ` +
                    `taken as back under --force (below); no write needed. `
                  : alreadyBack.length > 0
                    ? `${target} already holds every hook group the snapshot removed; no write needed. `
                    : `settings.json already matches the pre-disable state; no write needed. `) +
                `(snapshot: ${result.snapshotPath})\n`,
            );
          }
        } else {
          stdout(
            `restored ${result.restoredCount} ${runtime === "codex" ? "hook unit(s)" : "hook group(s)"} ` +
              `into ${target} from ${result.snapshotPath}.\n`,
          );
        }
        if (result.mode === "restored" && alreadyBack.length > 0) {
          stdout(`left alone, already in ${target}: ${alreadyBack.join("; ")}.\n`);
        }
        if (accepted.length > 0) {
          stdout(
            `taken as back under --force, not put back (same event and matcher, other content): ${accepted.join("; ")}.\n`,
          );
        }
        // Codex only: a Claude result names another settings file's snapshots in `foreign` (an error below).
        for (const f of skippedForeign) {
          stdout(`skipped ${f.path}: taken for another config; ${foreignCodexExit(f)}.\n`);
        }
        if ("skippedEnabled" in result && result.skippedEnabled.length > 0) {
          stdout(`left as they are: ${result.skippedEnabled.join(", ")} (already enabled again).\n`);
        }
        if ("retired" in result && result.retired?.why === "superseded") {
          stdout(retiredLine(result.retired, "its units were enabled again", ""));
        }
        // Claude only: the Codex result's `remaining` is folded into the one error below.
        const foreignNote = foreign.length > 0 ? foreignSnapshotsNote(target, foreign) : "";
        // The command the message prints has to reach the same target as this call.
        const enableTarget = options.settings ? ` ${settingsFlag(options.settings)}` : "";
        if (runtime === "claude" && liveLeft.length > 0) {
          throw new HarnessExitError(
            `${liveLeft.length} more gate snapshot(s) are still live next to ${escapeControlCharsForDisplay(target)}: ${escapeControlCharsForDisplay(liveLeft.join(", "))}. ` +
              `Their groups are not restored yet; run \`harness gate enable${escapeControlCharsForDisplay(enableTarget)}\` again.` +
              `${foreignNote ? ` ${foreignNote}` : ""}`,
            EX_FAIL,
          );
        }
        if (foreignNote) throw new HarnessExitError(foreignNote, EX_FAIL);
        const remaining = "remaining" in result ? result.remaining : [];
        // Codex: a snapshot of another config is a live snapshot beside this one (exit 0 means none remains), named
        // with its restoring `--config`. The still-disabled clause names them itself when it can; otherwise this does.
        const configFlag = escapeControlCharsForDisplay(codexConfigFlag(runtime === "codex" && options.config ? target : null));
        const applyFlag = escapeControlCharsForDisplay(codexConfigFlag(runtime === "codex" && options.config ? target : null, "--codex-config"));
        const foreignExits = escapeControlCharsForDisplay(skippedForeign.map((f) => `${f.path}: ${foreignCodexExit(f)}`).join("; "));
        const foreignNamed = stillDisabled.length > 0 && remaining.length === 0;
        // A snapshot this call retired as superseded: a later install re-rendered its units (its own backup
        // predates that install and holds the outdated hooks line, so it is never offered here).
        const retired = "retired" in result ? result.retired : null;
        const retiredSuperseded =
          retired?.why === "superseded" &&
          (retired.installBackup !== undefined || retired.generation !== undefined);
        const supersededFact =
          "The live snapshot this call retired was superseded by a later install, so its hooks lines may be outdated.";
        // `lead` is the verb that opens the ways out: "Run" as a sentence of its own, "run" after "Otherwise".
        const supersededWaysOut = (lead: string): string =>
          `${lead} \`harness gate enable --runtime codex --config <that spelling>\` for another spelling of ` +
          "this config (a second link or name for it, the one `harness gate disable` was given) to restore " +
          "through the snapshot that sits beside it; or re-run " +
          `\`harness apply --runtime codex --install${applyFlag}\` to re-render the block; or put the units' ` +
          "`hooks` lines back by hand.";
        if (missing.length > 0 || stillDisabled.length > 0 || remaining.length > 0 || skippedForeign.length > 0) {
          throw new HarnessExitError(
            [
              missing.length > 0 &&
                `${missing.length} hook unit(s) a gate snapshot names are missing from the harness-managed block in ${escapeControlCharsForDisplay(target)}: ` +
                  `${escapeControlCharsForDisplay(missing.join(", "))}. The snapshot ${escapeControlCharsForDisplay("snapshotPath" in result ? result.snapshotPath : "")} stays live and ` +
                  `nothing was retired for them. Run \`harness apply --runtime codex --install${applyFlag}\` to re-render the ` +
                  "block, restore the config from the backup beside it (<config>.bak.<timestamp>), or move the snapshot " +
                  "aside by hand if they are gone for good.",
              stillDisabled.length > 0 &&
                `${stillDisabled.length} hook unit(s) in ${escapeControlCharsForDisplay(target)} are still disabled: ${escapeControlCharsForDisplay(stillDisabled.join(", "))}.` +
                  (remaining.length > 0
                    ? ""
                    : skippedForeign.length > 0
                      ? " A live Codex gate snapshot beside it was taken for another config; if these units are the " +
                        "ones it neutralised (the same config under another name), restore them through it: " +
                        `${foreignExits}. ` +
                        (retiredSuperseded
                          ? `${supersededFact} Otherwise ${supersededWaysOut("run")}`
                          : "Otherwise restore the config from the backup beside it " +
                            `(<config>.bak.<timestamp>), or re-run \`harness apply --runtime codex --install${applyFlag}\` ` +
                            "to re-render the block.")
                      : retiredSuperseded
                        ? ` No Codex gate snapshot restores them. ${supersededFact} ${supersededWaysOut("Run")}`
                        : " No Codex gate snapshot restores them. Restore the config from the backup beside it " +
                          `(<config>.bak.<timestamp>), or re-run \`harness apply --runtime codex --install${applyFlag}\` ` +
                          "to re-render the block. " +
                          "A gate snapshot sits beside the path `harness gate disable` was given: if this config is also " +
                          "reached through a link or another name, run enable with that same `--config`."),
              remaining.length > 0 &&
                `${remaining.length} more live Codex gate snapshot(s) remain (an earlier build wrote one per disable, or a copied directory brought a retired one back): ` +
                  `${escapeControlCharsForDisplay(remaining.join(", "))}. Run \`harness gate enable --runtime codex${configFlag}\` again for the next one.`,
              skippedForeign.length > 0 &&
                !foreignNamed &&
                `${skippedForeign.length} live Codex gate snapshot(s) beside ${escapeControlCharsForDisplay(target)} were taken for another config and ` +
                  `their units are not restored yet: ${foreignExits}.`,
            ]
              .filter((m) => m !== false)
              .join(" "),
            EX_FAIL,
          );
        }
      } catch (err) {
        if (err instanceof GateEnableError) {
          throw new HarnessExitError(escapeControlCharsForDisplay(err.message), EX_FAIL);
        }
        throw err;
      }
    });
}

/** The stdout line for a Codex snapshot a call retired; `noInstall` says why when no install dated it. */
function retiredLine(
  r: { from: string; to: string; installBackup?: string; generation?: { snapshot: string; block: string } },
  noInstall: string,
  tail: string,
): string {
  const why =
    r.installBackup !== undefined
      ? `a later install (${r.installBackup}) re-rendered its units`
      : r.generation !== undefined
        ? `a later install re-rendered the harness-managed block (its generation marker is now ` +
          `${r.generation.block.slice(0, 12)}..., the snapshot recorded ${r.generation.snapshot.slice(0, 12)}...), ` +
          "so its hooks lines may be outdated"
        : noInstall;
  return `retired ${r.from} as ${r.to}: ${why}${tail}.\n`;
}

/**
 * Why a Claude `gate enable` does not exit 0 while live snapshots of another
 * settings file sit beside the target: their groups are still removed from
 * that file. Names each one with the command that restores it.
 */
function foreignSnapshotsNote(
  target: string,
  foreign: ForeignSnapshot[],
): string {
  return escapeControlCharsForDisplay(
    `${foreign.length} gate snapshot(s) beside ${target} were taken for another settings file and their groups ` +
    `are not restored yet: ` +
    foreign
      .map(
        (f) =>
          `${f.path}: run \`harness gate enable ${settingsFlag(f.settingsPath)}\`` +
          (f.settingsExists
            ? ""
            : ` (no file is at that name now: if the settings file was renamed after the disable, rename it back ` +
              `first; if it is gone, restore it from ${f.settingsBackupPath}, which is the file before that disable, ` +
              `then run that command, which retires the snapshot; or move the snapshot out of the directory by hand ` +
              `once its groups are back)`),
      )
      .join("; ") +
    "."
  );
}

interface GateDisableView {
  mode: "list" | "remove";
  path: string;
  candidates: Array<{
    event: string;
    index: number;
    matcher: string | null;
    description: string;
    /** Codex only: the unit was neutralised by an earlier `gate disable`. */
    disabled?: boolean;
  }>;
  backupPath: string;
  snapshotPath: string;
  removed: Array<{ event: string; index: number; matcher: string | null }>;
  /** Codex only: a spent live snapshot the disable retired before starting a fresh one. */
  retired?: { from: string; to: string; why: string; installBackup?: string; generation?: { snapshot: string; block: string } };
  /** Claude only: the groups went into an already live snapshot. */
  merged: boolean;
  /** Claude only: spent snapshots this disable retired first (their retired names). */
  retiredSpent: string[];
  /** Claude only: the snapshot a merge moved beside the file the settings path leads to, and what it was retired as. */
  carriedFrom?: { from: string; to: string };
}

/** Runs the disable verb for one runtime and flattens both results into the one shape the printer reads. */
function runGateDisable(
  runtime: "claude" | "codex",
  options: { matcher?: string; settings?: string; config?: string },
  onWarning: (message: string) => void,
): GateDisableView {
  const empty = {
    candidates: [],
    backupPath: "",
    snapshotPath: "",
    removed: [],
    merged: false,
    retiredSpent: [],
  };
  if (runtime === "codex") {
    const r = codexGateDisable({
      ...(options.matcher ? { matcher: options.matcher } : {}),
      ...(options.config ? { configPath: options.config } : {}),
      onWarning,
    });
    if (r.mode === "list") return { ...empty, mode: "list", path: r.configPath, candidates: r.candidates };
    return {
      ...empty,
      mode: "remove",
      path: r.configPath,
      backupPath: r.backupPath,
      snapshotPath: r.snapshotPath,
      removed: r.neutralised.map((u) => ({ event: u.event, index: u.eventIndex, matcher: u.matcher })),
      ...(r.retired !== null ? { retired: r.retired } : {}),
    };
  }
  const r = gateDisable({
    ...(options.matcher ? { matcher: options.matcher } : {}),
    ...(options.settings ? { settingsPath: options.settings } : {}),
    onWarning,
  });
  if (r.mode === "list") return { ...empty, mode: "list", path: r.settingsPath, candidates: r.candidates };
  return {
    ...empty,
    mode: "remove",
    path: r.settingsPath,
    backupPath: r.backupPath,
    snapshotPath: r.snapshotPath,
    merged: r.merged,
    retiredSpent: r.retired,
    ...(r.carriedFrom !== undefined ? { carriedFrom: r.carriedFrom } : {}),
    removed: r.removed.map((g) => ({
      event: g.event,
      index: g.index,
      matcher:
        g.group !== null && typeof g.group === "object" && !Array.isArray(g.group)
          ? ((g.group as Record<string, unknown>)["matcher"] ?? null) as string | null
          : null,
    })),
  };
}
