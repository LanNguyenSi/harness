// Tests for the claude-code MCP registration health check (task
// init-mcp-wiring-claude-code/T-003). Verifies the section gating, the
// per-server status mapping against a parsed `claude mcp list` output
// (all five status paths + the CLI-missing / timeout degrade paths), and
// the dead settings.json `mcpServers` block warning. Every test injects
// `claudeMcpExec` (and, where relevant, `npmBinExec`) so no real `claude`
// / `npm` CLI is ever spawned — see `src/cli/doctor/claude-mcp.ts` for
// the injectable-exec convention this mirrors.
//
// Hermeticity (task e345db80): every test that reaches the dead
// settings.json block check passes `envOverride` (the `env` seam in
// `BuildClaudeMcpRegistrationOptions`) alongside the temp `homeOverride`,
// so `resolveSettingsPath` can never fall back to `process.env` and pick
// up the developer's real `CLAUDE_CONFIG_DIR` (or, transitively, their
// real home's `~/.claude/settings.json`). Before this, the
// absent / non-object `mcpServers` early return in
// `findDeadSettingsMcpNames` read local-only coverage from the operator's
// settings file, making the local and CI numbers differ.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { doctor } from "../../src/cli/doctor/index.js";
import { format } from "../../src/cli/doctor/format.js";
import { buildDesiredMcpServers } from "../../src/cli/apply/generate-settings.js";
import { parseManifest } from "../../src/schema/index.js";
import { posixSingleQuote, type ClaudeMcpExec } from "../../src/io/claude-mcp.js";
import { HermeticSpawnViolationError } from "../../src/runtime/hermetic-spawn-guard.js";
import { STUB_NPM_BIN_EXEC_UNKNOWN as STUB_NPM_BIN_EXEC } from "../_helpers/npm-bin-exec.js";

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function makeFixture(files: Record<string, string>): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-doctor-claude-mcp-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const [rel, contents] of Object.entries(files)) {
    const full = path.join(home, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents, "utf8");
  }
  return home;
}

function execWithStdout(stdout: string): ClaudeMcpExec {
  return async () => ({ code: 0, stdout, stderr: "", enoent: false, timedOut: false });
}

function execCliMissing(): ClaudeMcpExec {
  return async () => ({ code: 127, stdout: "", stderr: "", enoent: true, timedOut: false });
}

function execTimeout(): ClaudeMcpExec {
  return async () => ({ code: -1, stdout: "", stderr: "", enoent: false, timedOut: true });
}

function execThrowsIfCalled(): ClaudeMcpExec {
  return async () => {
    throw new Error("claude mcp list must not be spawned in this test");
  };
}

function manifestWithMcp(entries: string): string {
  return `version: 1
hooks: []
policies: []
doctor:
  ignore_template_drift:
    - deny-kill-switch-bypass
    - deny-session-env-strip
    - deny-pause-sentinel-forgery
tools:
  mcp:
${entries}
  builtin:
    known: [Read]
`;
}

describe("doctor — claude-code MCP registration section gating", () => {
  it("omits the section when tools.mcp is empty", async () => {
    const home = makeFixture({
      "harness.yaml": `version: 1
hooks: []
policies: []
tools:
  builtin:
    known: [Read]
`,
    });
    const report = await doctor({
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
      claudeMcpExec: execThrowsIfCalled(),
    });
    expect(report.claudeMcp).toBeUndefined();
    expect(format(report)).not.toContain("Claude Code MCP Registration");
  });

  it("includes the section (with zero entries, no live spawn) when every declared server is disabled", async () => {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: off-server\n      command: [/usr/bin/true]\n      enabled: false`,
      ),
    });
    const report = await doctor({
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      envOverride: {},
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
      claudeMcpExec: execThrowsIfCalled(),
    });
    expect(report.claudeMcp).toBeDefined();
    expect(report.claudeMcp?.listStatus).toBe("ok");
    expect(report.claudeMcp?.entries).toEqual([]);
    expect(format(report)).toContain("Claude Code MCP Registration");
  });

  it("skips the live probe under --shallow without spawning claudeMcpExec", async () => {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: alpha\n      command: [/usr/bin/true]\n      enabled: true`,
      ),
    });
    const report = await doctor({
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      envOverride: {},
      shallow: true,
      pathEnv: "",
      claudeMcpExec: execThrowsIfCalled(),
    });
    expect(report.claudeMcp?.listStatus).toBe("skipped");
    expect(report.claudeMcp?.entries).toEqual([]);
    expect(report.errorCount).toBe(0);
  });
});

describe("doctor — claude-code MCP per-server status mapping", () => {
  it("maps Connected / Failed to connect / Needs authentication / not-in-list correctly", async () => {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        [
          "    - name: ok-server\n      command: [/usr/bin/true]\n      enabled: true",
          "    - name: failed-server\n      command: [/usr/bin/true]\n      enabled: true",
          "    - name: warn-auth-server\n      command: [/usr/bin/true]\n      enabled: true",
          "    - name: missing-server\n      command: [/usr/bin/true]\n      enabled: true",
        ].join("\n"),
      ),
    });
    const listStdout = [
      "ok-server: /usr/bin/true - ✔ Connected",
      "failed-server: /usr/bin/true - ✘ Failed to connect",
      "warn-auth-server: /usr/bin/true - ! Needs authentication",
      // A foreign entry the manifest never declared — must be ignored, not
      // mistaken for one of the desired servers.
      "claude.ai Gmail: https://example.invalid/mcp - ! Needs authentication",
    ].join("\n");
    const doctorOpts = {
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      envOverride: {},
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
    };
    const report = await doctor({ ...doctorOpts, claudeMcpExec: execWithStdout(listStdout) });
    const c = report.claudeMcp;
    expect(c?.listStatus).toBe("ok");
    const byName = new Map((c?.entries ?? []).map((e) => [e.name, e]));
    expect(byName.get("ok-server")?.status).toBe("ok");
    expect(byName.get("failed-server")?.status).toBe("error");
    // A failed server started through the list inherits the reduced
    // environment doctor gave the list, so the line says that, names the
    // place a missing variable is declared, AND the second step: the list
    // starts servers from Claude's own registry, so the server must be
    // registered again afterwards to pick the declaration up. The healthy
    // line says neither.
    expect(byName.get("failed-server")?.message).toMatch(
      /reduced environment.*declare what the server needs under that server's `env:`.*claude mcp remove --scope user .*claude mcp add-json --scope user /,
    );
    expect(byName.get("ok-server")?.message).toBe("Connected");
    expect(byName.get("warn-auth-server")?.message).toBe("Needs authentication");
    expect(byName.get("warn-auth-server")?.status).toBe("warn");
    expect(byName.get("missing-server")?.status).toBe("error");
    expect(byName.get("missing-server")?.message).toMatch(/harness init/);
    // Only the four manifest-declared names, never the foreign Gmail line.
    expect([...byName.keys()].sort()).toEqual([
      "failed-server",
      "missing-server",
      "ok-server",
      "warn-auth-server",
    ]);

    // Baseline against an all-Connected list output isolates exactly what
    // THIS claudeMcp section contributes, independent of unrelated
    // baseline diagnostics this fixture happens to carry (e.g. "no memory
    // router declared" always contributes one warning).
    const baseline = await doctor({
      ...doctorOpts,
      claudeMcpExec: execWithStdout(
        [
          "ok-server: /usr/bin/true - ✔ Connected",
          "failed-server: /usr/bin/true - ✔ Connected",
          "warn-auth-server: /usr/bin/true - ✔ Connected",
          "missing-server: /usr/bin/true - ✔ Connected",
        ].join("\n"),
      ),
    });
    // Two error-status entries (failed-server, missing-server), one warn
    // (warn-auth-server); ok-server contributes nothing.
    expect(report.errorCount - baseline.errorCount).toBe(2);
    expect(report.warningCount - baseline.warningCount).toBe(1);

    const text = format(report);
    expect(text).toContain("Claude Code MCP Registration");
    expect(text).toContain("✓ ok-server");
    expect(text).toContain("✗ failed-server");
    expect(text).toContain("⚠ warn-auth-server");
    expect(text).toContain("✗ missing-server");
  });

  it("cli-missing degrades to a non-error, non-warning skip", async () => {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: alpha\n      command: [/usr/bin/true]\n      enabled: true`,
      ),
    });
    const doctorOpts = {
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      envOverride: {},
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
    };
    const baseline = await doctor({
      ...doctorOpts,
      claudeMcpExec: execWithStdout("alpha: /usr/bin/true - ✔ Connected"),
    });
    const report = await doctor({ ...doctorOpts, claudeMcpExec: execCliMissing() });
    expect(report.claudeMcp?.listStatus).toBe("cli-missing");
    expect(report.claudeMcp?.entries).toEqual([]);
    expect(report.claudeMcp?.warnings).toEqual([]);
    // cli-missing must not shift either count from the all-Connected baseline.
    expect(report.errorCount - baseline.errorCount).toBe(0);
    expect(report.warningCount - baseline.warningCount).toBe(0);
    expect(format(report)).toContain("claude CLI not found on PATH");
  });

  it("timeout degrades to a warning (not an error)", async () => {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: alpha\n      command: [/usr/bin/true]\n      enabled: true`,
      ),
    });
    const doctorOpts = {
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      envOverride: {},
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
    };
    const baseline = await doctor({
      ...doctorOpts,
      claudeMcpExec: execWithStdout("alpha: /usr/bin/true - ✔ Connected"),
    });
    const report = await doctor({ ...doctorOpts, claudeMcpExec: execTimeout() });
    expect(report.claudeMcp?.listStatus).toBe("timeout");
    expect(report.claudeMcp?.entries).toEqual([]);
    expect(report.claudeMcp?.warnings).toHaveLength(1);
    // Timeout must not become an error, but IS a warning (unlike cli-missing).
    expect(report.errorCount - baseline.errorCount).toBe(0);
    expect(report.warningCount - baseline.warningCount).toBe(1);
    expect(format(report)).toContain("could not verify claude-code MCP registration");
  });
});

// `claude mcp list` starts every registered server and hands each of them
// the environment of the list itself, so this child must not inherit the
// operator's shell. One projection for it as for the probe children
// (`src/probes/probe-env.ts`): the allowlist plus `CLAUDE_CONFIG_DIR`, which
// is the one extra name the list needs to read the same registry the
// operator's shell points at.
describe("doctor — the environment of the claude mcp list child", () => {
  const cases: Array<{
    it: string;
    parentEnv: NodeJS.ProcessEnv;
    name: string;
    want: string | undefined;
  }> = [
    { it: "carries PATH from the allowlist", parentEnv: { PATH: "/bin", HOME: "/h" }, name: "PATH", want: "/bin" },
    { it: "carries CLAUDE_CONFIG_DIR", parentEnv: { PATH: "/bin", CLAUDE_CONFIG_DIR: "/cfg" }, name: "CLAUDE_CONFIG_DIR", want: "/cfg" },
    {
      it: "carries it in the parent's lowercase spelling too",
      parentEnv: { PATH: "/bin", claude_config_dir: "/lower-cfg" },
      name: "claude_config_dir",
      want: "/lower-cfg",
    },
    {
      it: "withholds a credential name",
      parentEnv: { PATH: "/bin", CLAUDE_CONFIG_DIR: "/cfg", ANTHROPIC_API_KEY: "secret" },
      name: "ANTHROPIC_API_KEY",
      want: undefined,
    },
    {
      it: "runs without CLAUDE_CONFIG_DIR when the parent has none",
      parentEnv: { PATH: "/bin" },
      name: "CLAUDE_CONFIG_DIR",
      want: undefined,
    },
    {
      it: "carries a proxy name from the allowlist",
      parentEnv: { PATH: "/bin", HTTPS_PROXY: "http://proxy.invalid:3128" },
      name: "HTTPS_PROXY",
      want: "http://proxy.invalid:3128",
    },
  ];

  it.each(cases)("$it", async (c) => {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: alpha\n      command: [/usr/bin/true]\n      enabled: true`,
      ),
    });
    let received: NodeJS.ProcessEnv | undefined;
    let receivedArgs: string[] = [];
    await doctor({
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      envOverride: {},
      probeEnv: c.parentEnv,
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
      claudeMcpExec: async (args, _timeoutMs, _configDir, env) => {
        receivedArgs = args;
        received = env;
        return { code: 0, stdout: "alpha: /usr/bin/true - ✔ Connected", stderr: "", enoent: false, timedOut: false };
      },
    });
    // Only `claude mcp list` is spawned here; add / remove / get are this
    // check's siblings and keep their own environment (tests/io/claude-mcp.test.ts).
    expect(receivedArgs).toEqual(["mcp", "list"]);
    expect(received?.[c.name]).toBe(c.want);
  });

  it("hands the list only the allowlist plus CLAUDE_CONFIG_DIR", async () => {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: alpha\n      command: [/usr/bin/true]\n      enabled: true`,
      ),
    });
    let received: NodeJS.ProcessEnv | undefined;
    await doctor({
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      envOverride: {},
      probeEnv: { PATH: "/bin", HOME: "/h", CLAUDE_CONFIG_DIR: "/cfg", AWS_SECRET_ACCESS_KEY: "s" },
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
      claudeMcpExec: async (_args, _timeoutMs, _configDir, env) => {
        received = env;
        return { code: 0, stdout: "alpha: /usr/bin/true - ✔ Connected", stderr: "", enoent: false, timedOut: false };
      },
    });
    expect(Object.keys(received ?? {}).sort()).toEqual([
      "CLAUDE_CONFIG_DIR",
      "HOME",
      "PATH",
    ]);
  });
});

describe("doctor — dead settings.json mcpServers block", () => {
  it("warns with a migration hint when a harness-owned name is still in the dead block", async () => {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: alpha\n      command: [/usr/bin/true]\n      enabled: true`,
      ),
      ".claude/settings.json": JSON.stringify({
        mcpServers: {
          alpha: { command: "/usr/bin/true" },
          "some-foreign-tool": { command: "/usr/local/bin/foreign" },
        },
      }),
    });
    const report = await doctor({
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
      claudeMcpExec: execWithStdout("alpha: /usr/bin/true - ✔ Connected"),
      envOverride: {},
    });
    expect(report.claudeMcp?.deadSettingsBlockNames).toEqual(["alpha"]);
    expect(
      report.claudeMcp?.warnings.some(
        (w) => w.includes("alpha") && w.includes("harness init --interactive"),
      ),
    ).toBe(true);
    expect(format(report)).toContain("dead `mcpServers` block");
  });

  it("does not warn when the dead block only has foreign entries", async () => {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: alpha\n      command: [/usr/bin/true]\n      enabled: true`,
      ),
      ".claude/settings.json": JSON.stringify({
        mcpServers: {
          "some-foreign-tool": { command: "/usr/local/bin/foreign" },
        },
      }),
    });
    const report = await doctor({
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
      claudeMcpExec: execWithStdout("alpha: /usr/bin/true - ✔ Connected"),
      envOverride: {},
    });
    expect(report.claudeMcp?.deadSettingsBlockNames).toEqual([]);
    expect(
      report.claudeMcp?.warnings.some((w) => w.includes("dead")),
    ).toBe(false);
  });

  it("does not warn when there is no settings.json at all", async () => {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: alpha\n      command: [/usr/bin/true]\n      enabled: true`,
      ),
    });
    const report = await doctor({
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
      claudeMcpExec: execWithStdout("alpha: /usr/bin/true - ✔ Connected"),
      envOverride: {},
    });
    expect(report.claudeMcp?.deadSettingsBlockNames).toEqual([]);
  });

  it("reads $CLAUDE_CONFIG_DIR/settings.json when CLAUDE_CONFIG_DIR is set", async () => {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: alpha\n      command: [/usr/bin/true]\n      enabled: true`,
      ),
    });
    const configDir = makeFixture({
      "settings.json": JSON.stringify({
        mcpServers: { alpha: { command: "/usr/bin/true" } },
      }),
    });
    const report = await doctor({
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
      claudeMcpExec: execWithStdout("alpha: /usr/bin/true - ✔ Connected"),
      envOverride: { CLAUDE_CONFIG_DIR: configDir },
    });
    expect(report.claudeMcp?.deadSettingsBlockNames).toEqual(["alpha"]);
    expect(
      report.claudeMcp?.warnings.some((w) =>
        w.includes(path.join(configDir, "settings.json")),
      ),
    ).toBe(true);
  });

  it("ignores ~/.claude/settings.json when CLAUDE_CONFIG_DIR points elsewhere", async () => {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: alpha\n      command: [/usr/bin/true]\n      enabled: true`,
      ),
      // A dead block in the home location that MUST be ignored: with
      // CLAUDE_CONFIG_DIR set, Claude Code does not read this file.
      ".claude/settings.json": JSON.stringify({
        mcpServers: { alpha: { command: "/usr/bin/true" } },
      }),
    });
    const configDir = makeFixture({});
    const report = await doctor({
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
      claudeMcpExec: execWithStdout("alpha: /usr/bin/true - ✔ Connected"),
      envOverride: { CLAUDE_CONFIG_DIR: configDir },
    });
    expect(report.claudeMcp?.deadSettingsBlockNames).toEqual([]);
  });
});

// `findDeadSettingsMcpNames` never throws: a missing file, malformed
// JSON, a non-object document, and a non-object `mcpServers` value all
// resolve to "nothing to report". These shapes were each covered only
// accidentally (or not at all) because the tests omitted the env seam, so
// the check fell back to `process.env` and the operator's settings file
// (task e345db80).
// Here every shape lives in a temp dir reached through the temp
// `homeOverride` (HOME seam) or a temp `CLAUDE_CONFIG_DIR` (env seam),
// and each test asserts the rolled-up result, not just that the run
// survives.
describe("doctor: dead settings.json block: malformed shapes never throw", () => {
  async function reportWithSettings(settingsContents: string, useConfigDir: boolean) {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: alpha\n      command: [/usr/bin/true]\n      enabled: true`,
      ),
    });
    let envOverride: Record<string, string> = {};
    if (useConfigDir) {
      // Env seam: the settings file lives under a temp CLAUDE_CONFIG_DIR.
      const configDir = makeFixture({ "settings.json": settingsContents });
      envOverride = { CLAUDE_CONFIG_DIR: configDir };
    } else {
      // HOME seam: the settings file lives under the temp homeOverride.
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(home, ".claude", "settings.json"), settingsContents, "utf8");
    }
    return doctor({
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      envOverride,
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
      claudeMcpExec: execWithStdout("alpha: /usr/bin/true - ✔ Connected"),
    });
  }

  it("treats a malformed-JSON settings.json as nothing to report", async () => {
    const report = await reportWithSettings("{ not valid json", false);
    expect(report.claudeMcp?.listStatus).toBe("ok");
    expect(report.claudeMcp?.deadSettingsBlockNames).toEqual([]);
    expect(report.claudeMcp?.warnings.some((w) => w.includes("dead"))).toBe(false);
  });

  it("treats a non-object settings.json document as nothing to report", async () => {
    const report = await reportWithSettings('["alpha"]', false);
    expect(report.claudeMcp?.deadSettingsBlockNames).toEqual([]);
    expect(format(report)).not.toContain("dead `mcpServers` block");
  });

  it("treats a settings.json without an mcpServers key as nothing to report", async () => {
    // This is the exact shape of a real operator `~/.claude/settings.json`
    // that made the absent / non-object `mcpServers` early return in
    // `findDeadSettingsMcpNames` read as covered locally but uncovered on
    // CI; the branch is now pinned here instead.
    const report = await reportWithSettings('{"theme":"dark"}', false);
    expect(report.claudeMcp?.deadSettingsBlockNames).toEqual([]);
    expect(report.claudeMcp?.warnings).toEqual([]);
  });

  it("treats a non-object mcpServers value as nothing to report (CLAUDE_CONFIG_DIR seam)", async () => {
    const report = await reportWithSettings('{"mcpServers": []}', true);
    expect(report.claudeMcp?.deadSettingsBlockNames).toEqual([]);
    expect(report.claudeMcp?.warnings.some((w) => w.includes("dead"))).toBe(false);
  });
});

describe("doctor — hermetic spawn guard, claude-mcp path (task 0d80e969)", () => {
  it("an enabled MCP server with NO injected claudeMcpExec fails hard instead of silently spawning the real claude CLI", async () => {
    // Chain meta-test (review finding, task 0d80e969): pins the property
    // this task's implementer verified by inspection but never pinned in
    // a test — that doctor()'s call chain down to `realClaudeMcpExec` has
    // NO swallowing catch anywhere. `buildClaudeMcpRegistration`
    // (src/cli/doctor/claude-mcp.ts) awaits `listMcpServers` with no
    // try/catch, and `doctor()` (src/cli/doctor/index.ts) has no
    // try/catch anywhere in its body either. Unlike the wizard's
    // wireClaudeMcp path (see tests/cli/init-interactive.test.ts's
    // hermetic-guard describe block), there is no catch here at all to
    // find, so this is a simpler propagation proof: the violation must
    // reach the caller completely unmodified.
    //
    // Deliberately does NOT inject `claudeMcpExec`, does NOT pass
    // `shallow`, and declares an ENABLED tools.mcp[] entry so the live
    // `claude mcp list` probe actually fires and falls through to the
    // real `realClaudeMcpExec()`.
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: alpha\n      command: [/usr/bin/true]\n      enabled: true`,
      ),
    });
    await expect(
      doctor({
        configPath: path.join(home, "harness.yaml"),
        homeOverride: home,
        pathEnv: "",
        npmBinExec: STUB_NPM_BIN_EXEC,
        // Deliberately NOT injecting claudeMcpExec.
      }),
    ).rejects.toThrow(HermeticSpawnViolationError);
  });
});

// The "not registered, run this `claude mcp add-json ...`" hint for
// grounding-mcp matches `buildDesiredMcpServers`'s output byte-for-byte, the
// same call every other producer of this shape makes (apply, init
// --interactive, opencode). The hint carries the EVIDENCE_LEDGER_DB
// projection and no approval-signing key (task 21a2c508).
describe("doctor: the add-json hint matches buildDesiredMcpServers", () => {
  it("the not-registered add-json hint for grounding-mcp matches buildDesiredMcpServers byte-for-byte and carries no signing key", async () => {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: grounding-mcp\n      command: [node, /opt/g/server.js]\n      enabled: true`,
      ),
    });
    const manifestPath = path.join(home, "harness.yaml");
    // Empty `claude mcp list` output -- grounding-mcp is desired but not
    // registered, so the "not registered" branch (and its add-json hint)
    // fires.
    const report = await doctor({
      configPath: manifestPath,
      homeOverride: home,
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
      claudeMcpExec: execWithStdout(""),
      envOverride: {},
    });
    const entry = report.claudeMcp?.entries.find((e) => e.name === "grounding-mcp");
    expect(entry?.status).toBe("error");
    expect(entry?.message).toContain("claude mcp add-json");
    expect(entry?.message).toContain("EVIDENCE_LEDGER_DB");
    expect(entry?.message).not.toContain("SOLUTION_VERDICT_SIGNING_KEY");

    // Independently recompute the desired projection the exact way doctor
    // does it and assert the hint is byte-identical to it, not just "mentions
    // the var name".
    const manifest = parseManifest(parseYaml(fs.readFileSync(manifestPath, "utf8")));
    const { mcp: desired } = buildDesiredMcpServers(manifest, { homeDir: home });
    expect(desired["grounding-mcp"]?.env).not.toHaveProperty("SOLUTION_VERDICT_SIGNING_KEY");
    const expectedHint =
      "not registered with the claude CLI; run " +
      `\`claude mcp add-json --scope user grounding-mcp ${posixSingleQuote(
        JSON.stringify(desired["grounding-mcp"]),
      )}\`` +
      " (`harness init --interactive` also registers, but on an existing install it offers to overwrite harness.yaml)";
    expect(entry?.message).toBe(expectedHint);
  });

  // Task 114961db: the hint must LEAD with the exact add-json line. On an
  // existing install `harness init --interactive` asks to overwrite
  // harness.yaml (declining aborts before the MCP step; accepting replaces
  // the manifest with a profile template), so it may only appear after the
  // add-json line and only with that caveat.
  it("the not-registered hint leads with the add-json line, wizard mention only after with the overwrite caveat", async () => {
    const home = makeFixture({
      "harness.yaml": manifestWithMcp(
        `    - name: alpha\n      command: [/usr/bin/true]\n      enabled: true`,
      ),
    });
    const report = await doctor({
      configPath: path.join(home, "harness.yaml"),
      homeOverride: home,
      pathEnv: "",
      npmBinExec: STUB_NPM_BIN_EXEC,
      claudeMcpExec: execWithStdout(""),
      envOverride: {},
    });
    const message = report.claudeMcp?.entries.find((e) => e.name === "alpha")?.message ?? "";
    expect(message.startsWith("not registered with the claude CLI; run `claude mcp add-json")).toBe(
      true,
    );
    expect(message.indexOf("claude mcp add-json")).toBeLessThan(
      message.indexOf("init --interactive"),
    );
    expect(message).toContain("offers to overwrite harness.yaml");
  });
});
