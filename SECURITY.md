# Security Policy

## Supported Versions

Active development is on `master`. Only the latest published release on npm is supported.

harness gates agent tool calls. Vulnerabilities are treated as serious, above all: a bypass of the branch-protection hook (an edit on a protected branch that the hook should have refused) or of the merge-guard hook (a merge past the rules that it should have refused, within the boundary stated in [`docs/policy-packs/merge-guard.md`](docs/policy-packs/merge-guard.md#protection-boundary)), misuse of the `harness gate disable` / `enable` kill switch (restoring or removing hook state that belongs to another file), tampering with the integrity of the generated `settings.json` or the harness-managed block of `~/.codex/config.toml`, and manifest loading that accepts or acts on more than the operator declared (schema-injection in YAML config).

## Dependency Advisories

`.github/workflows/audit.yml` runs `npm audit` on every pull request and every push to `master`, and a HIGH or CRITICAL advisory in the installed tree (dev dependencies included) fails that gate while moderate and low are reported only; a registry that does not answer is reported as an outage, never as a clean run. An advisory with no upstream fix can only be excepted through `.github/audit-allowlist.json`, which records the exact GHSA id, a reason and a `reviewBy` date. Such an entry stops passing the gate the day after its `reviewBy` and may look at most 90 days ahead, so an exception cannot be parked without a commit that says why.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security reports.

Email **contact@lan-nguyen-si.de** with:

- Affected version
- Reproduction steps or proof-of-concept
- Impact assessment (gate bypass, generated-config tampering, etc.)

You will get an acknowledgement within 72 hours and an initial assessment within 7 days. A fix timeline depends on severity and complexity, communicated in the assessment.
