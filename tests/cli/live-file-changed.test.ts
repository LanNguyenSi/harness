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
import { latestCodexInstallBackup, planCodexConfigInstall, writeCodexConfigInstall } from "../../src/cli/apply/install-codex-config.js";
import { apply } from "../../src/cli/apply/index.js";
import { EX_FAIL, HarnessExitError } from "../../src/cli/exit-codes.js";
import { run } from "../../src/cli/index.js";
import { RETENTION_KEEP } from "../../src/cli/retention.js";
import { codexGateDisable } from "../../src/cli/gate/codex-disable.js";
import { codexGateEnable } from "../../src/cli/gate/codex-enable.js";
import { gateDisable } from "../../src/cli/gate/disable.js";
import { gateEnable } from "../../src/cli/gate/enable.js";
import { uninstall } from "../../src/cli/uninstall/index.js";
import type { ClaudeMcpExec } from "../../src/io/claude-mcp.js";
import { parseManifest } from "../../src/schema/index.js";

const fault = vi.hoisted(() => ({
  onWrite: null as null | ((filePath: string) => void),
  afterWrite: null as null | ((filePath: string) => void),
}));

vi.mock("../../src/io/atomic-write.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/io/atomic-write.js")>();
  return {
    ...actual,
    atomicWriteFile: (filePath: string, content: string, ...rest: unknown[]) => {
      fault.onWrite?.(filePath);
      const written = (actual.atomicWriteFile as (...a: unknown[]) => unknown)(filePath, content, ...rest);
      fault.afterWrite?.(filePath);
      return written;
    },
  };
});

/** Root reads and writes past the modes the chmod cases rely on. */
const AS_ROOT = process.getuid?.() === 0;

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
  fault.afterWrite = null;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const at = (second: number): Date => new Date(`2026-01-01T00:00:0${second}.000Z`);
const noSpawn: ClaudeMcpExec = async () => {
  throw new Error("claude must not be spawned");
};

/** Relative path to base64 bytes, for every file under `root`. */
function tree(dir: string = tmp, root: string = tmp): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) Object.assign(out, tree(p, root));
    else out[path.relative(root, p)] = fs.readFileSync(p).toString("base64");
  }
  return out;
}

/** Every file under `root`, with each absolute path inside it spelled
 * `@ROOT/`: `harness.lock` and `.last-apply` name the target by its absolute
 * path, so two roots run the same way differ only by that spelling. */
function treeOf(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rel, b64] of Object.entries(tree(root, root))) {
    out[rel] = Buffer.from(b64, "base64").toString("utf8").replaceAll(`${root}${path.sep}`, `@ROOT${path.sep}`);
  }
  return out;
}

/** The backups of a live file, by full path: which stamp each carries is the
 * writer's business, not this test's. */
function backupsOf(liveFile: string): string[] {
  const dir = path.dirname(liveFile);
  const base = path.basename(liveFile);
  return fs
    .readdirSync(dir)
    .filter((n) => n.startsWith(`${base}.bak.`) || n.startsWith(`${base}.harness-backup-`))
    .map((n) => path.join(dir, n))
    .sort();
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

const MANIFEST = {
  version: 1,
  tools: { mcp: [], cli: [], skills: { enabled: [], source_dirs: [] }, builtin: { known: [] } },
  memory: { directories: [] },
  hooks: [{ name: "h", event: "SessionStart", command: "/h.sh", blocking: false, budget_ms: 30000 }],
  policies: [],
};

function writeManifest(dir: string = home): void {
  fs.writeFileSync(path.join(dir, "harness.yaml"), yamlStringify(MANIFEST));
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

  // Two installs of one millisecond want the same backup name. The one that
  // is already there stays exactly as it is; the other takes the next free
  // name, so no install's backup is ever the one that is lost.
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
    const taken = `${config}.harness-backup-2026-01-01T00-00-01-000Z`;
    // The name one millisecond later: what the install whose name was taken
    // writes instead.
    const nextName = `${config}.harness-backup-2026-01-01T00-00-01-001Z`;
    if (before) fs.writeFileSync(taken, "another run's backup\n");
    fault.onWrite = (p) => {
      if (p !== config) return;
      fault.onWrite = null;
      if (before) fs.writeFileSync(config, 'model = "other"\n');
      else install("shell-guard");
    };

    expect(() => install("branch-protection")).toThrow(/changed since harness read it/);

    if (before) {
      // The backup that was there first is untouched, and this install's own
      // backup is gone with the install that rewrote nothing.
      expect(fs.readFileSync(taken, "utf8")).toBe("another run's backup\n");
      expect(fs.existsSync(nextName)).toBe(false);
    } else {
      // The install that did rewrite the config kept its backup, one name
      // past the one it found taken; the refused install removed its own.
      expect(fs.readFileSync(nextName, "utf8")).toBe('model = "gpt-5.5"\n');
      expect(fs.existsSync(taken)).toBe(false);
    }
    expect(backupsOf(config)).toEqual([before ? taken : nextName]);
  });

  // The name is part of what retention and the gate's dating read, so the
  // free name has to be one of the same format.
  it.each([1, 2])("a Codex install whose backup name is taken %d time(s) stores it under the next free name of the same format", async (taken) => {
    writeManifest();
    fs.writeFileSync(config, 'model = "gpt-5.5"\n');
    const stamp = (ms: number): string => new Date(at(1).getTime() + ms).toISOString().replace(/[:.]/g, "-");
    for (let i = 0; i < taken; i++) fs.writeFileSync(`${config}.harness-backup-${stamp(i)}`, `an older install's backup ${i}\n`);

    await apply({ homeDir: home, runtime: "codex", installCodex: true, codexConfigPath: config, now: at(1) });

    const written = `${config}.harness-backup-${stamp(taken)}`;
    // The new backup holds the bytes the config held before this install, and
    // every file it stepped over still holds its own.
    expect(fs.readFileSync(written, "utf8")).toBe('model = "gpt-5.5"\n');
    for (let i = 0; i < taken; i++) {
      expect(fs.readFileSync(`${config}.harness-backup-${stamp(i)}`, "utf8")).toBe(`an older install's backup ${i}\n`);
    }
    // The lookup of the newest install backup reads the new name, at its time.
    expect(latestCodexInstallBackup(config)).toEqual({ ms: at(1).getTime() + taken, path: written });
  });

  it("retention counts both the backup a Codex install stepped over and the one it wrote", async () => {
    writeManifest();
    fs.writeFileSync(config, 'model = "gpt-5.5"\n');
    const stamp = (ms: number): string => new Date(at(1).getTime() + ms).toISOString().replace(/[:.]/g, "-");
    // The newest `RETENTION_KEEP` names of this config are all taken, so this
    // install's backup lands one past them and the oldest of the run goes.
    for (let i = 0; i < RETENTION_KEEP; i++) fs.writeFileSync(`${config}.harness-backup-${stamp(i)}`, `an older install's backup ${i}\n`);

    await apply({ homeDir: home, runtime: "codex", installCodex: true, codexConfigPath: config, now: at(1) });

    const surviving = fs
      .readdirSync(tmp)
      .filter((n) => n.startsWith("config.toml.harness-backup-"))
      .sort();
    expect(surviving).toEqual(Array.from({ length: RETENTION_KEEP }, (_, i) => `config.toml.harness-backup-${stamp(i + 1)}`));
    expect(fs.readFileSync(`${config}.harness-backup-${stamp(RETENTION_KEEP)}`, "utf8")).toBe('model = "gpt-5.5"\n');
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

// apply writes a live file before its records (`harness.generated/`,
// `.last-apply`, `harness.lock`), so a step after that write can still fail
// with the live file already changed and nothing recording the run. The
// message then names every live file the apply wrote, where the bytes it
// replaced are (or that the file is new), the cause, and says to apply again;
// with the cause removed, the next apply ends in exactly the files of an
// undisturbed one. A failure before the first live write changed nothing to
// report, so it keeps the message of the write that refused. One table over
// apply's two live files, each failing step, the live file present (it has a
// backup) or absent (there was nothing to back up), and the run being the
// first apply of the installation or a later one (a later one has a record and
// generated files to put back).
const CAUSE = "the write failed";

interface LateRun {
  /** Runs the earlier apply of a row about a later apply: it leaves the record
   * and the generated files the failing run replaces, then writes the manifest
   * the failing run reads (one hook more, so that run changes
   * `harness.generated/`). `"lock-only"`: an apply of the same manifest
   * without `--target`, leaving a lock and a record with no entry for a
   * target. `"other-target"`: an apply `--target` of another file, whose
   * entry the lock then holds. */
  prepare: () => Promise<void>;
  /** The apply whose write fails. `now` is its clock: a retry of a run that
   * failed at the live write changes the live file itself, so it copies it
   * aside once more and needs a name of its own. */
  run: (now: Date, extra?: { strictLock?: boolean; onWarning?: (message: string) => void }) => unknown;
  /** The live file apply writes. */
  live: string;
  /** The generated file of the same apply, for a fault there. */
  generatedFile: string;
  /** Both generated files, for the rows that tamper with or unread one of them. */
  generatedSettings: string;
  generatedMemory: string;
  /** `.last-apply` and `harness.lock`, for a fault there. */
  lastApply: string;
  lock: string;
}

/** Whether and how an earlier apply ran; see {@link LateRun.prepare}. */
type Later = boolean | "lock-only" | "other-target";

type LateWriter = "target" | "target-nomerge" | "codex" | "codex-symlink";

function lateRun(root: string, writer: LateWriter, existed: boolean, later: Later): LateRun {
  const homeDir = path.join(root, ".claude");
  fs.mkdirSync(homeDir, { recursive: true });
  const manifestPath = path.join(homeDir, "harness.yaml");
  fs.writeFileSync(manifestPath, yamlStringify(MANIFEST));
  const generatedDir = path.join(homeDir, "harness.generated");
  const common = {
    generatedSettings: path.join(generatedDir, "settings.json"),
    generatedMemory: path.join(generatedDir, "MEMORY.md"),
    lastApply: path.join(generatedDir, ".last-apply"),
    lock: path.join(homeDir, "harness.lock"),
  };
  const one = writer === "codex" || writer === "codex-symlink"
    ? (() => {
        const realPath = writer === "codex" ? path.join(root, "config.toml") : path.join(root, "config-real.toml");
        const configPath = path.join(root, "config.toml");
        if (existed) fs.writeFileSync(realPath, 'model = "gpt-5.5"\n');
        if (writer === "codex-symlink") fs.symlinkSync(realPath, configPath);
        return {
          live: configPath,
          generatedFile: path.join(generatedDir, "codex", "config.toml"),
          call: (now: Date, extra: { strictLock?: boolean; onWarning?: (message: string) => void } = {}): unknown =>
            apply({ homeDir, runtime: "codex", installCodex: true, codexConfigPath: configPath, now, ...extra }),
        };
      })()
    : (() => {
        const target = path.join(homeDir, "settings.json");
        if (existed) fs.writeFileSync(target, '{ "env": { "KEEP": "1" } }\n');
        return {
          live: target,
          generatedFile: path.join(generatedDir, "settings.json"),
          call: (now: Date, extra: { strictLock?: boolean; onWarning?: (message: string) => void } = {}): unknown =>
            apply({ homeDir, target, ...(writer === "target" ? { merge: true } : {}), now, ...extra }),
        };
      })();
  return {
    prepare: async () => {
      if (later === "lock-only") {
        await apply({ homeDir, now: at(0) });
        return;
      }
      if (later === "other-target") {
        await apply({ homeDir, target: path.join(homeDir, "other.json"), now: at(0) });
        return;
      }
      if (!later) return;
      fs.writeFileSync(manifestPath, yamlStringify({ ...MANIFEST, hooks: [] }));
      await one.call(at(0), {});
      fs.writeFileSync(manifestPath, yamlStringify(MANIFEST));
    },
    run: one.call,
    live: one.live,
    generatedFile: one.generatedFile,
    ...common,
  };
}

interface LateRow {
  name: string;
  writer: LateWriter;
  /** Which write of the failing run throws: a live file, a generated file,
   * `.last-apply`, `harness.lock` - or none, for the row whose generated
   * file cannot be read while it is rewritten ("unreadable"). */
  step: "live" | "generated" | "last-apply" | "lock" | "unreadable";
  existed: boolean;
  later: Later;
  /** The failing run starts with `--strict-lock`; `"recorded"` when the
   * previous lock holds an entry for the live file it writes. */
  strict?: "recorded" | "unrecorded";
  /** One generated file the rollback cannot prove to hold this run's bytes:
   * another run rewrites or removes it before the failing step, it cannot be
   * read at the rollback, or it could not be read back right after it was
   * written. The rollback leaves it as it is. */
  disturb?: {
    file: "settings" | "memory";
    how: "rewrite" | "remove" | "unreadable" | "unreadable-readback";
  };
}

const LATE_ROWS: LateRow[] = [
  { name: "harness.generated/ of an apply --target over an existing target", writer: "target", step: "generated", existed: true, later: false },
  { name: ".last-apply of an apply --target that created its target", writer: "target", step: "last-apply", existed: false, later: false },
  { name: "harness.lock of an apply --target over an existing target", writer: "target", step: "lock", existed: true, later: false },
  { name: "harness.generated/ of a Codex install into an existing config", writer: "codex", step: "generated", existed: true, later: false },
  { name: ".last-apply of a Codex install that created its config", writer: "codex", step: "last-apply", existed: false, later: false },
  { name: "harness.lock of a Codex install into an existing config", writer: "codex", step: "lock", existed: true, later: false },
  { name: "harness.generated/ of a later apply --target", writer: "target", step: "generated", existed: true, later: true },
  { name: ".last-apply of a later apply --target", writer: "target", step: "last-apply", existed: true, later: true },
  { name: "harness.lock of a later apply --target", writer: "target", step: "lock", existed: true, later: true },
  { name: "harness.generated/ of a later Codex install", writer: "codex", step: "generated", existed: true, later: true },
  { name: ".last-apply of a later Codex install", writer: "codex", step: "last-apply", existed: true, later: true },
  { name: "harness.lock of a later Codex install", writer: "codex", step: "lock", existed: true, later: true },
  { name: "the live write of an apply --target itself", writer: "target", step: "live", existed: true, later: false },
  { name: "the live write of a Codex install itself", writer: "codex", step: "live", existed: false, later: false },
  // The retry of a first `--target` without `--merge` finds the target it
  // wrote holding exactly the bytes it would write again: in sync, not
  // "target exists".
  { name: "harness.lock of a first apply --target without --merge", writer: "target-nomerge", step: "lock", existed: false, later: false },
  // An apply --target that changed only the target and died on the lock: the
  // retry has nothing to rewrite, but the lock it finds holds no entry for
  // the target, and it writes that entry.
  { name: "harness.lock of a first apply --target onto an existing lock with no entry for the target", writer: "target", step: "lock", existed: false, later: "lock-only" },
  // A failed run started with --strict-lock left the live file written and
  // the lock recording it as it was: the message names the way around the
  // drift --strict-lock would refuse the retry on.
  { name: "harness.lock of a later apply --target started with --strict-lock", writer: "target", step: "lock", existed: true, later: true, strict: "recorded" },
  // With no entry for the live file in the previous lock, --strict-lock has no
  // drift to refuse the retry on, and the message says nothing about it.
  { name: "harness.lock of a first apply --target started with --strict-lock", writer: "target", step: "lock", existed: true, later: false, strict: "unrecorded" },
  { name: "harness.lock of a later Codex install started with --strict-lock", writer: "codex", step: "lock", existed: true, later: true, strict: "unrecorded" },
  { name: "harness.lock of a Codex install started with --strict-lock, the lock holding another file's entry", writer: "codex", step: "lock", existed: true, later: "other-target", strict: "unrecorded" },
  // The previous bytes of one existing generated file cannot be read: the
  // rollback keeps the file and says so through the caller's onWarning.
  { name: "harness.lock of an apply --target whose generated MEMORY.md it could not read", writer: "target", step: "unreadable", existed: true, later: true },
  // Another run rewrote a generated file after this run wrote it: the
  // rollback leaves those bytes and says so; a created file it did not find
  // tampered with is still removed.
  { name: "harness.lock of an apply --target when another run rewrote its generated settings after it", writer: "target", step: "lock", existed: true, later: true, disturb: { file: "settings", how: "rewrite" } },
  { name: "harness.lock of a first apply --target when another run rewrote its generated MEMORY.md after it", writer: "target", step: "lock", existed: true, later: false, disturb: { file: "memory", how: "rewrite" } },
  { name: "harness.lock of a later apply --target whose generated settings are gone since", writer: "target", step: "lock", existed: true, later: true, disturb: { file: "settings", how: "remove" } },
  { name: "harness.lock of a first apply --target whose generated MEMORY.md is gone since", writer: "target", step: "lock", existed: true, later: false, disturb: { file: "memory", how: "remove" } },
  { name: "harness.lock of a later apply --target whose generated settings cannot be read at the rollback", writer: "target", step: "lock", existed: true, later: true, disturb: { file: "settings", how: "unreadable" } },
  { name: "harness.lock of a first apply --target whose generated MEMORY.md cannot be read at the rollback", writer: "target", step: "lock", existed: true, later: false, disturb: { file: "memory", how: "unreadable" } },
  { name: "harness.lock of a later apply --target whose generated settings could not be read back", writer: "target", step: "lock", existed: true, later: true, disturb: { file: "settings", how: "unreadable-readback" } },
  { name: "harness.lock of a first apply --target whose generated MEMORY.md could not be read back", writer: "target", step: "lock", existed: true, later: false, disturb: { file: "memory", how: "unreadable-readback" } },
  // A symlinked Codex config is named as the operator spelled it, the way
  // its backup next to the link is named.
  { name: "harness.lock of a Codex install into a symlinked config", writer: "codex-symlink", step: "lock", existed: true, later: false },
];

describe("an apply that fails after a live write says what it wrote", () => {
  const roots: string[] = [];
  const freshRoot = (): string => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-late-apply-"));
    roots.push(root);
    return root;
  };
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it.for(LATE_ROWS)("$name: the operator is told what changed and what to do", async (row, { skip }) => {
    skip(AS_ROOT && (row.step === "unreadable" || row.disturb?.how.startsWith("unreadable") === true));
    const broken = freshRoot();
    const undisturbed = freshRoot();
    const failed = lateRun(broken, row.writer, row.existed, row.later);
    const clean = lateRun(undisturbed, row.writer, row.existed, row.later);
    await failed.prepare();
    await clean.prepare();
    const atFault =
      row.step === "live" ? failed.live
      : row.step === "generated" ? failed.generatedFile
      : row.step === "last-apply" ? failed.lastApply
      : failed.lock;
    const seen: string[] = [];
    const disturbed =
      row.disturb === undefined ? undefined
      : row.disturb.file === "settings" ? failed.generatedSettings
      : failed.generatedMemory;
    const how = row.disturb?.how;
    // What the disturbed file holds when the rollback meets it.
    let left: string | undefined;
    fault.afterWrite = (p) => {
      if (how === "unreadable-readback" && p === disturbed) fs.chmodSync(p, 0o000);
    };
    fault.onWrite = (p) => {
      if (row.step === "unreadable" && p === failed.generatedSettings) fs.chmodSync(failed.generatedMemory, 0o000);
      if (p === atFault) {
        if (disturbed !== undefined) {
          if (how === "unreadable-readback") fs.chmodSync(disturbed, 0o600);
          if (how === "rewrite") fs.writeFileSync(disturbed, "written by another run\n");
          left = fs.readFileSync(disturbed, "utf8");
          if (how === "remove") fs.rmSync(disturbed);
          if (how === "unreadable") fs.chmodSync(disturbed, 0o000);
        }
        throw new Error(CAUSE);
      }
    };

    const err = await refusalOf(() =>
      failed.run(at(1), { ...(row.strict !== undefined ? { strictLock: true } : {}), onWarning: (m) => seen.push(m) }),
    );

    if (row.step === "live") {
      // Nothing of the live config changed, so nothing is added to what the
      // write itself said.
      expect(err.message).toBe(CAUSE);
    } else {
      expect(err).toBeInstanceOf(HarnessExitError);
      expect((err as HarnessExitError).exitCode).toBe(EX_FAIL);
      expect(err.message).toContain(failed.live);
      expect(err.message).toContain(row.existed ? backupsOf(failed.live).at(-1) as string : "new file, there was nothing to back up");
      expect(err.message).toContain(`Cause: ${CAUSE}`);
      // Not `harness apply`: a bare one drops --target, --runtime/--install
      // and --overwrite-drift, so it would apply something else entirely.
      expect(err.message).toContain("run the same command again with the same options");
      if (row.strict === "recorded") expect(err.message).toContain("without --strict-lock");
      else expect(err.message).not.toContain("--strict-lock");
    }
    if (row.writer === "codex-symlink") {
      // Named by the path the operator passed, not by the file the link
      // leads to (the backup beside the link is spelled the same way, so
      // matching the path alone would not tell the two apart).
      expect(err.message).toContain(`${failed.live} (previous content backed up to`);
      expect(err.message).not.toContain("config-real");
    }
    if (row.step === "unreadable") {
      expect(fs.existsSync(failed.generatedMemory)).toBe(true);
      expect(seen.some((m) => m.includes(failed.generatedMemory) && m.includes("did not read its previous content"))).toBe(true);
    }
    if (disturbed !== undefined) {
      const named = seen.filter((m) => m.includes(disturbed));
      if (how === "remove") {
        expect(fs.existsSync(disturbed)).toBe(false);
      } else {
        if (how === "unreadable") fs.chmodSync(disturbed, 0o600);
        expect(fs.readFileSync(disturbed, "utf8")).toBe(left);
      }
      // A file this run created and that is gone needs no warning.
      if (how === "remove" && !row.later) expect(named).toEqual([]);
      else expect(named.join("\n")).toContain("no longer holds what harness apply wrote");
      // The created file that was not disturbed is still removed.
      if (!row.later && row.disturb?.file === "memory") expect(fs.existsSync(failed.generatedSettings)).toBe(false);
    }

    // The cause removed, the same command run again ends in the files of this
    // same apply run once with nothing in its way. The rows that failed at
    // the live write itself are left out: their retry changes the live file,
    // so it copies the previous bytes aside once more, which is what it must
    // do. The disturbed rows are too: they leave a hand-edit or this run's
    // bytes behind, which the next apply may refuse on by design. So is the unreadable row: the file
    // the rollback could not read it keeps this run's bytes while its record
    // keeps the old ones, and the next apply refuses on that drift and names
    // --overwrite-drift - which is what the warning says.
    fault.onWrite = null;
    if (row.step === "live" || row.step === "unreadable" || row.disturb !== undefined) return;
    if (row.strict === "recorded") {
      // A retry that kept --strict-lock refuses on the drift the failed run
      // itself caused, and writes nothing.
      const refusedAgain = (await failed.run(at(2), { strictLock: true })) as { outcome: string };
      expect(refusedAgain.outcome).toBe("lock-drift-refuse");
    }
    // With nothing recorded, the retry that keeps --strict-lock goes through.
    const retried = (await failed.run(at(2), row.strict === "unrecorded" ? { strictLock: true } : {})) as { outcome: string };
    if (row.strict === "unrecorded") expect(retried.outcome).toBe("applied");
    await clean.run(at(1), {});
    expect(Object.keys(treeOf(broken)).sort()).toEqual(Object.keys(treeOf(undisturbed)).sort());
    expect(treeOf(broken)).toEqual(treeOf(undisturbed));
  });

  // A run that died on `harness.lock` after writing the live file, the
  // generated files and the record put those files back, so its next apply
  // rewrites them and creates the lock. The lock an older harness left out (or
  // an operator deleted) is the case where nothing is left to rewrite: that
  // apply still creates the lock, byte-identical to the one of a run that
  // always had it.
  it.each([
    ["apply --target", true],
    ["a plain apply", false],
  ] as const)("%s that finds nothing to rewrite still creates a missing harness.lock", async (_name, withTarget) => {
    const scenario = (): { root: string; run: (now: Date) => Promise<unknown> } => {
      const root = freshRoot();
      const homeDir = path.join(root, ".claude");
      fs.mkdirSync(homeDir, { recursive: true });
      fs.writeFileSync(path.join(homeDir, "harness.yaml"), yamlStringify(MANIFEST));
      const target = path.join(homeDir, "settings.json");
      fs.writeFileSync(target, '{ "env": { "KEEP": "1" } }\n');
      const options = withTarget ? { target, merge: true } : {};
      return { root, run: (now: Date) => apply({ homeDir, ...options, now }) as Promise<unknown> };
    };
    const lost = scenario();
    const kept = scenario();
    await lost.run(at(1));
    await kept.run(at(1));
    fs.rmSync(path.join(lost.root, ".claude", "harness.lock"));

    await lost.run(at(2));
    await kept.run(at(2));

    expect(fs.existsSync(path.join(lost.root, ".claude", "harness.lock"))).toBe(true);
    expect(treeOf(lost.root)).toEqual(treeOf(kept.root));
  });

  // The repair writes the entry of the passed target; the entries the lock
  // holds for other targets stay, so a hand edit of one is still reported.
  it("the lock repair of one target keeps the entry of another", async () => {
    const homeDir = path.join(freshRoot(), ".claude");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), yamlStringify(MANIFEST));
    const first = path.join(homeDir, "settings.json");
    const second = path.join(homeDir, "second.json");
    await apply({ homeDir, target: first, merge: true, now: at(1) });
    await apply({ homeDir, target: second, merge: true, now: at(2) });
    await apply({ homeDir, target: first, merge: true, now: at(3) });
    fs.writeFileSync(second, '{ "env": { "HAND": "1" } }\n');

    const result = await apply({ homeDir, strictLock: true, now: at(4) });

    expect(result.outcome).toBe("lock-drift-refuse");
    expect(result.lockDrift.map((d) => d.entry.path)).toEqual([second]);
  });

  it("apply exits 1 with that message when harness.lock cannot be written", async () => {
    const root = freshRoot();
    const homeDir = path.join(root, ".claude");
    fs.mkdirSync(homeDir, { recursive: true });
    const manifestPath = path.join(homeDir, "harness.yaml");
    fs.writeFileSync(manifestPath, yamlStringify(MANIFEST));
    const target = path.join(homeDir, "settings.json");
    fs.writeFileSync(target, '{ "env": { "KEEP": "1" } }\n');
    fault.onWrite = (p) => {
      if (p === path.join(homeDir, "harness.lock")) throw new Error(CAUSE);
    };
    let stderr = "";

    const code = await run({
      argv: ["apply", "--config", manifestPath, "--target", target, "--merge"],
      stdout: () => {},
      stderr: (s: string) => {
        stderr += s;
      },
    });

    expect(code).toBe(EX_FAIL);
    expect(stderr).toContain(target);
    expect(stderr).toContain(backupsOf(target)[0]);
    expect(stderr).toContain(`Cause: ${CAUSE}`);
    expect(stderr).toContain("run the same command again with the same options");
  });

  // The lock write on the no-changes path repairs what a late failure left
  // out (no lock, or no current entry for a --target); a repair that cannot
  // be written must not fail an apply that changed nothing. A rewrite after
  // asset drift keeps its posture: it is part of clearing the drift.
  it.skipIf(AS_ROOT)("a no-changes apply only repairing a missing harness.lock warns when it cannot be written, and ends without changes", async () => {
    const root = freshRoot();
    const homeDir = path.join(root, ".claude");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), yamlStringify(MANIFEST));
    const target = path.join(homeDir, "settings.json");
    fs.writeFileSync(target, '{ "env": { "KEEP": "1" } }\n');
    await apply({ homeDir, target, merge: true, now: at(1) });
    fs.rmSync(path.join(homeDir, "harness.lock"));
    fs.chmodSync(homeDir, 0o500);
    let threw: unknown;
    let result: { outcome: string; warnings: string[] } | undefined;
    try {
      result = (await apply({ homeDir, target, merge: true, now: at(2) })) as typeof result;
    } catch (err) {
      threw = err;
    }
    fs.chmodSync(homeDir, 0o700);

    expect(threw).toBeUndefined();
    expect(result?.outcome).toBe("no-changes");
    expect(result?.warnings.some((w) => w.includes("harness.lock") && w.includes("EACCES"))).toBe(true);
  });

  it("a no-changes apply that must rewrite the lock after asset drift still fails when that write fails", async () => {
    const root = freshRoot();
    const homeDir = path.join(root, ".claude");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), yamlStringify(MANIFEST));
    const target = path.join(homeDir, "settings.json");
    fs.writeFileSync(target, '{ "env": { "KEEP": "1" } }\n');
    await apply({ homeDir, target, merge: true, now: at(1) });
    // The lock records the target; the target is gone, so the next apply
    // sees drift and must rewrite the lock.
    fs.rmSync(target);
    fault.onWrite = (p) => {
      if (p === path.join(homeDir, "harness.lock")) throw new Error(CAUSE);
    };

    const err = await refusalOf(() => apply({ homeDir, now: at(2) }));

    expect(err.message).toBe(CAUSE);
  });

  // Both paths into that message escape what they name: a path with a
  // control character and a cause with one cannot forge a terminal escape
  // or split the operator's error line.
  it("the late-failure message escapes control characters in the paths and in the cause", async () => {
    const root = freshRoot();
    const homeDir = path.join(root, ".claude");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(path.join(homeDir, "harness.yaml"), yamlStringify(MANIFEST));
    const target = path.join(homeDir, "set\u0007tings.json");
    fs.writeFileSync(target, '{ "env": { "KEEP": "1" } }\n');
    fault.onWrite = (p) => {
      if (p === path.join(homeDir, "harness.lock")) throw new Error("denied \u0007 here");
    };

    const err = await refusalOf(() => apply({ homeDir, target, merge: true, now: at(1) }));

    expect(err.message).not.toContain("\u0007");
    expect(err.message).toContain("set\\u0007tings.json");
    expect(err.message).toContain(`set\\u0007tings.json.bak.`);
    expect(err.message).toContain("Cause: denied \\u0007 here");
  });

  // The undo set keeps and restores raw bytes: the generated files can hold
  // bytes that are not valid UTF-8 (an MCP env value written by another
  // tool), and a rollback must not repair them into replacement characters.
  it("the rollback restores a generated file that is not valid UTF-8 byte-identical", async () => {
    const broken = freshRoot();
    const failed = lateRun(broken, "target", true, true);
    await failed.prepare();
    const damaged = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3]);
    fs.writeFileSync(failed.generatedMemory, damaged);
    fault.onWrite = (p) => {
      if (p === failed.lock) throw new Error(CAUSE);
    };

    const err = await refusalOf(() =>
      apply({ homeDir: path.join(broken, ".claude"), target: failed.live, merge: true, overwriteDrift: true, yes: true, now: at(1) }),
    );

    expect(err.message).toContain(`Cause: ${CAUSE}`);
    expect(fs.readFileSync(failed.generatedMemory)).toEqual(damaged);
  });
});
