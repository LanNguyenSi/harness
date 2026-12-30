import { describe, expect, it } from "vitest";
import { parse as parseToml } from "smol-toml";
import { generateCodexConfig } from "../../src/cli/apply/generate-codex-config.js";
import { generateSettings } from "../../src/cli/apply/generate-settings.js";
import { expandPolicyPacks } from "../../src/policy-packs/expand.js";
import { parseManifest } from "../../src/schema/index.js";

function buildManifest(
  packs: unknown[],
  extraHooks: unknown[] = [],
): ReturnType<typeof parseManifest> {
  return parseManifest({
    version: 1,
    hooks: extraHooks,
    policy_packs: packs,
  });
}

describe("expandPolicyPacks", () => {
  it("returns an empty result when policy_packs is empty", () => {
    const m = parseManifest({ version: 1 });
    const r = expandPolicyPacks(m);
    expect(r).toEqual({ hooks: [], files: [], warnings: [], skipped: [] });
  });

  it("resolves the branch-protection builtin into one blocking PreToolUse hook + 1 instructions file, on every runtime", () => {
    const m = buildManifest([{ name: "branch-protection" }]);
    for (const runtime of ["claude-code", "codex"] as const) {
      const r = expandPolicyPacks(m, runtime);
      expect(r.hooks.map((h) => [h.name, h.event, h.blocking]), `runtime ${runtime}`).toEqual([
        ["policy-pack:branch-protection:pre-tool-use", "PreToolUse", "hard"],
      ]);
      expect(r.files, `runtime ${runtime}`).toHaveLength(1);
      expect(r.files[0]?.relativePath).toBe("policy-packs/branch-protection/instructions.md");
      expect(r.warnings).toEqual([]);
    }
  });

  it("skips an enabled:false pack and records its name in `skipped`", () => {
    const m = buildManifest([
      {
        name: "branch-protection",
        enabled: false,
      },
    ]);
    const r = expandPolicyPacks(m);
    expect(r.hooks).toEqual([]);
    expect(r.files).toEqual([]);
    expect(r.skipped).toEqual(["branch-protection"]);
  });

  it("warns and skips when source is not 'builtin'", () => {
    const m = buildManifest([
      { name: "branch-protection", source: "path:./somewhere" },
    ]);
    const r = expandPolicyPacks(m);
    expect(r.hooks).toEqual([]);
    expect(r.files).toEqual([]);
    expect(r.warnings.length).toBe(1);
    expect(r.warnings[0]).toMatch(/source .* is not recognised/);
  });

  it("warns and skips when name is not a known builtin", () => {
    const m = buildManifest([{ name: "no-such-pack" }]);
    const r = expandPolicyPacks(m);
    expect(r.hooks).toEqual([]);
    expect(r.files).toEqual([]);
    expect(r.warnings.length).toBe(1);
    expect(r.warnings[0]).toMatch(/not a known builtin pack/);
  });

  it("aggregates enabled packs independently: a resolving builtin plus an unknown name", () => {
    // The unknown second entry proves the loop in expand.ts (a) iterates
    // over every entry, (b) records the warning without dropping the
    // first pack's contributions, (c) preserves the resolvable pack's
    // contribution on the way through. `branch-protection` contributes
    // exactly one PreToolUse blocker and one instructions file, so the
    // counts are exact.
    const m = buildManifest([
      { name: "branch-protection" },
      { name: "no-such-pack" },
    ]);
    const r = expandPolicyPacks(m);
    expect(r.hooks).toHaveLength(1);
    expect(r.files).toHaveLength(1);
    const unknownNameWarnings = r.warnings.filter((w) =>
      w.includes("not a known builtin pack"),
    );
    expect(unknownNameWarnings).toHaveLength(1);
    expect(unknownNameWarnings[0]).toContain("no-such-pack");
  });

  it("drops a pack hook whose name collides with a manifest hooks[] entry", () => {
    const m = buildManifest(
      [{ name: "branch-protection" }],
      [
        {
          name: "policy-pack:branch-protection:pre-tool-use",
          event: "PreToolUse",
          command: "/usr/local/bin/handler.sh",
          blocking: false,
          budget_ms: 5000,
        },
      ],
    );
    const r = expandPolicyPacks(m);
    expect(r.hooks).toHaveLength(0); // 1 contribution - 1 dropped collision (PreToolUse)
    expect(
      r.hooks.find((h) => h.name === "policy-pack:branch-protection:pre-tool-use"),
    ).toBeUndefined();
    expect(r.files).toHaveLength(1); // positive: the pack resolved, its instructions file remains
    expect(
      r.warnings.some((w) => w.includes("collides with a manifest hooks")),
    ).toBe(true);
  });
});

describe("the merge-guard builtin", () => {
  // The line spelled out, so the test does not move with the builder.
  const line = (args: string): string =>
    `/bin/sh -c 'command -v harness >/dev/null 2>&1 || { echo "harness not found on PATH: the merge guard cannot run, so this tool call is blocked. ` +
    `Ask the operator to fix the harness install or PATH; do not edit hook settings yourself." >&2; exit 2; }; ` +
    `harness pack hook merge-guard${args}; rc=$?; [ "$rc" -eq 0 ] || [ "$rc" -eq 2 ] || ` +
    `{ echo "harness hook could not run (exit $rc), so this tool call is blocked. ` +
    `Ask the operator to fix the harness install or PATH; do not edit hook settings yourself." >&2; exit 2; }; exit "$rc"'`;
  type Emitted = { matcher: string; hooks: Array<{ command: string; timeout: number }> };

  it.each([
    {
      runtime: "claude-code" as const,
      matcher: "Bash|Monitor",
      args: "",
      artefact: "wired into the harness-managed `settings.json`:",
      contract: "a JSON deny envelope",
    },
    {
      runtime: "codex" as const,
      matcher: "Bash|shell|exec_command|functions.exec_command",
      args: " --runtime codex",
      artefact: "wired into the `harness.generated/codex/config.toml`:",
      contract: "exits 2 with the reason on stderr",
    },
  ])("on $runtime writes one hard PreToolUse blocker on $matcher", ({ runtime, matcher, args, artefact, contract }) => {
    const base = buildManifest([{ name: "merge-guard" }]);
    const r = expandPolicyPacks(base, runtime);
    expect(r.warnings).toEqual([]);
    expect(r.hooks.map((h) => [h.name, h.event, h.blocking, h.budget_ms])).toEqual([
      ["policy-pack:merge-guard:pre-tool-use", "PreToolUse", "hard", 5000],
    ]);
    expect(r.files.map((f) => f.relativePath)).toEqual(["policy-packs/merge-guard/instructions.md"]);
    expect(r.files[0]?.content).toContain(`## Runtime\n\n${runtime}\n`);
    expect(r.files[0]?.content).toContain(contract);
    expect(r.files[0]?.content).toContain(artefact);
    expect(r.files[0]?.content).toContain(`(\`harness pack hook merge-guard${args}\`, blocking: hard)`);
    // What the runtime reads: the matcher after the projection, and the line.
    const manifest = { ...base, hooks: r.hooks };
    const groups =
      runtime === "codex"
        ? (parseToml(generateCodexConfig(manifest).content) as { hooks: { PreToolUse: Emitted[] } }).hooks.PreToolUse
        : (generateSettings(manifest).hooks["PreToolUse"] as unknown as Emitted[]);
    expect(groups.map((g) => [g.matcher, g.hooks.map((h) => [h.command, h.timeout])])).toEqual([
      [matcher, [[line(args), 5]]],
    ]);
  });

  it("says on opencode that nothing is wired", () => {
    const r = expandPolicyPacks(buildManifest([{ name: "merge-guard" }]), "opencode");
    expect(r.files[0]?.content).toContain("**not wired** under `--runtime opencode`");
    expect(r.files[0]?.content).not.toContain("wired into the");
  });
});
