// Every command that rewrites a live runtime file (settings.json, config.toml)
// refuses when the file no longer holds what the command read. One table over
// all writers, sharing one hook on the atomic write (its own file: no other
// test file covers more than one writer). The hook changes the live file
// right before the command writes it, the way another process would; the
// real writer then runs. After the refusal the whole tree equals the tree
// before the run, except for that change and the backups a row names.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { generateCodexConfig } from "../../src/cli/apply/generate-codex-config.js";
import { planCodexConfigInstall, writeCodexConfigInstall } from "../../src/cli/apply/install-codex-config.js";
import { apply } from "../../src/cli/apply/index.js";
import { EX_FAIL, HarnessExitError } from "../../src/cli/exit-codes.js";
import { codexGateDisable } from "../../src/cli/gate/codex-disable.js";
import { codexGateEnable } from "../../src/cli/gate/codex-enable.js";
import { gateDisable } from "../../src/cli/gate/disable.js";
import { gateEnable } from "../../src/cli/gate/enable.js";
import { uninstall } from "../../src/cli/uninstall/index.js";
import type { ClaudeMcpExec } from "../../src/io/claude-mcp.js";
import { parseManifest } from "../../src/schema/index.js";

const fault = vi.hoisted(() => ({ onWrite: null as null | ((filePath: string) => void) }));

vi.mock("../../src/io/atomic-write.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/io/atomic-write.js")>();
  return {
    ...actual,
    atomicWriteFile: (filePath: string, content: string, ...rest: unknown[]) => {
      fault.onWrite?.(filePath);
      return (actual.atomicWriteFile as (...a: unknown[]) => void)(filePath, content, ...rest);
    },
  };
});

let tmp: string;
let home: string;
let settings: string;
let config: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-live-changed-"));
  home = path.join(tmp, ".claude");
  fs.mkdirSync(home);
  settings = path.join(home, "settings.json");
  config = path.join(tmp, "config.toml");
});

afterEach(() => {
  fault.onWrite = null;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const at = (second: number): Date => new Date(`2026-01-01T00:00:0${second}.000Z`);
const noSpawn: ClaudeMcpExec = async () => {
  throw new Error("claude must not be spawned");
};

/** Relative path to base64 bytes, for every file under the temp root. */
function tree(dir: string = tmp): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) Object.assign(out, tree(p));
    else out[path.relative(tmp, p)] = fs.readFileSync(p).toString("base64");
  }
  return out;
}

const HOOKS = `${JSON.stringify(
  {
    hooks: {
      PreToolUse: [
        { matcher: "Write|Edit", hooks: [{ type: "command", command: "harness pack hook a" }] },
        { matcher: "Bash", hooks: [{ type: "command", command: "harness pack hook b" }] },
      ],
    },
  },
  null,
  2,
)}\n`;

function writeManifest(): void {
  fs.writeFileSync(
    path.join(home, "harness.yaml"),
    yamlStringify({
      version: 1,
      tools: { mcp: [], cli: [], skills: { enabled: [], source_dirs: [] }, builtin: { known: [] } },
      memory: { directories: [] },
      hooks: [{ name: "h", event: "SessionStart", command: "/h.sh", blocking: false, budget_ms: 30000 }],
      policies: [],
    }),
  );
}

function installCodexBlock(): void {
  fs.writeFileSync(config, 'model = "gpt-5.5"\n');
  const hook = (name: string, match: string): Record<string, unknown> => ({
    name,
    event: "PreToolUse",
    match,
    command: `harness pack hook ${name} --runtime codex`,
    blocking: "hard",
    budget_ms: 5000,
  });
  const generated = generateCodexConfig(
    parseManifest({ version: 1, hooks: [hook("branch-protection", "apply_patch"), hook("shell-guard", "Bash")] }),
  );
  writeCodexConfigInstall(
    planCodexConfigInstall({ configPath: config, generatedPath: "/gen/codex/config.toml", generatedContent: generated.content }),
    { now: at(0) },
  );
}

interface Writer {
  /** Builds the state before the run and returns the run to refuse. */
  prepare: () => { live: () => string; run: () => unknown };
  /** Names of the new files a refused run leaves: copies of the state it read. */
  kept: RegExp;
}

const NOTHING = /^$/;

const WRITERS: Array<[string, Writer]> = [
  [
    "apply --target",
    {
      prepare: () => {
        writeManifest();
        fs.writeFileSync(settings, '{ "env": { "KEEP": "1" } }\n');
        return { live: () => settings, run: () => apply({ homeDir: home, target: settings, merge: true, now: at(1) }) };
      },
      kept: /\.bak\./,
    },
  ],
  [
    "codex install into an existing config",
    {
      prepare: () => {
        writeManifest();
        fs.writeFileSync(config, 'model = "gpt-5.5"\n');
        return {
          live: () => config,
          run: () => apply({ homeDir: home, runtime: "codex", installCodex: true, codexConfigPath: config, now: at(1) }),
        };
      },
      // No `.harness-backup-` file: it would date an install that rewrote nothing.
      kept: NOTHING,
    },
  ],
  [
    "codex install of a new config",
    {
      prepare: () => {
        writeManifest();
        return {
          live: () => config,
          run: () => apply({ homeDir: home, runtime: "codex", installCodex: true, codexConfigPath: config, now: at(1) }),
        };
      },
      kept: NOTHING,
    },
  ],
  [
    "gate disable",
    {
      prepare: () => {
        fs.writeFileSync(settings, HOOKS);
        return { live: () => settings, run: () => gateDisable({ settingsPath: settings, matcher: "Bash", now: at(1) }) };
      },
      kept: /\.bak\./,
    },
  ],
  [
    "gate disable merging into a live snapshot",
    {
      prepare: () => {
        fs.writeFileSync(settings, HOOKS);
        gateDisable({ settingsPath: settings, matcher: "Bash", now: at(1) });
        return { live: () => settings, run: () => gateDisable({ settingsPath: settings, matcher: "Write", now: at(2) }) };
      },
      kept: /\.bak\./,
    },
  ],
  [
    "gate disable after retiring a spent snapshot",
    {
      prepare: () => {
        fs.writeFileSync(settings, HOOKS);
        gateDisable({ settingsPath: settings, matcher: "Bash", now: at(1) });
        fs.writeFileSync(settings, HOOKS);
        return { live: () => settings, run: () => gateDisable({ settingsPath: settings, matcher: "Write", now: at(2) }) };
      },
      kept: /\.bak\./,
    },
  ],
  [
    "gate enable",
    {
      prepare: () => {
        fs.writeFileSync(settings, HOOKS);
        gateDisable({ settingsPath: settings, matcher: "Bash", now: at(1) });
        return { live: () => settings, run: () => gateEnable({ settingsPath: settings }) };
      },
      kept: NOTHING,
    },
  ],
  [
    "codex gate disable",
    {
      prepare: () => {
        installCodexBlock();
        return { live: () => config, run: () => codexGateDisable({ configPath: config, matcher: "Bash", now: at(1) }) };
      },
      kept: /\.bak\./,
    },
  ],
  [
    "codex gate disable merging into a live snapshot",
    {
      prepare: () => {
        installCodexBlock();
        codexGateDisable({ configPath: config, matcher: "Bash", now: at(1) });
        return { live: () => config, run: () => codexGateDisable({ configPath: config, matcher: "apply_patch", now: at(2) }) };
      },
      kept: /\.bak\./,
    },
  ],
  [
    "codex gate disable after retiring a spent snapshot",
    {
      prepare: () => {
        installCodexBlock();
        const installed = fs.readFileSync(config);
        codexGateDisable({ configPath: config, matcher: "Bash", now: at(1) });
        fs.writeFileSync(config, installed);
        return { live: () => config, run: () => codexGateDisable({ configPath: config, matcher: "apply_patch", now: at(2) }) };
      },
      kept: /\.bak\./,
    },
  ],
  [
    "codex gate enable",
    {
      prepare: () => {
        installCodexBlock();
        codexGateDisable({ configPath: config, matcher: "Bash", now: at(1) });
        return { live: () => config, run: () => codexGateEnable({ configPath: config, now: at(2) }) };
      },
      kept: /\.bak\./,
    },
  ],
  [
    "uninstall --apply",
    {
      prepare: () => {
        writeManifest();
        fs.writeFileSync(settings, HOOKS);
        return {
          live: () => settings,
          run: () => uninstall({ homeDir: home, settingsPath: settings, apply: true, now: at(1), mcpExec: noSpawn }),
        };
      },
      kept: /\.bak\.uninstall\./,
    },
  ],
  [
    "uninstall --restore-from",
    {
      prepare: () => {
        writeManifest();
        fs.writeFileSync(settings, HOOKS);
        const source = path.join(tmp, "source.json");
        fs.writeFileSync(source, "{}\n");
        return {
          live: () => settings,
          run: () =>
            uninstall({ homeDir: home, settingsPath: settings, restoreFrom: source, now: at(1), mcpExec: noSpawn }),
        };
      },
      kept: /\.bak\.uninstall\./,
    },
  ],
];

async function refusalOf(run: () => unknown): Promise<Error> {
  try {
    await run();
  } catch (err) {
    return err as Error;
  }
  throw new Error("the run was not refused");
}

describe("a live file that changed since it was read is not overwritten", () => {
  it.each(WRITERS)("%s refuses, and leaves the change and nothing half done", async (_name, writer) => {
    const { live, run } = writer.prepare();
    const before = tree();
    const other = "written by another process\n";
    fault.onWrite = (p) => {
      if (p === live()) fs.writeFileSync(p, other);
    };

    const err = await refusalOf(run);

    expect(err).toBeInstanceOf(HarnessExitError);
    expect((err as HarnessExitError).exitCode).toBe(EX_FAIL);
    expect(err.message).toContain(`${live()} changed since harness read it; nothing was written to it, run the command again`);
    const after = tree();
    const liveKey = path.relative(tmp, live());
    expect(Buffer.from(after[liveKey] ?? "", "base64").toString("utf8")).toBe(other);
    const added = Object.keys(after).filter((k) => !(k in before) && k !== liveKey);
    expect(added.filter((k) => !writer.kept.test(k))).toEqual([]);
    for (const k of added) delete after[k];
    delete after[liveKey];
    delete before[liveKey];
    expect(after).toEqual(before);
    // Nothing of the atomic write is left either.
    expect(Object.keys(tree()).filter((k) => k.endsWith(".tmp"))).toEqual([]);
  });

  // Two installs of one millisecond share the backup name.
  it.each([
    ["another install put its backup there afterwards", false],
    ["another install's backup was there before", true],
  ])("a refused codex install keeps the config backup when %s", (_name, before) => {
    fs.writeFileSync(config, 'model = "gpt-5.5"\n');
    const install = (hook: string): void => {
      const generated = generateCodexConfig(
        parseManifest({
          version: 1,
          hooks: [{ name: hook, event: "PreToolUse", match: "Bash", command: `harness pack hook ${hook}`, blocking: "hard", budget_ms: 5000 }],
        }),
      );
      writeCodexConfigInstall(
        planCodexConfigInstall({ configPath: config, generatedPath: "/gen/codex/config.toml", generatedContent: generated.content }),
        { now: at(1) },
      );
    };
    const backup = `${config}.harness-backup-2026-01-01T00-00-01-000Z`;
    if (before) fs.writeFileSync(backup, "another run's backup\n");
    fault.onWrite = (p) => {
      if (p !== config) return;
      fault.onWrite = null;
      if (before) fs.writeFileSync(config, 'model = "other"\n');
      else install("shell-guard");
    };

    expect(() => install("branch-protection")).toThrow(/changed since harness read it/);

    expect(fs.readdirSync(tmp)).toContain(path.basename(backup));
  });

  it("codex install keeps its config backup when the write fails for another reason", async () => {
    writeManifest();
    fs.writeFileSync(config, 'model = "gpt-5.5"\n');
    fault.onWrite = (p) => {
      if (p === config) throw new Error("the write failed");
    };
    await refusalOf(() =>
      apply({ homeDir: home, runtime: "codex", installCodex: true, codexConfigPath: config, now: at(1) }),
    );
    expect(fs.readdirSync(tmp).filter((n) => n.startsWith("config.toml.harness-backup-"))).toHaveLength(1);
  });

  // No manifest: the record is what a second uninstall of the millisecond would collide on.
  const record = (): string => path.join(home, "harness.uninstall.2026-01-01T00-00-01.000Z.json");
  const uninstallNow = (): Promise<unknown> =>
    uninstall({ homeDir: home, settingsPath: settings, apply: true, now: at(1), mcpExec: noSpawn });
  /** Another run's file, put at `filePath` the way an atomic write does. */
  const replace = (filePath: string, content: string): void => {
    fs.writeFileSync(`${filePath}.other`, content);
    fs.renameSync(`${filePath}.other`, filePath);
  };

  it("uninstall does not overwrite the record another run of the same millisecond wrote", async () => {
    fs.writeFileSync(settings, HOOKS);
    fs.writeFileSync(record(), "another run's record\n");

    const err = await refusalOf(uninstallNow);

    expect(err.message).toContain(`${record()} changed since harness read it`);
    expect(fs.readFileSync(record(), "utf8")).toBe("another run's record\n");
    expect(fs.readFileSync(settings, "utf8")).toBe(HOOKS);
  });

  it("a refused uninstall does not remove a record another run put at its name", async () => {
    fs.writeFileSync(settings, HOOKS);
    fault.onWrite = (p) => {
      if (p !== settings) return;
      replace(record(), "another run's record\n");
      fs.writeFileSync(settings, "{}\n");
    };

    await refusalOf(uninstallNow);

    expect(fs.readFileSync(record(), "utf8")).toBe("another run's record\n");
  });

  it("uninstall keeps its record when the settings write fails for another reason", async () => {
    fs.writeFileSync(settings, HOOKS);
    fault.onWrite = (p) => {
      if (p === settings) throw new Error("the write failed");
    };

    await refusalOf(uninstallNow);

    expect(fs.existsSync(record())).toBe(true);
  });

  it.each([
    ["--apply", true],
    ["--restore-from", true],
    ["--apply", false],
  ] as const)("uninstall %s names the manifest copy it had already taken (manifest present: %s)", async (mode, manifest) => {
    if (manifest) writeManifest();
    fs.writeFileSync(settings, HOOKS);
    const source = path.join(tmp, "source.json");
    fs.writeFileSync(source, "{}\n");
    fault.onWrite = (p) => {
      if (p === settings) fs.writeFileSync(p, "{}\n");
    };
    const err = await refusalOf(() =>
      uninstall({
        homeDir: home,
        settingsPath: settings,
        now: at(1),
        mcpExec: noSpawn,
        ...(mode === "--apply" ? { apply: true } : { restoreFrom: source }),
      }),
    );
    const refusal = `${settings} changed since harness read it; nothing was written to it, run the command again`;
    const copy = path.join(home, "harness.yaml.bak.uninstall.2026-01-01T00-00-01.000Z");
    expect(fs.existsSync(copy)).toBe(manifest);
    expect(err.message).toBe(manifest ? `${refusal} (the manifest was copied to ${copy})` : refusal);
  });
});
