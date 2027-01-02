// `harness uninstall` — clean teardown of a harness installation.
//
// Inventories what harness planted in `~/.claude/` (manifest, lock,
// generated tree, hook groups in settings.json, mcpServers entries it
// owns, and any settings.json.pre-harness-<TS> backups left by the
// operator's manual rollback recipe) and, with `--apply`, removes them.
//
// Reversibility (mirrors `gate disable`):
//   - A present `harness.yaml` is copied to
//     `harness.yaml.bak.uninstall.<ISO>` (same stamp as the settings
//     backup, exclusive create, mode `0600`) as the FIRST write of
//     `--apply` / `--restore-from`, before any settings or filesystem
//     change, so a hand-written manifest is never destroyed without a
//     copy beside it.
//   - Pre-mutation `settings.json` is backed up to
//     `settings.json.bak.uninstall.<ISO>`.
//   - A snapshot of removed hook groups + mcpServers entries lands at
//     `harness.uninstall.<ISO>.json` next to settings.json.
//   - Settings.json is mutated atomically AFTER backup + snapshot are
//     written, so a crash mid-write leaves the operator with both an
//     intact settings.json and a complete record of what was about to be
//     removed.
//
// `--restore-from <path>` is the escape hatch when the operator has a
// `settings.json.pre-harness-<TS>` backup from when they first installed
// harness: instead of selective key removal, atomically copy that
// backup over the live file. Still writes the standard `.bak.uninstall.*`
// + snapshot so the restore is itself reversible.
//
// Out of scope (v1):
//   - Foreign hook groups (anything whose commands don't start with the
//     harness binary) are left alone — uninstall is conservative.
//   - Project-local `~/.claude.json` is read-only (we surface a warning
//     when `mcpServers.grounding-mcp` is registered there since the user
//     will want to clean it up too, but we don't touch it).
//   - `npm uninstall -g @lannguyensi/harness` is the operator's call —
//     uninstall prints a hint but doesn't shell out.
//   - The Codex config (`~/.codex/config.toml`) is read-only: uninstall
//     only detects the harness-managed hook block there (a line scan, no
//     TOML parse) and names the removal step; it never writes the file.
//
// Ownership heuristics:
//   - Hook group: every inner hook's `command` must begin with
//     `harness ` or be `npx @lannguyensi/harness ...`. Mixed groups (some
//     harness, some foreign) are left in place with a warning so we
//     never split an operator-authored group on a guess.
//   - MCP server: union of the manifest's `tools.mcp[].name` (when the
//     manifest is readable) and the canonical default `grounding-mcp`.
//     This makes uninstall correct on manifests that renamed the server
//     while still cleaning the default install path when the manifest is
//     gone or unreadable.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { atomicWriteFile, removeOwnFile } from "../../io/atomic-write.js";
import { liveBaseline, LiveFileChangedError, newFile } from "../apply/live-file.js";
import { createPrivateCopy } from "../apply/target-backup.js";
import {
  type ClaudeMcpExec,
  manualRemoveLines,
  readTopLevelMcpServers,
  removeMcpServer,
  resolveClaudeUserRegistryPath,
  resolveMcpConfigDirOverride,
  type RemoveStatus,
} from "../../io/claude-mcp.js";
import { GENERATED_DIRNAME } from "../../io/generated-dir.js";
import { asPlainHarnessCommand } from "../../policy-packs/builtin/guarded-harness-command.js";
import { resolveHomeDir as resolveHarnessStateRoot } from "../../runtime/home-dir.js";
import {
  CODEX_MANAGED_BEGIN,
  CODEX_MANAGED_END,
  CODEX_MANAGED_SOURCE_PREFIX,
  defaultCodexConfigPath,
} from "../apply/install-codex-config.js";
import { parseSettingsHooks, settingsHooksRefusal } from "../gate/snapshot.js";
import {
  backupPath,
  looksLikeUninstallSnapshot,
  type RemovedHookGroup,
  type RemovedMcpServer,
  sha256Hex,
  SNAPSHOT_VERSION,
  snapshotPath,
  type UninstallSnapshot,
} from "./snapshot.js";

const MANIFEST_BASENAME = "harness.yaml";
const LOCK_BASENAME = "harness.lock";
const SETTINGS_BASENAME = "settings.json";
const PRE_HARNESS_BACKUP_PREFIX = "settings.json.pre-harness-";
/**
 * Leftover state of the removed understanding gate that old installs
 * still carry next to the manifest: persisted reports, parse-error
 * logs, hypotheses.json. It was written by the understanding-gate Stop
 * hook and `harness approve understanding` (both removed); harness-
 * owned, so uninstall removes it (harness-discovery M2).
 */
const UNDERSTANDING_GATE_DIRNAME = ".understanding-gate";
/**
 * MCP servers harness wires by default across its bundled templates
 * (see `src/cli/init/templates.ts` + `src/cli/init/composer.ts`). Used
 * as the fallback ownership set when the manifest has been deleted
 * out-of-band and we can't enumerate `tools.mcp[].name`. Widening this
 * list catches the same entries the templates planted; narrowing it
 * would leave them stranded after manifest-less uninstall.
 */
// Exported (task init-mcp-wiring-claude-code/T-002): the init wizard's
// settings.json mcpServers migration (src/cli/init/interactive.ts) reuses
// this exact ownership list so a manifest-less/first-run migration still
// recognizes the same default set uninstall already knows about, instead
// of duplicating the list. Read-only import; uninstall's own behavior is
// unchanged.
export const DEFAULT_OWNED_MCP_SERVERS = [
  "agent-tasks",
  "codebase-oracle",
  "grounding-mcp",
] as const;
/**
 * Prefixes a hook command must start with for the group to count as
 * harness-owned. The bundled templates emit `harness ...` plain commands
 * (resolved via PATH) or, for the blocking hooks of the builtin packs, the
 * guarded line that runs one (see `asPlainHarnessCommand`); operators who hand-wired hooks
 * with an absolute path to `dist/cli/main.js` or a non-PATH binary
 * will NOT be matched here and must clean those groups themselves.
 */
const HARNESS_COMMAND_PREFIXES = ["harness ", "npx @lannguyensi/harness "] as const;

export class UninstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UninstallError";
  }
}

export interface UninstallOptions {
  /**
   * Override for the settings home `~/.claude/` (Claude Code's own
   * config dir; settings.json lives here). When set WITHOUT `stateDir`,
   * it also overrides the harness state root, preserving the historic
   * "one directory holds everything" contract tests and non-default
   * installs rely on. Falls back to `os.homedir()/.claude`.
   *
   * Also one of the two overrides that unlock the MCP-registry axis (see
   * `mcpRegistryAxisAllowed`): the `claude` CLI's user-scope registry path
   * is derived from `homeDir`, so an explicit override here is what lets a
   * test/library caller point that axis somewhere other than the real
   * `~/.claude.json` without needing `HARNESS_ALLOW_REAL_GENERATED_DIR=1`.
   */
  homeDir?: string;
  /**
   * Override for the harness state root holding harness.yaml,
   * harness.lock, harness.generated/, and the leftover
   * .understanding-gate/ of the removed gate. Defaults
   * to the shared resolver (`~/.harness/`, legacy fallback `~/.claude/`,
   * `HARNESS_HOME` env honored). Before this option existed, uninstall
   * hardcoded `~/.claude/` and silently missed everything under
   * `~/.harness/` on migrated installs (harness-discovery M2).
   */
  stateDir?: string;
  /** Override settings.json path (test injection / non-default install). */
  settingsPath?: string;
  /** Mutate when true; pure listing otherwise. */
  apply?: boolean;
  /**
   * Atomic restore from a specific backup (typically a
   * `settings.json.pre-harness-<TS>` file). Implies `apply`; mutually
   * exclusive with the standard selective-removal flow.
   */
  restoreFrom?: string;
  /** Override "now" for deterministic timestamps in tests. */
  now?: Date;
  /**
   * Injectable exec for the `claude mcp remove --scope user <name>` calls
   * uninstall makes to deregister harness-owned servers from the live
   * user-scope registry (task d6086441). Tests inject a fake; default is
   * the real CLI (see `realClaudeMcpExec` in `io/claude-mcp.ts`). Orthogonal
   * to `writeSettingsWithRemovals`: that function only ever touches the
   * dead `mcpServers` block in settings.json, never the CLI-backed registry.
   *
   * Also one of the two overrides that unlock the MCP-registry axis (see
   * `mcpRegistryAxisAllowed`): an explicit `mcpExec` guarantees no real
   * `claude` subprocess gets spawned, so it neutralizes the axis's real-
   * world risk on its own even when `homeDir` is left at its real default.
   */
  mcpExec?: ClaudeMcpExec;
  /**
   * Codex config probed (read-only) for the harness-managed hook block.
   * Same flag name as `harness apply --codex-config`. Precedence, see
   * `resolveCodexConfigPath`: this option > derived from an explicit
   * `homeDir` > the real `~/.codex/config.toml` only under
   * `HARNESS_ALLOW_REAL_GENERATED_DIR=1` > the probe is skipped.
   */
  codexConfigPath?: string;
}

export interface HookGroupRef {
  event: string;
  index: number;
  matcher: string | null;
  /** Short summary of the inner `hooks[].command` list for the listing UI. */
  description: string;
}

export interface UninstallInventory {
  /** Resolved settings home `~/.claude/` (or override). */
  homeDir: string;
  /** Resolved harness state root (default `~/.harness/`, legacy `~/.claude/`). */
  stateDir: string;
  /** Resolved settings.json path (or override). */
  settingsPath: string;
  /** `<stateDir>/harness.yaml` when present, else null. */
  manifestPath: string | null;
  /** `<stateDir>/harness.lock` when present, else null. */
  lockPath: string | null;
  /** `<stateDir>/harness.generated/` when present, else null. */
  generatedDir: string | null;
  /** `<stateDir>/.understanding-gate/` (leftover state of the removed
   *  understanding gate) when present, else null. */
  gateStateDir: string | null;
  /** Harness-owned hook groups currently in settings.json. */
  hookGroups: HookGroupRef[];
  /** Harness-owned mcpServers keys currently in settings.json. */
  mcpServers: string[];
  /** Discovered `settings.json.pre-harness-*` backups in the settings directory. */
  preHarnessBackups: string[];
  /**
   * Resolved path to the `claude` CLI's user-scope registry file (typically
   * `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json` when that env var
   * is set — see `resolveClaudeUserRegistryPath` in `io/claude-mcp.ts`).
   */
  mcpRegistryPath: string;
  /**
   * Harness-owned MCP server names (DEFAULT_OWNED_MCP_SERVERS ∪ manifest
   * `tools.mcp[].name`, same ownership rule as `mcpServers` above) that are
   * currently REGISTERED in `mcpRegistryPath` — read-only check via
   * `readTopLevelMcpServers`, populated regardless of `--apply` so the
   * dry-run listing can show what would be deregistered without executing
   * anything. Empty when `mcpRegistryReadError` is set: an unreadable
   * registry is never guessed at (D-002 analogy).
   */
  mcpRegistryServers: string[];
  /**
   * Set when `mcpRegistryPath` could not be read safely (malformed JSON,
   * `mcpServers` not an object, or a non-ENOENT read error). A missing file
   * (no registry yet) is NOT an error. When set, `mcpRegistryServers` is
   * deliberately empty and `--apply` skips deregistration entirely rather
   * than guessing which names are safe to remove.
   */
  mcpRegistryReadError: string | null;
  /**
   * Codex config the probe resolved to (`resolveCodexConfigPath`), or null
   * when the probe was skipped because no override was given and the real
   * `~/.codex` is not unlocked (a warning says so).
   */
  codexConfigPath: string | null;
  /**
   * True when `codexConfigPath` holds a harness-managed hook block (a line
   * starting with `CODEX_MANAGED_BEGIN` or `CODEX_MANAGED_SOURCE_PREFIX`).
   * Detection only: uninstall never edits that file.
   */
  codexBlockPresent: boolean;
  /**
   * True when the block carries its BEGIN fence line. False with
   * `codexBlockPresent` true means only the `Generated source` line was
   * found (the removal step is worded for that layout).
   */
  codexBlockFenced: boolean;
  /** Soft notices (e.g. project-local `~/.claude.json` registers grounding-mcp). */
  warnings: string[];
}

/** Outcome of one `claude mcp remove --scope user <name>` call made during `--apply`/`--restore-from`. */
export interface McpRegistryRemoval {
  name: string;
  status: RemoveStatus;
  message: string;
}

export type UninstallResult =
  | {
      mode: "list";
      inventory: UninstallInventory;
    }
  | {
      mode: "apply";
      inventory: UninstallInventory;
      /** Backup path (null when settings.json had nothing to remove). */
      backupPath: string | null;
      /** Snapshot path (null when no settings.json mutation was needed). */
      snapshotPath: string | null;
      /**
       * `harness.yaml.bak.uninstall.<TS>` copy taken before the first
       * write, or null when no `harness.yaml` was present (no copy, and
       * the operator sees no line about one).
       */
      manifestBackupPath: string | null;
      /** Filesystem entries removed from disk (manifest, lock, generated dir). */
      removedFiles: string[];
      /**
       * Per-name `claude mcp remove` outcome for every harness-owned,
       * currently-registered MCP server (task d6086441). Empty when there
       * were no candidates (`inventory.mcpRegistryServers` was empty) or the
       * registry couldn't be read safely (`inventory.mcpRegistryReadError`
       * set — no removal attempted). A non-"removed"/"not-found" entry here
       * is reported as a warning too (see `inventory.warnings`) but never
       * throws: settings.json cleanup can succeed independently of this.
       */
      mcpRegistryRemovals: McpRegistryRemoval[];
    }
  | {
      mode: "restore";
      inventory: UninstallInventory;
      restoredFrom: string;
      backupPath: string;
      snapshotPath: string;
      /** Same contract as the `apply` variant's field of the same name. */
      manifestBackupPath: string | null;
      /** Filesystem entries removed from disk (manifest, lock, generated dir). */
      removedFiles: string[];
      /** Same contract as the `apply` variant's field of the same name. */
      mcpRegistryRemovals: McpRegistryRemoval[];
    };

function resolveHomeDir(opts: UninstallOptions): string {
  return opts.homeDir ?? path.join(os.homedir(), ".claude");
}

/**
 * Harness state root: explicit `stateDir` > explicit `homeDir` (the
 * historic single-directory contract) > the shared resolver
 * (`~/.harness/`, legacy fallback, `HARNESS_HOME` env).
 *
 * The resolver tier carries the same seatbelt as `resolvePaths`
 * (loader.ts): uninstall is the most destructive verb in the CLI, and
 * without the guard a test (or library consumer) omitting both
 * overrides would `rmSync` the developer's real `~/.harness/` state.
 * The harness binary sets the env var before `run()`; tests don't.
 */
function resolveStateDir(opts: UninstallOptions): string {
  if (opts.stateDir !== undefined) return opts.stateDir;
  if (opts.homeDir !== undefined) return opts.homeDir;
  if (process.env["HARNESS_ALLOW_REAL_GENERATED_DIR"] !== "1") {
    throw new UninstallError(
      "uninstall refused to fall back to the real harness state root; pass { stateDir } or { homeDir } " +
        "(--state / --home on the CLI), or (for the real harness binary) set HARNESS_ALLOW_REAL_GENERATED_DIR=1",
    );
  }
  return resolveHarnessStateRoot().path;
}

/**
 * Seatbelt for the MCP-registry axis (read via `readTopLevelMcpServers` +
 * removal via `claude mcp remove`, task d6086441 review finding). The
 * registry path is DERIVED from `homeDir`, which — unlike `stateDir` — has
 * no guard of its own (`resolveHomeDir` silently falls back to the real
 * `os.homedir()/.claude`). Without this check, a caller that overrides
 * `stateDir` but omits both `homeDir` and `mcpExec` would have this axis
 * silently read AND `claude mcp remove` against the real, live
 * `~/.claude.json` — a materially bigger blast radius than an unguarded
 * file read, since it spawns a real subprocess that mutates global Claude
 * Code state.
 *
 * Mirrors `resolveStateDir`'s seatbelt, but either of TWO independent
 * overrides neutralizes the risk on its own (no strict tier order needed):
 *   - an explicit `homeDir` — the caller already controls what path the
 *     registry resolves to (same trust boundary as `resolveStateDir`'s
 *     explicit-`stateDir`/`homeDir` tiers), or
 *   - an explicit `mcpExec` — no real `claude` subprocess can be spawned
 *     regardless of what path resolves.
 * Absent both, the same env var unlocks it: `HARNESS_ALLOW_REAL_GENERATED_DIR=1`,
 * which `src/cli/main.ts` sets unconditionally before the real binary
 * runs — so production behavior is unchanged; this only blocks a test or
 * library caller that supplies neither override and forgets the flag.
 *
 * When this returns false, the axis is skipped ENTIRELY — not just the
 * remove but the read too (see the call site in `buildInventory`):
 * reporting "here's what we'd remove but won't" from a real-path read the
 * caller never opted into would be its own leak, so a blocked run reports
 * an empty `mcpRegistryServers` list plus a clear warning instead.
 */
function mcpRegistryAxisAllowed(opts: UninstallOptions): boolean {
  if (opts.homeDir !== undefined) return true;
  if (opts.mcpExec !== undefined) return true;
  return process.env["HARNESS_ALLOW_REAL_GENERATED_DIR"] === "1";
}

/**
 * Codex config path for the read-only hook-block probe: explicit
 * `codexConfigPath` > derived from an explicit `homeDir` (the Codex home
 * sits next to the Claude home, the same derivation the MCP registry path
 * uses) > the real `~/.codex/config.toml` only when
 * `HARNESS_ALLOW_REAL_GENERATED_DIR=1` (the harness binary sets it) >
 * null, meaning the probe is skipped so a test or library caller that
 * supplies no override never reads the developer's real Codex config.
 * `CODEX_HOME` is not honored, matching `harness apply`.
 */
function resolveCodexConfigPath(opts: UninstallOptions): string | null {
  if (typeof opts.codexConfigPath === "string" && opts.codexConfigPath.length > 0) {
    return opts.codexConfigPath;
  }
  if (opts.homeDir !== undefined) return defaultCodexConfigPath(path.dirname(opts.homeDir));
  if (process.env["HARNESS_ALLOW_REAL_GENERATED_DIR"] === "1") return defaultCodexConfigPath();
  return null;
}

/**
 * Whole-line scan for the harness-managed block markers. Reads through a
 * symlink, never writes. A missing file is "no block"; any other read
 * failure is a warning, never a throw, because the teardown must not fail
 * on a file it does not own.
 */
function probeCodexBlock(
  configPath: string,
  warnings: string[],
): { present: boolean; fenced: boolean } {
  let text: string;
  try {
    text = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { present: false, fenced: false };
    warnings.push(
      `could not read ${configPath}: check it for a harness-managed block by hand (${code ?? (err as Error).message})`,
    );
    return { present: false, fenced: false };
  }
  let fenced = false;
  let sourceLine = false;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith(CODEX_MANAGED_BEGIN)) fenced = true;
    else if (t.startsWith(CODEX_MANAGED_SOURCE_PREFIX)) sourceLine = true;
  }
  return { present: fenced || sourceLine, fenced };
}

/**
 * The manual teardown step for a Codex config that still holds the
 * managed block. Printed before the `npm uninstall -g` hint: with the
 * binary gone, a guarded hook line blocks every call it matches.
 */
export function codexRemovalStep(configPath: string, fenced = true): string {
  const head = `Codex: ${configPath} still holds the harness-managed hook block (uninstall does not edit that file).\n`;
  if (!fenced) {
    return (
      head +
      `  Only the \`${CODEX_MANAGED_SOURCE_PREFIX} Generated source: ...\` line was found, with no \`${CODEX_MANAGED_BEGIN}\` fence.\n` +
      `  Before \`npm uninstall -g @lannguyensi/harness\`, delete that line and the harness hook tables (\`[[hooks.<Event>]]\`)\n` +
      `  that follow it, keep any hook tables you wrote yourself, then restart Codex.\n`
    );
  }
  return (
    head +
    `  Before \`npm uninstall -g @lannguyensi/harness\`, delete the \`${CODEX_MANAGED_SOURCE_PREFIX} Generated source: ...\` line\n` +
    `  and every line from \`${CODEX_MANAGED_BEGIN}\` through \`${CODEX_MANAGED_END}\`, then restart Codex.\n`
  );
}

/** The stderr line for apply and restore when the Codex block is still present. */
export function codexBlockWarning(configPath: string): string {
  return (
    `${configPath} still holds a harness-managed Codex hook block; remove it by hand before ` +
    "`npm uninstall -g @lannguyensi/harness`, or its guarded hook lines will block every Codex call they match."
  );
}

function resolveSettingsPath(opts: UninstallOptions, homeDir: string): string {
  if (typeof opts.settingsPath === "string" && opts.settingsPath.length > 0) {
    return opts.settingsPath;
  }
  return path.join(homeDir, SETTINGS_BASENAME);
}

interface ParsedSettings {
  /** The bytes read; settings.json is rewritten only while it still holds them. */
  bytes: Buffer;
  raw: string;
  obj: Record<string, unknown>;
  /** `hooks` block with each event's group array copied; no `hooks` key reads as no groups at all (the empty record). */
  hooks: Record<string, unknown[]>;
  mcpServers: Record<string, unknown> | null;
}

/**
 * Read + parse settings.json. Refuses to operate on malformed shapes (the
 * `hooks` field goes through the one shared `parseSettingsHooks` walk the gate
 * and the doctor use) so a broken file is surfaced rather than silently
 * overwritten with "something cleaner". Returns null when the file simply
 * doesn't exist (nothing to clean up; not an error).
 */
function readSettings(settingsPath: string): ParsedSettings | null {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(settingsPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new UninstallError(
      `cannot read ${settingsPath}: ${(err as Error).message}`,
    );
  }
  const raw = bytes.toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new UninstallError(
      `${settingsPath} is not valid JSON (${(err as Error).message}); refusing to operate. ` +
        `Fix the file by hand or restore from a backup before re-running.`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UninstallError(`${settingsPath} is not a JSON object; refusing to operate.`);
  }
  const obj = parsed as Record<string, unknown>;

  // One shared walk of the `hooks` field (the same parser `gate enable`,
  // `gate disable` and the doctor read): a `hooks` key that is absent is its
  // "no groups at all" case, which is all this verb ever made of it (no owned
  // group to remove, so no rewrite of settings.json at all); the two failure
  // reasons become this verb's own error with its own message.
  const parsedHooks = parseSettingsHooks(obj);
  if (!parsedHooks.ok) throw new UninstallError(settingsHooksRefusal(settingsPath, parsedHooks));
  const hooks = parsedHooks.hooks;

  let mcpServers: Record<string, unknown> | null = null;
  const rawMcp = obj["mcpServers"];
  if (rawMcp !== undefined) {
    if (rawMcp === null || typeof rawMcp !== "object" || Array.isArray(rawMcp)) {
      throw new UninstallError(
        `${settingsPath} \`mcpServers\` field is not an object; refusing to operate.`,
      );
    }
    mcpServers = rawMcp as Record<string, unknown>;
  }

  return { bytes, raw, obj, hooks, mcpServers };
}

function isHarnessOwnedCommand(command: string): boolean {
  // The guarded line this release writes for a blocking hook and the bare
  // `harness ...` line earlier releases wrote are both harness-owned, so an
  // uninstall after an upgrade (or without one) removes either.
  const plain = asPlainHarnessCommand(command);
  return HARNESS_COMMAND_PREFIXES.some((p) => plain.startsWith(p));
}

/**
 * A hook group is harness-owned iff every inner hook's command is a
 * harness invocation. Mixed groups are left in place with a warning —
 * splitting a group on a guess risks corrupting an operator-authored
 * composite hook.
 */
function classifyHookGroup(group: unknown): "owned" | "foreign" | "mixed" | "malformed" {
  if (group === null || typeof group !== "object" || Array.isArray(group)) return "malformed";
  const inner = (group as Record<string, unknown>)["hooks"];
  if (!Array.isArray(inner) || inner.length === 0) return "foreign";
  let ownedCount = 0;
  let foreignCount = 0;
  for (const h of inner) {
    if (h === null || typeof h !== "object" || Array.isArray(h)) return "malformed";
    const cmd = (h as Record<string, unknown>)["command"];
    if (typeof cmd !== "string") return "malformed";
    if (isHarnessOwnedCommand(cmd)) ownedCount++;
    else foreignCount++;
  }
  if (ownedCount > 0 && foreignCount === 0) return "owned";
  if (ownedCount === 0) return "foreign";
  return "mixed";
}

function groupMatcher(group: unknown): string | null {
  if (group === null || typeof group !== "object" || Array.isArray(group)) return null;
  const m = (group as Record<string, unknown>)["matcher"];
  return typeof m === "string" ? m : null;
}

function summarizeGroup(group: unknown): string {
  if (group === null || typeof group !== "object" || Array.isArray(group)) return "<malformed>";
  const inner = Array.isArray((group as Record<string, unknown>)["hooks"])
    ? ((group as Record<string, unknown>)["hooks"] as unknown[])
    : [];
  const cmds: string[] = [];
  for (const h of inner) {
    if (h !== null && typeof h === "object" && !Array.isArray(h)) {
      const cmd = (h as Record<string, unknown>)["command"];
      if (typeof cmd === "string") cmds.push(cmd);
    }
  }
  if (cmds.length === 0) return "<no commands>";
  return cmds.map((c) => (c.length > 80 ? `${c.slice(0, 77)}...` : c)).join("; ");
}

/**
 * Best-effort read of the manifest's `tools.mcp[].name` list. The
 * manifest may be absent (user deleted it), malformed, or just missing
 * the mcp section — all return an empty list. We never throw from this:
 * uninstall's job is to clean up, and a broken manifest is not a reason
 * to refuse to remove the entries we already know about.
 */
function manifestMcpNames(manifestPath: string | null): string[] {
  if (manifestPath === null) return [];
  let raw: string;
  try {
    // Only a regular file is read: a FIFO would block the read. A
    // non-regular manifest is not a manifest to parse (its ownership set
    // is unknown, same as an unreadable one), and the copy step names the
    // file-type refusal there.
    if (!fs.statSync(manifestPath).isFile()) return [];
    raw = fs.readFileSync(manifestPath, "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const tools = (parsed as Record<string, unknown>)["tools"];
  if (tools === null || typeof tools !== "object" || Array.isArray(tools)) return [];
  const mcp = (tools as Record<string, unknown>)["mcp"];
  if (!Array.isArray(mcp)) return [];
  const names: string[] = [];
  for (const entry of mcp) {
    if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      const name = (entry as Record<string, unknown>)["name"];
      if (typeof name === "string" && name.length > 0) names.push(name);
    }
  }
  return names;
}

function listPreHarnessBackups(settingsDir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(settingsDir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const n of names) {
    if (n.startsWith(PRE_HARNESS_BACKUP_PREFIX)) {
      out.push(path.join(settingsDir, n));
    }
  }
  return out.sort();
}

/**
 * Collect harness-owned hook group refs, plus warnings for mixed groups
 * (groups we won't touch but whose presence the operator should know
 * about so they can split them by hand if desired).
 */
function collectOwnedHookGroups(
  hooks: Record<string, unknown[]>,
  warnings: string[],
): HookGroupRef[] {
  const out: HookGroupRef[] = [];
  for (const event of Object.keys(hooks).sort()) {
    const groups = hooks[event] ?? [];
    groups.forEach((group, index) => {
      const verdict = classifyHookGroup(group);
      if (verdict === "owned") {
        out.push({
          event,
          index,
          matcher: groupMatcher(group),
          description: summarizeGroup(group),
        });
        return;
      }
      if (verdict === "mixed") {
        warnings.push(
          `hooks.${event}[${index}] is a mixed group (harness + foreign commands); leaving in place. ` +
            `Split it manually if you want the harness commands removed.`,
        );
      }
    });
  }
  return out;
}

function ownedMcpServerNames(
  mcp: Record<string, unknown> | null,
  manifestPath: string | null,
): string[] {
  if (mcp === null) return [];
  const owned = new Set<string>(DEFAULT_OWNED_MCP_SERVERS);
  for (const n of manifestMcpNames(manifestPath)) owned.add(n);
  const present: string[] = [];
  for (const name of Object.keys(mcp).sort()) {
    if (owned.has(name)) present.push(name);
  }
  return present;
}

function existsOrNull(p: string): string | null {
  try {
    fs.accessSync(p);
    return p;
  } catch {
    return null;
  }
}

function probeProjectLocalClaudeJson(warnings: string[], homeDir: string): void {
  // The user's `~/.claude.json` (note: NOT under `~/.claude/`) is where
  // Claude Code records project-level config — including mcpServers
  // registered with `claude mcp add`. Harness never writes there, but
  // if the user followed an earlier walkthrough that wired
  // `grounding-mcp` project-level, it sits silently after uninstall and
  // keeps the binary on the spawn list. We surface a hint but never
  // touch the file: it's user-owned territory.
  const projectLocal = path.join(path.dirname(homeDir), ".claude.json");
  let raw: string;
  try {
    raw = fs.readFileSync(projectLocal, "utf8");
  } catch {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const stack: unknown[] = [parsed];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== "object" || Array.isArray(node)) continue;
    const obj = node as Record<string, unknown>;
    const mcp = obj["mcpServers"];
    if (mcp !== null && typeof mcp === "object" && !Array.isArray(mcp)) {
      for (const name of Object.keys(mcp as Record<string, unknown>)) {
        if (
          (DEFAULT_OWNED_MCP_SERVERS as readonly string[]).includes(name) ||
          name === "agent-grounding"
        ) {
          warnings.push(
            `~/.claude.json registers mcpServers.${name} project-level; uninstall does not touch ` +
              `that file. Run \`claude mcp remove ${name}\` to clean it up if you no longer need ` +
              `the binary on the spawn list.`,
          );
        }
      }
    }
    for (const v of Object.values(obj)) {
      if (v !== null && typeof v === "object") stack.push(v);
    }
  }
}

function buildInventory(opts: UninstallOptions): {
  inventory: UninstallInventory;
  parsed: ParsedSettings | null;
} {
  const homeDir = resolveHomeDir(opts);
  const stateDir = resolveStateDir(opts);
  const settingsPath = resolveSettingsPath(opts, homeDir);

  const manifestPath = existsOrNull(path.join(stateDir, MANIFEST_BASENAME));
  const lockPath = existsOrNull(path.join(stateDir, LOCK_BASENAME));
  const generatedDir = existsOrNull(path.join(stateDir, GENERATED_DIRNAME));
  const gateStateDir = existsOrNull(path.join(stateDir, UNDERSTANDING_GATE_DIRNAME));

  const warningsEarly: string[] = [];
  // When the state root came from the shared resolver (real-binary path:
  // both overrides absent), probe the non-selected default root too. A
  // half-migrated install carries residue in the other root (e.g. the
  // leftover `~/.claude/.understanding-gate/` of the removed gate next
  // to an active `~/.harness/`),
  // and silently tearing down only one root is how the M2 blindness
  // recurs in mirrored form.
  if (opts.stateDir === undefined && opts.homeDir === undefined) {
    const userHome = os.homedir();
    for (const otherRoot of [path.join(userHome, ".harness"), path.join(userHome, ".claude")]) {
      if (path.resolve(otherRoot) === path.resolve(stateDir)) continue;
      const residue = [
        MANIFEST_BASENAME,
        LOCK_BASENAME,
        GENERATED_DIRNAME,
        UNDERSTANDING_GATE_DIRNAME,
      ].filter((name) => fs.existsSync(path.join(otherRoot, name)));
      if (residue.length > 0) {
        warningsEarly.push(
          `harness state also present under ${otherRoot} (${residue.join(", ")}); ` +
            `this run only tears down ${stateDir}. Re-run with --state ${otherRoot} to clean it too.`,
        );
      }
    }
  }

  const parsed = readSettings(settingsPath);
  const warnings: string[] = [...warningsEarly];
  const hookGroups = collectOwnedHookGroups(parsed?.hooks ?? {}, warnings);
  const mcpServers = ownedMcpServerNames(parsed?.mcpServers ?? null, manifestPath);
  const preHarnessBackups = listPreHarnessBackups(path.dirname(settingsPath));

  probeProjectLocalClaudeJson(warnings, homeDir);

  // Read-only check against the LIVE `claude` CLI registry (task
  // d6086441): which harness-owned names are actually registered there.
  // Populated regardless of --apply so the dry-run listing shows planned
  // deregistrations without executing anything (D-105). An unreadable
  // registry never guesses — mcpRegistryServers stays empty and a warning
  // is surfaced instead (D-002 analogy, same rule `ensureMcpServers`'s GC
  // pass applies).
  //
  // Seatbelt (review finding): only enter this axis at all — read
  // included — when `mcpRegistryAxisAllowed` says it's safe to. See that
  // function's doc for the full rationale; the short version is that the
  // registry path is derived from `homeDir`, which has no guard of its
  // own, and this axis's remove step is a real subprocess spawn, not just
  // a file read.
  const mcpRegistryPath = resolveClaudeUserRegistryPath({ homeDir });
  let mcpRegistryServers: string[] = [];
  let mcpRegistryReadError: string | null = null;
  if (mcpRegistryAxisAllowed(opts)) {
    const registryRead = readTopLevelMcpServers(mcpRegistryPath);
    mcpRegistryReadError = registryRead.error;
    mcpRegistryServers =
      mcpRegistryReadError === null ? ownedMcpServerNames(registryRead.servers, manifestPath) : [];
    if (mcpRegistryReadError !== null) {
      warnings.push(
        `could not read the claude CLI user-scope MCP registry at ${mcpRegistryPath} ` +
          `(${mcpRegistryReadError}); skipping automatic deregistration there. Check the file and, ` +
          "if needed, remove harness-owned servers yourself with `claude mcp remove --scope user <name>`.",
      );
    }
  } else {
    warnings.push(
      `skipped the claude CLI user-scope MCP registry check at ${mcpRegistryPath}: no explicit ` +
        "--home override and no injected exec, so this run can't tell whether that path is safe to " +
        "touch. Re-run with --home <path>, or (for the real harness binary) set " +
        "HARNESS_ALLOW_REAL_GENERATED_DIR=1, to include harness-owned MCP servers in this teardown; " +
        "otherwise check/clean it yourself with `claude mcp list` / " +
        "`claude mcp remove --scope user <name>`.",
    );
  }

  const codexConfigPath = resolveCodexConfigPath(opts);
  let codexBlockPresent = false;
  let codexBlockFenced = false;
  if (codexConfigPath === null) {
    warnings.push(
      "skipped the Codex hook block check: no --codex-config or --home override, so this run can't " +
        "tell whether ~/.codex/config.toml is safe to read. Re-run with --codex-config <path>, or (for " +
        "the real harness binary) set HARNESS_ALLOW_REAL_GENERATED_DIR=1.",
    );
  } else {
    ({ present: codexBlockPresent, fenced: codexBlockFenced } = probeCodexBlock(
      codexConfigPath,
      warnings,
    ));
  }

  return {
    inventory: {
      homeDir,
      stateDir,
      settingsPath,
      manifestPath,
      lockPath,
      generatedDir,
      gateStateDir,
      hookGroups,
      mcpServers,
      preHarnessBackups,
      mcpRegistryPath,
      mcpRegistryServers,
      mcpRegistryReadError,
      codexConfigPath,
      codexBlockPresent,
      codexBlockFenced,
      warnings,
    },
    parsed,
  };
}

/** A manifest is copied and removed only when it is one: reading a FIFO would block. */
export function isRegularFile(filePath: string): boolean {
  return fs.statSync(filePath).isFile();
}

/**
 * After the manifest copy exists, an error names it: the manifest may be gone
 * by then, and the copy is the way back.
 */
async function namingManifestCopy<T>(manifestBackup: string | null, teardown: () => Promise<T>): Promise<T> {
  try {
    return await teardown();
  } catch (err) {
    if (manifestBackup !== null && err instanceof Error) {
      err.message = `${err.message} (the manifest was copied to ${manifestBackup})`;
    }
    throw err;
  }
}

/**
 * Backup, then the record of the change, then settings.json. A write refused
 * because settings.json changed since it was read removes the record again:
 * it would describe a change that did not happen.
 */
function replaceSettings(
  parsed: ParsedSettings,
  settingsPath: string,
  next: string,
  backup: string,
  snapPath: string,
  snapshot: UninstallSnapshot,
): void {
  // Backup BEFORE we touch the live file. A failure here aborts cleanly.
  atomicWriteFile(backup, parsed.raw);
  // Snapshot lands BEFORE the live rewrite (same ordering rationale as
  // `gate disable`: snapshot is the reversibility insurance).
  const record = atomicWriteFile(snapPath, `${JSON.stringify(snapshot, null, 2)}\n`, newFile(snapPath));
  try {
    atomicWriteFile(settingsPath, next, { baseline: liveBaseline(settingsPath, parsed.bytes) });
  } catch (err) {
    if (err instanceof LiveFileChangedError) removeOwnFile(record);
    throw err;
  }
}

/**
 * Copy a present `harness.yaml` to `harness.yaml.bak.uninstall.<TS>` beside
 * it (the settings-backup naming, same injectable clock) as the FIRST write
 * of `--apply` / `--restore-from`, so a hand-written manifest is never
 * destroyed without a copy beside it. Returns null when no manifest was
 * present (no copy, and no line about one in the output).
 *
 * The copy is byte-for-byte, mode `0600` whatever the original's mode is (a
 * manifest can hold the env values of MCP servers), and an exclusive create
 * (`createPrivateCopy`), so a file, directory or planted symlink already at
 * the backup name makes the write fail instead of being overwritten or
 * followed, and a second uninstall in the same second never clobbers an
 * earlier copy. The copy is read through a symlinked manifest
 * (its current bytes are what removal destroys) but sits beside the link,
 * mirroring `backupTargetBeforeOverwrite` (`src/cli/apply/target-backup.ts`).
 *
 * A manifest that is not a regular file is refused before it is read (a FIFO
 * would block); a copy that cannot be written aborts here, before any
 * settings or filesystem change, so a failure leaves everything intact.
 * Both failures throw an `UninstallError`, the same error this verb's other
 * failures use (mapped to its exit code at the register site).
 */
function copyManifestAside(manifestPath: string | null, now: Date): string | null {
  if (manifestPath === null) return null;
  let bytes: Buffer;
  try {
    if (!isRegularFile(manifestPath)) {
      throw new UninstallError(
        `${manifestPath} is not a regular file; refusing to copy or remove it. ` +
          `Nothing was torn down; fix the manifest by hand and re-run.`,
      );
    }
    bytes = fs.readFileSync(manifestPath);
  } catch (err) {
    if (err instanceof UninstallError) throw err;
    throw new UninstallError(
      `cannot read ${manifestPath} to copy it aside before removing it: ${(err as Error).message}`,
    );
  }
  const dest = backupPath(manifestPath, now);
  try {
    createPrivateCopy(dest, bytes);
  } catch (err) {
    throw new UninstallError(
      `cannot write the manifest copy ${dest} (${(err as Error).message}); ` +
        `${manifestPath} was not removed and nothing else was torn down.`,
    );
  }
  return dest;
}

function removeFilesystemArtefacts(inventory: UninstallInventory): string[] {
  const removed: string[] = [];
  for (const p of [inventory.manifestPath, inventory.lockPath]) {
    if (p === null) continue;
    try {
      fs.unlinkSync(p);
      removed.push(p);
    } catch (err) {
      throw new UninstallError(`failed to remove ${p}: ${(err as Error).message}`);
    }
  }
  if (inventory.generatedDir !== null) {
    try {
      fs.rmSync(inventory.generatedDir, { recursive: true, force: true });
      removed.push(inventory.generatedDir);
    } catch (err) {
      throw new UninstallError(
        `failed to remove ${inventory.generatedDir}: ${(err as Error).message}`,
      );
    }
  }
  // Leftover state of the removed understanding gate; old installs
  // still have the directory, so the teardown still removes it.
  if (inventory.gateStateDir !== null) {
    try {
      fs.rmSync(inventory.gateStateDir, { recursive: true, force: true });
      removed.push(inventory.gateStateDir);
    } catch (err) {
      throw new UninstallError(
        `failed to remove ${inventory.gateStateDir}: ${(err as Error).message}`,
      );
    }
  }
  return removed;
}

function writeSettingsWithRemovals(
  parsed: ParsedSettings,
  inventory: UninstallInventory,
  now: Date,
): {
  backupPath: string;
  snapshotPath: string;
  removedHookGroups: RemovedHookGroup[];
  removedMcpServers: RemovedMcpServer[];
} {
  const removedHookGroups: RemovedHookGroup[] = [];
  // Null-prototype, like `parseSettingsHooks`: a kept `__proto__` event must
  // stay an own key of this map so it survives into the settings.json written.
  const keptHooks: Record<string, unknown[]> = Object.create(null) as Record<string, unknown[]>;

  const ownedRefs = new Set(
    inventory.hookGroups.map((g) => `${g.event}\u0000${g.index}`),
  );

  for (const event of Object.keys(parsed.hooks).sort()) {
    const groups = parsed.hooks[event] ?? [];
    const kept: unknown[] = [];
    groups.forEach((group, index) => {
      if (ownedRefs.has(`${event}\u0000${index}`)) {
        removedHookGroups.push({ event, index, group });
      } else {
        kept.push(group);
      }
    });
    if (kept.length > 0) keptHooks[event] = kept;
  }

  const removedMcpServers: RemovedMcpServer[] = [];
  const keptMcpServers: Record<string, unknown> = {};
  if (parsed.mcpServers !== null) {
    const ownedMcp = new Set(inventory.mcpServers);
    for (const name of Object.keys(parsed.mcpServers)) {
      if (ownedMcp.has(name)) {
        removedMcpServers.push({ name, spec: parsed.mcpServers[name] });
      } else {
        keptMcpServers[name] = parsed.mcpServers[name];
      }
    }
  }

  const beforeSha = sha256Hex(parsed.raw);
  const backup = backupPath(inventory.settingsPath, now);
  const snapPath = snapshotPath(inventory.settingsPath, now);

  const newObj: Record<string, unknown> = { ...parsed.obj };
  if (Object.keys(keptHooks).length === 0) {
    delete newObj["hooks"];
  } else {
    newObj["hooks"] = keptHooks;
  }
  if (Object.keys(keptMcpServers).length === 0) {
    delete newObj["mcpServers"];
  } else {
    newObj["mcpServers"] = keptMcpServers;
  }
  const newSettings = `${JSON.stringify(newObj, null, 2)}\n`;
  const afterSha = sha256Hex(newSettings);

  const snapshot: UninstallSnapshot = {
    version: SNAPSHOT_VERSION,
    createdAt: now.toISOString(),
    settingsPath: inventory.settingsPath,
    settingsBackupPath: backup,
    settingsBeforeSha256: beforeSha,
    settingsAfterSha256: afterSha,
    removedHookGroups,
    removedMcpServers,
  };

  replaceSettings(parsed, inventory.settingsPath, newSettings, backup, snapPath, snapshot);

  return { backupPath: backup, snapshotPath: snapPath, removedHookGroups, removedMcpServers };
}

function writeRestoreSnapshot(
  parsed: ParsedSettings,
  inventory: UninstallInventory,
  restoreSource: string,
  restoredContent: string,
  now: Date,
): { backupPath: string; snapshotPath: string } {
  const beforeSha = sha256Hex(parsed.raw);
  const afterSha = sha256Hex(restoredContent);
  const backup = backupPath(inventory.settingsPath, now);
  const snapPath = snapshotPath(inventory.settingsPath, now);

  // Inventory the would-be removals so the snapshot still records what
  // was overwritten, even though the restore is wholesale.
  const removedHookGroups: RemovedHookGroup[] = [];
  for (const event of Object.keys(parsed.hooks).sort()) {
    const groups = parsed.hooks[event] ?? [];
    groups.forEach((group, index) => {
      if (classifyHookGroup(group) === "owned") {
        removedHookGroups.push({ event, index, group });
      }
    });
  }
  const removedMcpServers: RemovedMcpServer[] = [];
  if (parsed.mcpServers !== null) {
    const ownedMcp = new Set(inventory.mcpServers);
    for (const name of Object.keys(parsed.mcpServers).sort()) {
      if (ownedMcp.has(name)) {
        removedMcpServers.push({ name, spec: parsed.mcpServers[name] });
      }
    }
  }

  const snapshot: UninstallSnapshot & { restoredFrom: string } = {
    version: SNAPSHOT_VERSION,
    createdAt: now.toISOString(),
    settingsPath: inventory.settingsPath,
    settingsBackupPath: backup,
    settingsBeforeSha256: beforeSha,
    settingsAfterSha256: afterSha,
    removedHookGroups,
    removedMcpServers,
    restoredFrom: restoreSource,
  };

  replaceSettings(parsed, inventory.settingsPath, restoredContent, backup, snapPath, snapshot);

  return { backupPath: backup, snapshotPath: snapPath };
}

/**
 * `claude mcp remove --scope user <name>` every candidate in
 * `inventory.mcpRegistryServers` (task d6086441). Orthogonal to
 * `writeSettingsWithRemovals`/`writeRestoreSnapshot`: this mutates the
 * CLI-backed registry, not settings.json, and a failure here never blocks
 * or unwinds the settings.json work — the two have independent
 * failure/rollback semantics by design (D-105). Returns `[]` without
 * spawning anything when there are no candidates or the registry couldn't
 * be read safely (`inventory.mcpRegistryReadError` set) — same "never
 * guess" rule `ensureMcpServers`'s GC pass applies.
 *
 * `configDir` (batch19/T-005-R2, Fix 3, review round 2 — task fb3e4dce):
 * `inventory.mcpRegistryPath` is derived from `opts.homeDir` (via
 * `resolveClaudeUserRegistryPath` in `buildInventory`), the same input
 * `ensureMcpServers` threads through `resolveMcpConfigDirOverride` on the
 * `init` side. Before this fix, a REAL `claude mcp remove` spawned here
 * under a non-default `--home` mutated the OS-default `~/.claude.json`
 * (plain `process.env` inheritance, no override) instead of the file
 * `inventory.mcpRegistryServers` was actually read from — the same
 * init/uninstall asymmetry Fix 2 closed on the `init` side, left open
 * here. `resolveMcpConfigDirOverride({ homeDir: opts.homeDir })` mirrors
 * `ensureMcpServers`'s own call exactly (same corrected semantics: no
 * override at all on the pure default resolution).
 */
async function removeRegisteredMcpServers(
  inventory: UninstallInventory,
  opts: UninstallOptions,
): Promise<McpRegistryRemoval[]> {
  if (inventory.mcpRegistryReadError !== null) return [];
  if (inventory.mcpRegistryServers.length === 0) return [];
  const callOpts = {
    ...(opts.mcpExec ? { exec: opts.mcpExec } : {}),
    configDir: resolveMcpConfigDirOverride({ homeDir: opts.homeDir }),
  };
  const results: McpRegistryRemoval[] = [];
  for (const name of inventory.mcpRegistryServers) {
    const r = await removeMcpServer(name, callOpts);
    results.push({ name, status: r.status, message: r.message });
  }
  return results;
}

/**
 * Append one warning entry per line (mutating `inventory.warnings` in
 * place: header, one line per server, the "Remove them yourself:" line,
 * one line per manual command) when one or more
 * `removeRegisteredMcpServers` calls didn't end in "removed"/
 * "not-found" - covers `cli-missing` (D-001 pattern: warn +
 * copy-pasteable commands, never a hard fail) as well as any other
 * non-fatal outcome (timeout, genuine error). No-op when every candidate
 * succeeded. Never one joined string: each entry prints as its own
 * escaped `warning:` line, and a server name carrying a newline stays
 * ONE entry, so the print-site escaping turns that newline into visible
 * `\uXXXX` text inside its own line instead of a forged second line.
 */
function appendMcpRegistryWarnings(
  inventory: UninstallInventory,
  removals: McpRegistryRemoval[],
): void {
  const problems = removals.filter((r) => r.status !== "removed" && r.status !== "not-found");
  if (problems.length === 0) return;
  inventory.warnings.push(
    `could not deregister ${problems.length} harness-owned MCP server(s) from the user-scope ` +
      `registry (${inventory.mcpRegistryPath}) via \`claude mcp remove\`:`,
    ...problems.map((r) => `  ${r.name}: ${r.status} — ${r.message || "(no message)"}`),
    "Remove them yourself:",
    ...manualRemoveLines(problems.map((r) => r.name)).map((l) => `  ${l}`),
  );
}

export async function uninstall(opts: UninstallOptions = {}): Promise<UninstallResult> {
  const { inventory, parsed } = buildInventory(opts);
  const apply = opts.apply === true || typeof opts.restoreFrom === "string";

  if (!apply) {
    return { mode: "list", inventory };
  }

  const now = opts.now ?? new Date();

  if (typeof opts.restoreFrom === "string" && opts.restoreFrom.length > 0) {
    const restoreFrom = opts.restoreFrom;
    let restored: string;
    try {
      restored = fs.readFileSync(opts.restoreFrom, "utf8");
    } catch (err) {
      throw new UninstallError(
        `cannot read restore source ${opts.restoreFrom}: ${(err as Error).message}`,
      );
    }
    // Validate restore source: must be a JSON object. Avoids silently
    // overwriting settings.json with a corrupt file the operator picked
    // off disk.
    try {
      const parsedRestore: unknown = JSON.parse(restored);
      if (
        parsedRestore === null ||
        typeof parsedRestore !== "object" ||
        Array.isArray(parsedRestore)
      ) {
        throw new UninstallError(
          `restore source ${opts.restoreFrom} is not a JSON object; refusing.`,
        );
      }
      if (looksLikeUninstallSnapshot(parsedRestore)) {
        throw new UninstallError(
          `restore source ${opts.restoreFrom} is a harness uninstall snapshot record, not a settings file; ` +
            `refusing. Restore from the settings.json.bak.uninstall.<TS> backup or a settings.json.pre-harness-<TS> copy instead.`,
        );
      }
    } catch (err) {
      if (err instanceof UninstallError) throw err;
      throw new UninstallError(
        `restore source ${opts.restoreFrom} is not valid JSON (${(err as Error).message}); refusing.`,
      );
    }
    if (parsed === null) {
      throw new UninstallError(
        `${inventory.settingsPath} does not exist; nothing to restore over. ` +
          `Copy ${opts.restoreFrom} into place by hand if that's what you want.`,
      );
    }
    // The manifest copy is the FIRST write of the restore: taken after the
    // source is validated (a refused restore writes nothing) and before
    // writeRestoreSnapshot touches settings.json, so a copy that cannot be
    // written leaves everything intact.
    const manifestBackup = copyManifestAside(inventory.manifestPath, now);
    return namingManifestCopy(manifestBackup, async () => {
      const { backupPath: bp, snapshotPath: sp } = writeRestoreSnapshot(
        parsed,
        inventory,
        restoreFrom,
        restored,
        now,
      );
      const removedFiles = removeFilesystemArtefacts(inventory);
      const mcpRegistryRemovals = await removeRegisteredMcpServers(inventory, opts);
      appendMcpRegistryWarnings(inventory, mcpRegistryRemovals);
      return {
        mode: "restore",
        inventory,
        restoredFrom: restoreFrom,
        backupPath: bp,
        snapshotPath: sp,
        manifestBackupPath: manifestBackup,
        removedFiles,
        mcpRegistryRemovals,
      };
    });
  }

  const needsSettingsRewrite =
    inventory.hookGroups.length > 0 || inventory.mcpServers.length > 0;

  // The manifest copy is the FIRST write of the apply: before any settings
  // rewrite and before any filesystem removal, so a copy that cannot be
  // written leaves everything intact.
  const manifestBackup = copyManifestAside(inventory.manifestPath, now);

  return namingManifestCopy(manifestBackup, async () => {
    let backup: string | null = null;
    let snap: string | null = null;
    if (parsed !== null && needsSettingsRewrite) {
      const written = writeSettingsWithRemovals(parsed, inventory, now);
      backup = written.backupPath;
      snap = written.snapshotPath;
    }

    const removedFiles = removeFilesystemArtefacts(inventory);
    const mcpRegistryRemovals = await removeRegisteredMcpServers(inventory, opts);
    appendMcpRegistryWarnings(inventory, mcpRegistryRemovals);
    return {
      mode: "apply",
      inventory,
      backupPath: backup,
      snapshotPath: snap,
      manifestBackupPath: manifestBackup,
      removedFiles,
      mcpRegistryRemovals,
    };
  });
}
