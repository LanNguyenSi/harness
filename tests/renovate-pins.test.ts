// renovate.json's regex managers are the only thing that keeps the two kinds
// of hand-written version pin in this repository current: the npm versions
// the init wizard installs (src/cli/init/dependencies.ts) and the npm the
// publish job installs (.github/workflows/publish-npm.yml). No package
// manager reads either file for dependencies, so a pin no expression matches
// is simply never updated and nobody notices.
//
// This file runs every expression in the config against the real files and
// requires that each pin is matched exactly once with its current value, and
// that no expression matches nothing at all.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { dependenciesForCustom, dependenciesForProfile } from "../src/cli/init/dependencies.js";

type RegexManager = {
  customType?: string;
  managerFilePatterns?: string[];
  matchStrings?: string[];
  depNameTemplate?: string;
  datasourceTemplate?: string;
};

const config = JSON.parse(
  readFileSync(join(process.cwd(), "renovate.json"), "utf8"),
) as { customManagers?: RegexManager[] };
const managers = config.customManagers ?? [];

/**
 * Find the manager that reads a real file path. Renovate's
 * `managerFilePatterns` are the `/…/` form (a JavaScript regex between two
 * slashes, plus optional flags), so the inner expression is compiled and
 * matched against the path itself: a substring of a pattern is not a match,
 * and a pattern that lost its closing slash is not a valid one.
 */
function managerMatching(filePath: string): RegexManager {
  const found = managers.filter((m) =>
    (m.managerFilePatterns ?? []).some((p) => {
      const form = /^\/(.*)\/([a-z]*)$/.exec(p);
      if (form === null) {
        throw new Error(`managerFilePatterns entry ${p} is not a /…/ pattern`);
      }
      return new RegExp(form[1]!, form[2]!).test(filePath);
    }),
  );
  expect(found, `a regex manager for ${filePath}`).toHaveLength(1);
  return found[0]!;
}

/**
 * Renovate's regex manager matches per file, globally, with named capture
 * groups; RE2 (what it compiles them with) accepts everything used here.
 */
function matchesOf(manager: RegexManager, file: string): Array<Record<string, string>> {
  const content = readFileSync(join(process.cwd(), file), "utf8");
  const out: Array<Record<string, string>> = [];
  for (const source of manager.matchStrings ?? []) {
    for (const m of content.matchAll(new RegExp(source, "g"))) out.push(m.groups ?? {});
  }
  return out;
}

describe("renovate.json regex managers", () => {
  it("carries exactly one regex manager per pinned kind, reading the npm registry", () => {
    expect(managers).toHaveLength(2);
    for (const manager of managers) {
      expect(manager.customType).toBe("regex");
      expect(manager.datasourceTemplate).toBe("npm");
      expect(manager.matchStrings?.length, JSON.stringify(manager.managerFilePatterns)).toBe(1);
    }
  });

  it("matches every pinned dependency of the init wizard, exactly once each", () => {
    const manager = managerMatching("src/cli/init/dependencies.ts");
    const pins = [
      ...dependenciesForProfile("solo"),
      ...dependenciesForProfile("team"),
      ...dependenciesForProfile("full"),
      ...dependenciesForCustom({ packs: [], mcps: ["codebase-oracle"], memoryDir: "m" }),
    ];
    const want = [...new Set(pins.map((d) => `${d.npmPackage}@${d.version}`))].sort();
    const got = matchesOf(manager, "src/cli/init/dependencies.ts")
      .map((g) => `${g["depName"]}@${g["currentValue"]}`)
      .sort();
    expect(got).toEqual(want);
    // The set is not empty, so a regex that stopped matching anything reads
    // as a failure rather than as an empty equality.
    expect(want.length).toBeGreaterThanOrEqual(4);
  });

  it("matches the npm version the publish job installs, exactly once", () => {
    const manager = managerMatching(".github/workflows/publish-npm.yml");
    // The pin as the workflow itself states it, read through the YAML parser
    // rather than through the manager's own expression.
    const workflow = parseYaml(
      readFileSync(join(process.cwd(), ".github/workflows/publish-npm.yml"), "utf8"),
    ) as { jobs: Record<string, { steps?: Array<{ run?: string }> }> };
    const runs = Object.values(workflow.jobs)
      .flatMap((job) => (job.steps ?? []).map((s) => s.run ?? ""))
      .join("\n");
    const installed = [...runs.matchAll(/npm install -g npm@(\S+)/g)].map((m) => m[1]);
    expect(installed).toHaveLength(1);
    const got = matchesOf(manager, ".github/workflows/publish-npm.yml");
    expect(got.map((g) => g["currentValue"])).toEqual(installed);
    // No package name is captured there, so the manager must name it itself.
    expect(manager.depNameTemplate).toBe("npm");
  });
});
