import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseProbedVersion, compareVersionFloor } from "../../io/version-compare.js";
import { resolveGeneratedDir } from "../../io/generated-dir.js";
import {
  inspectMemoryAsync,
  projectRejectionWarns,
} from "../../probes/memory.js";
import { VERSION_PROBE_REDUCED_ENV } from "../../probes/probe-env.js";
import {
  programNotFoundMessage,
  programUnstartableMessage,
  VERSION_PROBE_PROGRAM_NOT_FOUND,
  VERSION_PROBE_PROGRAM_UNSTARTABLE,
  type VersionProbe,
} from "../../probes/version-probe.js";
import {
  RealMcpProbe,
  probeAll,
  type McpProbe,
  type McpProbeResult,
} from "../../probes/mcp.js";
import {
  formatPostureWarning,
  type Manifest,
  type ManifestPostureWarning,
  type McpServer,
} from "../../schema/index.js";
import {
  EVIDENCE_LEDGER_DB_ENV,
  GROUNDING_MCP_SERVER_NAME,
  groundingLedgerEnvValue,
} from "../apply/generate-settings.js";
import { parsePackSource } from "../../policy-packs/source.js";
import { expandPolicyPacks } from "../../policy-packs/expand.js";
import {
  guardedHookHostWarning,
  guardedOutageText,
  guardedPackNames,
  isGuardedHarnessCommand,
} from "../../policy-packs/builtin/guarded-harness-command.js";
import { resolveBuiltin } from "../../policy-packs/registry.js";
import { checkPolicyPackConfigs } from "../../policy-packs/config-check.js";
import { checkPolicyPackVersions } from "../../policy-packs/version-check.js";
import { checkPolicyPackUxDrift } from "../../policy-packs/ux-drift-check.js";
import type { Runtime } from "../../policy-packs/runtime.js";
import { selectRuntime, type RuntimeSelection } from "../apply/apply.js";
import { lastApplyPath, readLastApply } from "../../io/last-apply.js";
import { loadManifest, type LoaderOptions } from "../loader.js";
import { resolveHomeDir } from "../../runtime/home-dir.js";
import {
  countCodexDiagnostics,
  findOnPath,
  runCodexTargetChecks,
  type RunCodexCheckOptions,
} from "./codex.js";
import {
  countOpencodeDiagnostics,
  runOpencodeTargetChecks,
  type RunOpencodeCheckOptions,
} from "./opencode.js";
import { checkNpmBinPath, escalateForGuardedHook, type NpmExec } from "./npm-bin-path.js";
import { buildClaudeMcpRegistration } from "./claude-mcp.js";
import { buildHookLiveness, countHookLiveness, livenessRuntimes } from "./hook-liveness.js";
import type { ClaudeMcpExec } from "../../io/claude-mcp.js";
import {
  isDoctorTarget,
  KNOWN_DOCTOR_TARGETS,
  type CliEntryReport,
  type DoctorReport,
  type GuardedHookHostReport,
  type HarnessBinaryReport,
  type DoctorTarget,
  type HookEntryReport,
  type ManifestSection,
  type McpVersionReport,
  type PackExpansionRuntimeReport,
  type PolicyPackUnresolved,
  type PolicyPacksSection,
  type ToolsSection,
} from "./types.js";

export interface DoctorOptions extends LoaderOptions {
  shallow?: boolean;
  mcpProbe?: McpProbe;
  pathEnv?: string;
  /**
   * Runs a version command; may answer with the value or a promise of it.
   * `VERSION_PROBE_PROGRAM_NOT_FOUND` is the answer of a command whose
   * program is not there, `VERSION_PROBE_PROGRAM_UNSTARTABLE` the answer of
   * one whose program exists but whose interpreter is not: both lines name
   * no environment (`src/probes/version-probe.ts`).
   */
  versionProbe?: VersionProbe;
  now?: Date;
  homeOverride?: string;
  /**
   * Phase 6 #6 follow-up: when set to `codex` or `opencode`, run the
   * harness-side adapter health checks for that target in addition to
   * the default suite. Future runtimes plug in here without
   * restructuring the surface. Restricted to targets that have a wired
   * adapter-health module (today: `codex` and `opencode`); see
   * `KNOWN_DOCTOR_TARGETS`.
   */
  target?: DoctorTarget;
  /** Test-injection knobs forwarded to the codex target evaluator. */
  codexCheckOptions?: Partial<RunCodexCheckOptions>;
  /** Test-injection knobs forwarded to the opencode target evaluator. */
  opencodeCheckOptions?: Partial<RunOpencodeCheckOptions>;
  /**
   * Test-injection knob for the hook-liveness check: the Codex config to
   * compare. Defaults to `~/.codex/config.toml` under the operator home.
   */
  codexLiveConfigPath?: string;
  /**
   * Test-injection knob for the npm global-bin PATH check (task
   * 4ddd78ed). Tests fake the `npm prefix -g` invocation by passing a
   * stub that returns specific stdout / exit codes; production omits
   * this and the real `npm` is spawned.
   */
  npmBinExec?: NpmExec;
  /**
   * Test-injection knob for the claude-code MCP registration check (task
   * init-mcp-wiring-claude-code/T-003). Tests fake the `claude mcp list`
   * spawn the same way `npmBinExec` fakes theirs;
   * production omits this and the real `claude` CLI is spawned. The live
   * call itself is additionally gated on `!shallow` and at least one
   * enabled `tools.mcp[]` entry — see `buildClaudeMcpRegistration`.
   */
  claudeMcpExec?: ClaudeMcpExec;
  /**
   * Test-injection knob for env-dependent checks: the dead settings.json
   * `mcpServers` block lookup (honors `CLAUDE_CONFIG_DIR`). Defaults to
   * `process.env`; tests inject `{}` (or specific values) to stay
   * hermetic against the operator's real env.
   */
  envOverride?: NodeJS.ProcessEnv;
  /**
   * Test-injection knob for the guarded-hook host check: the platform to
   * report for. Defaults to `process.platform`.
   */
  platform?: NodeJS.Platform;
  /**
   * Test-injection knob for the parent environment every child doctor
   * starts is PROJECTED from: the MCP health probes, the version commands,
   * the `npm prefix -g` npm-global-bin child and the `claude mcp list`
   * registration child (see `src/probes/probe-env.ts`). Defaults to
   * `process.env`; tests inject a small fake parent to pin which names
   * reach a child. No production caller sets it.
   */
  probeEnv?: NodeJS.ProcessEnv;
}

export { isDoctorTarget, KNOWN_DOCTOR_TARGETS };

const HOME_PLACEHOLDER = "~";

/**
 * Hand the MCP health probes the same `EVIDENCE_LEDGER_DB` projection
 * `harness apply` writes for the grounding-mcp entry
 * (`projectGroundingEnv` in `src/cli/apply/generate-settings.ts`), so the
 * probed child gets the environment the registered server gets at runtime
 * instead of failing on a variable the manifest itself supplies. Same
 * precedence: an operator-declared `env.EVIDENCE_LEDGER_DB` (truthy,
 * matching apply's guard) wins and is left untouched. Returns copies; the
 * manifest objects are never mutated.
 */
function serversWithProjectedProbeEnv(manifest: Manifest, servers: McpServer[], home: string): McpServer[] {
  return servers.map((s) => {
    if (s.name !== GROUNDING_MCP_SERVER_NAME) return s;
    const declared = s.env ?? {};
    if (declared[EVIDENCE_LEDGER_DB_ENV]) return s;
    return {
      ...s,
      env: { ...declared, [EVIDENCE_LEDGER_DB_ENV]: groundingLedgerEnvValue(manifest, home) },
    };
  });
}

function expandHome(p: string, home: string): string {
  if (p === HOME_PLACEHOLDER) return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * PATH-shadow diagnosis (task 7f8fb4bc): a declared binary that resolves
 * to "not found" might still exist under the resolved npm global bin dir
 * (`npm prefix -g` + `/bin`), just not on the operator's PATH — the
 * nvm-drift footgun the `npmGlobalBin` check (task 4ddd78ed) already
 * detects independently. When that is the case, name the directory and
 * tell the operator to add it, instead of leaving "not found" as the only
 * signal (which reads as "not installed" and sends operators down the
 * wrong remediation path — reinstalling a package that is already there).
 * Returns undefined when `binaryToken` is already an absolute path (PATH
 * is not the resolution mechanism for those) or when no candidate file
 * exists under `npmBinDir`.
 */
function pathShadowHint(binaryToken: string, npmBinDir: string | undefined): string | undefined {
  if (!npmBinDir || !binaryToken || path.isAbsolute(binaryToken)) return undefined;
  const candidate = path.join(npmBinDir, path.basename(binaryToken));
  if (fs.existsSync(candidate) && isExecutable(candidate)) {
    return `found at ${candidate} but that directory is not on PATH — add it: export PATH="${npmBinDir}:$PATH"`;
  }
  return undefined;
}

async function checkCli(
  manifest: Manifest,
  opts: DoctorOptions,
  npmBinDir: string | undefined,
): Promise<CliEntryReport[]> {
  const out: CliEntryReport[] = [];
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? "";
  const versionProbe = opts.versionProbe ?? (() => null);
  for (const cli of manifest.tools.cli) {
    const resolved = findOnPath(cli.binary, pathEnv, isExecutable);
    if (!resolved) {
      const hint = pathShadowHint(cli.binary, npmBinDir);
      out.push({
        name: cli.name,
        status: cli.required ? "error" : "warn",
        message: cli.required
          ? `required binary not found: ${cli.binary}`
          : `binary not found on PATH: ${cli.binary}`,
        ...(hint !== undefined ? { pathHint: hint } : {}),
      });
      continue;
    }
    if (!cli.min_version) {
      out.push({ name: cli.name, status: "ok", message: "(no min_version configured)" });
      continue;
    }
    const versionCmd = cli.version_command ?? [resolved, "--version"];
    const stdout = await versionProbe(versionCmd);
    if (stdout === VERSION_PROBE_PROGRAM_NOT_FOUND) {
      out.push({ name: cli.name, status: "warn", message: programNotFoundMessage(versionCmd) });
      continue;
    }
    if (stdout === VERSION_PROBE_PROGRAM_UNSTARTABLE) {
      out.push({ name: cli.name, status: "warn", message: programUnstartableMessage(versionCmd) });
      continue;
    }
    if (stdout === null) {
      out.push({
        name: cli.name,
        status: "warn",
        message: `version probe failed for ${versionCmd.join(" ")}; ${VERSION_PROBE_REDUCED_ENV}`,
      });
      continue;
    }
    // parseProbedVersion + compareVersionFloor (not the plain
    // compareVersions/compareNumericVersions pair this check used
    // before task db44ab46): a release candidate of the required
    // binary (e.g. "1.2.3-rc.1") must not satisfy an equal-numeric
    // min_version floor. See docs/decisions/2026-09-08-preflight-floors.md.
    const parsed = parseProbedVersion(stdout);
    if (!parsed) {
      out.push({
        name: cli.name,
        status: "warn",
        message: `could not parse a version from "${stdout.trim()}"`,
      });
      continue;
    }
    const { version: actual, isPrerelease, token } = parsed;
    const cmp = compareVersionFloor(actual, isPrerelease, cli.min_version);
    if (cmp < 0) {
      out.push({
        name: cli.name,
        status: "error",
        message: `installed v${token} < required ${cli.min_version}`,
      });
    } else {
      out.push({
        name: cli.name,
        status: "ok",
        message: `v${token} ≥ ${cli.min_version}`,
      });
    }
  }
  return out;
}

/**
 * Resolve the binary token from an MCP server's `command` shape. The
 * schema permits either a single string or a non-empty string[]. For
 * version probing we only need the first token — the rest are args.
 */
function mcpBinary(command: string | string[]): string {
  if (Array.isArray(command)) return command[0] ?? "";
  return command.trim().split(/\s+/)[0] ?? "";
}

/**
 * Mirrors `checkCli` for `tools.mcp[]`. Skipped silently when the entry
 * has no `min_version` (the common case, preserves the v1 manifest
 * contract). Below threshold emits a `warn`, not `error`: a stale MCP
 * still functions; the warning is the drift signal the operator needs
 * to decide whether to `npm i -g <pkg>@latest`.
 */
async function checkMcpVersions(
  manifest: Manifest,
  opts: DoctorOptions,
): Promise<McpVersionReport[]> {
  const out: McpVersionReport[] = [];
  const versionProbe = opts.versionProbe ?? (() => null);
  for (const mcp of manifest.tools.mcp) {
    if (!mcp.min_version) continue;
    if (mcp.enabled === false) continue;
    const binary = mcpBinary(mcp.command);
    if (!binary) {
      out.push({
        name: mcp.name,
        status: "warn",
        message: "command has no resolvable binary token",
      });
      continue;
    }
    const versionCmd = mcp.version_command ?? [binary, "--version"];
    const stdout = await versionProbe(versionCmd);
    if (stdout === VERSION_PROBE_PROGRAM_NOT_FOUND) {
      out.push({ name: mcp.name, status: "warn", message: programNotFoundMessage(versionCmd) });
      continue;
    }
    if (stdout === VERSION_PROBE_PROGRAM_UNSTARTABLE) {
      out.push({ name: mcp.name, status: "warn", message: programUnstartableMessage(versionCmd) });
      continue;
    }
    if (stdout === null) {
      out.push({
        name: mcp.name,
        status: "warn",
        message: `version probe failed for ${versionCmd.join(" ")}; ${VERSION_PROBE_REDUCED_ENV}`,
      });
      continue;
    }
    // parseProbedVersion + compareVersionFloor (task db44ab46, extending
    // the hooks[] prerelease rule to tools.mcp[]): a release candidate of
    // the MCP server binary must not satisfy an equal-numeric min_version
    // floor. See docs/decisions/2026-09-08-preflight-floors.md.
    const parsed = parseProbedVersion(stdout);
    if (!parsed) {
      out.push({
        name: mcp.name,
        status: "warn",
        message: `could not parse a version from "${stdout.trim()}"`,
      });
      continue;
    }
    const { version: actual, isPrerelease, token } = parsed;
    const cmp = compareVersionFloor(actual, isPrerelease, mcp.min_version);
    if (cmp < 0) {
      out.push({
        name: mcp.name,
        status: "warn",
        message: `outdated: installed v${token} < required ${mcp.min_version}`,
      });
    } else {
      out.push({
        name: mcp.name,
        status: "ok",
        message: `v${token} ≥ ${mcp.min_version}`,
      });
    }
  }
  return out;
}

/** One unresolved `tools.mcp[]` / `tools.cli[]` binary from `checkBinResolution`. */
export interface BinResolutionIssue {
  kind: "mcp" | "cli";
  name: string;
  binary: string;
  message: string;
  /** PATH-shadow remediation, see `pathShadowHint`. */
  pathHint?: string;
}

export interface BinResolutionReport {
  issues: BinResolutionIssue[];
  errorCount: number;
}

export interface CheckBinResolutionOptions {
  pathEnv?: string;
  npmBinExec?: NpmExec;
}

/**
 * Lightweight, spawn-free bin-resolution check for `tools.mcp[]` /
 * `tools.cli[]` (task 7f8fb4bc). Resolves each declared, enabled MCP
 * binary and each REQUIRED CLI binary against PATH — the same rule
 * `checkCli` and `doctor`'s MCP decoration use — WITHOUT the live
 * health-verb spawn `doctor()` does for MCP servers. `harness init` uses
 * this at the end of a fresh write so an unresolvable binary (including
 * the PATH-shadow case: installed, but under a dir not on PATH) surfaces
 * immediately, without the cost or side effects of actually starting
 * every declared MCP server just to write a manifest.
 *
 * Optional CLI tools are intentionally excluded — mirroring `checkCli`'s
 * warn-not-error treatment, an unresolved optional binary is not the
 * "fresh install fails loudly" case this check exists for.
 */
export async function checkBinResolution(
  manifest: Manifest,
  opts: CheckBinResolutionOptions = {},
): Promise<BinResolutionReport> {
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? "";
  const npmGlobalBin = await checkNpmBinPath({
    ...(opts.npmBinExec !== undefined ? { exec: opts.npmBinExec } : {}),
    pathEnv,
  });
  const npmBinDir = npmGlobalBin.binDir !== "" ? npmGlobalBin.binDir : undefined;

  const issues: BinResolutionIssue[] = [];
  for (const mcp of manifest.tools.mcp) {
    if (mcp.enabled === false) continue;
    const binary = mcpBinary(mcp.command);
    if (!binary || findOnPath(binary, pathEnv, isExecutable)) continue;
    const hint = pathShadowHint(binary, npmBinDir);
    issues.push({
      kind: "mcp",
      name: mcp.name,
      binary,
      message: `binary not found on PATH: ${binary}`,
      ...(hint !== undefined ? { pathHint: hint } : {}),
    });
  }
  for (const cli of manifest.tools.cli) {
    if (!cli.required || findOnPath(cli.binary, pathEnv, isExecutable)) continue;
    const hint = pathShadowHint(cli.binary, npmBinDir);
    issues.push({
      kind: "cli",
      name: cli.name,
      binary: cli.binary,
      message: `required binary not found: ${cli.binary}`,
      ...(hint !== undefined ? { pathHint: hint } : {}),
    });
  }
  return { issues, errorCount: issues.length };
}

/** Render `checkBinResolution`'s issues as human-readable lines for the `init` tail. */
export function formatBinResolutionIssues(report: BinResolutionReport): string[] {
  if (report.issues.length === 0) return [];
  const out = ["", "Unresolved binaries (harness doctor bin-resolution check):"];
  for (const issue of report.issues) {
    out.push(`  ✗ [${issue.kind}] ${issue.name}  ${issue.message}`);
    if (issue.pathHint) out.push(`      ${issue.pathHint}`);
  }
  return out;
}

function checkSkills(manifest: Manifest, home: string): { enabled: string[]; missing: string[] } {
  const enabled = manifest.tools.skills.enabled;
  const required = manifest.tools.skills.required ?? [];
  const missing: string[] = [];
  for (const skill of required) {
    let found = false;
    for (const dir of manifest.tools.skills.source_dirs) {
      const candidate = path.join(expandHome(dir, home), skill, "SKILL.md");
      if (fs.existsSync(candidate)) {
        found = true;
        break;
      }
    }
    if (!found) missing.push(skill);
  }
  return { enabled, missing };
}

async function checkHookVersion(
  hook: Manifest["hooks"][number],
  versionProbe: VersionProbe,
): Promise<HookEntryReport["version"] | undefined> {
  // The schema enforces min_version + version_command both present; this
  // is the safety belt that lets the runtime stay narrowly typed without
  // re-asserting it.
  if (!hook.min_version || !hook.version_command) return undefined;
  const stdout = await versionProbe(hook.version_command);
  if (stdout === VERSION_PROBE_PROGRAM_NOT_FOUND) {
    return {
      status: "warn",
      kind: "probe_failed",
      actualVersion: null,
      message: programNotFoundMessage(hook.version_command),
    };
  }
  if (stdout === VERSION_PROBE_PROGRAM_UNSTARTABLE) {
    return {
      status: "warn",
      kind: "probe_failed",
      actualVersion: null,
      message: programUnstartableMessage(hook.version_command),
    };
  }
  if (stdout === null) {
    return {
      status: "warn",
      kind: "probe_failed",
      actualVersion: null,
      message: `version probe failed for ${hook.version_command.join(" ")}; ${VERSION_PROBE_REDUCED_ENV}`,
    };
  }
  // parseProbedVersion + compareVersionFloor: a hook's own release
  // candidate (e.g. "0.6.0-rc.1") must not satisfy an equal-numeric
  // min_version floor. Since task db44ab46 the cli[]/mcp[] checks below
  // use the same pair. See docs/decisions/2026-09-08-preflight-floors.md.
  const parsed = parseProbedVersion(stdout);
  if (!parsed) {
    return {
      status: "warn",
      kind: "parse_failed",
      actualVersion: null,
      message: `could not parse a version from "${stdout.trim()}"`,
    };
  }
  const { version: actual, isPrerelease, token } = parsed;
  const cmp = compareVersionFloor(actual, isPrerelease, hook.min_version);
  return cmp < 0
    ? {
        status: "warn",
        kind: "below_floor",
        actualVersion: actual,
        message: `outdated: installed v${token} < required ${hook.min_version}`,
      }
    : { status: "ok", message: `v${token} ≥ ${hook.min_version}` };
}

/**
 * Wraps a version probe with a per-full-argv cache, keyed on
 * `JSON.stringify(cmd)` so two commands sharing only `cmd[0]` (e.g.
 * `["some-bin", "--version"]` vs. `["some-bin", "--check"]`) are never conflated into the same cache slot; only a
 * byte-identical argv array is deduped. Exported standalone (task
 * ab634898) so this caching contract has its own focused
 * unit test independent of any particular pack's hook shape.
 */
export function memoizeVersionProbe<T extends ReturnType<VersionProbe>>(
  probe: (cmd: readonly string[]) => T,
): (cmd: readonly string[]) => T {
  const cache = new Map<string, T>();
  return (cmd: readonly string[]): T => {
    const key = JSON.stringify(cmd);
    if (!cache.has(key)) cache.set(key, probe(cmd));
    return cache.get(key)!;
  };
}

async function checkHooks(
  manifest: Manifest,
  home: string,
  opts: Pick<DoctorOptions, "versionProbe">,
): Promise<HookEntryReport[]> {
  const versionProbe = opts.versionProbe ?? (() => null);
  const entry = async (hook: Manifest["hooks"][number]): Promise<HookEntryReport> => {
    const blockingLabel = hook.blocking === false ? "false" : hook.blocking;
    const version = await checkHookVersion(hook, versionProbe);
    const first = hook.command.trim().split(/\s+/)[0] ?? "";
    const base = (extra: Partial<HookEntryReport>): HookEntryReport => ({
      name: hook.name,
      event: hook.event,
      blocking: blockingLabel,
      ...(version ? { version } : {}),
      ...extra,
    } as HookEntryReport);
    if (!path.isAbsolute(first) && first !== HOME_PLACEHOLDER && !first.startsWith("~/")) {
      return base({ status: "ok" });
    }
    const resolved = expandHome(first, home);
    if (!fs.existsSync(resolved)) {
      return base({ status: "error", message: `path does not exist: ${resolved}` });
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      return base({ status: "error", message: `not a regular file: ${resolved}` });
    }
    if (!isExecutable(resolved)) {
      return base({ status: "error", message: `not executable: ${resolved}` });
    }
    return base({ status: "ok" });
  };
  // One after the other: version commands do not run in parallel.
  const out: HookEntryReport[] = [];
  for (const hook of manifest.hooks) out.push(await entry(hook));
  return out;
}

function packExpansionRuntimeReport(
  selection: RuntimeSelection,
  warning?: string,
): PackExpansionRuntimeReport {
  return {
    ...(warning !== undefined ? { warning } : {}),
    runtime: selection.runtime,
    source: selection.runtimeSource,
    ...(selection.previousRuntime !== undefined
      ? { previousRuntime: selection.previousRuntime }
      : {}),
  };
}

/**
 * Declared-but-not-live policy pack check. `expandPolicyPacks` silently
 * skips a pack whose `source:` token is unrecognised or whose builtin
 * `name:` doesn't resolve in the registry — its hooks never reach
 * `settings.json`, so the operator's gate is inert. Surface each gap
 * as a doctor error so the misconfig is impossible to miss.
 *
 * Skipped (`enabled: false`) packs are NOT checked: they're not
 * expected to be live, and flagging them would flood the report.
 */
function buildPolicyPacks(
  manifest: Manifest,
  runtime: Runtime,
): PolicyPacksSection {
  const unresolved: PolicyPackUnresolved[] = [];
  for (const pack of manifest.policy_packs) {
    if (!pack.enabled) continue;
    const sourceParsed = parsePackSource(pack.source);
    if (sourceParsed.kind === "unknown") {
      unresolved.push({
        name: pack.name,
        reason: "unknown_source",
        source: pack.source,
        detail: `source ${JSON.stringify(pack.source)} is not recognised (only "builtin" resolves in v1)`,
      });
      continue;
    }
    const resolved = resolveBuiltin(pack, runtime);
    if (!resolved) {
      unresolved.push({
        name: pack.name,
        reason: "unknown_builtin_name",
        source: pack.source,
        detail: `not a known builtin pack name (see docs/policy-packs/ for supported names)`,
      });
    }
  }
  const configIssues = checkPolicyPackConfigs(manifest).map((issue) => ({
    name: issue.packName,
    configPath: issue.configPath,
    message: issue.message,
  }));
  const versionGaps = checkPolicyPackVersions(manifest).map((gap) => ({
    name: gap.packName,
    declaredMinVersion: gap.declaredMinVersion,
    actualVersion: null,
    message: gap.message,
  }));
  const uxDrift = checkPolicyPackUxDrift(manifest).map((drift) => ({
    name: drift.packName,
    fields: drift.fields,
    message: drift.message,
  }));
  return { unresolved, configIssues, versionGaps, uxDrift };
}

/**
 * Grounding wiring health (task 129e1b94). Only meaningful when an enabled
 * `grounding-mcp` entry exists — callers skip the section otherwise. Checks:
 *   1. The evidence-ledger path (the value `harness apply` projects as
 *      `EVIDENCE_LEDGER_DB`) is writable, or creatable under its nearest
 *      existing ancestor — an unwritable path means grounding-mcp cannot
 *      persist evidence and every ledger-backed gate degrades.
 *   2. An operator env override that diverges from
 *      `grounding.evidence_ledger.path` is surfaced: the override wins at
 *      apply time, so a stale override silently defeats the manifest value.
 */
function buildGrounding(
  manifest: Manifest,
  server: McpServer,
  home: string,
): import("./types.js").GroundingSection {
  const declaredPath = manifest.grounding.evidence_ledger.path;
  const declaredExpanded = expandHome(declaredPath, home);
  const warnings: string[] = [];

  // Empty/whitespace "overrides" are treated as absent, matching apply's
  // projection guard: such a value would point the ledger at "" and the
  // projection replaces it with the manifest path anyway.
  const rawOverride = server.env?.[EVIDENCE_LEDGER_DB_ENV];
  const envOverride =
    rawOverride !== undefined && rawOverride.trim().length > 0
      ? rawOverride
      : null;
  const overrideExpanded =
    envOverride !== null ? expandHome(envOverride, home) : null;
  // The override is what apply preserves, so it is the EFFECTIVE path —
  // check writability against it, not against the shadowed manifest value.
  const ledgerPath = overrideExpanded ?? declaredExpanded;
  if (overrideExpanded !== null && overrideExpanded !== declaredExpanded) {
    warnings.push(
      `tools.mcp.grounding-mcp.env.${EVIDENCE_LEDGER_DB_ENV} ("${envOverride}") ` +
        `overrides grounding.evidence_ledger.path ("${declaredPath}"); the env wins at apply, ` +
        `so align the two or drop the env so the manifest value applies`,
    );
  }

  let ledgerPathWritable = true;
  try {
    if (fs.existsSync(ledgerPath)) {
      fs.accessSync(ledgerPath, fs.constants.W_OK);
    } else {
      let dir = path.dirname(ledgerPath);
      while (!fs.existsSync(dir)) {
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      fs.accessSync(dir, fs.constants.W_OK);
    }
  } catch {
    ledgerPathWritable = false;
    warnings.push(
      `evidence-ledger path ${ledgerPath} is not writable (and not creatable) — ` +
        `grounding-mcp cannot persist evidence`,
    );
  }

  return { ledgerPath, ledgerPathWritable, envOverride, warnings };
}

function manifestSection(manifest: Manifest, postureWarnings: readonly ManifestPostureWarning[]): ManifestSection {
  const topLevelKeys = [
    "grounding",
    "tools",
    "memory",
    "hooks",
  ];
  const present = topLevelKeys.filter(
    (k) => (manifest as Record<string, unknown>)[k] !== undefined,
  ).length;
  // Note: a corrupt manifest never reaches this point; loadManifest exits
  // EX_NOINPUT (66) before doctor() returns. The previous syntaxValid /
  // schemaValid flags were therefore tautologically true and have been
  // dropped. The exit-66-on-load path is the canonical signal.
  return {
    topLevelKeysPresent: present,
    // Removed manifest keys / removed packs the load stripped and ignored,
    // and sites that still call a removed command
    // (src/schema/removed-keys.ts): each one is a warning here.
    warnings: postureWarnings.map(formatPostureWarning),
  };
}

function countDiagnostics(report: Omit<DoctorReport, "errorCount" | "warningCount">): {
  errorCount: number;
  warningCount: number;
} {
  let errorCount = 0;
  let warningCount = 0;
  warningCount += report.manifest.warnings.length;
  if (report.packExpansionRuntime.warning !== undefined) warningCount++;
  for (const m of report.tools.mcp) {
    if (m.outcome.kind === "error") errorCount++;
    // Clean-exit-without-response: doctor still cannot probe the server,
    // so it counts toward the error tally even though the rendered line
    // does not say "FAILED". Keeps the summary number truthful.
    else if (m.outcome.kind === "no-response") errorCount++;
  }
  for (const c of report.tools.cli) {
    if (c.status === "error") errorCount++;
    else if (c.status === "warn") warningCount++;
  }
  for (const v of report.tools.mcpVersions) {
    if (v.status === "error") errorCount++;
    else if (v.status === "warn") warningCount++;
  }
  errorCount += report.tools.skillsRequiredMissing.length;
  for (const h of report.hooks) {
    if (h.status === "error") errorCount++;
    else if (h.status === "warn") warningCount++;
    if (h.version?.status === "warn") warningCount++;
  }
  if (report.hookLiveness !== undefined) {
    const liveness = countHookLiveness(report.hookLiveness);
    errorCount += liveness.errorCount;
    warningCount += liveness.warningCount;
  }
  errorCount += report.policyPacks.unresolved.length;
  errorCount += report.policyPacks.configIssues.length;
  // Pack-level min_version gaps are warn-not-error: the pack itself works,
  // only the declared floor cannot be enforced. Builtin packs ship with
  // harness and have no probe, so today every gap is a
  // `no_probe_registered` one. Parallel to the hook-level version probe's
  // `status: warn`.
  warningCount += report.policyPacks.versionGaps.length;
  // Ux drift is always warn: the pack still functions with the
  // stale wording, the operator is just missing a wording improvement.
  // Fix is opt-in (`harness pack reseed <name>`), so this never escalates
  // to an error the way an unresolved pack or a rejected config value does.
  warningCount += report.policyPacks.uxDrift.length;
  if (report.grounding !== undefined) {
    warningCount += report.grounding.warnings.length;
  }
  if (report.claudeMcp !== undefined) {
    for (const e of report.claudeMcp.entries) {
      if (e.status === "error") errorCount++;
      else if (e.status === "warn") warningCount++;
    }
    warningCount += report.claudeMcp.warnings.length;
  }
  if (report.npmGlobalBin?.status === "warn") warningCount++;
  // An escalated npm-bin finding is detail of the same problem the
  // `harnessBinary` error counts, so it is not counted a second time.
  if (report.harnessBinary?.status === "error") errorCount++;
  if (report.guardedHookHost?.status === "warn") warningCount++;
  if (report.memory.routerExecutable && !report.memory.routerExecutable.exists) errorCount++;
  if (!report.memory.routerExecutable) warningCount++;
  if (report.memory.routerVersion?.status === "warn") warningCount++;
  if (projectRejectionWarns(report.memory)) warningCount++;
  for (const d of report.memory.directories) {
    if (!d.exists) warningCount++;
  }
  if (report.memory.staleMemories.length > 0) warningCount++;
  if (report.codexTarget) {
    const codexCounts = countCodexDiagnostics(report.codexTarget);
    errorCount += codexCounts.errorCount;
    warningCount += codexCounts.warningCount;
  }
  if (report.opencodeTarget) {
    const opencodeCounts = countOpencodeDiagnostics(report.opencodeTarget);
    errorCount += opencodeCounts.errorCount;
    warningCount += opencodeCounts.warningCount;
  }
  return { errorCount, warningCount };
}

export async function doctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  // PLAIN load (task c88461c1): every
  // check this report builds from `manifest` below -- MCP/CLI/hook
  // probes, memory, policy packs,
  // grounding, and everything else -- reads the base/machine/explicit-`--project` manifest only,
  // an explicit `opts.project` still wins outright but NOTHING is
  // derived from cwd here, so `doctor` reports the same manifest from any
  // directory and never reports this repo healthier or unhealthier than the
  // machine-level install it describes.
  const { manifest, resolved, warnings: postureWarnings } = loadManifest(opts);
  const home = opts.homeOverride ?? opts.homeDir ?? os.homedir();
  const probe =
    opts.mcpProbe ??
    new RealMcpProbe({ ...(opts.probeEnv !== undefined ? { env: opts.probeEnv } : {}) });

  // Resolved ahead of the MCP / CLI checks (moved up from its previous
  // spot near the end of this function) so both can use it for the
  // PATH-shadow hint (task 7f8fb4bc). Shallow mode still skips the real
  // `npm prefix -g` spawn; when it runs, the child gets the same projected
  // environment every other doctor child gets, plus the prefix names npm
  // needs to answer.
  const npmGlobalBin = opts.shallow
    ? undefined
    : await checkNpmBinPath({
        ...(opts.npmBinExec !== undefined ? { exec: opts.npmBinExec } : {}),
        ...(opts.pathEnv !== undefined ? { pathEnv: opts.pathEnv } : {}),
        ...(opts.probeEnv !== undefined ? { parentEnv: opts.probeEnv } : {}),
      });
  const npmBinDir = npmGlobalBin && npmGlobalBin.binDir !== "" ? npmGlobalBin.binDir : undefined;

  const mcpResults: McpProbeResult[] = opts.shallow
    ? manifest.tools.mcp.map((s) => ({
        name: s.name,
        outcome:
          s.enabled === false
            ? { kind: "disabled" }
            : s.health
              ? { kind: "healthy", latencyMs: 0 }
              : { kind: "missing-verb" },
      }))
    : await probeAll(
        serversWithProjectedProbeEnv(
          manifest,
          manifest.tools.mcp.filter((s) => s.enabled !== false),
          home,
        ),
        probe,
      ).then((live) => {
        const map = new Map(live.map((r) => [r.name, r]));
        return manifest.tools.mcp.map(
          (s) =>
            map.get(s.name) ?? {
              name: s.name,
              outcome: { kind: "disabled" } as const,
            },
        );
      });

  // ENOENT-specific MCP failures get the same PATH-shadow diagnosis as
  // CLI tools below: the declared binary may simply be installed
  // somewhere not on PATH rather than genuinely missing.
  for (const r of mcpResults) {
    if (r.outcome.kind === "error" && r.outcome.enoent) {
      const server = manifest.tools.mcp.find((s) => s.name === r.name);
      const binary = server ? mcpBinary(server.command) : "";
      const hint = pathShadowHint(binary, npmBinDir);
      if (hint !== undefined) r.outcome.pathHint = hint;
    }
  }

  const cli = await checkCli(manifest, opts, npmBinDir);
  const mcpVersions = await checkMcpVersions(manifest, opts);
  const skills = checkSkills(manifest, home);
  const tools: ToolsSection = {
    mcp: mcpResults,
    mcpVersions,
    cli,
    skillsEnabled: skills.enabled,
    skillsRequiredMissing: skills.missing,
  };

  const memory = await inspectMemoryAsync(manifest, {
    homeDir: home,
    project: opts.project,
    now: opts.now,
    ...(opts.pathEnv !== undefined ? { pathEnv: opts.pathEnv } : {}),
    ...(opts.versionProbe !== undefined ? { versionProbe: opts.versionProbe } : {}),
  });

  // One memoized probe for `checkHooks`: two manifest hooks that share one
  // `version_command` spawn the underlying binary once per `doctor` run
  // (task 6993d9b5, task ab634898).
  const dedupedVersionProbe = memoizeVersionProbe(opts.versionProbe ?? (() => null));
  const hooks = await checkHooks(manifest, home, { versionProbe: dedupedVersionProbe });
  // generatedDir resolved the same way apply.ts / interactive.ts resolve
  // it, so the runtime below is read from the very `.last-apply` apply
  // reads.
  const generatedDir = resolveGeneratedDir({
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
    manifestPath: resolved.base,
    userHome: home,
  });
  // The runtime a plain `harness apply` would select, through apply's own
  // `selectRuntime` (recorded, inferred or default; `--target` is an
  // apply flag, not a doctor input). The declared-but-not-live pack check
  // below resolves packs against it (task 04b8abcf).
  // A malformed `.last-apply` must not kill doctor: fall back to the
  // default selection and warn, naming the file.
  let lastApplyRecord: ReturnType<typeof readLastApply> = null;
  let lastApplyWarning: string | undefined;
  try {
    lastApplyRecord = readLastApply(generatedDir);
  } catch (err) {
    lastApplyWarning =
      `${lastApplyPath(generatedDir)} is unreadable (${err instanceof Error ? err.message : String(err)}); ` +
      "expanding policy packs against the default runtime";
  }
  const applyRuntime = selectRuntime(undefined, lastApplyRecord, false);
  const policyPacks = buildPolicyPacks(manifest, applyRuntime.runtime);
  // A blocking hook wrapped in the missing-binary guard blocks every guarded
  // tool call while `harness` is not resolvable, so a `harness` that does not
  // resolve on the PATH doctor sees is an error whatever the npm global bin
  // directory says (an nvm switch can leave that directory on the PATH with
  // `harness` installed under another prefix), and the npm-bin PATH finding
  // becomes an error too as extra detail. Doctor checks its own PATH: an
  // agent started from a different environment is not covered.
  // opencode wires no hooks, so only the hook runtimes count.
  const guardedCommands =
    applyRuntime.runtime === "opencode"
      ? []
      : [...manifest.hooks, ...expandPolicyPacks(manifest, applyRuntime.runtime).hooks]
          .map((h) => h.command)
          .filter(isGuardedHarnessCommand);
  const guardedHookInstalled = guardedCommands.length > 0;
  const guardedPacks = guardedPackNames(guardedCommands);
  const harnessPath = findOnPath("harness", opts.pathEnv ?? process.env.PATH ?? "", isExecutable);
  const harnessBinary: HarnessBinaryReport | undefined = guardedHookInstalled
    ? harnessPath !== null
      ? { status: "ok", resolved: harnessPath, message: `resolved: ${harnessPath}` }
      : {
          status: "error",
          resolved: "",
          message:
            `\`harness\` not found on the PATH doctor sees, and ${guardedOutageText(guardedPacks)} ` +
            "This checks doctor's own PATH; an agent started from a different environment is not covered.",
        }
    : undefined;
  // The guarded hook line needs a POSIX /bin/sh (see guarded-harness-command.ts);
  // on native Windows it may not run and the gate would fail open. A warning,
  // not an error: whether the runtime finds a sh is outside harness's view.
  const hostWarning = guardedHookInstalled
    ? guardedHookHostWarning(opts.platform ?? process.platform, guardedPacks)
    : null;
  const guardedHookHost: GuardedHookHostReport | undefined =
    hostWarning !== null ? { status: "warn", packs: guardedPacks, message: hostWarning } : undefined;
  const reportedNpmGlobalBin =
    npmGlobalBin !== undefined
      ? escalateForGuardedHook(npmGlobalBin, {
          guardedHookInstalled,
          guardedPacks,
          harnessResolves: harnessPath !== null,
        })
      : undefined;
  const groundingServer =
    manifest.tools.mcp.find(
      (m) => m.name === GROUNDING_MCP_SERVER_NAME && m.enabled !== false,
    ) ?? null;
  const grounding =
    groundingServer !== null
      ? buildGrounding(manifest, groundingServer, home)
      : undefined;
  // Claude Code MCP registration health (task
  // init-mcp-wiring-claude-code/T-003). Gated purely on tools.mcp[]
  // non-empty (see claude-mcp.ts's module header for why there's no
  // further runtime-scoped gate); the live `claude mcp list` spawn
  // inside buildClaudeMcpRegistration additionally self-gates on
  // `!shallow` and at least one ENABLED entry.
  const claudeMcp =
    manifest.tools.mcp.length > 0
      ? await buildClaudeMcpRegistration(manifest, {
          home,
          shallow: !!opts.shallow,
          ...(opts.claudeMcpExec !== undefined ? { claudeMcpExec: opts.claudeMcpExec } : {}),
          ...(opts.envOverride !== undefined ? { env: opts.envOverride } : {}),
          ...(opts.probeEnv !== undefined ? { probeEnv: opts.probeEnv } : {}),
        })
      : undefined;
  const manifestSec = manifestSection(manifest, postureWarnings);

  const livenessTargets = livenessRuntimes(applyRuntime.runtime, opts.target);
  const hookLiveness =
    livenessTargets.length > 0
      ? buildHookLiveness(manifest, {
          home,
          env: opts.envOverride ?? process.env,
          runtimes: livenessTargets,
          ...(opts.codexLiveConfigPath !== undefined ? { codexConfigPath: opts.codexLiveConfigPath } : {}),
        })
      : undefined;

  const partial: Omit<DoctorReport, "errorCount" | "warningCount"> = {
    manifestPath: resolved.base,
    // The same resolution the load above went through (the loader's
    // `defaultHome` passes only the explicit `homeDir`), so the tier named
    // here is the one that picked the root the manifest was read from. A
    // legacy fallback's one-shot warning has already fired by now.
    stateRoot: resolveHomeDir({
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
    }),
    manifestVersion: manifest.version,
    project: opts.project ?? null,
    shallow: !!opts.shallow,
    manifest: manifestSec,
    tools,
    memory,
    hooks,
    ...(hookLiveness !== undefined ? { hookLiveness } : {}),
    policyPacks,
    packExpansionRuntime: packExpansionRuntimeReport(applyRuntime, lastApplyWarning),
    ...(grounding !== undefined ? { grounding } : {}),
    ...(claudeMcp !== undefined ? { claudeMcp } : {}),
    ...(reportedNpmGlobalBin !== undefined ? { npmGlobalBin: reportedNpmGlobalBin } : {}),
    ...(harnessBinary !== undefined ? { harnessBinary } : {}),
    ...(guardedHookHost !== undefined ? { guardedHookHost } : {}),
  };
  if (opts.target === "codex") {
    const manifestDir = path.dirname(resolved.base);
    const codexOpts: RunCodexCheckOptions = {
      manifestDir,
      ...(opts.codexCheckOptions ?? {}),
    };
    if (codexOpts.pathEnv === undefined && opts.pathEnv !== undefined) {
      codexOpts.pathEnv = opts.pathEnv;
    }
    partial.codexTarget = runCodexTargetChecks(manifest, codexOpts);
  }
  if (opts.target === "opencode") {
    const manifestDir = path.dirname(resolved.base);
    const opencodeOpts: RunOpencodeCheckOptions = {
      manifestDir,
      ...(opts.opencodeCheckOptions ?? {}),
    };
    if (opencodeOpts.pathEnv === undefined && opts.pathEnv !== undefined) {
      opencodeOpts.pathEnv = opts.pathEnv;
    }
    partial.opencodeTarget = runOpencodeTargetChecks(manifest, opencodeOpts);
  }
  const counts = countDiagnostics(partial);
  return { ...partial, ...counts };
}

export { format } from "./format.js";
export type * from "./types.js";
