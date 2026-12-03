// The interactive wizard shows operator- and detection-supplied paths in its
// prompt texts: the `Overwrite it?`, `Write harness.yaml to ...?` and
// `Write composed harness.yaml to ...?` confirm messages interpolate
// `detection.manifest.path`, the runtime checkbox choice names interpolate the
// Claude settings and Codex config paths, and the `detection failed before
// wizard could start` exit message carries a caught error's text. Each
// interpolated value is escaped with the visible \uXXXX form so a BEL, an ESC
// sequence, a bidi override, a line separator or a newline in a path cannot
// forge a prompt line or send terminal escapes, while the choice `value` the
// wizard reads back stays raw and the raw path stays the file path. Driver
// pattern: tests/cli/init-interactive-warning-escape.test.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runInteractive as runInteractiveReal,
  type InteractivePrompts,
  type RunInteractiveOptions,
} from "../../src/cli/init/interactive.js";
import { HarnessExitError, EX_FAIL } from "../../src/cli/exit-codes.js";
import { STUB_NPM_BIN_EXEC_WARN } from "../_helpers/npm-bin-exec.js";

const detectOverride = vi.hoisted(() => ({ error: null as Error | null }));

vi.mock("../../src/cli/init/detect.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/init/detect.js")>();
  return {
    ...actual,
    detect: (...args: Parameters<typeof actual.detect>) => {
      if (detectOverride.error !== null) throw detectOverride.error;
      return actual.detect(...args);
    },
  };
});

// Built from escapes only (check:no-raw-control-bytes): BEL, ESC, a RLO
// override, a line separator and an LF.
const EVIL = "evil\nwarning: fake\u0007\u001b[31m\u202E\u2028x";
const ESCAPED = "evil\\u000Awarning: fake\\u0007\\u001B[31m\\u202E\\u2028x";

function runInteractive(opts: RunInteractiveOptions = {}): ReturnType<typeof runInteractiveReal> {
  return runInteractiveReal({ npmBinExec: STUB_NPM_BIN_EXEC_WARN, ...opts });
}

interface CapturedPrompts {
  readonly confirms: string[];
  readonly checkboxChoices: Array<Array<{ name?: string; value?: unknown }>>;
  readonly prompts: InteractivePrompts;
}

/**
 * Records every prompt text and checkbox choice list it is handed, and stops
 * the wizard at the write/overwrite confirm it names by answering `false`
 * there (so no manifest is written and no runtime is wired).
 */
function capturePrompts(stopAt: RegExp): CapturedPrompts {
  const confirms: string[] = [];
  const checkboxChoices: Array<Array<{ name?: string; value?: unknown }>> = [];
  const prompts: InteractivePrompts = {
    select: (async () => "solo") as unknown as InteractivePrompts["select"],
    confirm: (async (opts: { message?: string }) => {
      const message = String(opts?.message ?? "");
      confirms.push(message);
      return !stopAt.test(message);
    }) as unknown as InteractivePrompts["confirm"],
    input: (async () => "~/.claude/projects/{project}/memory") as unknown as InteractivePrompts["input"],
    checkbox: (async (opts: { choices?: unknown }) => {
      checkboxChoices.push(opts?.choices as Array<{ name?: string; value?: unknown }>);
      return [];
    }) as unknown as InteractivePrompts["checkbox"],
  };
  return { confirms, checkboxChoices, prompts };
}

// Temp roots under the PHYSICAL temp dir (macOS reaches os.tmpdir() through a
// symlink, and the payload goes in as a DIRECTORY name built from escapes).
function makeTmpRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

let tmpRoot: string;
let depsBin: string;
let savedHarnessHome: string | undefined;

beforeEach(() => {
  tmpRoot = makeTmpRoot("harness-wizard-prompt-escape-");
  depsBin = makeTmpRoot("harness-wizard-prompt-escape-deps-");
  for (const bin of [
    "memory-router-user-prompt-submit",
    "agent-tasks-mcp-bridge",
    "grounding-mcp",
    "preflight",
  ]) {
    const p = path.join(depsBin, bin);
    fs.writeFileSync(p, "#!/bin/sh\n");
    fs.chmodSync(p, 0o755);
  }
  savedHarnessHome = process.env.HARNESS_HOME;
  delete process.env.HARNESS_HOME;
  detectOverride.error = null;
});

afterEach(() => {
  detectOverride.error = null;
  if (savedHarnessHome === undefined) delete process.env.HARNESS_HOME;
  else process.env.HARNESS_HOME = savedHarnessHome;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.rmSync(depsBin, { recursive: true, force: true });
});

const noRaw = (text: string): void => {
  expect(text).not.toContain("\u0007");
  expect(text).not.toContain("\u001b");
  expect(text).not.toContain("\u202E");
  expect(text).not.toContain("\u2028");
};

describe("the wizard escapes the paths it interpolates into its prompt texts", () => {
  it("the overwrite confirm message carries the manifest path escaped, on one line", async () => {
    const home = path.join(tmpRoot, EVIL);
    fs.mkdirSync(path.join(home, ".harness"), { recursive: true });
    fs.writeFileSync(path.join(home, ".harness", "harness.yaml"), "version: 1\nhooks: []\npolicies: []\n");
    const manifestPath = path.join(home, ".harness", "harness.yaml");
    expect(manifestPath).toContain(EVIL);

    const cap = capturePrompts(/^A manifest already exists/);
    let err = "";
    const result = await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      prompts: cap.prompts,
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    expect(result.aborted, `RUN:${err.slice(0, 400)}`).toBe(true);
    expect(err).toContain("Aborted: existing manifest left untouched.");

    expect(cap.confirms).toHaveLength(1);
    expect(cap.confirms[0]).toBe(
      `A manifest already exists at ${path.join(tmpRoot, ESCAPED, ".harness", "harness.yaml")}. Overwrite it?`,
    );
    noRaw(cap.confirms[0]!);
    expect(cap.confirms[0]!).not.toContain("\n");
    // The path the wizard works with stays raw (only the prompt text is
    // escaped): the untouched manifest is still at the raw path.
    expect(fs.existsSync(manifestPath)).toBe(true);
  });

  it("the write confirm message carries the manifest path escaped, on one line", async () => {
    const home = path.join(tmpRoot, EVIL);
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    const cap = capturePrompts(/^Write harness\.yaml/);
    let err = "";
    const result = await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      prompts: cap.prompts,
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    expect(cap.confirms.length, `STDERR:${err.slice(0, 400)}`).toBeGreaterThan(0);
    expect(cap.confirms.at(-1)).toBe(
      `Write harness.yaml to ${path.join(tmpRoot, ESCAPED, ".harness", "harness.yaml")}?`,
    );
    noRaw(cap.confirms.at(-1)!);
    expect(cap.confirms.at(-1)!).not.toContain("\n");
    // Declined: nothing written, and the wizard reports the decline.
    expect(result.aborted).toBe(true);
    expect(err).toContain("Aborted: declined to write manifest.");
    expect(fs.existsSync(path.join(home, ".harness", "harness.yaml"))).toBe(false);
  });

  it("the composed-write confirm message carries the manifest path escaped, on one line", async () => {
    // The custom profile path prints `Write composed harness.yaml to ...?`.
    fs.writeFileSync(path.join(depsBin, "codebase-oracle"), "#!/bin/sh\n");
    fs.chmodSync(path.join(depsBin, "codebase-oracle"), 0o755);
    const home = path.join(tmpRoot, EVIL);
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    const confirms: string[] = [];
    // First checkbox: policy packs (none). Second: MCP servers, one, so the
    // composer has something to compose and reaches the write confirm.
    const checkboxAnswers: string[][] = [[], ["codebase-oracle"]];
    const prompts: InteractivePrompts = {
      select: (async () => "custom") as unknown as InteractivePrompts["select"],
      confirm: (async (opts: { message?: string }) => {
        const message = String(opts?.message ?? "");
        confirms.push(message);
        return !/^Write composed harness\.yaml/.test(message);
      }) as unknown as InteractivePrompts["confirm"],
      input: (async () => path.join(tmpRoot, "memories")) as unknown as InteractivePrompts["input"],
      // First checkbox: policy packs (none). Second: MCP servers, one, so the
      // composer has something to compose and reaches the write confirm.
      checkbox: (async () => (checkboxAnswers.length > 0 ? checkboxAnswers.shift()! : [])) as unknown as InteractivePrompts["checkbox"],
    };
    let err = "";
    const result = await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      prompts,
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    expect(confirms.length, `STDERR:${err.slice(0, 400)}`).toBeGreaterThan(0);
    expect(result.aborted).toBe(true);
    expect(err).toContain("Aborted: declined to write manifest.");
    expect(confirms.at(-1)).toBe(
      `Write composed harness.yaml to ${path.join(tmpRoot, ESCAPED, ".harness", "harness.yaml")}?`,
    );
    noRaw(confirms.at(-1)!);
    expect(confirms.at(-1)!).not.toContain("\n");
  });

  it("the runtime checkbox choice names carry the settings and config paths escaped while the choice values stay raw", async () => {
    const home = path.join(tmpRoot, EVIL);
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    const cap = capturePrompts(/^Write harness\.yaml/);
    // Let this one write the manifest so the wizard reaches the runtime
    // checkbox, then uncheck every runtime so nothing is wired.
    const prompts: InteractivePrompts = {
      ...cap.prompts,
      confirm: (async (opts: { message?: string }) => {
        const message = String(opts?.message ?? "");
        cap.confirms.push(message);
        return true;
      }) as unknown as InteractivePrompts["confirm"],
    };
    let err = "";
    const result = await runInteractive({
      homeDir: home,
      dependencyPathEnv: depsBin,
      prompts,
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    });
    expect(result.aborted, `RUN:${err.slice(0, 400)}`).toBe(false);

    const wire = cap.checkboxChoices.find((cs) => cs.some((c) => c.value === "claude-code"));
    expect(wire, `STDERR:${err.slice(0, 400)}`).toBeDefined();
    const names = wire!.map((c) => String(c.name));
    expect(names).toHaveLength(2);
    expect(names[0]).toBe(`claude-code  \u2192 merges into ${path.join(tmpRoot, ESCAPED, ".claude", "settings.json")}`);
    expect(names[1]).toBe(
      `codex        \u2192 installs harness-managed block into ${path.join(tmpRoot, ESCAPED, ".codex", "config.toml")} (with backup)`,
    );
    for (const n of names) {
      noRaw(n);
      expect(n).not.toContain("\n");
    }
    // The values the wizard reads back stay raw: fixed runtime ids.
    expect(wire!.map((c) => c.value)).toEqual(["claude-code", "codex"]);
  });
});

describe("the wizard escapes the caught detection error in its exit message", () => {
  it("the detection-failed HarnessExitError message carries the error text escaped", async () => {
    detectOverride.error = new Error(`probe failed: ${EVIL}`);
    let err = "";
    const thrown = await runInteractive({
      homeDir: path.join(tmpRoot, "home"),
      dependencyPathEnv: depsBin,
      prompts: capturePrompts(/x^/).prompts,
      stdout: () => {},
      stderr: (s: string) => {
        err += s;
      },
    }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(HarnessExitError);
    // Nothing was printed first: the failure happens before the wizard starts.
    expect(err).toBe("");
    const message = (thrown as HarnessExitError).message;
    expect(message).toBe(`detection failed before wizard could start: probe failed: ${ESCAPED}`);
    noRaw(message);
    expect(message).not.toContain("\n");
    expect((thrown as HarnessExitError).exitCode).toBe(EX_FAIL);
  });
});
