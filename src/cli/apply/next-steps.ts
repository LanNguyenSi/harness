// Post-apply "Next steps" hint.
//
// Motivation: a fresh adopter who runs `harness apply` for the first time
// gets a one-line summary and is then on their own to figure out what to
// do with `harness.generated/`. Concrete failure mode (2026-05-03): an
// agent left a task note suggesting `claude -p ... --output-dir ...`, a
// hallucinated flag. Surfacing the actual wire-up incantations in the
// apply output prevents that class of fabrication.
//
// Pure function: takes the relevant subset of an ApplyResult, returns the
// hint text (or empty string when there's nothing to suggest). The CLI
// layer is responsible for deciding whether to print it (--quiet, --json,
// dry-run, etc).
//
// Runtime awareness (task f9d49e97; reviewer finding on
// f34eb233, verified PRE-EXISTING): this module used to ignore `--runtime`
// entirely and always emit the Claude Code settings.json-merge /
// `claude -p` block, even under `--runtime codex` and `--runtime opencode`
// -- both of which reject `--target` outright (apply.ts) and neither of
// which emits a settings.json, so both suggested commands were impossible
// under those runtimes. The codex/opencode hints below intentionally
// mirror the real wiring text already shipped in those runtimes' own
// generated-file banners (generate-codex-config.ts's HEADER,
// generate-opencode-config.ts's HEADER) instead of inventing new wording,
// so the two stay consistent if the banners change.

import { escapeControlCharsForDisplay } from "../../io/display-text.js";
import { sanitizeProjectForDisplay } from "../../io/project-name.js";
import type { Runtime } from "../../policy-packs/index.js";
import { CODEX_INSTALL_COMMAND, codexConfigFlag } from "../gate/codex-snapshot.js";
import { SAFE_WORD_CHARS, shellQuote } from "../shell-quote.js";

export interface NextStepsContext {
  /** Set when --target was passed and the target file was actually written. */
  targetPath?: string;
  /** Path of harness.generated/settings.json (always present on a successful apply). */
  generatedSettingsPath: string;
  /**
   * True when the apply made on-disk changes. Used to soften the no-target
   * lede on re-runs where the generated files are already up to date and
   * the operator may have wired a target on a previous run, so claiming
   * "nothing is wired into Claude Code yet" would be a falsehood.
   */
  anyChanged?: boolean;
  /**
   * Adapter runtime selected via `--runtime`. Defaults to "claude-code"
   * (matches `DEFAULT_RUNTIME`) when omitted, so every pre-existing caller
   * that never set this field keeps getting the original Claude Code hint
   * unchanged.
   */
  runtime?: Runtime;
  /**
   * Path of harness.generated/codex/config.toml. Only read when
   * `runtime === "codex"`; falls back to the relative path (matching the
   * wording `harness apply --help` already uses) when omitted.
   */
  codexConfigPath?: string;
  /**
   * The Codex config the call named with `--codex-config`: an absolute path as
   * typed, any other one already made absolute by the caller. Only read when
   * `runtime === "codex"` and no install ran: the printed install command
   * repeats it (shell-quoted), so it installs where the call pointed from any
   * directory. Absent when the call named none (the default
   * `~/.codex/config.toml`).
   */
  codexInstallTarget?: string;
  /**
   * The manifest the call named with `--config`, already made absolute by
   * the caller. Every printed `harness apply` command repeats it
   * (shell-quoted), so a pasted command does not load the default manifest.
   * A path with control characters is shown escaped instead, and no command
   * is printed for it. Absent when the call named none.
   */
  configPath?: string;
  /**
   * The name the call passed to `--project`, as given. Repeated like
   * `configPath`. A name with a C0, DEL or C1 character is left out: it
   * selects no layer. A name with a direction mark or a line separator does
   * select one, so it is shown escaped and no command is printed.
   */
  project?: string;
  /**
   * Path of harness.generated/opencode/opencode.json. Only read when
   * `runtime === "opencode"`; falls back to the relative path (matching
   * the wording `harness apply --help` already uses) when omitted.
   */
  opencodeConfigPath?: string;
  /**
   * Result of a `--runtime codex --install` merge, when one was
   * requested this run. Only read when `runtime === "codex"`. Absent
   * entirely when --install was not passed, so the fallback text below
   * ("nothing installed yet") still applies to a plain codex apply.
   * Present (with `written: false`) on a no-op install too, so the lede
   * does not keep claiming "nothing is installed" once the config
   * already carries the harness-managed block.
   */
  codexInstall?: {
    /** Resolved path of the Codex config that was merged into. */
    configPath: string;
    /** True when the install actually wrote to `configPath` this run. */
    written: boolean;
    /** Present only when `written` is true and a backup was made. */
    backupPath?: string;
  };
}

/** True when the terminal shows `text` as it is: no control character. A
 * command holding one cannot be printed, since its escaped form would name
 * something else. */
function isPrintable(text: string): boolean {
  return escapeControlCharsForDisplay(text) === text;
}

/** The name a command has to carry as `--project`: none when the call gave
 * none, or one with a C0, DEL or C1 character, which apply rejects. */
function carriedProject(project: string | undefined): string | undefined {
  return project === undefined || sanitizeProjectForDisplay(project) !== project ? undefined : project;
}

/** The call's `--config` and `--project`, for a command that has to load the
 * same manifest as the call did. */
function manifestFlags(ctx: Pick<NextStepsContext, "configPath" | "project">): string {
  const config = ctx.configPath === undefined ? "" : ` --config ${shellQuote(ctx.configPath)}`;
  const name = carriedProject(ctx.project);
  const project = name === undefined ? "" : ` --project ${shellQuote(name)}`;
  return `${config}${project}`;
}

/** What stands where a command would: the values of the call that keep it from
 * being printed (escaped), and how to run it by hand. Null when every value
 * that the command carries is printable. */
function commandRefusedNote(
  values: ReadonlyArray<readonly [flag: string, value: string | undefined]>,
  added: string,
): string | null {
  const unprintable = values.flatMap(([flag, value]) =>
    value === undefined || isPrintable(value) ? [] : [`${flag} ${escapeControlCharsForDisplay(value)}`],
  );
  if (unprintable.length === 0) return null;
  return `No command is printed, because of control characters in ${unprintable.join(" and ")}. Run this apply call again with ${added} added.`;
}

/** The installer's backtick-quoted install command, with the `--codex-config`
 * word `shellQuote` gave it when the call named a config. */
const REFUSAL_COMMAND = new RegExp(
  `\`${CODEX_INSTALL_COMMAND}( --codex-config (?:'[^']*'|\\\\'|[${SAFE_WORD_CHARS}])+)?\``,
  "g",
);

/**
 * An installer refusal reached through apply, with the call's `--config` and
 * `--project` added to its re-run command, and every control character
 * escaped. When the command would need a value with control characters, it is
 * replaced by the values, escaped, so nothing ready to paste names another
 * file. `message` is one line: any line break in it comes from a value.
 */
export function nameManifestInRefusal(
  message: string,
  call: Pick<NextStepsContext, "configPath" | "project">,
): string {
  const flags = manifestFlags(call);
  const named = message.replace(REFUSAL_COMMAND, (_match, codexFlag: string | undefined) => {
    const options = `${codexFlag ?? ""}${flags}`;
    return isPrintable(options)
      ? `\`${CODEX_INSTALL_COMMAND}${options}\``
      : `the same apply call (no command is printed, because of control characters in:${options})`;
  });
  return escapeControlCharsForDisplay(named);
}

function formatCodexNextSteps(ctx: NextStepsContext): string {
  const configPath = ctx.codexConfigPath ?? "harness.generated/codex/config.toml";
  if (ctx.codexInstall) {
    // --install was requested this run: report what actually happened to
    // the Codex config instead of the generic "nothing installed yet"
    // text below, which would be wrong the moment --install succeeds
    // (task dd7a3f23) and also wrong for a no-op install (config already
    // current: still nothing to claim was written).
    const { configPath: installedPath, written, backupPath } = ctx.codexInstall;
    const shownPath = escapeControlCharsForDisplay(installedPath);
    const lede = written
      ? `Installed the harness-managed hook block into ${shownPath}.`
      : `${shownPath} already has the harness-managed hook block. Nothing written.`;
    const lines = ["", lede];
    if (written && backupPath) {
      lines.push(`  backup: ${escapeControlCharsForDisplay(backupPath)}`);
    }
    lines.push("");
    return lines.join("\n");
  }
  const lede =
    ctx.anyChanged === false
      ? "Codex config is already up to date."
      : "Codex config generated. Nothing is installed into Codex yet.";
  // Mirrors generate-codex-config.ts's HEADER banner ("Install into
  // ~/.codex/config.toml with: harness apply --runtime codex --install"),
  // the same text `--codex-config <path>`'s --help already documents.
  const target = ctx.codexInstallTarget;
  const command =
    commandRefusedNote(
      [
        ["--codex-config", target],
        ["--config", ctx.configPath],
        ["--project", carriedProject(ctx.project)],
      ],
      "`--runtime codex --install`",
    ) ?? `${CODEX_INSTALL_COMMAND}${codexConfigFlag(target ?? null, "--codex-config")}${manifestFlags(ctx)}`;
  if (target !== undefined) {
    return [
      "",
      lede,
      `  ${escapeControlCharsForDisplay(configPath)}`,
      "",
      `Install the harness-managed hook block into ${escapeControlCharsForDisplay(target)}:`,
      `  ${command}`,
      "",
    ].join("\n");
  }
  return [
    "",
    lede,
    `  ${escapeControlCharsForDisplay(configPath)}`,
    "",
    "Install the harness-managed hook block into ~/.codex/config.toml:",
    `  ${command}`,
    "",
    "Override the install path with --codex-config <path>.",
    "",
  ].join("\n");
}

function formatOpencodeNextSteps(ctx: NextStepsContext): string {
  const configPath = ctx.opencodeConfigPath ?? "harness.generated/opencode/opencode.json";
  const lede =
    ctx.anyChanged === false
      ? "opencode config is already up to date."
      : "opencode config generated. Nothing is wired into opencode yet.";
  // Mirrors generate-opencode-config.ts's HEADER banner: harness never
  // installs this file automatically, so wiring it in is an operator
  // action, either point $OPENCODE_CONFIG at it or copy the "mcp" block
  // into an existing opencode.json / opencode.jsonc.
  const shownPath = escapeControlCharsForDisplay(configPath);
  return [
    "",
    lede,
    `  ${shownPath}`,
    "",
    "harness does not install this file automatically. Wire it in yourself, either:",
    `  • point $OPENCODE_CONFIG at ${shownPath}, or`,
    `  • copy the "mcp" block into your own opencode.json / opencode.jsonc`,
    "",
  ].join("\n");
}

export function formatNextSteps(ctx: NextStepsContext): string {
  if (ctx.runtime === "codex") {
    return formatCodexNextSteps(ctx);
  }
  if (ctx.runtime === "opencode") {
    return formatOpencodeNextSteps(ctx);
  }
  // runtime undefined (pre-existing callers) or explicit "claude-code":
  // original behavior, unchanged.
  if (ctx.targetPath) {
    // Always include `--settings ${targetPath}` in the verify line: Claude
    // Code only auto-discovers `.claude/settings*.json` and the user-global
    // path. For non-canonical targets (e.g. /tmp/foo.json), a bare
    // `claude -p` would silently skip the file and the verify would
    // misleadingly succeed.
    const shownTarget = escapeControlCharsForDisplay(ctx.targetPath);
    return [
      "",
      `wired into ${shownTarget}`,
      isPrintable(ctx.targetPath)
        ? `verify: claude -p "say hi" --settings ${ctx.targetPath} --output-format stream-json --include-hook-events`
        : "verify: no command is printed, because the target path has control characters.",
      "",
    ].join("\n");
  }
  // Recommended first, alternatives second. A bare `harness apply` only
  // writes to harness.generated/; nothing is wired until the user runs a
  // second command. Putting the user-global merge at the top, and
  // labelling it explicitly, prevents the "ran apply, nothing happened"
  // confusion. The two alternates stay for users who want a one-shot or
  // a project-scoped wiring.
  //
  // On no-op re-applies we soften the lede: the operator may already have
  // wired a target on a previous run, so claiming "nothing is wired" is a
  // potential falsehood. Keep the recommendation; drop the over-claim.
  const lede =
    ctx.anyChanged === false
      ? "Generated manifest is already up to date."
      : "Generated files written. Nothing is wired into Claude Code yet.";
  const applyWith = (added: string): string =>
    commandRefusedNote(
      [
        ["--config", ctx.configPath],
        ["--project", carriedProject(ctx.project)],
      ],
      `\`${added}\``,
    ) ??
    `harness apply ${added}${manifestFlags(ctx)}`;
  const oneShot = isPrintable(ctx.generatedSettingsPath)
    ? `claude -p "..." --settings ${ctx.generatedSettingsPath}`
    : `no command is printed, because of control characters in ${escapeControlCharsForDisplay(ctx.generatedSettingsPath)}`;
  return [
    "",
    lede,
    "",
    "Recommended next step (wires into your user-global Claude settings):",
    `  ${applyWith("--target ~/.claude/settings.json --merge")}`,
    "",
    "Alternatives:",
    `  • Project-scoped:  ${applyWith("--target .claude/settings.local.json --merge")}`,
    `  • One-shot only:   ${oneShot}`,
    "",
  ].join("\n");
}
