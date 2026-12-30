import type { DoctorReport, McpProbeResult } from "./types.js";
import { VERSION } from "../../version.js";
import { projectRejectionWarns } from "../../probes/memory.js";
import { sanitizeProjectForDisplay } from "../../io/project-name.js";
import { escapeControlCharsForDisplay } from "../../io/display-text.js";

function mcpLines(r: McpProbeResult, shallow: boolean): string[] {
  switch (r.outcome.kind) {
    case "healthy":
      return [
        shallow
          ? `    ~ ${r.name}  manifest-only (probe skipped)`
          : `    ✓ ${r.name}  healthy in ${r.outcome.latencyMs}ms`,
      ];
    case "error": {
      const out = [`    ✗ ${r.name}  FAILED: ${r.outcome.message}`];
      if (r.outcome.pathHint) out.push(`      ${r.outcome.pathHint}`);
      if (r.outcome.envHint) out.push(`      ${r.outcome.envHint}`);
      return out;
    }
    case "no-response": {
      // Render distinct from `error` so a clean exit-0 ("config issue")
      // is not framed as a process crash. The visual marker stays ✗
      // because the server still failed to answer the doctor.
      const phase =
        r.outcome.phase === "initialize"
          ? "initialize"
          : `${r.outcome.verb ?? "verb"} call`;
      const out = [`    ✗ ${r.name}  no JSON-RPC response (process exited cleanly during ${phase})`];
      if (r.outcome.envHint) out.push(`      ${r.outcome.envHint}`);
      return out;
    }
    case "missing-verb":
      return [`    ? ${r.name}  unknown — no health verb declared`];
    case "disabled":
      return [`    ✓ ${r.name}  disabled (skipped)`];
  }
}

function describeStaleness(date: Date): string {
  const iso = date.toISOString().slice(0, 10);
  return `last touched ${iso}`;
}

function formatHeader(report: DoctorReport): string {
  // Sanitized: `report.project` is the raw `--project <name>` an operator
  // passed, echoed here whether or not `isValidProjectName` accepted it.
  // An accepted name can no longer carry a control character (the
  // validator rejects them at the source), but a REJECTED one still
  // reaches this line, and a newline in it would split this header into a
  // second, diagnostic-looking line of that operator's own text.
  const project = report.project ? `, project: ${sanitizeProjectForDisplay(report.project)}` : "";
  const shallow = report.shallow ? " [shallow]" : "";
  return `harness ${VERSION} — checking ${report.manifestPath} (version ${report.manifestVersion}${project})${shallow}`;
}

function formatManifestSection(report: DoctorReport): string[] {
  // The previous "✓ syntax valid" and "✓ schema valid" lines were
  // tautological: loadManifest exits EX_NOINPUT (66) on parse / schema
  // failures before doctor() ever runs, so both rendered ✓ in every
  // observable doctor invocation. The structural signal is now the
  // load-time exit code; the section just reports the topLevelKeysPresent
  // count and any soft warnings.
  const out: string[] = ["", "Manifest"];
  out.push(
    `  state root: ${escapeControlCharsForDisplay(report.stateRoot.path)} (source: ${report.stateRoot.source})`,
  );
  out.push(
    `  ✓ ${report.manifest.topLevelKeysPresent} top-level keys present, all required present`,
  );
  for (const w of report.manifest.warnings) {
    out.push(`  ⚠ ${escapeControlCharsForDisplay(w)}`);
  }
  return out;
}

// Environment section: render only when there is something worth
// reporting. `ok` stays silent (no point in a ✓ line for a check that
// hits zero issues), `warn` is the actionable case we want loud, and
// `unknown` stays silent because if npm is missing the other dep
// checks already failed loudly.
function formatEnvironmentSection(report: DoctorReport): string[] {
  const bin = report.npmGlobalBin;
  const harness = report.harnessBinary;
  const binShown = bin !== undefined && (bin.status === "warn" || bin.status === "error");
  const harnessShown = harness !== undefined && harness.status === "error";
  const host = report.guardedHookHost;
  if (!binShown && !harnessShown && host === undefined) return [];
  const out: string[] = ["", "Environment"];
  if (harness !== undefined && harnessShown) out.push(`  ✗ harness binary: ${harness.message}`);
  if (host !== undefined) {
    const label = (host.packs ?? []).join(" and ") || "guarded";
    out.push(`  ⚠ ${escapeControlCharsForDisplay(label)} hook host: ${escapeControlCharsForDisplay(host.message)}`);
  }
  if (bin !== undefined && binShown) {
    out.push(
      `  ${bin.status === "error" ? "✗" : "⚠"} npm global bin (${bin.binDir}) is not on PATH`,
      `      harness install commands wrote binaries here but your shell will not find them.`,
    );
    if (bin.consequence !== undefined) out.push(`      ${bin.consequence}`);
    out.push(`      Add to your shell rc (e.g. ~/.bashrc, ~/.zshrc):  ${bin.pathPatchSuggestion}`);
  }
  return out;
}

function formatToolsSection(report: DoctorReport): string[] {
  const out: string[] = ["", "Tools"];
  out.push(`  MCP servers (${report.tools.mcp.length} declared)`);
  for (const m of report.tools.mcp) out.push(...mcpLines(m, report.shallow));
  // Only render the version-check sub-block when at least one MCP server
  // declared `min_version`; an empty list otherwise would be noise.
  if (report.tools.mcpVersions.length > 0) {
    out.push(`    versions:`);
    for (const v of report.tools.mcpVersions) {
      const marker = v.status === "ok" ? "✓" : v.status === "warn" ? "⚠" : "✗";
      out.push(`      ${marker} ${v.name}  ${v.message}`);
    }
  }

  const cliCount = report.tools.cli.length;
  out.push(`  CLI tools (${cliCount} declared)`);
  for (const c of report.tools.cli) {
    const marker = c.status === "ok" ? "✓" : c.status === "warn" ? "⚠" : "✗";
    out.push(`    ${marker} ${c.name}  ${c.message}`);
    if (c.pathHint) out.push(`      ${c.pathHint}`);
  }

  const skillsLine = report.tools.skillsEnabled.join(", ") || "(none)";
  out.push(
    `  Skills (${report.tools.skillsEnabled.length} enabled${report.tools.skillsRequiredMissing.length === 0 ? ", all required by manifest" : `, ${report.tools.skillsRequiredMissing.length} required missing`})`,
  );
  if (report.tools.skillsRequiredMissing.length === 0) {
    out.push(`    ✓ ${skillsLine}`);
  } else {
    out.push(`    ✗ missing: ${report.tools.skillsRequiredMissing.join(", ")}`);
    out.push(`      enabled: ${skillsLine}`);
  }
  return out;
}

function formatMemorySection(report: DoctorReport): string[] {
  const out: string[] = ["", "Memory"];
  if (report.memory.routerExecutable) {
    if (report.memory.routerExecutable.exists) {
      out.push(`  ✓ memory-router executable found (${report.memory.routerExecutable.path})`);
    } else {
      out.push(`  ✗ memory-router not found at ${report.memory.routerExecutable.path}`);
    }
  } else {
    out.push(`  ⚠ no memory router declared`);
  }
  if (report.memory.routerVersion) {
    const marker = report.memory.routerVersion.status === "ok" ? "✓" : "⚠";
    out.push(`    ${marker} version: ${report.memory.routerVersion.message}`);
  }
  // Gated on `projectRejectionWarns`, not just `projectRejected !== null`:
  // a rejected --project on a manifest with no {project}-templated
  // directory has nothing to warn about (task `e904f25a`).
  const rejectionActive = projectRejectionWarns(report.memory);
  // The rejected value is operator-supplied and echoed back both here and
  // on the per-directory note below, so it goes through
  // `sanitizeProjectForDisplay` first. This is the one class of value the
  // source-level screen cannot cover: a name reaches this field precisely
  // BECAUSE `isValidProjectName` refused it, so it may carry a newline
  // (which would forge an extra diagnostic line) or an ANSI escape (which
  // would reach the operator's terminal raw). The directory paths below
  // need no such treatment: an unsafe name never reached them.
  const rejectedProject =
    report.memory.projectRejected === null
      ? null
      : sanitizeProjectForDisplay(report.memory.projectRejected);
  if (rejectionActive) {
    out.push(
      `  ⚠ --project ${rejectedProject} rejected as an unsafe path segment; treating the directory as an unresolved pattern`,
    );
  }
  for (const d of report.memory.directories) {
    if (d.unresolved) {
      // The rejection warning above names the rejected value once; each
      // affected directory still gets its own per-directory note below
      // (worded for the rejected case) so several {project}-templated
      // directories all stay visible instead of being collapsed into the
      // single warn line (task `e904f25a`).
      if (rejectionActive) {
        out.push(
          `  ℹ memory directory pattern: ${d.path} (--project ${rejectedProject} rejected; treated as unresolved)`,
        );
      } else {
        // Plain `else`, not a `projectRejected === null` re-test: this
        // branch is reached only from inside `if (d.unresolved)`, which
        // makes `projectRejectionWarns`' second conjunct true, so
        // `rejectionActive` being false here already means
        // `projectRejected === null` (see its definition in
        // `src/probes/memory.ts`).
        out.push(`  ℹ memory directory pattern: ${d.path} (resolved per-project at runtime)`);
      }
    } else if (!d.exists) {
      out.push(`  ⚠ memory directory missing: ${escapeControlCharsForDisplay(d.path)}`);
    }
  }
  if (report.memory.staleMemories.length > 0) {
    out.push(
      `  ⚠ ${report.memory.staleMemories.length} memories haven't been touched in > retention.staleness_days threshold`,
    );
    for (const m of report.memory.staleMemories) {
      out.push(`    ${m.path} (${describeStaleness(m.lastTouched)})`);
    }
  }
  if (
    report.memory.routerExecutable?.exists &&
    report.memory.directories.every((d) => d.exists) &&
    report.memory.staleMemories.length === 0
  ) {
    // OK section already rendered the router line; nothing else to add
  }
  return out;
}

function formatHooksSection(report: DoctorReport): string[] {
  const out: string[] = ["", "Hooks"];
  for (const h of report.hooks) {
    const marker = h.status === "ok" ? "✓" : h.status === "warn" ? "⚠" : "✗";
    const tail = h.message ? `  ${h.message}` : "";
    out.push(`  ${marker} ${h.name}  ${h.event}, blocking: ${h.blocking}${tail}`);
    if (h.version) {
      const vMarker = h.version.status === "ok" ? "✓" : "⚠";
      out.push(`      ${vMarker} version: ${escapeControlCharsForDisplay(h.version.message)}`);
    }
  }
  if (report.hooks.length === 0) out.push(`  (no hooks declared)`);
  return out;
}

// Names the runtime the pack checks below expanded against (task
// 04b8abcf): the one a plain `harness apply` would select, so a report on a
// codex-recorded machine says codex rather than implying claude-code.
function formatPackExpansionRuntimeSection(report: DoctorReport): string[] {
  const { runtime, source, previousRuntime, warning } = report.packExpansionRuntime;
  const how =
    source === "last-apply"
      ? "recorded by the last apply"
      : source === "inferred"
        ? "inferred from the last apply's generated files"
        : source === "unrecorded"
          ? "the last apply recorded no runtime; default"
          : "no apply recorded yet; default";
  const prior =
    previousRuntime !== undefined && previousRuntime !== runtime
      ? ` (last apply: ${previousRuntime})`
      : "";
  return [
    "",
    `Pack expansion runtime: ${runtime} (${how})${prior}`,
    ...(warning !== undefined ? [`  warning: ${escapeControlCharsForDisplay(warning)}`] : []),
  ];
}

// Policy Packs section: declared-but-not-live + per-pack `config:`
// shape gaps. A pack whose `source` or builtin `name` doesn't resolve
// gets silently skipped by `expandPolicyPacks`; a pack whose `config:`
// keys typo (`protected_brnches`, `protected_branches: "master"`) falls through
// to runtime fallbacks and only surfaces when the hook finally fires.
// Both render ✗ here. Section stays silent when the lists are empty
// (the healthy case is common; a noisy ✓ would dilute doctor's signal).
function formatPolicyPacksSection(report: DoctorReport): string[] {
  const { unresolved, configIssues, versionGaps, uxDrift } =
    report.policyPacks;
  if (
    unresolved.length === 0 &&
    configIssues.length === 0 &&
    versionGaps.length === 0 &&
    uxDrift.length === 0
  ) {
    return [];
  }
  const out: string[] = ["", "Policy Packs"];
  for (const u of unresolved) {
    out.push(`  ✗ ${u.name}  ${u.detail}`);
    out.push(
      `      the pack is declared but not live; its hooks will not fire at runtime. Fix \`source:\` or the pack \`name:\`, then re-run \`harness apply\`.`,
    );
  }
  for (const issue of configIssues) {
    const where =
      issue.configPath.length > 0 ? `.config.${issue.configPath}` : `.config`;
    out.push(`  ✗ ${issue.name}${where}  ${issue.message}`);
    out.push(
      `      the value is rejected by the pack's config schema; the runtime would fall back to a default and the misconfig would only surface when the hook fires.`,
    );
  }
  for (const gap of versionGaps) {
    out.push(
      `  ⚠ ${escapeControlCharsForDisplay(gap.name)}.min_version  ${escapeControlCharsForDisplay(gap.message)}`,
    );
    out.push(
      `      builtin packs ship with harness and have no separate version to check, so this floor cannot be enforced. Remove \`min_version\` from this \`policy_packs\` entry.`,
    );
  }
  for (const drift of uxDrift) {
    out.push(
      `  ⚠ ${escapeControlCharsForDisplay(drift.name)}.config.${escapeControlCharsForDisplay(drift.fields.join("/"))}  ${escapeControlCharsForDisplay(drift.message)}`,
    );
  }
  return out;
}

function formatCodexTargetSection(report: DoctorReport): string[] {
  if (!report.codexTarget) return [];
  const out: string[] = ["", "Target: codex"];
  for (const c of report.codexTarget.checks) {
    const marker = c.status === "ok" ? "✓" : c.status === "warn" ? "⚠" : "✗";
    out.push(`  ${marker} ${c.name}  ${c.message}`);
  }
  return out;
}

function formatOpencodeTargetSection(report: DoctorReport): string[] {
  if (!report.opencodeTarget) return [];
  const out: string[] = ["", "Target: opencode"];
  for (const c of report.opencodeTarget.checks) {
    const marker = c.status === "ok" ? "✓" : c.status === "warn" ? "⚠" : "✗";
    out.push(`  ${marker} ${c.name}  ${c.message}`);
  }
  return out;
}

function formatSummary(report: DoctorReport): string[] {
  const out: string[] = ["", "Summary"];
  const errLabel = report.errorCount === 1 ? "error" : "errors";
  const warnLabel = report.warningCount === 1 ? "warning" : "warnings";
  out.push(`  ${report.errorCount} ${errLabel}`);
  out.push(`  ${report.warningCount} ${warnLabel}`);
  return out;
}

// Grounding wiring section (task 129e1b94): rendered only when the report
// carries a grounding section, i.e. an enabled grounding-mcp entry exists.
// Manifests that don't use grounding stay silent, same policy as the Risk
// Gate section above.
function formatGroundingSection(report: DoctorReport): string[] {
  const g = report.grounding;
  if (g === undefined) return [];
  const out: string[] = ["", "Grounding"];
  const source = g.envOverride !== null ? "operator env override" : "grounding.evidence_ledger.path";
  out.push(`  evidence ledger: ${g.ledgerPath} (${source})`);
  if (g.warnings.length === 0) {
    out.push("  ✓ ledger path writable; grounding: projects EVIDENCE_LEDGER_DB onto grounding-mcp");
  } else {
    for (const w of g.warnings) out.push(`  ⚠ ${escapeControlCharsForDisplay(w)}`);
  }
  return out;
}

function formatHookLivenessSection(report: DoctorReport): string[] {
  const section = report.hookLiveness;
  if (section === undefined) return [];
  const out: string[] = ["", "Hook liveness (generated hooks vs live config)"];
  for (const r of section.runtimes) {
    out.push(`  ${r.runtime}: ${r.livePath}`);
    if (r.entries.length === 0) {
      out.push("    (no generated hooks to compare)");
      continue;
    }
    for (const e of r.entries) {
      const marker = e.status === "ok" ? "✓" : e.status === "warn" ? "⚠" : e.status === "info" ? "ℹ" : "✗";
      out.push(`    ${marker} ${e.message}`);
    }
  }
  return out;
}

function formatClaudeMcpSection(report: DoctorReport): string[] {
  const c = report.claudeMcp;
  if (c === undefined) return [];
  const out: string[] = ["", "Claude Code MCP Registration"];
  out.push(
    "  ℹ verified via `claude mcp list` (user scope); assumes Claude Code is the effective " +
      "MCP runtime — doctor has no per-runtime gate for this check yet",
  );
  switch (c.listStatus) {
    case "skipped":
      out.push(`  ~ not probed (${c.listMessage ?? "--shallow"})`);
      break;
    case "cli-missing":
      out.push("  ~ claude CLI not found on PATH — skipping live registration check");
      break;
    case "timeout":
    case "error":
      // The explanatory line is rendered via the `warnings` loop below
      // (it also needs to roll into warningCount, so it lives there —
      // rendering it twice would just duplicate the same text).
      break;
    case "ok":
      if (c.entries.length === 0) {
        out.push("  (no enabled tools.mcp[] servers to check)");
      } else {
        for (const e of c.entries) {
          const marker = e.status === "ok" ? "✓" : e.status === "warn" ? "⚠" : "✗";
          out.push(`  ${marker} ${e.name}  ${e.message}`);
        }
      }
      break;
  }
  for (const w of c.warnings) out.push(`  ⚠ ${escapeControlCharsForDisplay(w)}`);
  return out;
}

export function format(report: DoctorReport): string {
  const lines: string[] = [formatHeader(report)];
  lines.push(...formatManifestSection(report));
  lines.push(...formatEnvironmentSection(report));
  lines.push(...formatToolsSection(report));
  lines.push(...formatMemorySection(report));
  lines.push(...formatHooksSection(report));
  lines.push(...formatHookLivenessSection(report));
  lines.push(...formatPackExpansionRuntimeSection(report));
  lines.push(...formatPolicyPacksSection(report));
  lines.push(...formatGroundingSection(report));
  lines.push(...formatClaudeMcpSection(report));
  lines.push(...formatCodexTargetSection(report));
  lines.push(...formatOpencodeTargetSection(report));
  lines.push(...formatSummary(report));
  lines.push("");
  // One escape at the join covers every section, including the lines that
  // interpolate report values with no escape of their own (npm bin path,
  // MCP and CLI versions, hook status, liveness, target lines). The
  // per-site escapes above stay: escaping twice equals escaping once, since
  // the escape output holds no character the class matches. The newline
  // between lines is the join's own and is never escaped.
  return lines.map((l) => escapeControlCharsForDisplay(l)).join("\n");
}
