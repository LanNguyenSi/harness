import type { Command } from "commander";
import { packAdd, packList, packRemove, packReseed } from "./pack/index.js";
import { runPackHookBranchProtectionCli } from "./pack/hook-branch-protection.js";
import { runPackHookMergeGuardCli } from "./pack/hook-merge-guard.js";
import { HarnessExitError } from "./exit-codes.js";
import { MANIFEST_FALLBACK, refuseEmptyPathOption } from "./register-gate-group.js";

export function registerPackGroup(
  program: Command,
  io: { stdout: (s: string) => void; stderr: (s: string) => void },
): void {
  const { stdout, stderr } = io;
  // `harness pack` subtree (Phase 6 #3): managed CRUD over policy_packs[].
  const packCmd = program
    .command("pack")
    .description("Manage policy_packs[] entries (add / remove / list / reseed)");

  packCmd
    .command("add <name>")
    .description(
      "Insert a new policy_packs entry. <name> must be a known builtin (see docs/policy-packs/).",
    )
    .option("--config <path>", "manifest path (default: ~/.harness/harness.yaml; legacy fallback ~/.claude/harness.yaml)")
    .option("--source <src>", "pack source (default: builtin)")
    .option("--description <text>", "operator-facing description")
    .option("--disabled", "register as enabled: false")
    .option("--dry-run", "print the unified diff and exit without writing")
    .action(
      async (
        name: string,
        options: {
          config?: string;
          source?: string;
          description?: string;
          disabled?: boolean;
          dryRun?: boolean;
        },
      ) => {
        refuseEmptyPathOption(options.config, "--config", MANIFEST_FALLBACK);
        const entry: Parameters<typeof packAdd>[0] = { name };
        if (options.source !== undefined) entry.source = options.source;
        if (options.disabled === true) entry.enabled = false;
        if (options.description !== undefined) entry.description = options.description;
        const result = await packAdd(entry, {
          configPath: options.config,
          dryRun: options.dryRun,
        });
        if (options.dryRun) {
          stdout(result.diff);
          return;
        }
        stdout(`added policy_packs entry ${JSON.stringify(result.name)} to ${result.path}\n`);
      },
    );

  packCmd
    .command("remove <name>")
    .description(
      "Remove a policy_packs entry. Refuses without --force when applied state " +
        "is recorded in .last-apply.",
    )
    .option("--config <path>", "manifest path (default: ~/.harness/harness.yaml; legacy fallback ~/.claude/harness.yaml)")
    .option("--dry-run", "print the unified diff and exit without writing")
    .option(
      "--force",
      "remove the manifest entry AND clean up the on-disk pack files + .last-apply state",
    )
    .action(
      async (
        name: string,
        options: { config?: string; dryRun?: boolean; force?: boolean },
      ) => {
        refuseEmptyPathOption(options.config, "--config", MANIFEST_FALLBACK);
        const result = await packRemove(name, {
          configPath: options.config,
          dryRun: options.dryRun,
          force: options.force,
        });
        if (result.cleanedFiles.length > 0) {
          stderr(
            `(forced cleanup — removed ${result.cleanedFiles.length} pack file(s) and pruned .last-apply)\n`,
          );
        }
        if (options.dryRun) {
          stdout(result.diff);
          return;
        }
        stdout(`removed policy_packs entry ${JSON.stringify(result.name)} from ${result.path}\n`);
      },
    );

  // `harness pack reseed <name>` (task 68b9ad9c): pull the shipped
  // builtin template's config.ux into an already-
  // installed manifest. Explicit-only, mirroring add/remove — never
  // invoked by `apply`, so an upgrade never silently rewrites an
  // operator's deliberate ux customisation. Paired with the `harness
  // doctor` divergence warning (src/policy-packs/ux-drift-check.ts).
  packCmd
    .command("reseed <name>")
    .description(
      "Pull the shipped builtin template's config.ux for <name> into " +
        "the manifest, preserving other config keys (protected_branches, ...). No-op if " +
        "already up to date. See `harness doctor` for a divergence warning.",
    )
    .option("--config <path>", "manifest path (default: ~/.harness/harness.yaml; legacy fallback ~/.claude/harness.yaml)")
    .option("--dry-run", "print the unified diff and exit without writing")
    .action(
      async (name: string, options: { config?: string; dryRun?: boolean }) => {
        refuseEmptyPathOption(options.config, "--config", MANIFEST_FALLBACK);
        const result = await packReseed(name, {
          configPath: options.config,
          dryRun: options.dryRun,
        });
        if (result.fieldsChanged.length === 0) {
          stdout(
            `policy_packs entry ${JSON.stringify(result.name)} already matches the shipped template; nothing to reseed.\n`,
          );
          return;
        }
        if (options.dryRun) {
          stdout(result.diff);
          return;
        }
        stdout(
          `reseeded ${result.fieldsChanged.map((f) => `config.${f}`).join(", ")} for policy_packs entry ${JSON.stringify(result.name)} in ${result.path}\n`,
        );
      },
    );

  // `harness pack hook` runtime sub-tree (Phase 6 #4): wired by pack hook
  // contributions in settings.json; reads tool-event JSON from stdin and
  // emits Claude Code deny JSON on block.
  const packHookCmd = packCmd
    .command("hook")
    .description("Pack runtime hook entrypoints (called by Claude Code via settings.json)");

  packHookCmd
    .command("branch-protection")
    .description(
      "PreToolUse blocker for the branch-protection pack: read tool-event JSON from stdin, ask git " +
        "(`git -C <dir> symbolic-ref -q HEAD`) for the branch of every directory the call writes into, " +
        "and refuse when git names a protected branch or cannot answer. Claude Code gets a JSON deny " +
        "envelope on stdout; `--runtime codex` exits 2 with the reason on stderr.",
    )
    .option("--config <path>", "manifest path (default: ~/.harness/harness.yaml; legacy fallback ~/.claude/harness.yaml)")
    .option("--project <name>", "apply per-project overrides")
    .option("--cwd <path>", "override cwd resolution (default: stdin event.cwd then process.cwd())")
    .option("--runtime <name>", "block contract: claude-code (default) or codex")
    .action(async (options: {
      config?: string;
      project?: string;
      cwd?: string;
      runtime?: string;
    }, command: Command) => {
      const cliOpts: Parameters<typeof runPackHookBranchProtectionCli>[0] = {};
      // An empty path is passed on, so the hook refuses it with its own exit 2.
      if (options.config !== undefined) cliOpts.configPath = options.config;
      if (options.project) cliOpts.project = options.project;
      if (options.cwd !== undefined) cliOpts.cwd = options.cwd;
      if (options.runtime !== undefined) cliOpts.runtime = options.runtime;
      cliOpts.unreadArguments = command.args;
      const result = await runPackHookBranchProtectionCli(cliOpts);
      if (result.exitCode !== 0) {
        throw new HarnessExitError("", result.exitCode);
      }
    });

  packHookCmd
    .command("merge-guard")
    .description(
      "PreToolUse blocker for shell calls: read tool-event JSON from stdin and refuse a command that merges a " +
        "pull request past the repository's rules (`gh pr merge --admin`, or a direct call of the merge endpoint " +
        "through `gh api`). Claude Code gets a JSON deny envelope on stdout; `--runtime codex` exits 2 with the " +
        "reason on stderr.",
    )
    .option("--config <path>", "manifest path (default: ~/.harness/harness.yaml; legacy fallback ~/.claude/harness.yaml)")
    .option("--project <name>", "apply per-project overrides")
    .option("--runtime <name>", "block contract: claude-code (default) or codex")
    .action(async (options: { config?: string; project?: string; runtime?: string }, command: Command) => {
      const { exitCode } = await runPackHookMergeGuardCli({
        ...(options.config !== undefined ? { configPath: options.config } : {}),
        ...(options.project ? { project: options.project } : {}),
        ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
        unreadArguments: command.args,
      });
      if (exitCode !== 0) throw new HarnessExitError("", exitCode);
    });

  packCmd
    .command("list")
    .description("Print policy_packs entries as a flat table or JSON.")
    .option("--config <path>", "manifest path (default: ~/.harness/harness.yaml; legacy fallback ~/.claude/harness.yaml)")
    .option("--project <name>", "apply per-project overrides")
    .option("--enabled-only", "skip entries with enabled: false")
    .option("--json", "emit JSON array instead of an aligned text table")
    .action(
      (options: {
        config?: string;
        project?: string;
        enabledOnly?: boolean;
        json?: boolean;
      }) => {
        refuseEmptyPathOption(options.config, "--config", MANIFEST_FALLBACK);
        const result = packList({
          ...(options.config !== undefined ? { configPath: options.config } : {}),
          ...(options.project !== undefined ? { project: options.project } : {}),
          ...(options.enabledOnly === true ? { enabledOnly: true } : {}),
          ...(options.json === true ? { json: true } : {}),
        });
        stdout(result.output);
      },
    );
}
