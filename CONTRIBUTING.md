# Contributing to harness

Thanks for your interest. harness is a declarative control plane for agent harnesses: one YAML for grounding, tools, memory, hooks, and policy packs. Its PreToolUse hooks deny tool calls that violate the declared rules: the branch-protection hook asks git for the branch and refuses edits on a protected branch, and the merge-guard hook refuses a shell call that merges a pull request past the repository's rules.

## Issues

- Bug reports: include repro steps, expected vs. actual, the YAML schema section involved, and the harness version (CLI command output).
- Feature requests: describe the use case before the proposed shape.

## Pull Requests

1. Fork, branch off `master` (e.g. `feat/<scope>`, `fix/<scope>`).
2. Keep changes scoped where possible.
3. Run the local checks:

   ```bash
   npm install
   npm run build
   npm test
   npm run check:boundaries          # import layering (dependency-cruiser, .dependency-cruiser.cjs)
   npm run check:duplication         # clone-count pin (jscpd, scripts/check-duplication.mjs)
   npm run check:changelog-coverage  # every non-skipped commit since the last tag needs a citable entry (scripts/check-changelog-coverage.mjs)
   ```

   CI also runs `typecheck`, `check:no-only`, `check:no-raw-control-bytes`,
   `check:shipped-unreleased-pointer`, `check:readme-release-version`,
   `check:release-notes-size`, `test:cov` and
   `check:memory-frontmatter-contract`; see `.github/workflows/ci.yml`.

   Dependency advisories are gated by a workflow of their own,
   `.github/workflows/audit.yml` (on `pull_request` and pushes to `master`,
   deliberately not from `ci.yml`, which `publish-npm.yml` reuses; see
   `SECURITY.md`). Its classifier `scripts/audit-gate.mjs` is dependency-free
   and self-tests with `node --test scripts/audit-gate.test.mjs` - run that
   locally after touching it; the workflow runs the same command before it
   trusts the classifier.

   `check:boundaries` and `check:duplication` are architecture fitness
   functions CI enforces: layering is schema → runtime → policy-packs →
   cli (`src/policies` was removed and `.dependency-cruiser.cjs` keeps a
   guard against its return; grandfathered shared-util edges are listed
   in the config), and the duplication pin fails when `src/` grows a new
   clone — extract instead, or raise the pin with a justification in the
   same PR.

   `check:changelog-coverage` enforces that every commit since the last
   tag is cited in the `## [Unreleased]` section (or, on a release-prep
   branch, in the not-yet-tagged rolled-up version section above it):
   reference the commit's 8-hex task id (`` `<id8>` ``), its PR number
   (`#NNN`), a GHSA advisory id, or — for a commit already pushed without
   a citable token — the commit's own SHA. A purely numeric task id (no
   hex letter, e.g. `13919613`; agent-tasks issues those too) only counts
   as a citable id when the word `task` or `commit` sits directly before
   it in the commit's own message (e.g. `task 13919613`); if the commit's
   message does not already say that, cite its SHA or its PR number
   (`#NNN`) instead. A commit whose conventional-commit type is `chore`,
   `ci`, `docs`, `refactor`, `style`, or `test` needs no entry. On a Renovate pull request
   (head branch `renovate/*`, CI `pull_request` run, same-repository head) the
   PR's own commits count as carrying the PR number from the event payload, so
   one `[Unreleased]` entry citing `#NNN` of that PR (added by hand on the
   Renovate branch, since Renovate cannot edit `CHANGELOG.md`) covers them;
   other commits since the tag still need their own token. The relaxation
   goes by head branch name and commit range, not by commit author: any
   commit pushed to a `renovate/*` branch counts. This
   applies to EVERY commit pushed to a
   branch under review, not just the eventual squash-merge subject — a
   `pull_request` CI run grades the whole branch, including review-round
   commits, so give each one a task id (or a skipped type) as you make it.

4. Open the PR with a clear summary, motivation, and test plan.

## Dev Setup

```bash
git clone https://github.com/LanNguyenSi/harness.git
cd harness
npm install
npm run build
```

## Style

Match the surrounding code. Prefer small, reviewable diffs.

## Canonical manifests

Two files describe the example manifest surface and must stay in sync:

- `docs/examples/full-manifest.yaml`: canonical schema-coverage reference. Use this file as the source of truth when adding or editing an example policy_pack entry.
- `src/cli/init/templates.ts` (`FULL_TEMPLATE`): the runnable manifest emitted by `harness init --template full`. Intentionally different on `tools.mcp` commands and hook commands, but its `policy_packs` section must mirror the reference.

The parity vitest `tests/cli/init-full-template-parity.test.ts` fails the build on drift in the `policy_packs` definitions, and on either manifest shipping `policies`, `hooks`, or a removed manifest key (`policies:`, `workflows:`, `review_templates:`, `doctor:`). If you add a policy pack entry to one file, add it to the other in the same PR.

## Releasing

Release prep, in order, on a branch/PR before tagging:

1. `npm version --no-git-tag-version <newversion>` - bumps `package.json` (and `package-lock.json`) to `<newversion>` (e.g. `0.58.0`), without creating a git tag (the tag is pushed separately, once the release commit is merged); with no argument the command is a no-op.
2. Insert the CHANGELOG heading - turn `## [Unreleased]` into `## [Unreleased]` (kept, empty) plus a new `## [X.Y.Z] - YYYY-MM-DD` heading above the prior release, carrying the accumulated entries.
3. Update the README release sentence - ``The current release is `vX.Y.Z`.`` must name the same version as `package.json`.
4. Run the checks below locally (they also run in CI): `npm run check:changelog-coverage`, `npm run check:readme-release-version`, `npm run check:release-notes-size` (fails on a missing or empty section for the version, or an oversized one), plus the rest of `npm run typecheck && npm run build && npm test`.
5. Open the PR.
6. Merge it.
7. Read the merge commit's CI run to confirm it is green before tagging - a red merge-commit CI run means the release commit itself is broken.
8. Push an annotated tag (`git tag -a vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z`) - this starts the publish workflow below, which cuts the GitHub Release once the publish succeeded.

Publishing is driven by `.github/workflows/publish-npm.yml`. Pushing a `v*` tag triggers it, and it is the only workflow a tag push starts: it first runs the full CI (the reusable `ci.yml`) once, so the npm publish waits for it and does not start when CI is red. Then it checks the tag against `package.json`, builds, tests, and runs `npm publish --provenance`. A manual run (Actions -> Publish to npm -> Run workflow) resolves the tag you pass to its commit once, runs the CI definition from the branch you dispatch from against that commit, and publishes that same commit; the run fails if the checkout is not that commit. A separate `audit-report` job of the same run prints `npm audit --audit-level=high` for the published commit (log and job summary); it is advisory only, nothing waits on it and it never fails the publish, and `.github/workflows/audit.yml` stays the only advisory gate.

The GitHub Release follows the publish: after the `publish` job succeeded, the same run calls the reusable `.github/workflows/release.yml` (`release` job) with the resolved tag and commit. It checks out that commit, refuses to continue if the tag no longer points at it, takes the release notes from the tag's `## [X.Y.Z]` CHANGELOG section (empty or oversized notes fail it) and creates the release for the tag, marked as a prerelease when the version carries a prerelease suffix. A red CI or a failed publish therefore leaves no GitHub Release. `release.yml` has no trigger of its own.

The dist-tag is derived from the version: a stable `vX.Y.Z` publishes without `--tag` (npm applies its own guard that `latest` never moves backwards), while a prerelease tagged `vX.Y.Z-<pre>` (e.g. `v2.1.0-rc.1`; a `+build` metadata suffix alone does not make one) publishes under the `next` dist-tag, never `latest`. A prerelease is not automatically promoted: moving `next`'s version to `latest` is a manual `npm dist-tag add <pkg>@<version> latest` by the maintainer, done when the prerelease graduates (usually by tagging the matching stable `vX.Y.Z`, which publishes normally).

The publish step retries up to 3 times with exponential backoff: Sigstore Rekor occasionally returns a transient `TLOG_CREATE_ENTRY` 409 (npm/cli#6892) that fails `--provenance` even when the tarball is fine. It also short-circuits when the version is already on the registry with a provenance attestation (`npm view <pkg>@<version> dist.attestations` non-empty), so a re-run is safe. A version that is on the registry without an attestation fails the step instead, and a re-run cannot fix it: deprecate that version and publish a fixed one. The attestation read is retried up to 5 times (5, 10, 20 and 40 s apart) before an empty value counts as missing, because the registry can lag behind the publish. A failed attestation read is reported as a registry error; check `npm view` by hand before deprecating anything.

If a publish still fails after the retries, re-run it without re-tagging: Actions -> Publish to npm -> Run workflow, passing the release tag (e.g. `v0.10.0`). The manual run also creates the GitHub Release once it publishes, or once it finds the version already on the registry with its attestation; an existing release for the tag is updated, not duplicated.
