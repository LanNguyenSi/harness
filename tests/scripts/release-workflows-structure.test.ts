import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { compareNumericVersions } from "../../src/io/version-compare.js";

// Pins the structure of the publish chain: the npm publish must wait for the
// full CI, CI, publish and release must use one resolved commit, the GitHub
// Release is cut only after a successful publish, and a running publish or
// release is never cancelled. actionlint cannot see any of this.

type Step = {
  name?: string;
  id?: string;
  uses?: string;
  if?: string;
  "continue-on-error"?: unknown;
  env?: Record<string, string>;
  run?: string;
  with?: Record<string, unknown>;
};
type Job = {
  if?: string;
  "continue-on-error"?: unknown;
  permissions?: Record<string, string>;
  uses?: string;
  needs?: string | string[];
  with?: Record<string, unknown>;
  steps?: Step[];
};
type Workflow = {
  on?: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: unknown };
  jobs: Record<string, Job>;
};

function load(file: string): Workflow {
  return parse(
    readFileSync(join(process.cwd(), ".github/workflows", file), "utf8"),
  ) as Workflow;
}

const asList = (needs: string | string[] | undefined): string[] =>
  needs === undefined ? [] : Array.isArray(needs) ? needs : [needs];

// One version table for both derivations: dist_tag_for on the publish side
// and the prerelease flag of release.yml must classify every version alike.
const DIST_TAG_CASES: Array<[string, string]> = [
  ["2.1.0", ""],
  ["2.1.0-rc.1", "next"],
  ["2.1.0-beta.0+build.5", "next"],
  ["2.1.0-alpha.2", "next"],
  ["2.1.0+build.5", ""],
  ["2.1.0+build-5", ""],
  ["2.1.0+sha.ab-cd", ""],
  ["2.1.0-rc.1+sha.ab-cd", "next"],
];

describe("publish-npm.yml", () => {
  const wf = load("publish-npm.yml");
  const publish = wf.jobs.publish as Job;
  const release = wf.jobs.release as Job;

  it("runs the reusable CI against the resolved commit", () => {
    expect(wf.jobs.ci?.uses).toBe("./.github/workflows/ci.yml");
    expect(asList(wf.jobs.ci?.needs)).toContain("resolve");
    expect(wf.jobs.ci?.with?.ref).toBe("${{ needs.resolve.outputs.sha }}");
  });

  it("publish waits for CI and for the resolve job", () => {
    expect(asList(publish.needs)).toEqual(
      expect.arrayContaining(["ci", "resolve"]),
    );
  });

  it("publish checks out the resolved SHA, not the tag name", () => {
    const checkout = publish.steps?.find((s) =>
      s.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout?.with?.ref).toBe("${{ needs.resolve.outputs.sha }}");
  });

  it("no job in the chain has a job-level `if:` (always() would publish past a red CI, or release past a failed publish)", () => {
    for (const name of ["resolve", "ci", "publish", "release"]) {
      expect(wf.jobs[name]?.if, `job ${name}`).toBeUndefined();
    }
  });

  // A GitHub Release must never exist for a tag whose publish did not
  // succeed: the release job is a job of this run that waits for `publish`
  // (and so, transitively, for CI), with no `if:` to override that.
  // `continue-on-error` turns a failed job or step green for its dependents,
  // so a failed publish (or a red CI) could still reach the release job.
  it("no job in the chain and no step of resolve or publish carries `continue-on-error`", () => {
    for (const name of ["resolve", "ci", "publish", "release"]) {
      expect(
        wf.jobs[name]?.["continue-on-error"],
        `job ${name}`,
      ).toBeUndefined();
    }
    for (const name of ["resolve", "publish"]) {
      for (const step of wf.jobs[name]?.steps ?? []) {
        expect(
          step["continue-on-error"],
          `job ${name} step ${step.name ?? step.uses}`,
        ).toBeUndefined();
      }
    }
  });

  it("every job that calls release.yml waits for the publish job", () => {
    const callers = Object.entries(wf.jobs).filter(
      ([, job]) => job.uses === "./.github/workflows/release.yml",
    );
    expect(callers.map(([name]) => name)).toEqual(["release"]);
    for (const [name, job] of callers) {
      expect(asList(job.needs), `job ${name}`).toContain("publish");
    }
  });

  it("the release job calls release.yml after the publish job succeeded", () => {
    expect(release?.uses).toBe("./.github/workflows/release.yml");
    expect(asList(release?.needs)).toEqual(
      expect.arrayContaining(["publish", "resolve"]),
    );
    expect(release?.if).toBeUndefined();
  });

  it("the release job releases the resolved tag and commit", () => {
    expect(release?.with?.tag).toBe("${{ needs.resolve.outputs.tag }}");
    expect(release?.with?.sha).toBe("${{ needs.resolve.outputs.sha }}");
  });

  it("every job that gates the release is reachable from it through needs", () => {
    const reach = (name: string, seen = new Set<string>()): Set<string> => {
      for (const dep of asList(wf.jobs[name]?.needs)) {
        if (!seen.has(dep)) {
          seen.add(dep);
          reach(dep, seen);
        }
      }
      return seen;
    };
    expect([...reach("release")].sort()).toEqual(["ci", "publish", "resolve"]);
  });

  it("grants contents: write to the release job only", () => {
    expect(wf.permissions?.contents).toBe("read");
    expect(wf.permissions?.["id-token"]).toBeUndefined();
    expect(release?.permissions?.contents).toBe("write");
    expect(release?.permissions?.["id-token"]).toBeUndefined();
    for (const name of ["resolve", "ci", "publish"]) {
      expect(wf.jobs[name]?.permissions?.contents, `job ${name}`).toBe("read");
    }
  });

  // Both are green outcomes that let the release job run, so each branch is
  // pinned whole and contiguous (no lazy span across blocks): the registry
  // read error exits 1, an empty dist.attestations exits 1 with its own
  // ::error::, and only then the notice and exit 0.
  it.each([
    [
      "already on the registry",
      "is on the registry without a provenance attestation",
      "is already on the registry; nothing to publish.",
    ],
    [
      "landed despite a non-zero exit",
      "is on the registry but has no provenance attestation",
      "reached the registry despite a non-zero publish exit; treating as success.",
    ],
  ])(
    "the publish step's success exit for a version %s is guarded by both attestation checks",
    (_label, emptyError, notice) => {
      const publishRun =
        publish.steps?.find((s) => s.name === "Publish")?.run ?? "";
      const lit = (text: string): string =>
        text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const ref = String.raw`\$\{pkg\}@\$\{version\}`;
      const block = new RegExp(
        [
          String.raw`if ! read_attestations "${ref}"; then`,
          String.raw`\s*echo "::error::could not read dist\.attestations for [^\n]*" >&2`,
          String.raw`\s*exit 1`,
          String.raw`\s*fi`,
          String.raw`\s*if \[ -z "\$\{attestations\}" \]; then`,
          String.raw`\s*echo "::error::${ref} ${lit(emptyError)}[^\n]*" >&2`,
          String.raw`\s*exit 1`,
          String.raw`\s*fi`,
          String.raw`\s*echo "::notice::${ref} ${lit(notice)}"`,
          String.raw`\s*exit 0`,
          "",
        ].join(String.raw`\n`),
      );
      expect(publishRun).toMatch(block);
    },
  );

  // The advisory report is for the person watching the release: a finding or
  // a registry outage must never hold back or fail the publish.
  describe("advisory npm audit report", () => {
    const report = wf.jobs["audit-report"] as Job;
    const reportRun =
      report?.steps?.find((s) => s.run?.includes("npm audit"))?.run ?? "";

    it("audits the commit the publish uses", () => {
      expect(asList(report?.needs)).toEqual(["resolve"]);
      const checkout = report?.steps?.find((s) =>
        s.uses?.startsWith("actions/checkout@"),
      );
      expect(checkout?.with?.ref).toBe("${{ needs.resolve.outputs.sha }}");
      expect(reportRun).toContain("npm audit --audit-level=high");
      expect(reportRun).toContain("${GITHUB_STEP_SUMMARY}");
    });

    it("cannot gate the publish or the release: no job needs it, and it has no `if:`, `continue-on-error` or fatal exit", () => {
      for (const [name, job] of Object.entries(wf.jobs)) {
        expect(asList(job.needs), `job ${name}`).not.toContain("audit-report");
      }
      expect(report?.if).toBeUndefined();
      expect(report?.["continue-on-error"]).toBeUndefined();
      for (const step of report?.steps ?? []) {
        expect(step.if, `step ${step.name ?? step.uses}`).toBeUndefined();
        expect(
          step["continue-on-error"],
          `step ${step.name ?? step.uses}`,
        ).toBeUndefined();
      }
      // the audit's own status is captured, never left to -e; no exit at all
      expect(reportRun).toContain(
        "report=$(timeout 60s npm audit --audit-level=high --no-fund 2>&1) || status=$?",
      );
      expect(reportRun).not.toMatch(/\bexit\b/);
    });

    it("prints the registry-influenced report between stop-commands and its resume line", () => {
      const stop = reportRun.indexOf('echo "::stop-commands::${TOKEN}"');
      const body = reportRun.indexOf("printf '%s\\n' \"${report}\"", stop);
      const resume = reportRun.indexOf("printf '\\n::%s::\\n' \"${TOKEN}\"");
      expect(stop).toBeGreaterThan(-1);
      expect(body).toBeGreaterThan(stop);
      expect(resume).toBeGreaterThan(body);
      expect(reportRun).toMatch(/\[ "\$\{#TOKEN\}" -ne 32 \]/);
      // The report variable is read in exactly two lines: the indented
      // summary line and the fenced printf. Any other read, in any spelling
      // ($report, ${report}, ${report:-}, ${#report}), would reach the log
      // unfenced. The assignment line is the only other mention.
      const uses = reportRun
        .split("\n")
        .filter((l) => /\$\{?[#!]?report\b/.test(l))
        .map((l) => l.trim());
      expect(uses).toEqual([
        "printf '%s\\n' \"${report}\" | sed 's/^/    /'",
        "printf '%s\\n' \"${report}\"",
      ]);
    });
  });

  it("verifies the checkout is the resolved commit before setup-node and the build", () => {
    const steps = publish.steps ?? [];
    const verifyAt = steps.findIndex(
      (s) => s.name === "Verify checkout is the resolved commit",
    );
    expect(verifyAt).toBeGreaterThan(-1);
    const verify = steps[verifyAt] as Step;
    expect(verify.env?.EXPECTED_SHA).toBe("${{ needs.resolve.outputs.sha }}");
    expect(verify.run).toContain("git rev-parse HEAD");
    expect(verify.run).toMatch(/\[ "\$\{actual\}" != "\$\{EXPECTED_SHA\}" \]/);
    const setupAt = steps.findIndex((s) =>
      s.uses?.startsWith("actions/setup-node@"),
    );
    const buildAt = steps.findIndex((s) => s.run === "npm run build");
    expect(setupAt).toBeGreaterThan(verifyAt);
    expect(buildAt).toBeGreaterThan(verifyAt);
  });

  it("grants id-token: write to the publish job only", () => {
    expect(wf.permissions?.["id-token"]).toBeUndefined();
    expect(wf.jobs.resolve?.permissions?.["id-token"]).toBeUndefined();
    expect(wf.jobs.ci?.permissions?.["id-token"]).toBeUndefined();
    expect(publish.permissions?.["id-token"]).toBe("write");
    expect(publish.permissions?.contents).toBe("read");
  });

  it("no publish step is skipped by an `if:` (CI failure must stop the job)", () => {
    for (const step of publish.steps ?? []) {
      expect(step.if, `step ${step.name ?? step.uses}`).toBeUndefined();
    }
  });

  // The npm that publishes a release is part of what that release was made
  // with, so it is pinned to one exact version like everything else here: a
  // range (npm@^11.5.1) lets the registry hand the publish job an npm nobody
  // ran, after the CI gate already passed. 11.5.1 is the oldest npm with npm
  // Trusted Publishing (OIDC); node 22 bundles npm 10, hence the upgrade.
  describe("the npm the publish job installs", () => {
    // Parse a shell line the way the check needs to: split into tokens,
    // find `npm` and its install/i/add subcommand, treat the install as
    // global when `-g` or `--global` appears ANYWHERE after it (also
    // behind another flag), and collect every non-flag argument after the
    // subcommand as an installed spec (an install may name several
    // packages; each one must be exact).
    function globalNpmInstalls(run: string): Array<{ line: string; specs: string[] }> {
      const out: Array<{ line: string; specs: string[] }> = [];
      for (const raw of run.split("\n")) {
        const line = raw.trim();
        const tokens = line.split(/\s+/);
        const at = tokens.indexOf("npm");
        if (at === -1) continue;
        const sub = tokens[at + 1] ?? "";
        if (sub !== "install" && sub !== "i" && sub !== "add") continue;
        const rest = tokens.slice(at + 2);
        if (!rest.some((t) => t === "-g" || t === "--global")) continue;
        out.push({ line, specs: rest.filter((t) => !t.startsWith("-")) });
      }
      return out;
    }

    it.each([
      { it: "a flag after the spec", line: "npm install -g pkg@1.2.3 --no-audit", specs: ["pkg@1.2.3"] },
      {
        it: "a SECOND package, so the exactness check sees all of them",
        line: "npm install -g pkg@1.2.3 other@^2.0.0",
        specs: ["pkg@1.2.3", "other@^2.0.0"],
      },
      { it: "`--global` instead of `-g`", line: "npm i --global pkg@1.2.3", specs: ["pkg@1.2.3"] },
      {
        it: "a flag before `-g` (and `-g` is only a flag, never a spec)",
        line: "npm install --no-audit -g pkg@1.2.3",
        specs: ["pkg@1.2.3"],
      },
      { it: "the `npm add` spelling", line: "npm add -g pkg@1.2.3", specs: ["pkg@1.2.3"] },
      { it: "a local install is not a global one", line: "npm install pkg@1.2.3", specs: null },
    ])("the parser: $it", (c) => {
      const got = globalNpmInstalls(`${c.line}\n`);
      if (c.specs === null) expect(got).toHaveLength(0);
      else expect(got.map((g) => g.specs)).toEqual([c.specs]);
    });

    it("every global npm install in the workflow names only packages at exact versions", () => {
      const installs: Array<{ where: string; line: string; specs: string[] }> = [];
      for (const [jobName, job] of Object.entries(wf.jobs)) {
        for (const step of job.steps ?? []) {
          for (const g of globalNpmInstalls(step.run ?? "")) {
            installs.push({
              where: `job ${jobName} step ${step.name ?? step.uses ?? "(unnamed)"}`,
              line: g.line,
              specs: g.specs,
            });
          }
        }
      }
      expect(installs.length).toBeGreaterThan(0);
      for (const { where, line, specs } of installs) {
        // A bare name, a range (^11.5.1, >=11, 11.x) or a dist-tag (latest,
        // next) on ANY package leaves its installed version to the
        // registry's answer at publish time.
        expect(specs.length, `${where}: ${line} names no package?`).toBeGreaterThan(0);
        for (const spec of specs) {
          expect(spec, `${where}: ${spec}`).toMatch(/^(@[^/@\s]+\/)?[^/@\s]+@\d+\.\d+\.\d+$/);
        }
      }
    });

    it("installs one exact npm at or above the Trusted-Publishing floor and prints what it got", () => {
      const steps = (publish.steps ?? []).filter((s) => (s.run ?? "").includes("npm install -g"));
      expect(steps.map((s) => s.name)).toEqual(["Upgrade npm for trusted publishing"]);
      const run = steps[0]?.run ?? "";
      const pins = run.match(/npm install -g npm@\d+\.\d+\.\d+/g) ?? [];
      expect(pins).toHaveLength(1);
      const version = /npm install -g npm@(\d+\.\d+\.\d+)/.exec(run)?.[1] ?? "";
      expect(
        compareNumericVersions(version, "11.5.1"),
        `npm ${version} must be able to do Trusted Publishing`,
      ).toBeGreaterThanOrEqual(0);
      // The log names the npm that published, so a published artefact can be
      // traced to it.
      expect(run.indexOf("npm install -g npm@")).toBeLessThan(run.indexOf("npm --version"));
      expect(run).toContain("npm --version");
    });
  });

  // Prerelease dist-tag derivation: npm >= 11.5.1 refuses a prerelease
  // publish without an explicit --tag, and refuses to implicitly apply
  // `latest` to a version below the highest published stable one. So a
  // prerelease must name `next` and a stable version must name no tag.
  describe("prerelease dist-tag derivation", () => {
    const publishRun =
      publish.steps?.find((s) => s.name === "Publish")?.run ?? "";
    const fnMatch = publishRun.match(/dist_tag_for\(\) \{[\s\S]*?\n\s*\}/);

    it("the Publish step defines the dist_tag_for shell function", () => {
      expect(
        fnMatch,
        "dist_tag_for function in the Publish step",
      ).not.toBeNull();
    });

    // Each version is its own case: stable (no tag), a bare prerelease,
    // a prerelease with build metadata, build metadata alone, a hyphen
    // inside build metadata (stable: semver says prerelease null), and a
    // prerelease plus such metadata. The replay spawns `sh` (on the
    // suite's spawn allowlist; `bash` is not): the snippet is POSIX sh,
    // which runs it identically under the workflow's bash on the runner
    // and under /bin/sh here and in CI (a bash on macOS, dash on the
    // Linux CI runner), so the derivation is shell-checked, not mocked.
    it.each(DIST_TAG_CASES)(
      "dist_tag_for %s under sh returns %s",
      (version, expected) => {
        const fn = fnMatch?.[0] ?? "dist_tag_for() { :; }";
        const r = spawnSync("sh", ["-c", `${fn}\ndist_tag_for "${version}"`], {
          encoding: "utf8",
        });
        expect(r.stderr).toBe("");
        expect(r.status).toBe(0);
        expect(r.stdout.trim()).toBe(expected);
      },
    );

    it("the Publish step derives dist_tag from the version and branches on it", () => {
      expect(publishRun).toContain('dist_tag=$(dist_tag_for "${version}")');
      expect(publishRun).toContain('if [ -z "${dist_tag}" ]; then');
      expect(publishRun).toContain(
        'npm publish --access public --provenance --tag "${dist_tag}"',
      );
      // The stable branch is the bare publish: no --tag at all, so npm keeps
      // its guard against moving `latest` backwards.
      expect(publishRun).toMatch(
        /^ +if npm publish --access public --provenance; then$/m,
      );
    });

    // Single assignment: a fallback like `dist_tag=${dist_tag:-next}`
    // after the derivation, or `dist_tag=next` before the retry loop,
    // would silently route stable publishes under `next`, and no other
    // test in this file sees the value the publish branches on.
    it("the Publish step assigns dist_tag exactly once, from dist_tag_for", () => {
      expect(publishRun.match(/\bdist_tag=/g) ?? []).toHaveLength(1);
      expect(publishRun).toContain('dist_tag=$(dist_tag_for "${version}")');
    });

    it("no npm publish anywhere in the workflow carries --tag latest", () => {
      for (const [jobName, job] of Object.entries(wf.jobs)) {
        for (const step of job.steps ?? []) {
          for (const line of (step.run ?? "").split("\n")) {
            if (line.includes("npm publish")) {
              expect(
                line,
                `job ${jobName} step ${step.name ?? step.uses}`,
              ).not.toMatch(/--tag\s+latest/);
            }
          }
        }
      }
    });

    // Every successful publish must end the step right there: without the
    // `exit 0` a published version falls through to the failure-handling
    // tail of the retry loop (sleep 5, npm view, attestation read). The
    // publish-npm.yml file itself is not changed by this, the pin is
    // test-only: each publish-success branch is an `if`/`elif` whose body
    // is exactly the ::notice::Published echo and the exit 0.
    it("each npm publish success branch ends with its Published notice and exit 0", () => {
      expect(publishRun).toMatch(
        /if npm publish --access public --provenance; then\n\s*echo "::notice::Published \$\{pkg\}@\$\{version\} on attempt \$\{attempt\}\."\n\s*exit 0\n/,
      );
      expect(publishRun).toMatch(
        /elif npm publish --access public --provenance --tag "\$\{dist_tag\}"; then\n\s*echo "::notice::Published \$\{pkg\}@\$\{version\} under \$\{dist_tag\} on attempt \$\{attempt\}\."\n\s*exit 0\n/,
      );
    });
  });
});

describe("release.yml", () => {
  const wf = load("release.yml");
  const raw = readFileSync(
    join(process.cwd(), ".github/workflows/release.yml"),
    "utf8",
  );
  const steps = wf.jobs.release?.steps ?? [];
  const checkout = steps.find((s) =>
    s.uses?.startsWith("actions/checkout@"),
  ) as Step;
  const versionStep = steps.find((s) => s.id === "version") as Step;
  const releaseStep = steps.find((s) =>
    s.uses?.startsWith("softprops/action-gh-release@"),
  ) as Step;

  // No trigger of its own: a tag push runs publish-npm.yml alone, and the
  // GitHub Release is created only through its `release` job.
  it("is only reusable: workflow_call is its sole trigger", () => {
    expect(Object.keys(wf.on ?? {})).toEqual(["workflow_call"]);
  });

  it("takes the tag and the resolved commit as required inputs", () => {
    const inputs = (
      wf.on?.workflow_call as {
        inputs?: Record<string, { required?: boolean; type?: string }>;
      }
    ).inputs;
    expect(Object.keys(inputs ?? {}).sort()).toEqual(["sha", "tag"]);
    for (const name of ["tag", "sha"]) {
      expect(inputs?.[name]?.required, name).toBe(true);
      expect(inputs?.[name]?.type, name).toBe("string");
    }
  });

  it("runs no CI of its own and has the single release job, with no `if:`", () => {
    expect(Object.keys(wf.jobs)).toEqual(["release"]);
    expect(wf.jobs.release?.if).toBeUndefined();
    expect(wf.jobs.release?.needs).toBeUndefined();
  });

  it("checks out the resolved commit, not the caller's ref", () => {
    expect(checkout.with?.ref).toBe("${{ inputs.sha }}");
    const verify = steps.find(
      (s) => s.name === "Verify checkout is the resolved commit",
    ) as Step;
    expect(verify.env?.EXPECTED_SHA).toBe("${{ inputs.sha }}");
    expect(verify.run).toMatch(/\[ "\$\{actual\}" != "\$\{EXPECTED_SHA\}" \]/);
  });

  // The two guard scripts are pinned whole: a dropped `exit 1`, a dropped
  // `git fetch` or a defused comparison would leave the guard logging while
  // the release goes ahead.
  it("the checkout guard script is exactly the pinned text", () => {
    const verify = steps.find(
      (s) => s.name === "Verify checkout is the resolved commit",
    ) as Step;
    expect(verify.run).toBe(
      'actual=$(git rev-parse HEAD)\nif [ "${actual}" != "${EXPECTED_SHA}" ]; then\n  echo "::error::checked out ${actual}, expected the resolved commit ${EXPECTED_SHA}" >&2\n  exit 1\nfi\n',
    );
  });

  it("the moved-tag guard script is exactly the pinned text", () => {
    const verify = steps.find(
      (s) => s.name === "Verify the tag still points at the resolved commit",
    ) as Step;
    expect(verify.run).toBe(
      'git fetch --force --no-tags origin "refs/tags/${TAG_NAME}:refs/tags/${TAG_NAME}"\nactual=$(git rev-parse --verify "refs/tags/${TAG_NAME}^{commit}")\nif [ "${actual}" != "${EXPECTED_SHA}" ]; then\n  echo "::error::tag ${TAG_NAME} now points at ${actual}, not the resolved commit ${EXPECTED_SHA}; refusing to release it." >&2\n  exit 1\nfi\n',
    );
  });

  // No step may be skipped or allowed to fail: a guard that does not run, or
  // whose failure is swallowed, or an `if: always()` on the release step,
  // would cut the release past a failed check.
  it("no step and no job of release.yml has `if` or `continue-on-error`", () => {
    expect(wf.jobs.release?.["continue-on-error"]).toBeUndefined();
    for (const step of steps) {
      expect(step.if, `step ${step.name ?? step.uses}`).toBeUndefined();
      expect(
        step["continue-on-error"],
        `step ${step.name ?? step.uses}`,
      ).toBeUndefined();
    }
  });

  it("creates the release at the resolved commit if the tag vanished meanwhile", () => {
    expect(releaseStep.with?.target_commitish).toBe("${{ inputs.sha }}");
  });

  it("refuses to release a tag that moved off the resolved commit", () => {
    const verify = steps.find(
      (s) => s.name === "Verify the tag still points at the resolved commit",
    ) as Step;
    expect(verify.env?.TAG_NAME).toBe("${{ inputs.tag }}");
    expect(verify.env?.EXPECTED_SHA).toBe("${{ inputs.sha }}");
    expect(verify.run ?? "").not.toContain("${{");
    expect(verify.run).toContain("refs/tags/${TAG_NAME}^{commit}");
    expect(verify.run).toMatch(/\[ "\$\{actual\}" != "\$\{EXPECTED_SHA\}" \]/);
    expect(steps.indexOf(verify)).toBeLessThan(steps.indexOf(releaseStep));
  });

  // In a called workflow github.ref_name is the CALLER's ref: the tag on a
  // push, the dispatch branch on a manual run. The inputs are the only
  // source that names the right tag on both paths.
  it("takes the tag from the input only, never from github.ref_name or the ref", () => {
    const structure = JSON.stringify(wf);
    expect(structure).not.toContain("github.ref");
    expect(structure).not.toContain("github.sha");
    expect(releaseStep.with?.tag_name).toBe("${{ inputs.tag }}");
  });

  it("grants contents: write to the release job only, and never id-token", () => {
    expect(wf.permissions?.contents).toBe("read");
    expect(wf.permissions?.["id-token"]).toBeUndefined();
    expect(wf.jobs.release?.permissions?.contents).toBe("write");
    expect(wf.jobs.release?.permissions?.["id-token"]).toBeUndefined();
    expect(raw).not.toMatch(/^\s*push:/m);
  });

  it("keys its concurrency group on the input tag, apart from the publish group", () => {
    expect(wf.concurrency?.group).toBe("release-${{ inputs.tag }}");
    expect(wf.concurrency?.group).not.toBe(
      load("publish-npm.yml").concurrency?.group,
    );
  });

  it("the version step derives prerelease from an env-bound tag and exports it", () => {
    expect(versionStep.env?.TAG_NAME).toBe("${{ inputs.tag }}");
    // The tag reaches the script only as an environment variable: a `${{ }}`
    // spliced into the run script would make the tag value script-syntax.
    expect(versionStep.run ?? "").not.toContain("${{");
    expect(versionStep.run).toContain(
      'echo "version=${version}" >> "$GITHUB_OUTPUT"',
    );
    expect(versionStep.run).toContain(
      'echo "prerelease=${prerelease}" >> "$GITHUB_OUTPUT"',
    );
  });

  it("the release step passes the version step's prerelease output to the action", () => {
    expect(releaseStep.with?.prerelease).toBe(
      "${{ steps.version.outputs.prerelease }}",
    );
  });

  // The version step's classification: the `case` block replayed under a
  // real `sh` (on the suite's spawn allowlist; `bash` is not) with the v
  // stripped in the harness (the step's own strip line is pinned above),
  // the same rule dist_tag_for applies on the publish side, so the two
  // derivations cannot silently drift apart. The snippet is POSIX sh.
  const classifyMatch = (versionStep.run ?? "").match(
    /case "\$\{version[^"]*\}" in\n[\s\S]*?\nesac/,
  );

  it("the version step carries the prerelease case block and strips the v prefix", () => {
    expect(
      classifyMatch,
      "classification block in the version step",
    ).not.toBeNull();
    expect(versionStep.run).toContain('version="${TAG_NAME#v}"');
  });

  it.each(
    DIST_TAG_CASES.map(([v, tag]): [string, string] => [
      `v${v}`,
      tag === "next" ? "true" : "false",
    ]),
  )(
    "the version step classifies %s under sh as prerelease=%s",
    (tag, expected) => {
      const block =
        classifyMatch?.[0] ??
        'case "${version}" in\n *) prerelease=unset ;;\nesac';
      const r = spawnSync(
        "sh",
        [
          "-c",
          `TAG_NAME="${tag}"\nversion="\${TAG_NAME#v}"\n${block}\nprintf '%s' "\${prerelease}"`,
        ],
        { encoding: "utf8" },
      );
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(expected);
    },
  );
});

describe.each(["publish-npm.yml", "release.yml"])("%s concurrency", (file) => {
  it("never cancels a running job", () => {
    const wf = load(file);
    expect(wf.concurrency?.group).toBeTruthy();
    expect(wf.concurrency?.["cancel-in-progress"]).toBe(false);
  });
});

// ci.yml runs on pull requests, on master pushes and, through workflow_call,
// as the gate of an npm publish: it must stay read-only, cancel only the
// superseded run of a pull request, and never share a group with its callers.
describe("ci.yml permissions and concurrency", () => {
  const wf = load("ci.yml");

  it("grants contents: read and nothing more, at workflow level and on every job", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    for (const [name, job] of Object.entries(wf.jobs)) {
      if (job.permissions !== undefined) {
        expect(job.permissions, `job ${name}`).toEqual({ contents: "read" });
      }
    }
  });

  it("uses its own `ci-` group prefix, keyed by pull request, called ref or commit", () => {
    const group = wf.concurrency?.group ?? "";
    // the whole expression: which key wins, and that a called run is
    // unique per caller run (two publishes for one commit never share it)
    expect(group).toBe(
      "ci-${{ inputs.ref != '' && format('ref-{0}-{1}', inputs.ref, github.run_id) || github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || format('sha-{0}', github.sha) }}",
    );
    for (const other of ["publish-npm", "release"]) {
      expect(group).not.toContain(other);
    }
    // the caller's names are not ours: a group built from them could equal one of the caller's
    expect(group).not.toContain("github.workflow");
    expect(group).not.toContain("github.ref_name");
    expect(group).not.toMatch(/github\.ref\b(?!_)/);
  });

  it("cancels in progress only for a pull request run that is not a called one", () => {
    expect(wf.concurrency?.["cancel-in-progress"]).toBe(
      "${{ github.event_name == 'pull_request' && inputs.ref == '' }}",
    );
  });
});
