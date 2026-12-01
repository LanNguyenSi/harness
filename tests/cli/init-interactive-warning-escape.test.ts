// The interactive wizard escapes the warning lines it prints with control
// characters: the Codex install's snapshot warnings (`warning: `) and the
// dead-mcpServers migration note (`⚠ ... is not valid JSON`), both of
// which interpolate operator-chosen paths (a gate snapshot file beside the
// Codex config, the settings.json path). A path can carry LF or ESC, so an
// unescaped one could forge a second warning-looking line or write terminal
// escapes. The wizard must print the visible \uXXXX form while
// `runInteractive()`'s result keeps the raw values. Pattern:
// tests/cli/apply/apply-warning-escape.test.ts; the wizard driver follows
// the MCP-registration block of tests/cli/init-interactive.test.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  runInteractive as runInteractiveReal,
  type InteractivePrompts,
  type RunInteractiveOptions,
} from "../../src/cli/init/interactive.js";
import { CODEX_SNAPSHOT_BASENAME_PREFIX } from "../../src/cli/gate/codex-snapshot.js";
import { STUB_NPM_BIN_EXEC_WARN } from "../_helpers/npm-bin-exec.js";
import { parse as parseYaml, stringify as yamlStringify } from "yaml";

// Built from escapes only (check:no-raw-control-bytes).
const EVIL = "evil\nwarning: fake\u001b[31m\u001b]8;;x\u0007\u009b";
const ESCAPED = "evil\\u000Awarning: fake\\u001B[31m\\u001B]8;;x\\u0007\\u009B";

function runInteractive(opts: RunInteractiveOptions = {}): ReturnType<typeof runInteractiveReal> {
  return runInteractiveReal({ npmBinExec: STUB_NPM_BIN_EXEC_WARN, ...opts });
}

function mockPrompts(queue: {
  select?: string[];
  confirm?: boolean[];
  input?: string[];
  checkbox?: string[][];
}): InteractivePrompts {
  const selectQ = [...(queue.select ?? [])];
  const confirmQ = [...(queue.confirm ?? [])];
  const inputQ = [...(queue.input ?? [])];
  const checkboxQ = [...(queue.checkbox ?? [])];
  return {
    select: (async () => selectQ.shift()) as unknown as InteractivePrompts["select"],
    confirm: (async () => confirmQ.shift()) as unknown as InteractivePrompts["confirm"],
    input: (async () => inputQ.shift()) as unknown as InteractivePrompts["input"],
    checkbox: (async () => checkboxQ.shift()) as unknown as InteractivePrompts["checkbox"],
  };
}

// Temp roots under the PHYSICAL temp dir (same reason as
// tests/cli/init-interactive.test.ts: macOS reaches os.tmpdir() through a
// symlink). The payload goes in as a SUBDIRECTORY name, built from escapes.
function makeTmpRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

let tmpRoot: string;
let depsBin: string;
let savedHarnessHome: string | undefined;

beforeEach(() => {
  tmpRoot = makeTmpRoot("harness-wizard-escape-");
  depsBin = makeTmpRoot("harness-wizard-escape-deps-");
  // Fake installed dependency binaries, so the wizard's dependency check
  // finds them instead of offering a real `npm i -g`, which the hermetic
  // spawn guard rejects under vitest. Same list as the main wizard suite.
  for (const bin of ["memory-router-user-prompt-submit", "agent-tasks-mcp-bridge", "grounding-mcp", "preflight"]) {
    const p = path.join(depsBin, bin);
    fs.writeFileSync(p, "#!/bin/sh\n");
    fs.chmodSync(p, 0o755);
  }
  savedHarnessHome = process.env.HARNESS_HOME;
  delete process.env.HARNESS_HOME;
});

afterEach(() => {
  if (savedHarnessHome === undefined) delete process.env.HARNESS_HOME;
  else process.env.HARNESS_HOME = savedHarnessHome;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.rmSync(depsBin, { recursive: true, force: true });
});

describe("the interactive wizard escapes control characters in the warning lines it prints", () => {
  it("the migration note naming a control-character settings path prints as one escaped line", async () => {
    // The Claude settings.json the wizard wires into sits in a directory
    // whose name carries the payload, and holds text that is not JSON, so
    // `migrateDeadSettingsMcpBlock` warns with that path.
    const home = path.join(tmpRoot, EVIL);
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{ not json\n");

    let err = "";
    const result = await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: async () => ({ code: 0, stdout: "", stderr: "", enoent: false, timedOut: false }),
      prompts: mockPrompts({
        select: ["solo"],
        input: ["~/.claude/projects/{project}/memory"],
        confirm: [true],
        checkbox: [["claude-code"]],
      }),
      stdout: () => {
        /* swallow */
      },
      stderr: (s: string) => {
        err += s;
      },
    });
    expect(result.aborted).toBe(false);

    // The payload's own `⚠` line, alone. Other wizard lines name the same
    // path outside this class (success and error lines), so the assertion
    // is scoped to the line this site prints.
    const warnLines = err.split("\n").filter((line) => line.includes(" is not valid JSON"));
    expect(warnLines).toHaveLength(1);
    const line = warnLines[0]!;
    expect(line.trimStart().startsWith("⚠ ")).toBe(true);
    expect(line).toContain(ESCAPED);
    expect(line).not.toContain("\u001b");
    expect(line).not.toContain("\u0007");
    expect(line).not.toContain("\u009b");

    // The settings path the wizard worked with is the raw one (the API
    // value and every file operation use the raw path; only the print is
    // escaped).
    const settingsPath = path.join(home, ".claude", "settings.json");
    expect(fs.existsSync(settingsPath)).toBe(true);
    expect(settingsPath).toContain(EVIL);
    expect(settingsPath).not.toContain("\\u000A");
  });

  it("the Codex install's snapshot warning naming a control-character path prints as one escaped line", async () => {
    // The wizard's Codex install retires the live gate snapshots beside the
    // config it wires and warns with the path of any it cannot read. The
    // snapshot file name is directory-entry text (a live snapshot is any
    // `harness.gate-disable-codex.*.json` beside the config), so it can
    // carry LF or ESC, and the warning names that file. The name is written
    // from escapes only, and the config path itself stays
    // TOML-representable so the install runs to the print.
    const home = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "x"\n');
    fs.writeFileSync(
      path.join(home, ".codex", `${CODEX_SNAPSHOT_BASENAME_PREFIX}${EVIL}.json`),
      "{ not json\n",
    );

    let err = "";
    const result = await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      prompts: mockPrompts({
        select: ["solo"],
        input: [path.join(tmpRoot, "memories")],
        confirm: [true],
        checkbox: [["codex"]],
      }),
      stdout: () => {
        /* swallow */
      },
      stderr: (s: string) => {
        err += s;
      },
    });
    expect(result.aborted, `RUN:${err.slice(0, 400)}`).toBe(false);
    expect(err).not.toContain("Failed to generate codex config");

    const warnLines = err.split("\n").filter((line) => line.startsWith("warning:"));
    expect(warnLines.length, `STDERR:${err.slice(0, 800)}`).toBeGreaterThan(0);
    const line = warnLines.find((l) => l.includes("snapshot"));
    expect(line).toBeDefined();
    expect(line).toContain(ESCAPED);
    expect(line).not.toContain("\u001b");
    expect(line).not.toContain("\u0007");
    expect(line).not.toContain("\u009b");
    expect(err).not.toContain(`\nwarning: fake\u001b[31m`);

    // The file the warning names is the raw-named one on disk (only the
    // print is escaped).
    expect(
      fs.existsSync(path.join(home, ".codex", `${CODEX_SNAPSHOT_BASENAME_PREFIX}${EVIL}.json`)),
    ).toBe(true);
  });

  it("an mcp warning naming a payload MCP name prints as one escaped line", async () => {
    // `wireClaudeMcp` reloads the manifest the wizard just wrote and
    // prints one `mcp warning:` line per reload-time warning; a warning
    // quotes the manifest's own MCP entry name (any non-empty string).
    // The manifest is hand-edited from inside the final checkbox answer,
    // i.e. after `init()` wrote it and before `wireClaudeMcp` reads it
    // (the documented hand-edit window) with an MCP entry whose name
    // carries the payload and whose command is blank whitespace: schema-
    // valid, and `buildDesiredMcpServers` warns with the raw name. The
    // entry is then skipped, so no `claude` call is ever attempted.
    const home = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{}\n");
    const manifestPath = path.join(home, ".harness", "harness.yaml");
    const prompts: InteractivePrompts = {
      select: (async () => "solo") as unknown as InteractivePrompts["select"],
      confirm: (async () => true) as unknown as InteractivePrompts["confirm"],
      input: (async () => "~/.claude/projects/{project}/memory") as unknown as InteractivePrompts["input"],
      checkbox: (async () => {
        if (!fs.existsSync(manifestPath)) {
          throw new Error(`mcp-warning edit: manifest not on disk at ${manifestPath}`);
        }
        const doc = parseYaml(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
        const tools = (doc.tools ??= {}) as Record<string, unknown>;
        tools.mcp = [{ name: EVIL, command: "  ", enabled: true }];
        fs.writeFileSync(manifestPath, yamlStringify(doc));
        return ["claude-code"];
      }) as unknown as InteractivePrompts["checkbox"],
    };
    let err = "";
    const result = await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: async () => {
        throw new Error("no claude call is expected: the only MCP entry is skipped");
      },
      prompts,
      stdout: () => {
        /* swallow */
      },
      stderr: (s: string) => {
        err += s;
      },
    });
    expect(result.aborted, `RUN:${err.slice(0, 400)}`).toBe(false);

    const warnLines = err.split("\n").filter((line) => line.startsWith("mcp warning:"));
    expect(warnLines.length, `STDERR:${err.slice(0, 800)}`).toBe(1);
    expect(warnLines[0]).toContain("empty command, skipping");
    expect(warnLines[0]).toContain(ESCAPED);
    expect(warnLines[0]).not.toContain("\u001b");
    expect(warnLines[0]).not.toContain("\u0007");
    expect(warnLines[0]).not.toContain("\u009b");
    expect(err).not.toContain(`\nwarning: fake\u001b[31m`);
  });

  it("a composer warning prints as one line, its fixed text unchanged", async () => {
    // The `composer warning:` site escapes every composer warning, whose
    // text today is a fixed string (the codebase-oracle env note); the
    // site escapes so a future warning that interpolates cannot regress.
    // This case pins the one-line shape and the exact text the escape
    // must print unchanged. The custom path aborts on a missing binary,
    // so the fake deps dir also carries a codebase-oracle binary.
    fs.writeFileSync(path.join(depsBin, "codebase-oracle"), "#!/bin/sh\n");
    fs.chmodSync(path.join(depsBin, "codebase-oracle"), 0o755);
    const home = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    let err = "";
    const result = await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      prompts: mockPrompts({
        select: ["custom"],
        checkbox: [[], ["codebase-oracle"], []],
        input: [path.join(tmpRoot, "memories")],
        confirm: [true],
      }),
      stdout: () => {
        /* swallow */
      },
      stderr: (s: string) => {
        err += s;
      },
    });
    expect(result.aborted, `RUN:${err.slice(0, 400)}`).toBe(false);
    const warnLines = err.split("\n").filter((line) => line.startsWith("composer warning:"));
    expect(warnLines.length, `STDERR:${err.slice(0, 800)}`).toBe(1);
    expect(warnLines[0]).toBe(
      "composer warning: MCP codebase-oracle requires ORACLE_SCAN_ROOT (absolute path; tilde is NOT " +
        "expanded) and OPENAI_API_KEY (or ORACLE_LLM_PROVIDER + the matching provider key) set in your " +
        "shell or in Claude's settings.json env block before the first call. The wizard does NOT prompt for these.",
    );
  });

  it("a registry read error naming a payload path prints as one escaped line", async () => {
    // The wizard's GC step prints one `⚠ Could not read the claude CLI
    // user-scope registry ...` line when the registry read fails, with
    // the error text (which embeds the registry path) interpolated. The
    // home directory name carries the payload and the registry file is
    // not JSON, so the error text carries the raw payload; the line must
    // still be one escaped `⚠` line. (The wizard's other lines, e.g. the
    // "wired into" note, are not warning lines of this class and echo the
    // raw path by design, so the assertion is scoped to this line.)
    const home = path.join(tmpRoot, EVIL);
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{}\n");
    fs.writeFileSync(path.join(home, ".claude.json"), "{ bad\n");
    let err = "";
    const result = await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      mcpExec: async () => {
        throw new Error("the solo profile declares no MCP servers: no claude call expected");
      },
      prompts: mockPrompts({
        select: ["solo"],
        input: ["~/.claude/projects/{project}/memory"],
        confirm: [true],
        checkbox: [["claude-code"]],
      }),
      stdout: () => {
        /* swallow */
      },
      stderr: (s: string) => {
        err += s;
      },
    });
    expect(result.aborted, `RUN:${err.slice(0, 400)}`).toBe(false);
    const warnLines = err.split("\n").filter((line) =>
      line.startsWith("⚠ Could not read the claude CLI user-scope registry"),
    );
    expect(warnLines.length, `STDERR:${err.slice(0, 800)}`).toBe(1);
    expect(warnLines[0]).toContain(ESCAPED);
    expect(warnLines[0]).not.toContain("\u001b");
    expect(warnLines[0]).not.toContain("\u0007");
    expect(warnLines[0]).not.toContain("\u009b");
    expect(warnLines[0]).not.toContain(`warning: fake\u001b[31m`);
  });
});
