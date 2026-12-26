import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { init } from "../../src/cli/init/index.js";
import { HarnessExitError } from "../../src/cli/exit-codes.js";
import { validateBeforeWrite } from "../../src/io/validate-before-write.js";
import { validate } from "../../src/cli/validate/index.js";
import { STUB_NPM_BIN_EXEC_UNKNOWN as STUB_NPM_BIN_EXEC } from "../_helpers/npm-bin-exec.js";
import { distUrl, expectBounded, mkfifo, runChild } from "../_helpers/fifo-child.js";

let tmpHome: string;
let manifestPath: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-init-"));
  manifestPath = path.join(tmpHome, "harness.yaml");
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const backups = (): string[] =>
  fs.readdirSync(tmpHome).filter((n) => n.startsWith("harness.yaml.bak.")).sort();

// Stubbed npm-bin probe so the many plain `callInit()` call sites below
// (template/validate/next-steps assertions, none of which check
// bin-resolution output) never spawn a real `npm prefix -g`. The
// dedicated "bin-resolution check" describe block further down injects
// its own `npmBinExec` per-test where the return value is asserted on,
// and calls `init()` directly rather than through this wrapper.
function callInit(opts: Parameters<typeof init>[0] = {}): ReturnType<typeof init> {
  return init({ npmBinExec: STUB_NPM_BIN_EXEC, ...opts });
}

describe("init — minimal template", () => {
  it("writes a manifest at <homeDir>/harness.yaml when configPath is omitted", async () => {
    const r = await callInit({ homeDir: tmpHome });
    expect(r.path).toBe(manifestPath);
    expect(r.template).toBe("minimal");
    expect(r.overwrote).toBe(false);
    expect(fs.existsSync(manifestPath)).toBe(true);
  });

  it("the minimal manifest passes harness validate immediately", async () => {
    await callInit({ homeDir: tmpHome });
    const result = validate({ configPath: manifestPath });
    expect(result.errorCount).toBe(0);
  });

  it("contains the version: 1 header and an explanatory comment block", async () => {
    await callInit({ homeDir: tmpHome });
    const yaml = fs.readFileSync(manifestPath, "utf8");
    expect(yaml).toMatch(/^version: 1$/m);
    expect(yaml).toContain("# Bootstrapped by `harness init --template minimal`");
    expect(yaml).toContain("#   grounding:  evidence-ledger path for grounding-mcp");
    expect(yaml).not.toContain("claim-gate");
  });

  it("defaults to the minimal template when no flag is passed", async () => {
    const r = await callInit({ homeDir: tmpHome });
    expect(r.template).toBe("minimal");
  });
});

describe("init — full template", () => {
  it("writes a manifest pre-populated with Appendix A example values", async () => {
    const r = await callInit({ homeDir: tmpHome, template: "full" });
    expect(r.template).toBe("full");
    const yaml = fs.readFileSync(manifestPath, "utf8");
    // Parse to YAML so substring matches against comment prose cannot
    // create false-greens. Earlier the test asserted on bare strings
    // like "codebase-oracle"; once those entries moved into comments
    // the assertion stayed green for the wrong reason.
    const parsed = parseYaml(yaml) as {
      tools?: { mcp?: { name: string }[] };
      hooks?: { name: string }[];
      policies?: { name: string }[];
    };
    const mcpNames = parsed.tools?.mcp?.map((m) => m.name) ?? [];
    const hookNames = parsed.hooks?.map((h) => h.name) ?? [];
    const policyNames = parsed.policies?.map((p) => p.name) ?? [];
    // MCP servers the Full default ships. codebase-oracle is
    // intentionally NOT in the chain: it is a useful standalone MCP
    // but an opinionated workflow add-on rather than infrastructure
    // harness itself depends on. Operators add it manually via
    // `harness add mcp codebase-oracle --command codebase-oracle,mcp`.
    expect(mcpNames).toContain("agent-tasks");
    expect(mcpNames).toContain("grounding-mcp");
    expect(mcpNames).not.toContain("codebase-oracle");
    // No policies and no policy-intercept hooks are written any more.
    expect(hookNames).toEqual([]);
    expect(policyNames).toEqual([]);
    expect(yaml).not.toContain("harness policy intercept");
  });


  it("the full template parses as a schema-valid manifest", async () => {
    await callInit({ homeDir: tmpHome, template: "full" });
    // Schema-level only: full-template paths reference the developer machine
    // that authored Appendix A, so file-existence checks may warn/error on
    // a fresh install. The manifest itself must parse cleanly.
    const yaml = fs.readFileSync(manifestPath, "utf8");
    const r = validateBeforeWrite(parseYaml(yaml));
    expect(r.ok).toBe(true);
  });

  it("no MCP env entry carries a literal `~/` path (agent-tasks/42d224a6 regression)", async () => {
    // Background: better-sqlite3 (and node's fs primitives) open literal
    // tilde paths as cwd-relative, not $HOME-relative. The harness used
    // to wire `env: { EVIDENCE_LEDGER_DB: "~/.evidence-ledger/ledger.db" }`
    // on the grounding-mcp entry; this produced cwd-relative rogue DBs
    // scattered across the operator's filesystem and silently broke the
    // approve/gate round-trip (approve wrote to one rogue DB, gate read
    // from another). Lock the contract here: no template ever ships an
    // env value beginning with `~/`. Use absolute paths or omit the env
    // entirely (the bundled defaults use os.homedir() at startup).
    for (const template of ["solo", "team", "full"] as const) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `tilde-${template}-`));
      try {
        await callInit({ homeDir: tmp, template });
        const yaml = fs.readFileSync(path.join(tmp, "harness.yaml"), "utf8");
        const parsed = parseYaml(yaml) as {
          tools?: { mcp?: { name: string; env?: Record<string, string> }[] };
        };
        for (const m of parsed.tools?.mcp ?? []) {
          for (const [key, value] of Object.entries(m.env ?? {})) {
            expect(
              value.startsWith("~/"),
              `${template} template: tools.mcp.${m.name}.env.${key} = ${value}`,
            ).toBe(false);
          }
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  });
});

describe("init — solo profile", () => {
  it("writes a manifest with memory-router + branch-protection pack", async () => {
    const r = await callInit({ homeDir: tmpHome, template: "solo" });
    expect(r.template).toBe("solo");
    const yaml = fs.readFileSync(manifestPath, "utf8");
    expect(yaml).toContain("memory-router");
    expect(yaml).toContain("branch-protection");
    // Solo intentionally does NOT wire agent-tasks.
    // The comment header may name "agent-tasks" in a negation ("No
    // agent-tasks loop") so we check the structural keys, not the
    // raw string.
    expect(yaml).not.toMatch(/^\s*- name: agent-tasks/m);
    expect(yaml).not.toMatch(/^policies:/m);
  });

  it("the solo template passes harness validate cleanly (0 errors, 0 warnings)", async () => {
    await callInit({ homeDir: tmpHome, template: "solo" });
    const v = validate({ configPath: manifestPath });
    expect(v.errorCount).toBe(0);
    expect(v.warningCount).toBe(0);
  });
});

describe("init — team profile", () => {
  it("writes a manifest with solo content plus agent-tasks + grounding-mcp", async () => {
    const r = await callInit({ homeDir: tmpHome, template: "team" });
    expect(r.template).toBe("team");
    const yaml = fs.readFileSync(manifestPath, "utf8");
    expect(yaml).toContain("memory-router");
    expect(yaml).toContain("branch-protection");
    expect(yaml).toContain("agent-tasks");
    expect(yaml).toContain("grounding-mcp");
    // No policies and no policy-intercept hooks.
    expect(yaml).not.toMatch(/^policies:/m);
    expect(yaml).not.toMatch(/^hooks:/m);
    expect(yaml).not.toContain("harness policy intercept");
    expect(yaml).not.toContain("harness record");
  });

  it("the team template passes harness validate cleanly (0 errors, 0 warnings)", async () => {
    await callInit({ homeDir: tmpHome, template: "team" });
    const v = validate({ configPath: manifestPath });
    expect(v.errorCount).toBe(0);
    expect(v.warningCount).toBe(0);
  });

  it("wires agent-tasks and grounding-mcp under tools.mcp and validates with no grounding warning", async () => {
    await callInit({ homeDir: tmpHome, template: "team" });
    const parsed = parseYaml(fs.readFileSync(manifestPath, "utf8")) as {
      tools?: { mcp?: { name: string }[] };
    };
    const names = (parsed.tools?.mcp ?? []).map((m) => m.name);
    expect(names).toEqual(["agent-tasks", "grounding-mcp"]);
    const v = validate({ configPath: manifestPath });
    expect(v.diagnostics.some((d) => d.message.includes("grounding-mcp not wired"))).toBe(false);
  });
});

describe("init — refuse on existing without --force", () => {
  it("throws HarnessExitError naming the existing path", async () => {
    fs.writeFileSync(manifestPath, "version: 1\n");
    await expect(callInit({ homeDir: tmpHome })).rejects.toMatchObject({
      name: "HarnessExitError",
      exitCode: 1,
      message: expect.stringContaining(manifestPath),
    });
  });

  it("does not overwrite the existing file", async () => {
    fs.writeFileSync(manifestPath, "intact: true\n");
    try {
      await callInit({ homeDir: tmpHome });
    } catch (e) {
      // expected
      if (!(e instanceof HarnessExitError)) throw e;
    }
    expect(fs.readFileSync(manifestPath, "utf8")).toBe("intact: true\n");
    expect(backups()).toEqual([]);
  });
});

describe("init — --force overwrites", () => {
  const NOW = new Date("2026-11-13T08:00:00.000Z");
  const backupName = (): string => `${manifestPath}.bak.2026-11-13T08-00-00.000Z`;

  it.each([{ linked: false }, { linked: true }])(
    "overwrites, backs the old bytes up privately and prints the backup path (symlinked manifest: $linked)",
    async ({ linked }) => {
      await callInit({ homeDir: tmpHome });
      // As long as what init writes, other bytes: only a byte comparison tells them apart.
      const written = fs.readFileSync(manifestPath, "utf8");
      const old = written.replace("version: 1", "version: 9");
      const held = linked ? path.join(tmpHome, "dotfiles.yaml") : manifestPath;
      fs.writeFileSync(held, old);
      if (linked) {
        fs.rmSync(manifestPath);
        fs.symlinkSync(held, manifestPath);
      }
      fs.chmodSync(held, 0o644);
      const r = await callInit({ homeDir: tmpHome, force: true, now: NOW });
      expect(r.overwrote).toBe(true);
      expect(r.stderr).toContain(`overwriting existing manifest at ${manifestPath}`);
      expect(fs.readFileSync(manifestPath, "utf8")).toBe(written);
      expect(r.backupPath).toBe(backupName());
      expect(r.stdout).toContain(`previous manifest backed up to ${backupName()}\n`);
      expect(fs.readFileSync(backupName(), "utf8")).toBe(old);
      for (const file of [manifestPath, backupName()]) {
        expect(fs.statSync(file).mode & 0o777, file).toBe(0o600);
      }
      // The file a symlinked manifest led to is left as it was.
      if (linked) expect(fs.readFileSync(held, "utf8")).toBe(old);
    },
  );

  it("prints the written and backed up paths with control characters escaped", async () => {
    const dir = path.join(tmpHome, "a\u001bb");
    fs.mkdirSync(dir);
    const configPath = path.join(dir, "harness.yaml");
    fs.writeFileSync(configPath, "old: yes\n");
    const r = await callInit({ configPath, force: true, now: NOW });
    const shown = path.join(tmpHome, "a\\u001Bb", "harness.yaml");
    expect(r.stdout.split("\n").slice(0, 2)).toEqual([
      `harness manifest written to ${shown} (template: minimal)`,
      `previous manifest backed up to ${shown}.bak.2026-11-13T08-00-00.000Z`,
    ]);
  });

  it("writes no backup when the manifest already holds exactly the new content", async () => {
    await callInit({ homeDir: tmpHome });
    const r = await callInit({ homeDir: tmpHome, force: true });
    expect(r.overwrote).toBe(true);
    expect(r.backupPath).toBeUndefined();
    expect(r.stdout).not.toContain("backed up");
    expect(backups()).toEqual([]);
  });

  it("keeps the five newest backups of the manifest", async () => {
    const old = [1, 2, 3, 4, 5].map((d) => `harness.yaml.bak.2000-01-0${d}T00-00-00.000Z`);
    for (const name of old) fs.writeFileSync(path.join(tmpHome, name), "x\n");
    fs.writeFileSync(manifestPath, "old: yes\n");
    await callInit({ homeDir: tmpHome, force: true, now: NOW });
    expect(backups()).toEqual([...old.slice(1), path.basename(backupName())]);
  });

  it("reports a pruning problem as a warning on stderr", async () => {
    for (let d = 1; d <= 5; d++) {
      fs.writeFileSync(path.join(tmpHome, `harness.yaml.bak.2000-01-0${d}T00-00-00.000Z`), "x\n");
    }
    fs.writeFileSync(path.join(tmpHome, "harness.gate-disable.broken.json"), "not json");
    fs.writeFileSync(manifestPath, "old: yes\n");
    const r = await callInit({ homeDir: tmpHome, force: true, now: NOW });
    expect(r.stderr).toMatch(/^warning: the live snapshot .* no backup was removed$/m);
    expect(backups()).toHaveLength(6);
  });

  // Mode 000 does not stop root from reading, so the second row is skipped there.
  it.each([
    {
      fault: "the backup cannot be written",
      // Anything already at the backup name makes the exclusive create fail.
      arrange: (): void => void fs.mkdirSync(backupName()),
      error: (): string => `harness init: cannot write the manifest backup ${backupName()}`,
      skip: false,
    },
    {
      fault: "the manifest cannot be read",
      arrange: (): void => fs.chmodSync(manifestPath, 0o000),
      error: (): string => `harness init: cannot read ${manifestPath}`,
      skip: process.getuid?.() === 0,
    },
  ])("fails and leaves the manifest unchanged when $fault", async ({ arrange, error, skip }) => {
    if (skip) return;
    fs.writeFileSync(manifestPath, "old: yes\n");
    arrange();
    await expect(callInit({ homeDir: tmpHome, force: true, now: NOW })).rejects.toMatchObject({
      name: "HarnessExitError",
      exitCode: 1,
      message: expect.stringContaining(error()),
    });
    fs.chmodSync(manifestPath, 0o600);
    expect(fs.readFileSync(manifestPath, "utf8")).toBe("old: yes\n");
  });

  // In a child under a kill timeout (needs `dist/`): reading a FIFO would
  // block the whole test worker.
  it("refuses a manifest path that is not a regular file without reading it", () => {
    mkfifo(manifestPath);
    const run = runChild(
      `import(${JSON.stringify(distUrl("cli/init/index.js"))}).then((m) =>` +
        `m.init({ configPath: process.argv[1], force: true })).then(` +
        `() => console.log(JSON.stringify("wrote")), (e) => console.log(JSON.stringify(e.message)));`,
      [manifestPath],
    );
    expectBounded(run);
    expect(run.value).toContain(`${manifestPath} is not a regular file`);
    expect(fs.lstatSync(manifestPath).isFIFO()).toBe(true);
  });
});

describe("init — next-steps hint", () => {
  it("prints validate / describe / doctor invocations on stdout", async () => {
    const r = await callInit({ homeDir: tmpHome });
    expect(r.stdout).toContain("Next steps:");
    expect(r.stdout).toContain("harness validate");
    expect(r.stdout).toContain("harness describe");
    expect(r.stdout).toContain("harness doctor");
  });

  it("includes the resolved target path in each next-steps invocation", async () => {
    const r = await callInit({ homeDir: tmpHome });
    expect(r.stdout).toContain(`--config ${manifestPath}`);
  });
});

describe("init — explicit configPath", () => {
  it("writes to the given configPath when provided", async () => {
    const target = path.join(tmpHome, "subdir/harness.yaml");
    const r = await callInit({ configPath: target });
    expect(r.path).toBe(target);
    expect(fs.existsSync(target)).toBe(true);
  });
});

// Task 7f8fb4bc: `init` surfaces unresolved MCP/CLI binaries right after
// writing the manifest, instead of leaving the operator to discover them
// via a later `harness doctor` run (or worse, the old ENOENT crash).
describe("init — bin-resolution check (task 7f8fb4bc)", () => {
  it("surfaces an unresolved MCP binary on stderr without throwing, and reports a non-zero count", async () => {
    const content = `version: 1
hooks: []
policies: []
tools:
  mcp:
    - name: ghost-mcp
      command: [definitely-not-a-real-binary-harness-7f8fb4bc]
      health:
        verb: ping
      enabled: true
  builtin:
    known: []
`;
    const r = await init({
      homeDir: tmpHome,
      content,
      contentLabel: "custom",
      pathEnv: "/usr/bin",
      npmBinExec: STUB_NPM_BIN_EXEC,
    });
    expect(r.binResolutionErrorCount).toBe(1);
    expect(r.stderr).toContain("ghost-mcp");
    expect(r.stderr).toContain("not found on PATH");
  });

  it("reports zero when every declared MCP binary resolves", async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-init-binres-"));
    const bin = path.join(binDir, "present-mcp");
    fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(bin, 0o755);
    const content = `version: 1
hooks: []
policies: []
tools:
  mcp:
    - name: present-mcp
      command: [present-mcp]
      health:
        verb: ping
      enabled: true
  builtin:
    known: []
`;
    const r = await init({
      homeDir: tmpHome,
      content,
      contentLabel: "custom",
      pathEnv: binDir,
      npmBinExec: STUB_NPM_BIN_EXEC,
    });
    expect(r.binResolutionErrorCount).toBe(0);
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  it("attaches a PATH-shadow hint when the binary exists under the npm global bin dir but is not on PATH", async () => {
    const npmBinDirRoot = fs.mkdtempSync(path.join(os.tmpdir(), "harness-init-npmbin-"));
    const npmBinDir = path.join(npmBinDirRoot, "bin");
    fs.mkdirSync(npmBinDir);
    const shadowed = path.join(npmBinDir, "grounding-mcp");
    fs.writeFileSync(shadowed, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(shadowed, 0o755);
    const content = `version: 1
hooks: []
policies: []
tools:
  mcp:
    - name: grounding-mcp
      command: [grounding-mcp]
      health:
        verb: ping
      enabled: true
  builtin:
    known: []
`;
    const r = await init({
      homeDir: tmpHome,
      content,
      contentLabel: "custom",
      pathEnv: "/usr/bin",
      npmBinExec: async () => ({ code: 0, stdout: `${npmBinDirRoot}\n`, stderr: "" }),
    });
    expect(r.binResolutionErrorCount).toBe(1);
    expect(r.stderr).toContain(npmBinDir);
    expect(r.stderr).toContain(`export PATH="${npmBinDir}:$PATH"`);
    fs.rmSync(npmBinDirRoot, { recursive: true, force: true });
  });
});
