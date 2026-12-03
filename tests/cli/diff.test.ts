import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Option } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { buildProgram, run } from "../../src/cli/index.js";
import { diff } from "../../src/cli/diff/index.js";
import { diffManifests, formatDiff } from "../../src/cli/diff/engine.js";
import { HarnessExitError } from "../../src/cli/exit-codes.js";

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function gitInit(dir: string): void {
  execFileSync("git", ["init", "-q", "-b", "master"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir });
}

function gitCommit(dir: string, message: string): void {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
}

function newRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-diff-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  gitInit(dir);
  return dir;
}

describe("diff — semantic engine", () => {
  it("produces no changes when manifests are equal", () => {
    expect(diffManifests({ a: 1 }, { a: 1 })).toEqual([]);
    expect(formatDiff([])).toMatch(/no changes/);
  });

  it("detects a single mcp[].command change as one hunk", () => {
    const before = {
      version: 1,
      tools: { mcp: [{ name: "oracle", command: ["old"] }, { name: "tasks", command: ["t"] }] },
    };
    const after = {
      version: 1,
      tools: { mcp: [{ name: "oracle", command: ["new"] }, { name: "tasks", command: ["t"] }] },
    };
    const changes = diffManifests(before, after);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.path).toBe("tools.mcp[oracle].command");
    expect(changes[0]!.kind).toBe("modified");
  });

  it("detects added and removed name-keyed entries", () => {
    const before = { hooks: [{ name: "a", event: "Stop", command: "/x", blocking: false }] };
    const after = { hooks: [{ name: "b", event: "Stop", command: "/y", blocking: false }] };
    const changes = diffManifests(before, after);
    const paths = changes.map((c) => `${c.kind} ${c.path}`).sort();
    expect(paths).toEqual(["added hooks[b]", "removed hooks[a]"]);
  });

  it("groups changes by pillar header in the formatter", () => {
    const before = { tools: { mcp: [{ name: "x", command: ["a"] }] } };
    const after = { tools: { mcp: [{ name: "x", command: ["b"] }] } };
    const out = formatDiff(diffManifests(before, after));
    expect(out).toContain("## tools");
  });

  // The engine keys on the five pillars for grouping; anything else
  // (a new top-level key, a removed key) must still surface as a real
  // added/removed change under the catch-all "(other)" group, with the
  // formatter rendering the +/- lines. Uncovered until task e345db80.
  it("reports an added top-level key as an added change and renders it under (other)", () => {
    const changes = diffManifests({ version: 1 }, { version: 1, audit: { path: "a" } });
    expect(changes).toEqual([{ kind: "added", path: "audit", after: { path: "a" } }]);
    const out = formatDiff(changes);
    expect(out).toContain("## (other)");
    expect(out).toContain('+ audit: {"path":"a"}');
  });

  it("reports a removed top-level key as a removed change and renders it under (other)", () => {
    const changes = diffManifests({ version: 1, audit: { path: "a" } }, { version: 1 });
    expect(changes).toEqual([{ kind: "removed", path: "audit", before: { path: "a" } }]);
    const out = formatDiff(changes);
    expect(out).toContain("## (other)");
    expect(out).toContain('- audit: {"path":"a"}');
  });

  it("renders a scalar added value verbatim (no JSON quoting)", () => {
    const out = formatDiff(diffManifests({}, { retention: "keep-forever" }));
    expect(out).toContain("+ retention: keep-forever");
  });
});

describe("diff — git integration", () => {
  function writeManifest(dir: string, contents: string): string {
    const file = path.join(dir, "harness.yaml");
    fs.writeFileSync(file, contents, "utf8");
    return file;
  }

  const baseManifest = `version: 1
hooks: []
policies: []
tools:
  mcp:
    - name: oracle
      command: [npx, tsx, /old/path.ts]
      enabled: true
    - name: tasks
      command: [node, /tasks.js]
      enabled: true
`;
  const updatedManifest = baseManifest.replace("/old/path.ts", "/new/path.ts");

  it("emits exactly one diff hunk for a single mcp[].command change", () => {
    const repo = newRepo();
    writeManifest(repo, baseManifest);
    gitCommit(repo, "initial");
    writeManifest(repo, updatedManifest);
    const r = diff({
      configPath: path.join(repo, "harness.yaml"),
      since: "master",
      homeDir: repo,
      discriminator: { hostname: "h", platform: "linux", procVersionPath: "/nonexistent" },
    });
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0]!.path).toBe("tools.mcp[oracle].command");
    expect(r.output).toContain("/old/path.ts");
    expect(r.output).toContain("/new/path.ts");
    expect(r.output).toMatch(/## tools\n/);
  });

  it("returns no changes when working tree matches the ref", () => {
    const repo = newRepo();
    writeManifest(repo, baseManifest);
    gitCommit(repo, "initial");
    const r = diff({
      configPath: path.join(repo, "harness.yaml"),
      since: "master",
      homeDir: repo,
      discriminator: { hostname: "h", platform: "linux", procVersionPath: "/nonexistent" },
    });
    expect(r.changes).toEqual([]);
    expect(r.output).toMatch(/no changes/);
  });

  it("resolves a symlinked manifest path before relativizing against git's physical root", () => {
    const repo = newRepo();
    writeManifest(repo, baseManifest);
    gitCommit(repo, "initial");
    // Mirrors macOS os.tmpdir(): /var/folders/… is a symlink into
    // /private/var/folders/…, while `git rev-parse --show-toplevel`
    // reports the physical root. Explicit symlink so Linux CI covers
    // the same shape.
    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), "harness-diff-link-"));
    cleanups.push(() => fs.rmSync(linkParent, { recursive: true, force: true }));
    const link = path.join(linkParent, "repo-link");
    fs.symlinkSync(fs.realpathSync(repo), link, "dir");
    const r = diff({
      configPath: path.join(link, "harness.yaml"),
      since: "master",
      homeDir: link,
      discriminator: { hostname: "h", platform: "linux", procVersionPath: "/nonexistent" },
    });
    expect(r.changes).toEqual([]);
    expect(r.output).toMatch(/no changes/);
  });

  it("exits 64 with a usage hint when --since is omitted", () => {
    let caught: unknown;
    try {
      diff({});
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(HarnessExitError);
    expect((caught as HarnessExitError).exitCode).toBe(64);
    expect((caught as HarnessExitError).message).toBe(
      "harness diff requires --since <ref> or --since-apply",
    );
  });

  // The usage error above must never advertise a flag the `diff` command
  // does not actually register (it once promised "--since-apply lands in
  // Phase 3" while --since-apply already worked): every `--flag` the
  // message names has to be an option on the registered `diff` command.
  it("names only options that are registered on the diff command in the usage hint", () => {
    let message = "";
    try {
      diff({});
      expect.unreachable("diff should have thrown without --since");
    } catch (e) {
      message = (e as HarnessExitError).message;
    }
    const advertised = message.match(/--[a-z][a-z0-9-]*/g) ?? [];
    expect(advertised.length).toBeGreaterThan(0);
    const diffCommand = buildProgram().commands.find((c) => c.name() === "diff");
    expect(diffCommand).toBeDefined();
    const registered = new Set((diffCommand!.options as Option[]).map((o) => o.long));
    for (const flag of advertised) {
      expect(registered.has(flag)).toBe(true);
    }
  });

  it("exits 69 when run outside a git work tree", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-no-git-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, "harness.yaml"), baseManifest, "utf8");
    let caught: unknown;
    try {
      diff({
        configPath: path.join(dir, "harness.yaml"),
        since: "master",
        homeDir: dir,
        discriminator: { hostname: "h", platform: "linux", procVersionPath: "/nonexistent" },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(HarnessExitError);
    expect((caught as HarnessExitError).exitCode).toBe(69);
  });

  it("exits 64 when --since references a missing ref", () => {
    const repo = newRepo();
    writeManifest(repo, baseManifest);
    gitCommit(repo, "initial");
    let caught: unknown;
    try {
      diff({
        configPath: path.join(repo, "harness.yaml"),
        since: "no-such-ref-xyz",
        homeDir: repo,
        discriminator: { hostname: "h", platform: "linux", procVersionPath: "/nonexistent" },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(HarnessExitError);
    expect((caught as HarnessExitError).exitCode).toBe(64);
    expect((caught as HarnessExitError).message).toMatch(/no-such-ref-xyz/);
  });
});

// task b2660f9e (harness-review-2026-07-01/diff-override-asymmetry): the ref
// side of `diff --since` was override-naive while the working side was
// override-merged, so active machine/project override layers showed up as
// phantom diffs. The ref side now merges the SAME layers: read at the ref
// when versioned in the repo, treated as constant (with a warning) when the
// layer lives outside the repo. The pre-existing no-override tests above pin
// that the plain path is unchanged.
describe("diff — override-layer symmetry (--since)", () => {
  // `as const` narrows `platform` to the literal "linux" (NodeJS.Platform
  // member) instead of the widened `string` TS infers by default — without
  // it, `diff()`'s `discriminator: DiscriminatorOptions` param rejects the
  // object at every call site below.
  const DISCRIMINATOR = { hostname: "h", platform: "linux", procVersionPath: "/nonexistent" } as const;

  const plainBase = `version: 1
hooks: []
policies: []
tools:
  mcp: []
`;

  // A scalar override; `grounding.evidence_ledger.path` replaced the removed
  // `retention_days` key here (task a4d8adc5), same merge semantics.
  const overrideLayer = `grounding:
  evidence_ledger:
    path: /machine/ledger-30.db
`;

  function writeAt(dir: string, rel: string, contents: string): void {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents, "utf8");
  }

  it("reports no phantom changes when a committed machine override is active and unchanged", () => {
    const repo = newRepo();
    writeAt(repo, "harness.yaml", plainBase);
    writeAt(repo, "machines/h.harness.overrides.yaml", overrideLayer);
    gitCommit(repo, "base + override");
    const r = diff({
      configPath: path.join(repo, "harness.yaml"),
      since: "master",
      homeDir: repo,
      discriminator: DISCRIMINATOR,
    });
    expect(r.changes).toEqual([]);
    expect(r.warnings).toEqual([]);
    // Sanity: the override actually took effect on both sides.
    expect(r.before.grounding.evidence_ledger.path).toBe("/machine/ledger-30.db");
    expect(r.after.grounding.evidence_ledger.path).toBe("/machine/ledger-30.db");
  });

  it("recognizes a committed override layer through a symlinked home as versioned", () => {
    const repo = newRepo();
    writeAt(repo, "harness.yaml", plainBase);
    writeAt(repo, "machines/h.harness.overrides.yaml", overrideLayer);
    gitCommit(repo, "base + override");
    // Same symlink shape as the manifest-path regression test above, but
    // with a layer in play: without physical-path resolution in
    // repoRelativePath the layer under the symlinked home relativizes to
    // a climbing "..", reads as unversioned, and emits the outside-repo
    // warning. The pin is versioned-layer behavior end-to-end.
    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), "harness-diff-link-"));
    cleanups.push(() => fs.rmSync(linkParent, { recursive: true, force: true }));
    const link = path.join(linkParent, "repo-link");
    fs.symlinkSync(fs.realpathSync(repo), link, "dir");
    const r = diff({
      configPath: path.join(link, "harness.yaml"),
      since: "master",
      homeDir: link,
      discriminator: DISCRIMINATOR,
    });
    expect(r.changes).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.after.grounding.evidence_ledger.path).toBe("/machine/ledger-30.db");
  });

  it("still reports a genuine base change while an override layer is active", () => {
    const repo = newRepo();
    writeAt(repo, "harness.yaml", plainBase);
    writeAt(repo, "machines/h.harness.overrides.yaml", overrideLayer);
    gitCommit(repo, "base + override");
    writeAt(
      repo,
      "harness.yaml",
      plainBase.replace("mcp: []", `mcp:\n    - name: oracle\n      command: [node, /o.js]\n      enabled: true`),
    );
    const r = diff({
      configPath: path.join(repo, "harness.yaml"),
      since: "master",
      homeDir: repo,
      discriminator: DISCRIMINATOR,
    });
    // Engine granularity: an empty->non-empty mcp[] surfaces as one
    // modified hunk on tools.mcp. The pin here is: exactly ONE change,
    // and it is the base edit — no override-induced noise around it.
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0]!.path).toBe("tools.mcp");
    expect(r.output).toContain("oracle");
  });

  it("treats a layer added since the ref as a real change (ref side goes without it)", () => {
    const repo = newRepo();
    writeAt(repo, "harness.yaml", plainBase);
    gitCommit(repo, "base only");
    writeAt(repo, "machines/h.harness.overrides.yaml", overrideLayer);
    const r = diff({
      configPath: path.join(repo, "harness.yaml"),
      since: "master",
      homeDir: repo,
      discriminator: DISCRIMINATOR,
    });
    expect(r.changes.map((c) => c.path)).toContain("grounding.evidence_ledger.path");
    expect(r.warnings).toEqual([]);
  });

  it("treats an unversioned (outside-repo) layer as constant on both sides and warns", () => {
    const repo = newRepo();
    writeAt(repo, "harness.yaml", plainBase);
    gitCommit(repo, "base only");
    // Separate non-repo home holding the machine layer.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-diff-home-"));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    writeAt(home, "machines/h.harness.overrides.yaml", overrideLayer);
    const r = diff({
      configPath: path.join(repo, "harness.yaml"),
      since: "master",
      homeDir: home,
      discriminator: DISCRIMINATOR,
    });
    expect(r.changes).toEqual([]);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("not versioned in this repo");
    // Constant on both sides: the override applies to before AND after.
    expect(r.before.grounding.evidence_ledger.path).toBe("/machine/ledger-30.db");
    expect(r.after.grounding.evidence_ledger.path).toBe("/machine/ledger-30.db");
  });

  it("applies machine and project layers in loader order on BOTH sides (project wins)", () => {
    const repo = newRepo();
    writeAt(repo, "harness.yaml", plainBase);
    writeAt(repo, "machines/h.harness.overrides.yaml", overrideLayer); // ledger-30
    writeAt(
      repo,
      "projects/p/harness.overrides.yaml",
      "grounding:\n  evidence_ledger:\n    path: /project/ledger-45.db\n",
    );
    gitCommit(repo, "base + both layers");
    const r = diff({
      configPath: path.join(repo, "harness.yaml"),
      since: "master",
      homeDir: repo,
      project: "p",
      discriminator: DISCRIMINATOR,
    });
    expect(r.changes).toEqual([]);
    // Last-wins order (machine, then project) must match loadManifest on
    // the ref side too: an order swap in buildRefManifest flips this to the
    // machine layer's ledger-30.
    expect(r.before.grounding.evidence_ledger.path).toBe("/project/ledger-45.db");
    expect(r.after.grounding.evidence_ledger.path).toBe("/project/ledger-45.db");
  });

  it("scopes a ref-side override merge conflict to the ref in a clean error", () => {
    const repo = newRepo();
    writeAt(repo, "harness.yaml", plainBase);
    // Mixed named/plain list: OverrideMergeError at merge time. diff()
    // builds the ref side FIRST, so the wrapper must label the failure as
    // the historical merge and exit with a sysexits data error, not a bare
    // exit-70 crash.
    writeAt(
      repo,
      "machines/h.harness.overrides.yaml",
      "hooks:\n  - name: a\n    event: Stop\n    command: /x\n    blocking: false\n  - command: /y\n",
    );
    gitCommit(repo, "base + conflicting layer");
    try {
      diff({
        configPath: path.join(repo, "harness.yaml"),
        since: "master",
        homeDir: repo,
        discriminator: DISCRIMINATOR,
      });
      expect.unreachable("diff should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(HarnessExitError);
      expect((err as HarnessExitError).message).toContain('override merge at git ref "master"');
      expect((err as HarnessExitError).exitCode).toBe(66);
    }
  });

  it("escapes a file-supplied key inside a ref-side override merge conflict (:143)", async () => {
    // The payload is a KEY both the committed base and the committed project
    // layer repeat with an incompatible list shape (named vs plain), so the
    // REF-side merge throws an OverrideMergeError whose message carries the raw
    // key. The layer is also in the working tree, so `--project p` resolves it
    // and the working-side merge would succeed on its own shape; the ref side
    // is built first, so the wrapper here is what prints. Driven through run()
    // because the print is the point: dropping the escape of `err.message`
    // would let the key's LF forge a second stderr line.
    const repo = newRepo();
    const KEY = '"evil\\nfake\\u001b[31m\\u202e"';
    const KEY_ESCAPED = "evil\\u000Afake\\u001B[31m\\u202E";
    writeAt(repo, "harness.yaml", `version: 1\n${KEY}: [ { name: a } ]\n`);
    writeAt(repo, "projects/p/harness.overrides.yaml", `${KEY}: [ bare ]\n`);
    gitCommit(repo, "base + project layer with a conflicting shape at the payload key");
    const previous = process.env["HARNESS_HOME"];
    process.env["HARNESS_HOME"] = repo;
    let stderr = "";
    let code: number;
    try {
      code = await run({
        argv: ["diff", "--since", "master", "--project", "p", "--config", path.join(repo, "harness.yaml")],
        stdout: () => {},
        stderr: (s: string) => {
          stderr += s;
        },
      });
    } finally {
      if (previous === undefined) delete process.env["HARNESS_HOME"];
      else process.env["HARNESS_HOME"] = previous;
    }
    expect(code).toBe(66);
    expect(stderr).toContain('override merge at git ref "master" failed: ');
    expect(stderr).toContain(`override merge failed at ${KEY_ESCAPED}: `);
    for (const ch of ["\n\u0007", "\n\u001b", "\n\u202e", "\u0007", "\u001b", "\u202e"]) {
      expect(stderr).not.toContain(ch);
    }
    // One line: the key's LF became \u000A inside it, and nothing after the LF
    // got its own line.
    expect(stderr.split("\n")).toHaveLength(2);
    expect(stderr).not.toMatch(/^fake/m);
  });

  it("names the layer file when a ref-side override layer root is not a mapping", () => {
    const repo = newRepo();
    writeAt(repo, "harness.yaml", plainBase);
    writeAt(repo, "machines/h.harness.overrides.yaml", "42\n");
    gitCommit(repo, "base + scalar layer");
    try {
      diff({
        configPath: path.join(repo, "harness.yaml"),
        since: "master",
        homeDir: repo,
        discriminator: DISCRIMINATOR,
      });
      expect.unreachable("diff should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(HarnessExitError);
      const e = err as HarnessExitError;
      expect(e.exitCode).toBe(66);
      expect(e.message).toContain('override merge at git ref "master"');
      expect(e.message).toContain("must be a mapping");
      expect(e.message).toContain("is a number");
      // The ref-side label carries the file path, so the error names the
      // file, not the bare words "override layer".
      expect(e.message).toContain(path.join(repo, "machines", "h.harness.overrides.yaml"));
    }
  });

  it("does not fail the ref-side override merge on a removed key whose layer shape the merge cannot reconcile (task 10e2ff0a)", () => {
    const repo = newRepo();
    // A named policies list in the base and a layer that mixes named and
    // unnamed entries: the plain merge throws OverrideMergeError on it, but
    // `policies:` is a removed key, stripped from both sides before the merge.
    writeAt(repo, "harness.yaml", `${plainBase.replace("policies: []\n", "")}policies:\n  - name: old\n    description: x\n`);
    writeAt(repo, "machines/h.harness.overrides.yaml", 'policies:\n  - name: other\n  - "bare"\n');
    gitCommit(repo, "base + removed-key layer");
    const r = diff({
      configPath: path.join(repo, "harness.yaml"),
      since: "master",
      homeDir: repo,
      discriminator: DISCRIMINATOR,
    });
    expect(r.changes).toEqual([]);
    expect(r.before).not.toHaveProperty("policies");
    expect(r.after).not.toHaveProperty("policies");
  });
});
