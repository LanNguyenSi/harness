import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram, run } from "../../src/cli/index.js";
import { VERSION } from "../../src/version.js";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), "..", "..");
const FULL_MANIFEST = path.join(REPO_ROOT, "docs", "examples", "full-manifest.yaml");

interface Captured {
  stdout: string;
  stderr: string;
  code: number;
}

async function exec(argv: string[]): Promise<Captured> {
  let stdout = "";
  let stderr = "";
  const code = await run({
    argv,
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
  });
  return { stdout, stderr, code };
}

describe("CLI program — validate command", () => {
  it("returns 0 with success message on the reference manifest happy path", async () => {
    const path = await import("node:path");
    const fs = await import("node:fs");
    const os = await import("node:os");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-program-validate-"));
    try {
      fs.writeFileSync(
        path.join(home, "harness.yaml"),
        `version: 1
hooks: []
policies: []
tools:
  builtin:
    known: [Read, Edit, Write, Bash, Agent, Skill, TaskCreate, Glob, Grep]
`,
        "utf8",
      );
      const r = await exec(["validate", "--config", path.join(home, "harness.yaml")]);
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(/no validation findings/);
      expect(r.stderr).toBe("");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("returns 1 and prints diagnostics to stderr when an invalid fixture is supplied", async () => {
    const r = await exec([
      "validate",
      "--config",
      path.resolve(REPO_ROOT, "docs/examples/invalid/09-skills-required-not-enabled.yaml"),
    ]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/required.*subset.*enabled/i);
    expect(r.stdout).toBe("");
  });
});

describe("CLI program — --version + --help", () => {
  it("--version writes the package.json version to stdout and returns 0 with no stderr noise", async () => {
    const r = await exec(["--version"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(VERSION);
    expect(r.stderr).toBe("");
  });

  it("--help writes the help banner to stdout and returns 0 with no stderr noise", async () => {
    const r = await exec(["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage:/);
    expect(r.stderr).toBe("");
  });

  it("an unknown top-level option exits 64 (EX_USAGE) with no duplicated message", async () => {
    const r = await exec(["--bogus-flag"]);
    expect(r.code).toBe(64);
    // Commander writes the human-readable error itself; our exitOverride
    // throws HarnessExitError("", EX_USAGE) so run()'s catch does NOT
    // re-print on top. Asserts a single non-blank stderr line that came
    // from Commander, not from us.
    const lines = r.stderr.split("\n").filter((l) => l.trim().length > 0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/unknown option/i);
  });

  it("an unknown subcommand exits 64 with a single Commander-sourced stderr line", async () => {
    const r = await exec(["unknown-cmd"]);
    expect(r.code).toBe(64);
    const lines = r.stderr.split("\n").filter((l) => l.trim().length > 0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/unknown command/i);
  });

  it("`harness policy intercept` is an unknown command: exit 64, no `policy` group registered", async () => {
    const r = await exec(["policy", "intercept"]);
    expect(r.code).toBe(64);
    expect(r.stdout).toBe("");
    const lines = r.stderr.split("\n").filter((l) => l.trim().length > 0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/unknown command 'policy'/i);
  });

  it("`harness smoke` is an unknown command: exit 64, no `smoke` command registered", async () => {
    const r = await exec(["smoke"]);
    expect(r.code).toBe(64);
    expect(r.stdout).toBe("");
    const lines = r.stderr.split("\n").filter((l) => l.trim().length > 0);
    expect(lines[0]).toMatch(/unknown command 'smoke'/i);
  });
});

describe("CLI program — init --probe", () => {
  it("emits a JSON snapshot of detection results, no manifest write", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const pathMod = await import("node:path");
    const home = fs.mkdtempSync(pathMod.join(os.tmpdir(), "harness-probe-cli-"));
    fs.mkdirSync(pathMod.join(home, ".claude"));
    // task 83d8d03a: detect() reads the effective Claude Code user-scope
    // registry (~/.claude.json), not the dead settings.json mcpServers
    // block.
    fs.writeFileSync(
      pathMod.join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { "agent-tasks": { command: "node", args: ["x.js"] } } }),
    );
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const r = await exec(["init", "--probe"]);
      expect(r.code).toBe(0);
      expect(r.stderr).toBe("");
      const parsed = JSON.parse(r.stdout) as {
        harness: { version: string };
        runtimes: Array<{ name: string; homeExists: boolean }>;
        manifest: { exists: boolean };
        mcpServers: Array<{ name: string }>;
      };
      expect(parsed.harness.version).toBe(VERSION);
      expect(parsed.runtimes.find((x) => x.name === "claude-code")?.homeExists).toBe(true);
      expect(parsed.manifest.exists).toBe(false);
      expect(parsed.mcpServers.map((s) => s.name)).toEqual(["agent-tasks"]);
      // No write side effect.
      expect(fs.existsSync(pathMod.join(home, ".claude", "harness.yaml"))).toBe(false);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("rejects --probe with --template/--force/--config (read-only contract)", async () => {
    const r = await exec(["init", "--probe", "--template", "minimal"]);
    expect(r.code).toBe(64);
    expect(r.stderr).toMatch(/probe is read-only/);
  });
});

describe("CLI program — list commands", () => {
  it("list mcp emits a name-keyed table on stdout", async () => {
    const r = await exec(["list", "mcp", "--config", FULL_MANIFEST]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/codebase-oracle/);
    expect(r.stdout).toMatch(/agent-tasks/);
  });

  it("list hooks --json emits a parseable (empty) JSON array for the reference manifest", async () => {
    const r = await exec(["list", "hooks", "--config", FULL_MANIFEST, "--json"]);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed).toEqual([]);
  });

  it.each(["policies", "workflows"])(
    "list %s exits 64 with a message saying the category was removed, not a crash",
    async (category) => {
      const r = await exec(["list", category, "--config", FULL_MANIFEST]);
      expect(r.code).toBe(64);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain(`list category "${category}" was removed in 1.0.0`);
      expect(r.stderr).not.toMatch(/unknown list category/i);
    },
  );

  it("list with an unknown category exits 64", async () => {
    const r = await exec(["list", "bogus", "--config", FULL_MANIFEST]);
    expect(r.code).toBe(64);
    expect(r.stderr).toMatch(/unknown list category/i);
  });
});

describe("CLI program — doctor command", () => {
  it("prints the Appendix D structure on stdout and returns 0 in --shallow mode", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-program-doctor-"));
    try {
      fs.writeFileSync(
        path.join(home, "harness.yaml"),
        `version: 1
hooks: []
policies: []
tools:
  builtin:
    known: [Read]
`,
        "utf8",
      );
      const r = await exec([
        "doctor",
        "--config",
        path.join(home, "harness.yaml"),
        "--shallow",
      ]);
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(new RegExp(`^harness ${VERSION.replace(/\./g, "\\.")}`));
      expect(r.stdout).toContain("Manifest");
      expect(r.stdout).toContain("Tools");
      expect(r.stdout).toContain("Memory");
      expect(r.stdout).toContain("Hooks");
      expect(r.stdout).toContain("Summary");
      expect(r.stdout).toContain("[shallow]");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("CLI program — describe command", () => {
  it("returns 0 and writes YAML on success", async () => {
    const r = await exec(["describe", "--config", FULL_MANIFEST]);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toMatch(/^version: 1\n/);
  });

  it("emits JSON when --json is set", async () => {
    const r = await exec(["describe", "--config", FULL_MANIFEST, "--json"]);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.version).toBe(1);
  });

  it("rejects an unknown --pillar value with EX_USAGE", async () => {
    const r = await exec(["describe", "--config", FULL_MANIFEST, "--pillar", "nope"]);
    expect(r.code).toBe(64);
    expect(r.stderr).toMatch(/unknown pillar/i);
  });

  it.each(["policies", "workflows", "review_templates"])(
    "rejects the removed --pillar %s with EX_USAGE and says it was removed",
    async (pillar) => {
      const r = await exec(["describe", "--config", FULL_MANIFEST, "--pillar", pillar]);
      expect(r.code).toBe(64);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain(`pillar "${pillar}" was removed in 1.0.0`);
      expect(r.stderr).not.toMatch(/unknown pillar/i);
    },
  );

  it("returns EX_NOINPUT when the manifest file is missing", async () => {
    const r = await exec(["describe", "--config", "/nonexistent/harness.yaml"]);
    expect(r.code).toBe(66);
    expect(r.stderr).toMatch(/not found/);
  });

  it("supports filtering to one pillar", async () => {
    const r = await exec([
      "describe",
      "--config",
      FULL_MANIFEST,
      "--pillar",
      "memory",
    ]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/\nmemory:\n/);
    expect(r.stdout).not.toMatch(/\ntools:\n/);
  });

  it("supports filtering to the hooks pillar", async () => {
    const r = await exec([
      "describe",
      "--config",
      FULL_MANIFEST,
      "--pillar",
      "hooks",
    ]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/\nhooks: \[\]\n/);
    expect(r.stdout).not.toMatch(/\nmemory:\n/);
  });
});

describe("CLI program — apply --quiet / --json", () => {
  async function withTmpManifest(
    fn: (homeDir: string) => Promise<void>,
  ): Promise<void> {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-apply-cli-"));
    try {
      fs.writeFileSync(
        path.join(home, "harness.yaml"),
        `version: 1
hooks:
  - { name: h, event: SessionStart, command: /h.sh, blocking: false, budget_ms: 30000 }
policies: []
tools:
  builtin: { known: [] }
memory:
  directories: []
`,
      );
      await fn(home);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  it("default apply prints the Next-steps hint", async () => {
    await withTmpManifest(async (home) => {
      const r = await exec([
        "apply",
        "--config",
        `${home}/harness.yaml`,
      ]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("applied 2 file(s)");
      expect(r.stdout).toContain("Nothing is wired into Claude Code yet");
      expect(r.stdout).toContain("Recommended next step");
      // Regression for the 2026-05-03 hallucination incident: an agent
      // suggested `claude -p ... --output-dir`, a flag that does not exist.
      // The hint must not contain it.
      expect(r.stdout).not.toContain("--output-dir");
    });
  });

  it("--quiet suppresses the Next-steps hint but keeps the summary", async () => {
    await withTmpManifest(async (home) => {
      const r = await exec([
        "apply",
        "--config",
        `${home}/harness.yaml`,
        "--quiet",
      ]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("applied 2 file(s)");
      expect(r.stdout).not.toContain("Nothing is wired into Claude Code yet");
    });
  });

  it("--json emits machine-readable JSON with no prose tail", async () => {
    await withTmpManifest(async (home) => {
      const r = await exec([
        "apply",
        "--config",
        `${home}/harness.yaml`,
        "--json",
      ]);
      expect(r.code).toBe(0);
      expect(r.stdout).not.toContain("Nothing is wired into Claude Code yet");
      expect(r.stdout).not.toContain("applied 2 file(s)");
      const parsed = JSON.parse(r.stdout);
      expect(parsed.outcome).toBe("applied");
      expect(parsed.files).toBeDefined();
      expect(parsed.lockPath).toBeDefined();
    });
  });

  it("--json on target-exists-refuse exits non-zero with JSON outcome", async () => {
    await withTmpManifest(async (home) => {
      const fs = await import("node:fs");
      const target = `${home}/settings.local.json`;
      fs.writeFileSync(target, "{}");
      const r = await exec([
        "apply",
        "--config",
        `${home}/harness.yaml`,
        "--target",
        target,
        "--json",
      ]);
      expect(r.code).not.toBe(0);
      const parsed = JSON.parse(r.stdout);
      expect(parsed.outcome).toBe("target-exists-refuse");
    });
  });

  it("with --target the Next-steps hint collapses to a verify line that includes --settings", async () => {
    await withTmpManifest(async (home) => {
      const target = `${home}/settings.local.json`;
      const r = await exec([
        "apply",
        "--config",
        `${home}/harness.yaml`,
        "--target",
        target,
      ]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`wired into ${target}`);
      // Regression: a non-canonical target (e.g. /tmp/...) is not picked up
      // by Claude Code's settings discovery, so the verify hint must
      // include `--settings <target>` explicitly.
      expect(r.stdout).toContain(`--settings ${target}`);
      expect(r.stdout).not.toContain("Next steps to wire into Claude Code:");
    });
  });

  it("--target --json: JSON includes targetWritten:true and stdout has no prose", async () => {
    await withTmpManifest(async (home) => {
      const target = `${home}/settings.local.json`;
      const r = await exec([
        "apply",
        "--config",
        `${home}/harness.yaml`,
        "--target",
        target,
        "--json",
      ]);
      expect(r.code).toBe(0);
      const parsed = JSON.parse(r.stdout);
      expect(parsed.outcome).toBe("applied");
      expect(parsed.targetWritten).toBe(true);
      expect(parsed.targetPath).toBe(target);
      expect(r.stdout).not.toContain("wired into");
    });
  });

  it("re-apply after generated-state loss keeps an in-sync target reported as wired (700636f4 regression)", async () => {
    await withTmpManifest(async (home) => {
      const fs = await import("node:fs");
      const path = await import("node:path");
      const target = `${home}/settings.local.json`;
      const r1 = await exec([
        "apply",
        "--config",
        `${home}/harness.yaml`,
        "--target",
        target,
        "--merge",
      ]);
      expect(r1.code).toBe(0);
      expect(r1.stdout).toContain(`wired into ${target}`);
      // Lose the generated state: the next apply must re-write
      // harness.generated/ (outcome `applied`) while the --merge into the
      // target stays a byte-identical no-op (`targetWritten:false`). That
      // is the case the init wire-now bug misreported as "Nothing is
      // wired", sending the operator into a loop of apply commands.
      fs.rmSync(path.join(home, "harness.generated"), { recursive: true, force: true });
      fs.rmSync(path.join(home, "harness.lock"), { force: true });
      const r2 = await exec([
        "apply",
        "--config",
        `${home}/harness.yaml`,
        "--target",
        target,
        "--merge",
      ]);
      expect(r2.code).toBe(0);
      expect(r2.stdout).not.toContain("Nothing is wired into Claude Code yet");
      expect(r2.stdout).toContain(`target already in sync: ${target}`);
      expect(r2.stdout).toContain(`wired into ${target}`);
    });
  });
});

// task 83d8d03a review finding (medium, tests): the two new stderr warning
// branches in the `adopt` CLI action (dead settings.json mcpServers block;
// unreadable effective registry) were only exercised at the `adopt()`
// library level, never through the actual CLI command — a revert of either
// branch would have gone undetected. These CLI-level tests close that gap.
describe("CLI program — adopt command (registry warnings, task 83d8d03a)", () => {
  const MINIMAL_MANIFEST = `version: 1
hooks: []
policies: []
`;

  async function withAdoptFixture(
    fn: (o: { home: string; manifestPath: string; settingsPath: string }) => Promise<void>,
  ): Promise<void> {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-adopt-cli-"));
    const manifestPath = path.join(home, "harness.yaml");
    const settingsPath = path.join(home, "settings.json");
    fs.writeFileSync(manifestPath, MINIMAL_MANIFEST);
    const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    // Hermetic (D-102): pin the effective Claude Code MCP registry to this
    // tmp fixture via CLAUDE_CONFIG_DIR so the CLI-level `adopt` invocation
    // never reads the real developer/CI machine's ~/.claude.json. The
    // `adopt` command has no --registry-path flag, so CLAUDE_CONFIG_DIR is
    // the only hermetic seam available at this (CLI) layer.
    process.env.CLAUDE_CONFIG_DIR = home;
    try {
      await fn({ home, manifestPath, settingsPath });
    } finally {
      if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  it("no-drift path: warns on stderr about a dead settings.json mcpServers block while stdout still reports 'nothing to adopt'", async () => {
    await withAdoptFixture(async ({ manifestPath, settingsPath }) => {
      const fs = await import("node:fs");
      // Dead block: Claude Code never reads this file's mcpServers at
      // runtime (io/claude-mcp.ts:1-9). The effective registry
      // ($CLAUDE_CONFIG_DIR/.claude.json) doesn't exist here (ENOENT is
      // not an error, just an empty registry), so there is genuinely no
      // MCP drift — but the dead block must still be flagged.
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ hooks: {}, mcpServers: { stale: { command: "old-binary" } } }),
      );
      const r = await exec(["adopt", settingsPath, "--config", manifestPath, "--yes"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("nothing to adopt");
      expect(r.stderr).toContain("dead `mcpServers` block");
      expect(r.stderr).toContain("stale");
    });
  });

  it("registry read error path: warns on stderr about a malformed effective registry without failing the command", async () => {
    await withAdoptFixture(async ({ manifestPath, settingsPath, home }) => {
      const fs = await import("node:fs");
      fs.writeFileSync(settingsPath, JSON.stringify({ hooks: {} }));
      // Malformed effective registry ($CLAUDE_CONFIG_DIR/.claude.json).
      fs.writeFileSync(path.join(home, ".claude.json"), "{not json");
      const r = await exec(["adopt", settingsPath, "--config", manifestPath, "--yes"]);
      // Otherwise unchanged command behavior: exit 0, MCP drift treated as
      // empty (never guessed), and no dead-block warning since settingsPath
      // has no mcpServers block here.
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("nothing to adopt");
      expect(r.stderr).toContain("could not read the Claude Code MCP registry");
      expect(r.stderr).toContain("not valid JSON");
      expect(r.stderr).not.toContain("dead `mcpServers` block");
    });
  });
});

// Every registered command, walked from the program itself, so a command or a
// path option added later is held to the same two refusals without an edit here.
describe("CLI program: every command refuses unread arguments and empty path options", () => {
  // They answer both with their own exit 2 (tests/cli/pack-hook-pipe-delivery.test.ts).
  const HOOKS = ["pack hook branch-protection", "pack hook merge-guard"];
  // Arguments an action insists on that commander does not register as required.
  const NEEDED: Record<string, string[]> = { "add mcp": ["--command", "x"] };
  // The placeholders of the value options that take no path. An option with any
  // other placeholder is held to the refusal of an empty value, so a new one
  // turns its row red until it is refused or listed here.
  const NOT_A_PATH = new Set(
    "<b> <bool> <c> <cmd> <e> <m> <n> <name> <pattern> <pillar> <r> <ref> <runtime> <src> <substr> <text> <v>".split(" "),
  );

  function walk(command: Command, words: string[]): { words: string[]; command: Command }[] {
    return [{ words, command }, ...command.commands.flatMap((c) => walk(c, [...words, c.name()]))];
  }
  // Commander has no public accessor for a command's action.
  const hasAction = (c: Command): boolean => Boolean((c as unknown as { _actionHandler: unknown })._actionHandler);
  const tree = walk(buildProgram(), []);
  const all = tree.filter((t) => t.command.commands.length === 0);
  const rows = all
    .filter((l) => !HOOKS.includes(l.words.join(" ")))
    .map(({ words, command }) => {
      const name = words.join(" ");
      const required = command.options.filter((o) => o.mandatory).flatMap((o) => [o.long!, "x"]);
      const argv = [...words, ...command.registeredArguments.map(() => "x"), ...required, ...(NEEDED[name] ?? [])];
      const paths = command.options.filter(
        (o) => (o.required || o.optional) && !NOT_A_PATH.has(/[<[].*/.exec(o.flags)![0]),
      );
      return { name, argv, paths, hasRequired: required.length > 0 };
    });

  let home: string;
  let seeded: string[];

  function snapshot(): string[] {
    return (fs.readdirSync(home, { recursive: true }) as string[]).sort().map((rel) => {
      const full = path.join(home, rel);
      return fs.statSync(full).isFile() ? `${rel}\n${fs.readFileSync(full, "utf8")}` : rel;
    });
  }

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-refusals-"));
    fs.mkdirSync(path.join(home, ".harness"));
    fs.writeFileSync(path.join(home, ".harness", "harness.yaml"), "version: 1\nhooks: []\n");
    seeded = snapshot();
  });
  beforeEach(() => {
    vi.stubEnv("HOME", home);
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(home, ".claude"));
    vi.stubEnv("HARNESS_HOME", path.join(home, ".harness"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  afterAll(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function refused(argv: string[]): Promise<string> {
    const r = await exec(argv);
    expect({ argv, code: r.code, stdout: r.stdout }).toEqual({ argv, code: 64, stdout: "" });
    expect(snapshot()).toEqual(seeded);
    return r.stderr;
  }

  it("the hooks are in the tree and are the only commands left out", () => {
    expect(all.map((l) => l.words.join(" ")).filter((name) => name.startsWith("pack hook "))).toEqual(HOOKS);
    expect(rows).toHaveLength(all.length - HOOKS.length);
  });

  // The rows below are the commands without subcommands; an action on a group
  // would be a command that no row runs.
  it("only commands without subcommands have an action", () => {
    expect(tree.filter((t) => hasAction(t.command)).map((t) => t.words.join(" "))).toEqual(
      all.map((t) => t.words.join(" ")),
    );
  });

  // The rows take the options of those commands only, so no other command may
  // have an option with a value.
  it("only commands without subcommands have an option with a value", () => {
    const groups = tree.filter((t) => t.command.commands.length > 0);
    expect(groups.flatMap((t) => t.command.options.filter((o) => o.required || o.optional).map((o) => o.flags))).toEqual([]);
  });

  it.each(rows)("$name", async ({ argv, paths, hasRequired }) => {
    const unread = (list: string): string => `this command did not read these arguments: ${list}.`;
    expect(await refused([...argv, "stray"])).toContain(unread('["stray"]'));
    expect(await refused([...argv, "--", "--dry-run"])).toContain(unread('["--dry-run"]'));
    const beforeFirst = await refused(["--", ...argv, "stray"]);
    const beforeLast = await refused([...argv.slice(0, 1), "--", ...argv.slice(1), "stray"]);
    // A required option behind the `--` is unread, so commander reports it missing first.
    if (!hasRequired) {
      expect(beforeFirst).toContain("this command did not read these arguments: ");
      expect(beforeLast).toContain("this command did not read these arguments: ");
    }
    for (const option of paths) {
      const flag = option.long!;
      for (const empty of [[flag, ""], [`${flag}=`], ...(option.short ? [[option.short, ""]] : [])]) {
        expect(await refused([...argv, ...empty])).toContain(
          `${flag} got an empty value; give it a path, or leave ${flag} out for `,
        );
      }
    }
  });

  it("a `--` that leaves nothing unread is not refused", async () => {
    const dry = await exec(["add", "skill", "--dry-run", "--", "foo"]);
    expect({ code: dry.code, stderr: dry.stderr }).toEqual({ code: 0, stderr: "" });
    expect(dry.stdout).toContain("foo");
    expect(snapshot()).toEqual(seeded);
  });
});
