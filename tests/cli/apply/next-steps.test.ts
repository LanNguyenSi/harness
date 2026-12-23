import { describe, expect, it } from "vitest";
import { formatNextSteps } from "../../../src/cli/apply/next-steps.js";

describe("formatNextSteps", () => {
  it("default (no --target) recommends the user-global merge first and warns nothing is wired yet", () => {
    const s = formatNextSteps({
      generatedSettingsPath: "/abs/harness.generated/settings.json",
    });
    expect(s).toContain("Nothing is wired into Claude Code yet");
    expect(s).toContain("Recommended next step");
    // Recommended path appears before the alternatives header.
    const recIdx = s.indexOf("harness apply --target ~/.claude/settings.json --merge");
    const altIdx = s.indexOf("Alternatives:");
    expect(recIdx).toBeGreaterThan(-1);
    expect(altIdx).toBeGreaterThan(recIdx);
    expect(s).toContain("--settings /abs/harness.generated/settings.json");
    expect(s).toContain("--target .claude/settings.local.json --merge");
  });

  it("with targetPath collapses to a verify hint that includes --settings", () => {
    const s = formatNextSteps({
      generatedSettingsPath: "/abs/harness.generated/settings.json",
      targetPath: "/home/x/.claude/settings.local.json",
    });
    expect(s).toContain("wired into /home/x/.claude/settings.local.json");
    expect(s).toContain("verify: claude -p");
    // Non-canonical target paths aren't picked up by Claude Code's
    // settings discovery, so the verify line MUST include --settings.
    expect(s).toContain("--settings /home/x/.claude/settings.local.json");
    // Should NOT include the three-option block when wired up.
    expect(s).not.toContain("Next steps to wire into Claude Code:");
  });

  it("never hallucinates flags Claude Code doesn't have (regression)", () => {
    // The whole feature was motivated by an agent fabricating
    // `--output-dir` for `claude -p`. The hint must not mention it.
    const s1 = formatNextSteps({
      generatedSettingsPath: "/x/settings.json",
    });
    const s2 = formatNextSteps({
      generatedSettingsPath: "/x/settings.json",
      targetPath: "/y/settings.local.json",
    });
    expect(s1).not.toContain("--output-dir");
    expect(s2).not.toContain("--output-dir");
  });

  it("uses absolute paths so suggestions do not depend on cwd", () => {
    const s = formatNextSteps({ generatedSettingsPath: "/abs/x/settings.json" });
    expect(s).toContain("/abs/x/settings.json");
    expect(s).not.toMatch(/^\.\//m);
  });

  it("runtime claude-code (explicit) matches the default (no runtime field) output byte-for-byte", () => {
    // Golden pin (task f9d49e97, acceptance criterion 1): runtime-aware
    // branching must not change a single byte of the claude-code hint.
    const base = { generatedSettingsPath: "/abs/harness.generated/settings.json" };
    const withoutRuntime = formatNextSteps(base);
    const withClaudeCode = formatNextSteps({ ...base, runtime: "claude-code" });
    expect(withClaudeCode).toBe(withoutRuntime);
    expect(withoutRuntime).toBe(
      [
        "",
        "Generated files written. Nothing is wired into Claude Code yet.",
        "",
        "Recommended next step (wires into your user-global Claude settings):",
        "  harness apply --target ~/.claude/settings.json --merge",
        "",
        "Alternatives:",
        "  • Project-scoped:  harness apply --target .claude/settings.local.json --merge",
        '  • One-shot only:   claude -p "..." --settings /abs/harness.generated/settings.json',
        "",
      ].join("\n"),
    );
  });

  it("runtime codex: no settings.json / --target recommendation, points at config.toml and --install instead", () => {
    const s = formatNextSteps({
      generatedSettingsPath: "/abs/harness.generated/settings.json",
      codexConfigPath: "/abs/harness.generated/codex/config.toml",
      runtime: "codex",
    });
    expect(s).toContain("/abs/harness.generated/codex/config.toml");
    expect(s).toContain("harness apply --runtime codex --install");
    expect(s).toContain("~/.codex/config.toml");
    expect(s).not.toContain("--target");
    expect(s).not.toContain("settings.json");
    expect(s).not.toContain("claude -p");
    expect(s).not.toContain("--merge");
  });

  it("runtime codex with a successful --install: reports what was installed, where, and the backup path", () => {
    const s = formatNextSteps({
      generatedSettingsPath: "/abs/harness.generated/settings.json",
      codexConfigPath: "/abs/harness.generated/codex/config.toml",
      runtime: "codex",
      codexInstall: {
        configPath: "/home/x/.codex/config.toml",
        written: true,
        backupPath: "/home/x/.codex/config.toml.bak-20260101T000000Z",
      },
    });
    expect(s).toContain("Installed");
    expect(s).toContain("/home/x/.codex/config.toml");
    expect(s).toContain("/home/x/.codex/config.toml.bak-20260101T000000Z");
    // Pin the exact write lede line, config path included: a mutant that
    // drops " into ${installedPath}" from the lede would still pass a bare
    // toContain("/home/x/.codex/config.toml") check above, because the
    // backup line ("/home/x/.codex/config.toml.bak-...") also starts with
    // that same path.
    expect(s).toContain(
      "Installed the harness-managed hook block into /home/x/.codex/config.toml.\n",
    );
    // The old always-claims-nothing-installed lede must be gone.
    expect(s).not.toContain("Nothing is installed into Codex yet");
    // Regression pin: collapsing the install branch back to the plain
    // "generated, nothing installed yet" text (the bug) must fail this.
    expect(s).not.toBe(
      formatNextSteps({
        generatedSettingsPath: "/abs/harness.generated/settings.json",
        codexConfigPath: "/abs/harness.generated/codex/config.toml",
        runtime: "codex",
      }),
    );
  });

  it("runtime codex with a no-op --install (config already current): does not claim a write", () => {
    const s = formatNextSteps({
      generatedSettingsPath: "/abs/harness.generated/settings.json",
      codexConfigPath: "/abs/harness.generated/codex/config.toml",
      runtime: "codex",
      codexInstall: {
        configPath: "/home/x/.codex/config.toml",
        written: false,
      },
    });
    expect(s).toContain("/home/x/.codex/config.toml");
    expect(s).toContain("Nothing written");
    expect(s).not.toContain("Installed");
    expect(s).not.toContain("Nothing is installed into Codex yet");
    expect(s).not.toContain("undefined");
  });

  it("runtime codex without --install keeps the original text unchanged", () => {
    const s = formatNextSteps({
      generatedSettingsPath: "/abs/harness.generated/settings.json",
      codexConfigPath: "/abs/harness.generated/codex/config.toml",
      runtime: "codex",
    });
    expect(s).toBe(
      [
        "",
        "Codex config generated. Nothing is installed into Codex yet.",
        "  /abs/harness.generated/codex/config.toml",
        "",
        "Install the harness-managed hook block into ~/.codex/config.toml:",
        "  harness apply --runtime codex --install",
        "",
        "Override the install path with --codex-config <path>.",
        "",
      ].join("\n"),
    );
  });

  it("runtime codex without --install and a named config: the install command repeats it, shell-quoted, and the generic override line is gone", () => {
    const base = {
      generatedSettingsPath: "/abs/harness.generated/settings.json",
      codexConfigPath: "/abs/harness.generated/codex/config.toml",
      runtime: "codex",
    } as const;
    expect(formatNextSteps({ ...base, codexInstallTarget: "/home/x y/it's/config.toml" })).toBe(
      [
        "",
        "Codex config generated. Nothing is installed into Codex yet.",
        "  /abs/harness.generated/codex/config.toml",
        "",
        "Install the harness-managed hook block into /home/x y/it's/config.toml:",
        "  harness apply --runtime codex --install --codex-config '/home/x y/it'\\''s/config.toml'",
        "",
      ].join("\n"),
    );
    // A plain path stays bare; the command still carries the flag.
    expect(formatNextSteps({ ...base, codexInstallTarget: "/home/x/c.toml" })).toContain(
      "  harness apply --runtime codex --install --codex-config /home/x/c.toml\n",
    );
    // No named config: no flag in the command.
    expect(formatNextSteps(base)).not.toContain("install --codex-config");
  });

  const installCommand = "harness apply --runtime codex --install";
  const userGlobal = "harness apply --target ~/.claude/settings.json --merge";
  const projectScoped = "harness apply --target .claude/settings.local.json --merge";
  it.each([
    {
      name: "codex, --config",
      ctx: { runtime: "codex", configPath: "/m/harness.yaml" },
      commands: [`${installCommand} --config /m/harness.yaml`],
    },
    {
      name: "codex, --project",
      ctx: { runtime: "codex", project: "my-app" },
      commands: [`${installCommand} --project my-app`],
    },
    {
      name: "codex, both, each needing quotes",
      ctx: { runtime: "codex", configPath: "/m x/it's.yaml", project: "my app" },
      commands: [`${installCommand} --config '/m x/it'\\''s.yaml' --project 'my app'`],
    },
    {
      name: "codex, both next to --codex-config",
      ctx: { runtime: "codex", codexInstallTarget: "/c.toml", configPath: "/m.yaml", project: "p" },
      commands: [`${installCommand} --codex-config /c.toml --config /m.yaml --project p`],
    },
    {
      // It selects no layer, but apply still puts it into a {project} memory path.
      name: "codex, a project name with a separator",
      ctx: { runtime: "codex", project: "a/b" },
      commands: [`${installCommand} --project a/b`],
    },
    {
      name: "codex, a project name with a direction mark, which selects its layer",
      ctx: { runtime: "codex", project: "a\u200fb" },
      commands: [`${installCommand} --project 'a\u200fb'`],
    },
    {
      name: "claude-code, --config",
      ctx: { configPath: "/m x/harness.yaml" },
      commands: [
        `${userGlobal} --config '/m x/harness.yaml'`,
        `${projectScoped} --config '/m x/harness.yaml'`,
      ],
    },
    {
      name: "claude-code, --project",
      ctx: { project: "my app" },
      commands: [`${userGlobal} --project 'my app'`, `${projectScoped} --project 'my app'`],
    },
    {
      name: "claude-code, both",
      ctx: { configPath: "/m.yaml", project: "p" },
      commands: [
        `${userGlobal} --config /m.yaml --project p`,
        `${projectScoped} --config /m.yaml --project p`,
      ],
    },
  ] as const)("every printed apply command repeats the call's manifest options: $name", ({ ctx, commands }) => {
    const s = formatNextSteps({ generatedSettingsPath: "/abs/settings.json", ...ctx });
    const printed = s
      .split("\n")
      .filter((line) => line.includes("harness apply"))
      .map((line) => line.slice(line.indexOf("harness apply")));
    expect(printed).toEqual(commands);
  });

  it.each([
    { name: "codex", ctx: { runtime: "codex" }, commands: [installCommand] },
    {
      name: "codex, --config",
      ctx: { runtime: "codex", configPath: "/m.yaml" },
      commands: [`${installCommand} --config /m.yaml`],
    },
    { name: "claude-code", ctx: {}, commands: [userGlobal, projectScoped] },
  ] as const)(
    "leaves out --project, and only that, exactly for a name with a control character (C0, DEL, C1): $name",
    ({ ctx, commands }) => {
      for (let code = 0; code <= 0x100; code++) {
        const project = `a${String.fromCharCode(code)}b`;
        const s = formatNextSteps({ generatedSettingsPath: "/abs/settings.json", ...ctx, project });
        const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
        const label = `U+${code.toString(16).padStart(4, "0")}`;
        for (const command of commands) {
          expect(s, label).toContain(isControl ? `${command}\n` : `${command} --project `);
        }
        expect(s.includes("--project"), label).toBe(!isControl);
      }
    },
  );

  it("runtime opencode: no settings.json / --target recommendation, points at $OPENCODE_CONFIG / mcp-block-copy instead", () => {
    const s = formatNextSteps({
      generatedSettingsPath: "/abs/harness.generated/settings.json",
      opencodeConfigPath: "/abs/harness.generated/opencode/opencode.json",
      runtime: "opencode",
    });
    expect(s).toContain("/abs/harness.generated/opencode/opencode.json");
    expect(s).toContain("$OPENCODE_CONFIG");
    expect(s).toContain("mcp");
    expect(s).not.toContain("--target");
    expect(s).not.toContain("settings.json");
    expect(s).not.toContain("claude -p");
    expect(s).not.toContain("--merge");
  });
});
