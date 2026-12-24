import { describe, expect, it } from "vitest";
import { nameManifestInRefusal } from "../../../src/cli/apply/next-steps.js";
import { formatNextSteps } from "../../../src/cli/apply/next-steps.js";
import { CODEX_INSTALL_COMMAND } from "../../../src/cli/gate/codex-snapshot.js";
import { SAFE_WORD_CHARS, shellQuote } from "../../../src/cli/shell-quote.js";

describe("nameManifestInRefusal", () => {
  it("keeps the call's options whatever form shellQuote gives the config path", () => {
    // Built through shellQuote, as the installer builds it: widening the
    // bare-word class widens both sides together, so a bare form the
    // pattern no longer recognised would drop the call's options.
    const message = `refused: run \`${CODEX_INSTALL_COMMAND} --codex-config ${shellQuote("/c=x.toml")}\` instead`;
    const named = nameManifestInRefusal(message, { configPath: "/m.yaml", project: "p" });
    expect(named).toContain(
      `\`${CODEX_INSTALL_COMMAND} --codex-config ${shellQuote("/c=x.toml")} --config /m.yaml --project p\``,
    );
  });

  // Every character shellQuote leaves bare must be recognised in a bare
  // --codex-config word, or widening the class would drop the options.
  it.each([...SAFE_WORD_CHARS])(
    "recognises a bare --codex-config word carrying %j",
    (ch) => {
      const word = `/c${ch}x.toml`;
      const named = nameManifestInRefusal(
        `refused: run \`${CODEX_INSTALL_COMMAND} --codex-config ${word}\` instead`,
        { configPath: "/m.yaml", project: "p" },
      );
      expect(named).toContain(
        `\`${CODEX_INSTALL_COMMAND} --codex-config ${word} --config /m.yaml --project p\``,
      );
    },
  );
});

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

  const RUN_AGAIN = "Run this apply call again with";
  it.each([
    {
      name: "codex, --config",
      ctx: { runtime: "codex", configPath: "/m\u001bn/h.yaml" },
      shown: [`--config /m\\u001Bn/h.yaml. ${RUN_AGAIN} \`--runtime codex --install\` added.`],
    },
    {
      name: "codex, --codex-config",
      ctx: { runtime: "codex", codexInstallTarget: "/c\nd.toml", configPath: "/m.yaml" },
      shown: ["into /c\\u000Ad.toml:", "control characters in --codex-config /c\\u000Ad.toml."],
    },
    {
      name: "claude-code, --config",
      ctx: { configPath: "/m\u009bn/h.yaml" },
      shown: [
        `--config /m\\u009Bn/h.yaml. ${RUN_AGAIN} \`--target ~/.claude/settings.json --merge\` added.`,
        `${RUN_AGAIN} \`--target .claude/settings.local.json --merge\` added.`,
      ],
    },
    {
      name: "codex, --project with a direction mark",
      ctx: { runtime: "codex", project: "a\u200fb" },
      shown: [`--project a\\u200Fb. ${RUN_AGAIN} \`--runtime codex --install\` added.`],
    },
    {
      name: "claude-code, --project with a line separator",
      ctx: { project: "a\u2028b" },
      shown: [
        `--project a\\u2028b. ${RUN_AGAIN} \`--target ~/.claude/settings.json --merge\` added.`,
        `${RUN_AGAIN} \`--target .claude/settings.local.json --merge\` added.`,
      ],
    },
    {
      name: "two values in one call",
      ctx: { runtime: "codex", codexInstallTarget: "/c\u001b.toml", project: "a\u200fb" },
      shown: ["control characters in --codex-config /c\\u001B.toml and --project a\\u200Fb."],
    },
  ] as const)(
    "a value with control characters is shown escaped and gets no command: $name",
    ({ ctx, shown }) => {
      const s = formatNextSteps({ generatedSettingsPath: "/abs/settings.json", ...ctx });
      for (const text of shown) expect(s).toContain(text);
      expect(s).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u009b\u200f\u2028]/);
      expect(s).not.toMatch(/harness apply (--runtime|--target)/);
    },
  );

  it.each([
    { name: "generated settings", ctx: { generatedSettingsPath: "/g\u001b/settings.json" } },
    { name: "target", ctx: { targetPath: "/t\u001b/settings.json" } },
    { name: "codex generated config", ctx: { runtime: "codex", codexConfigPath: "/g\u001b/config.toml" } },
    {
      name: "codex generated config, next to a named --codex-config",
      ctx: { runtime: "codex", codexInstallTarget: "/c.toml", codexConfigPath: "/g\u001b/config.toml" },
    },
    { name: "opencode generated config", ctx: { runtime: "opencode", opencodeConfigPath: "/g\u001b/o.json" } },
    {
      name: "installed config and backup",
      ctx: { runtime: "codex", codexInstall: { configPath: "/c\u001b", written: true, backupPath: "/b\u001b" } },
    },
    {
      name: "installed config, nothing written",
      ctx: { runtime: "codex", codexInstall: { configPath: "/c\u001b", written: false } },
    },
  ] as const)("no printed path carries a raw control character: $name", ({ ctx }) => {
    const s = formatNextSteps({ generatedSettingsPath: "/abs/settings.json", ...ctx });
    expect(s).toContain("\\u001B");
    expect(s).not.toContain("\u001b");
    expect(s).not.toMatch(/claude -p .*u001B/);
  });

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
