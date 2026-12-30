import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { apply, GENERATED_DIRNAME } from "../../src/cli/apply/index.js";
import { parseManifest } from "../../src/schema/index.js";
import { resolve as resolveBranchProtection } from "../../src/policy-packs/builtin/branch-protection.js";
import { resolve as resolveMergeGuard } from "../../src/policy-packs/builtin/merge-guard.js";
import { KNOWN_RUNTIMES, type Runtime } from "../../src/policy-packs/runtime.js";
import { KILL_SWITCH_WORD } from "./kill-switch-vocabulary.js";

// The generated instructions.md of the branch-protection pack must not carry
// a recipe that switches the gate off: the file is operator audit material
// today, and a later change that loads pack instructions into agent context
// would otherwise hand that recipe to the party the gate blocks. The recipe
// lives in docs/policy-packs/branch-protection.md.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const POINTER = "docs/policy-packs/branch-protection.md";

function assertNoRecipe(text: string): void {
  expect(text).not.toMatch(KILL_SWITCH_WORD);
  expect(text).not.toMatch(/enabled:\s*false/i);
}

function generated(runtime: Runtime): string {
  const pack = parseManifest({ version: 1, policy_packs: [{ name: "branch-protection" }] })
    .policy_packs[0]!;
  const content = resolveBranchProtection(pack, runtime).contribution.files[0]?.content;
  expect(content).toBeDefined();
  return content as string;
}

describe("branch-protection instructions.md carries no gate-disable recipe", () => {
  it.each([...KNOWN_RUNTIMES])("%s: no kill-switch vocabulary, keeps branch-off and the operator doc pointer", (rt) => {
    const text = generated(rt);
    assertNoRecipe(text);
    expect(text).toContain("git checkout -b");
    expect(text).toContain(POINTER);
    expect(text).toContain("Disable the gate (operator only)");
  });

  it("the operator doc still carries both recipes (the pointer target is complete)", () => {
    const doc = fs.readFileSync(path.join(REPO_ROOT, POINTER), "utf8");
    expect(doc).toContain("harness gate disable");
    expect(doc).toContain("enabled: false");
  });
});

describe("merge-guard instructions.md carries no gate-disable recipe", () => {
  it.each([...KNOWN_RUNTIMES])("%s: no kill-switch vocabulary, keeps the operator doc pointer", (rt) => {
    const pack = parseManifest({ version: 1, policy_packs: [{ name: "merge-guard" }] }).policy_packs[0]!;
    const text = resolveMergeGuard(pack, rt).contribution.files[0]?.content ?? "";
    assertNoRecipe(text);
    expect(text).toContain("docs/policy-packs/merge-guard.md");
  });
});

describe("harness apply writes an instructions.md without the recipe", () => {
  let home: string;
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-bp-instr-")));
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each([
    ["claude-code", undefined],
    ["codex", "codex"],
  ] as const)("%s: the file read from disk passes the vocabulary check", async (_name, runtime) => {
    fs.writeFileSync(
      path.join(home, "harness.yaml"),
      yamlStringify({
        version: 1,
        tools: { mcp: [], cli: [], skills: { enabled: [], source_dirs: [] }, builtin: { known: [] } },
        memory: { directories: [] },
        hooks: [],
        policies: [],
        policy_packs: [{ name: "branch-protection" }],
      }),
    );
    const result = await apply(runtime ? { homeDir: home, runtime } : { homeDir: home });
    expect(result.outcome).toBe("applied");
    const text = fs.readFileSync(
      path.join(home, GENERATED_DIRNAME, "policy-packs", "branch-protection", "instructions.md"),
      "utf8",
    );
    assertNoRecipe(text);
    expect(text).toContain(POINTER);
  });
});

describe("reader set of policy-pack instructions.md", () => {
  function walk(dir: string, out: string[]): string[] {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, out);
      else if (e.name.endsWith(".ts")) out.push(p);
    }
    return out;
  }

  it("only the pack builder and apply.ts's `## Runtime` reader mention instructions.md under src/", () => {
    const hits = walk(path.join(REPO_ROOT, "src"), [])
      .filter((f) => /instructions\.md/.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(REPO_ROOT, f).split(path.sep).join("/"))
      .sort();
    // A new entry here means a module touches pack instructions: check that it
    // does not load the body into agent context, then extend this list.
    expect(hits).toEqual([
      "src/cli/apply/apply.ts",
      "src/policy-packs/builtin/branch-protection.ts",
      "src/policy-packs/builtin/merge-guard.ts",
    ]);
    const applySrc = fs.readFileSync(path.join(REPO_ROOT, "src/cli/apply/apply.ts"), "utf8");
    expect(applySrc).toContain("## Runtime");
  });
});
