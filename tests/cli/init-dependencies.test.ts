import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkDependencies,
  checkDependencyList,
  dependenciesForCustom,
  dependenciesForProfile,
  formatDependencyTable,
  installPackagesGlobally,
} from "../../src/cli/init/dependencies.js";
import { HermeticSpawnViolationError } from "../../src/runtime/hermetic-spawn-guard.js";
import { NUMERIC_VERSION_PATTERN, compareNumericVersions } from "../../src/io/version-compare.js";
let tmpBin: string;

beforeEach(() => {
  tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), "harness-deps-bin-"));
});

afterEach(() => {
  fs.rmSync(tmpBin, { recursive: true, force: true });
});

function makeExecutable(name: string): void {
  const p = path.join(tmpBin, name);
  fs.writeFileSync(p, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(p, 0o755);
}

describe("dependenciesForProfile — chain composition", () => {
  it("solo lists only solo-layer binaries", () => {
    const deps = dependenciesForProfile("solo");
    const bins = deps.map((d) => d.binary);
    expect(bins).toContain("memory-router-user-prompt-submit");
    expect(bins).not.toContain("agent-tasks-mcp-bridge");
  });

  it("team inherits solo + adds team-layer binaries", () => {
    const deps = dependenciesForProfile("team");
    const bins = deps.map((d) => d.binary);
    expect(bins).toContain("memory-router-user-prompt-submit");
    expect(bins).toContain("agent-tasks-mcp-bridge");
    expect(bins).toContain("grounding-mcp");
    // No duplicates after the chain merge.
    expect(new Set(bins).size).toBe(bins.length);
  });

  it("full's binary chain equals team (the preflight producer was removed)", () => {
    // The Full profile used to add one binary over Team: `preflight`, the
    // SessionStart preflight producer. That producer was removed, so Full
    // now inherits the Team chain unchanged. The codebase-oracle MCP
    // server was never in the chain (an opinionated add-on wired
    // manually).
    const fullBins = dependenciesForProfile("full").map((d) => d.binary);
    const teamBins = dependenciesForProfile("team").map((d) => d.binary);
    expect(fullBins).toEqual(teamBins);
    expect(fullBins).not.toContain("codebase-oracle");
    expect(fullBins).not.toContain("preflight");
  });
});

describe("checkDependencies — PATH resolution", () => {
  it("reports all-missing when PATH has no relevant binaries", () => {
    const result = checkDependencies("solo", { pathEnv: tmpBin });
    expect(result.statuses.every((s) => !s.installed)).toBe(true);
    // The entry a missing dep leaves is the pinned spec, ready for `npm i -g`.
    expect(result.missingPackages).toContain("@lannguyensi/memory-router@0.10.0");
  });

  it("dedupes missingPackages when several binaries share one npm package", () => {
    const result = checkDependencyList(
      [
        {
          binary: "shared-pkg-bin-a",
          npmPackage: "@example/shared-pkg",
          version: "1.2.3",
          description: "a",
        },
        {
          binary: "shared-pkg-bin-b",
          npmPackage: "@example/shared-pkg",
          version: "1.2.3",
          description: "b",
        },
      ],
      { pathEnv: tmpBin },
    );
    expect(result.statuses.every((s) => !s.installed)).toBe(true);
    expect(result.missingPackages).toEqual(["@example/shared-pkg@1.2.3"]);
  });

  it("flags a present binary as installed and removes its package from the missing list", () => {
    makeExecutable("memory-router-user-prompt-submit");
    const result = checkDependencies("solo", { pathEnv: tmpBin });
    const mr = result.statuses.find((s) => s.dep.binary === "memory-router-user-prompt-submit");
    expect(mr?.installed).toBe(true);
    expect(mr?.resolvedPath).toBe(path.join(tmpBin, "memory-router-user-prompt-submit"));
    // A tool found on PATH is not touched: no spec for it, whatever version
    // it happens to be.
    expect(result.missingPackages).not.toContain("@lannguyensi/memory-router@0.10.0");
  });
});

// Every installable dependency carries one exact version, the version the
// wizard installs. A range here would make the wizard's result depend on
// what the registry happened to hold that day; a pin below the manifest's
// `min_version` floor would write a manifest that fails its own doctor run.
describe("the install pins", () => {
  const pinned = [
    ...dependenciesForProfile("solo"),
    ...dependenciesForProfile("team"),
    ...dependenciesForProfile("full"),
    ...dependenciesForCustom({ packs: [], mcps: ["codebase-oracle"], memoryDir: "m" }),
  ];

  it("covers every installable dependency of every profile", () => {
    expect([...new Set(pinned.map((d) => `${d.npmPackage}@${d.version}`))].sort()).toEqual([
      "@agent-tasks/mcp-bridge@0.12.0",
      "@lannguyensi/codebase-oracle@0.14.1",
      "@lannguyensi/grounding-mcp@0.15.1",
      "@lannguyensi/memory-router@0.10.0",
    ]);
  });

  it.each(pinned.map((dep) => [dep.npmPackage, dep] as const))(
    "%s names one exact version, not below its floor",
    (_npmPackage, dep) => {
      expect(NUMERIC_VERSION_PATTERN.test(dep.version), `${dep.npmPackage}@${dep.version}`).toBe(
        true,
      );
      if (dep.minVersion !== undefined) {
        expect(
          compareNumericVersions(dep.version, dep.minVersion),
          `${dep.npmPackage}@${dep.version} vs floor ${dep.minVersion}`,
        ).toBeGreaterThanOrEqual(0);
      }
    },
  );
});

describe("formatDependencyTable — rendered surface", () => {
  it("renders one row per binary with check/cross marks", () => {
    const result = checkDependencies("solo", { pathEnv: tmpBin });
    const text = formatDependencyTable("solo", result);
    expect(text).toContain('Profile "solo"');
    expect(text).toContain("✗ memory-router-user-prompt-submit");
    // The missing row names the exact spec the install will run, so the
    // table and the `npm i -g` prompt cannot disagree.
    expect(text).toContain("→ @lannguyensi/memory-router@0.10.0");
  });

  it('announces "all present" when nothing is missing', () => {
    makeExecutable("memory-router-user-prompt-submit");
    const result = checkDependencies("solo", { pathEnv: tmpBin });
    const text = formatDependencyTable("solo", result);
    expect(text).toContain("All required binaries are already on PATH.");
  });
});

describe("installPackagesGlobally — runner contract", () => {
  it("short-circuits on empty input without spawning anything", async () => {
    let called = false;
    const result = await installPackagesGlobally([], {
      spawn: async () => {
        called = true;
        return { code: 0, stderr: "" };
      },
    });
    expect(called).toBe(false);
    expect(result.ok).toBe(true);
    expect(result.attempted).toHaveLength(0);
  });

  it("forwards the package list verbatim to npm i -g", async () => {
    let receivedArgs: string[] = [];
    const result = await installPackagesGlobally(["@lannguyensi/a", "@lannguyensi/b"], {
      spawn: async (_cmd: string, args: string[]) => {
        receivedArgs = args;
        return { code: 0, stderr: "" };
      },
    });
    expect(receivedArgs).toEqual(["i", "-g", "@lannguyensi/a", "@lannguyensi/b"]);
    expect(result.ok).toBe(true);
  });

  it("returns ok:false and propagates stderr + exit code on failure", async () => {
    const result = await installPackagesGlobally(["@nope/pkg"], {
      spawn: async () => ({ code: 1, stderr: "npm ERR! 404 Not Found\n" }),
    });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("404");
  });

  it("hermetic guard (task 54739002): a non-empty package list with NO injected spawn hits the real `npm i -g` runner, which must refuse under vitest", async () => {
    // Meta-test for the hermetic-spawn guard on realSpawn
    // (src/cli/init/dependencies.ts). No `spawn` in opts at all, so
    // `installPackagesGlobally` falls back to `realSpawn`, which must
    // refuse to actually run `npm i -g` under vitest. Non-inert: remove
    // the `assertNoRealSpawnInTests(...)` call at the top of `realSpawn`
    // and this rejects on a hang/real spawn attempt instead of the
    // expected HermeticSpawnViolationError (and, if a real `npm` were on
    // PATH, would actually attempt a global install).
    await expect(installPackagesGlobally(["@lannguyensi/does-not-matter"], {})).rejects.toThrow(
      HermeticSpawnViolationError,
    );
  });
});

describe("dependenciesForCustom — no policy-driven grounding-mcp auto-add (task bcdcde36)", () => {
  it("does NOT include the grounding-mcp dep when it is not in sel.mcps", () => {
    const deps = dependenciesForCustom({
      packs: ["branch-protection"],
      mcps: [],
      memoryDir: "~/.claude/projects/{project}/memory",
    });
    const bins = deps.map((d) => d.binary);
    expect(bins).not.toContain("grounding-mcp");
  });

  it("includes the grounding-mcp dep exactly once when it is picked", () => {
    const deps = dependenciesForCustom({
      packs: [],
      mcps: ["grounding-mcp"],
      memoryDir: "~/.claude/projects/{project}/memory",
    });
    const gmEntries = deps.filter((d) => d.binary === "grounding-mcp");
    expect(gmEntries).toHaveLength(1);
    expect(gmEntries[0]?.npmPackage).toBe("@lannguyensi/grounding-mcp");
  });
});
