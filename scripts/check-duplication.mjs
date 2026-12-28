// Duplication fitness function (task 19e293c6). Runs jscpd over src/ and
// fails when the clone count exceeds the pinned baseline — the guard that
// would have caught the 4th parseConfigUx copy (the CHANGELOG had flagged
// the 3rd copy for extraction; the 4th landed unnoticed because nothing
// scanned for duplication).
//
// Why a COUNT pin instead of jscpd's percentage threshold: the repo's
// pre-existing duplication baseline is ~3% of lines across 82 clones, so a
// new ~16-line copy moves the percentage by hundredths — far inside any
// sane threshold's noise band. The absolute clone count moves by >= 1 per
// new copy, which is exactly the signal we want.
//
// Maintaining the pin:
//   - Added a genuine new duplicate? Extract it instead (or, if the
//     duplication is deliberate, raise MAX_CLONES in the same PR with a
//     one-line justification — that raise is the conscious act this gate
//     exists to force).
//   - Removed duplication? Lower MAX_CLONES to the new count so the
//     headroom does not silently accumulate (the script prints the current
//     count on every run).

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// baseline 2026-07-02 (82), post parseConfigUx extraction; raised to 86 for
// task 68b9ad9c's new `cli/pack/reseed.ts`, which necessarily clones the
// validate/lock/diff/write shape already repeated (undeduped) across
// `cli/add/index.ts`, `cli/remove/index.ts`, `cli/pack/add.ts`, and
// `cli/pack/remove.ts` — a 5th instance of a pattern the codebase already
// tolerates 6 pairwise clones of rather than extracting a shared base;
// deduping all five is a repo-wide refactor out of scope for this task.
// Raised to 95 for the toolchain-parity SessionStart companion
// (src/cli/session-start/toolchain-parity.ts): its `harness session-start
// toolchain-parity` CLI wiring in cli/register-record-session-group.ts deliberately mirrors the
// `--config`/`--project`/`--session`/`--ledger-timeout` option-parsing
// shape `preflight` / `session-start preflight` / `session-start
// branch-check` already share verbatim (task brief: match the siblings'
// conventions exactly), so it joins that SAME pre-existing pairwise-clone
// cluster rather than introducing a new duplication pattern — one new
// member of an N-member cluster adds combinatorially more REPORTED pairs
// (all 9 new entries jscpd reports are within that cluster, none of them a
// genuinely new kind of copy-paste). Same tolerated category as the
// reseed.ts precedent above; extracting a shared base would mean touching
// the two existing sibling files too, out of this task's scope.
// Raised to 102 for the `post-merge-gate` builtin policy pack (agent-tasks
// d368e30d): the two CLI hook verbs it added and their
// `cli/register-pack-group.ts` command registration deliberately mirrored the
// SAME pre-existing patterns the two prior raises above already tolerate:
// the `--config`/`--project`/`--ledger-timeout`/`--cwd` option-parsing +
// action-body shape shared by the pack hook verbs' CLI wiring in
// `cli/register-pack-group.ts`, and the `findGroundingMcp` + ledger-probe
// boilerplate the sibling pack hooks already duplicate against each other.
// The post-merge-gate pack files were removed in task 2ce6933f (see the
// lowering to 73 below). The solution-acceptance hook files these numbers
// were measured against were removed in task cc5a4152.
// Raised to 103 for the risk-gate read-only floor (agent-tasks fb67b402),
// and this one is NOT new copy-paste — verified rather than assumed. That
// task added a `cd`-target pre-check plus a quote-stripping helper near the
// top of a pack write-guard hook since removed in task cc5a4152. Diffing
// the full jscpd clone set against master showed 3 pairs appearing and 2
// disappearing, net +1, and all 3 new pairs were that file's PRE-EXISTING
// sibling-hook boilerplate — `pathToolTarget` / `bashCommandOf` / the CLI
// runner body, matched against `hook-branch-protection.ts` and a sibling
// hook file since removed in task 2ce6933f. None of them covers a line this
// task wrote. The added lines shifted the file's contents, which moved jscpd's
// windows and re-partitioned the same duplicated boilerplate into a
// different set of reported pairs. So there is nothing here to extract
// that was not already there: the underlying duplication is the same
// sibling-pack hook cluster the three raises above already tolerate, and
// deduping it means touching an existing sibling pack's file, out of this
// task's scope.
// Raised to 111 for the stale-base-check SessionStart companion (task
// ce3903b0, incident ea8becf5; `src/cli/session-start/stale-base-check.ts`
// + its `cli/register-record-session-group.ts` wiring) — the SAME toolchain-parity-precedent
// cluster above, a 4th instance now instead of a 3rd. Verified (not
// assumed) by diffing the full jscpd `duplicates[]` set against master as
// a MULTISET keyed on `(firstFile, secondFile, lines)` (ignoring exact
// line offsets, since inserting the new file/CLI block shifts every later
// line number in `cli/register-record-session-group.ts` without changing its content — same
// window-shift effect the 103 raise above documents): master has 103
// entries, this branch has 111, net +8, which decomposes as:
//   +9  `cli/session-start/stale-base-check.ts` paired against
//       `branch-check.ts` / `toolchain-parity.ts` / `policy/intercept.ts`
//       — the exact SessionStart-producer + `execGit`/spawn-wrapper
//       boilerplate shape those three already duplicate against each
//       other.
//   +2  a 4th `cli/register-record-session-group.ts`-internal repeat of the `--config`/
//       `--project`/`--session`/`--cwd`/`--ledger-timeout` option-parsing
//       block the toolchain-parity raise above already tolerates 3
//       copies of.
//   -3  PRE-EXISTING `branch-check.ts` <-> `toolchain-parity.ts` /
//       `policy/intercept.ts` <-> `toolchain-parity.ts` pairs that
//       shrank, merged into a longer window, or disappeared in the same
//       diff — jscpd re-partitioning its match windows now that a third
//       near-identical file exists, not new duplication (same
//       re-windowing effect the 103 raise above documents).
// (+9 +2 -3 = +8.) Zero net-new entries fall outside the tolerated
// cluster. Extracting a shared base would mean touching three existing
// sibling files, out of this task's scope (same rationale as every raise
// above).
// 111 -> 110 after the slice-4 io/ relocation: the -1 is a jscpd scan-order
// re-pairing in the ledger-add/ledger-client/ledger-record cluster (io/ sorts
// before policies/), not removed duplication.
// 110 -> 109 after the master-baseline fixture deletion, task 62fa0542.
// 109 -> 110 -> 109 (task d03af8f6, review round 2): round 1 raised this
// to 110 for a `deletion-target-resolve.ts` <-> `kubectl-target-parse.ts`
// clone pair (a duplicated `firstSegment`/`tokenize` tokenizer; both files since removed). Round 2
// closed that pair instead of tolerating it: `kubectl-target-parse.ts`'s
// `firstSegment` is now exported (a pure visibility change, no logic
// touched) and imported by `deletion-target-resolve.ts`, and that
// module's own tokenizer was rewritten around `decodeShellWord` (a
// genuinely different implementation, not a copy) for the LOW (b)
// obfuscated-flag fix. Verified (not assumed) by re-running this script:
// 109 clones, back at the pre-d03af8f6 baseline.
// Raised to 111 for the F8 reference check in `cli/remove/index.ts`
// (99f47307 Slice 1, review round 2): a hook referenced only by a
// workflows[]-derived merge gate now gets the same "refuse without
// --force" pre-check hand-authored `policies:` references already get,
// which meant adding a new import block plus a `derivedGate
// ReferencingWorkflows` helper near the top of the file. Verified (not
// assumed) by diffing the full jscpd `duplicates[]` set against this
// branch's pre-review-round-2 commit as a MULTISET keyed on
// `(firstFile, secondFile, lines)` (ignoring exact line offsets, same
// window-shift effect the 103/111 raises above document): 109 entries
// before, 111 after, net +2, which decomposes as:
//   +2 `cli/pack/reseed.ts` <-> `cli/remove/index.ts` (11 and 13 lines) —
//      a NEW pairing. `reseed.ts` is the SAME file the task 68b9ad9c raise
//      above already named as sharing the add/remove/pack-add/pack-remove
//      `--config`/`--project`/validate-lock-diff-write import + CLI-body
//      shape; `remove/index.ts`'s new import block and deny-block body
//      happen to fall into that same tolerated shape, so this is a 5th
//      member of an already-tolerated cluster, not a new KIND of
//      duplication.
//   +0 net from `cli/add/index.ts` <-> `cli/remove/index.ts` (3 pairs
//      before, 3 after; one pair's line count shifted 12 -> 13 as the
//      new lines moved jscpd's match window, the other two are
//      unchanged) — re-windowing, not new duplication.
// (+2 +0 = +2.) Zero net-new entries fall outside the tolerated
// add/remove/pack-add/pack-remove/reseed cluster. Extracting a shared
// base would mean touching `cli/add/index.ts` and `cli/pack/reseed.ts`,
// out of this task's scope (allowed_changes restricts this slice to
// `cli/remove/**`); same rationale as every raise above.
// Raised to 113 for `cli/pack/upgrade.ts` (task 8f637efd, review round 2
// fix F1): the new verb's `resolveTargetPath`/`DEFAULT_BASENAME`/
// `LOCK_BASENAME` setup and its schema-gate-before-write block are the
// SAME `resolveTargetPath`/validate-lock-diff-write shape the
// 68b9ad9c/99f47307 raises above already tolerate across
// `cli/add/index.ts`, `cli/remove/index.ts`, `cli/pack/add.ts`, and
// `cli/pack/reseed.ts` without extraction; `upgrade.ts` is a 6th member
// of that pre-existing cluster, not a new kind of duplication. Verified
// (not assumed) by diffing the full jscpd `duplicates[]` set against
// this same commit with only the F1(a) `readJsonDirEntriesRejectingSymlinks`
// extraction applied (114 -> 113 clones, the one pair this task's own
// `permission-mode-observations.ts` <-> `ug-auto-approvals.ts` readdir
// loop closed): the remaining two new pairs are `cli/add/index.ts:37`
// <-> `cli/pack/upgrade.ts:68` (9 lines) and `cli/pack/remove.ts:148`
// <-> `cli/pack/upgrade.ts:220` (16 lines), both inside the tolerated
// cluster shape, none of them a genuinely new copy. Extracting a shared
// base would mean touching `cli/add/index.ts`, `cli/pack/remove.ts`,
// `cli/pack/add.ts`, and `cli/pack/reseed.ts`, out of this task's scope
// (same rationale as every raise above).
// Review round 3 of task 8f637efd then closed one more pair (the observation
// reader's sanitisation split), measured 112, so the pin follows.
// Raised to 113 for the subagent-gate in-flight-record module
// (inflight-records.ts), measured against the unmodified base commit:
// the base itself measures 112 (verified directly against that commit,
// not asserted), so this task's own net change is exactly ONE new
// clone. `gc/index.ts`'s two status readers (`readDelegationStatus`,
// `readInflightRecordStatus`) shared a read-file-then-parse-JSON
// preamble that jscpd counted as a second new pair; that preamble is
// now a single extracted helper (`readJsonRecordOrUnparseable`), which
// is what keeps the net raise at one instead of two. The one remaining
// new clone is `writeInflightRecord` deliberately mirroring
// `writeDelegationMarker`'s atomic-write-then-`write-failed`-on-error
// shape (the pattern its brief named to follow), the same kind of
// tolerated sibling-file mirroring the raises above already document
// rather than a new species of copy-paste; extracting a shared helper
// would mean touching `delegation-markers.ts`, out of this task's scope.
// Raised to 115 for the subagent-start/subagent-stop hook pair
// (task 496660c5). This task's two new hook files share a
// manifest-load/declared-pack/enabled-check/generatedDir-resolve trio,
// a session_id+agent_id parse-and-validate block, and the pause-check /
// id-resolution / pack-context preamble built on top of both; all three
// were extracted into `hook-bootstrap.ts` (`resolveHookPackContext`,
// `resolveSessionAndAgentIds`, `resolveSubagentHookContext`) rather than
// left duplicated between the two new files, closing what review round
// 1 confirmed would otherwise have been a further 11-line
// `hook-subagent-start.ts` <-> `hook-subagent-stop.ts` clone. Verified
// (not assumed) by diffing the full jscpd `duplicates[]` set against the
// unmodified base commit (measured directly against that commit, not
// asserted) as a MULTISET keyed on `(firstFile, secondFile, lines)`: 113
// entries before, 115 after, net +2, which decomposes as:
//   +1 `hook-codex-post-tool-use.ts` <-> `hook-post-tool-use.ts`, an
//      11-line pair NEITHER file's content changed for — a nested
//      sub-window jscpd now also reports inside their PRE-EXISTING
//      15-line match at the same location, the same re-windowing effect
//      earlier raises in this file document (adding files elsewhere in
//      `src/` can shift how jscpd partitions an unrelated pair's match
//      windows).
//   +1 `hook-bootstrap.ts`'s new `resolveHookPackContext` <->
//      `hook-codex-post-tool-use.ts`'s inline generatedDir-resolution
//      block (13 lines) — a THIRD copy of the SAME generatedDir
//      resolution snippet `hook-post-tool-use.ts` and
//      `hook-codex-post-tool-use.ts` already duplicate against each
//      other in the pre-existing baseline. Closing this would mean
//      refactoring `hook-codex-post-tool-use.ts` (forbidden to this
//      task) and `hook-post-tool-use.ts` (out of this task's scope) to
//      call the new helper too.
// (+1 +1 = +2.) No net-new entry is a genuinely new KIND of copy-paste
// this task introduced without first trying to extract it; the
// pre-existing `hook-bootstrap.ts` <-> `cli/policy/intercept.ts`
// `readStdin` pair (11 lines) also still appears in the report at a
// shifted line offset — same file, same content, re-windowed by the
// unrelated insertions above it, not a new pair.
// Lowered to 114 (task ff34bde0): the check reported 114 clones against
// the pin of 115 (measured on master, 2026-09-07), one entry of slack;
// the pin follows the measured count so the next new clone is caught.
// Lowered to 113 (task db44ab46): deleting validate/checks.ts's dead
// `compareVersions` (unreachable since the five surfaces switched to
// the shared `compareVersionFloor`) removed its clone against the
// sibling numeric comparators; the check reported 113, so the pin
// follows.
// Lowered to 92 (task 11bd2b97): the four session-start producers
// (preflight, branch-check, toolchain-parity, stale-base-check) and their
// CLI wiring each carried a copy of the options type, the stdin read, the
// session-source classification and the shared commander options; they
// now use src/cli/session-start/shared-options.ts. The check reported 109
// clones on master before the extraction and 92 after, so the pin follows
// the measured count.
// Raised to 93 (task fa423e9b): the Claude and Codex PreToolUse hooks each
// declare the marker-check state next to `checkOperatorApprovalMarkers`, and
// the report-hash mismatch reason added there lengthened that mirrored setup
// past the clone threshold. The two hooks mirror each other on purpose (the
// marker resolution itself is already shared), so the pin follows the
// measured count instead of folding runtime-specific state into one helper.
// Lowered to 91 (task c8cfc110): the end-only stdin readers in the
// session-start shared options and in policy intercept each formed a clone
// pair with the end-only reader in pack/hook-bootstrap.ts (so the
// `hook-bootstrap.ts` <-> `cli/policy/intercept.ts` pair named above is gone
// too); all five session-start and intercept entries now share
// src/cli/bounded-stdin.ts. The check reported 93 on master and 91 after.
// Lowered to 82 (task a4d8adc5): the branch-protection rewrite deleted the
// `session-start branch-check` producer and the `approve branch-protection`
// verb and dropped the ledger probe from `hook-branch-protection.ts`. The
// check reports 82 with that change (the pin was 91).
// Lowered to 73 (task 2ce6933f): removing the post-merge-gate pack deleted its
// two hook verbs and their register-pack-group.ts wiring; the check reports 73
// with that change (the pin was 82).
// Lowered to 69 (task f3f15290): removing the session-start producers and
// their CLI wiring; the check reports 69 with that change (the pin was 73).
// Lowered to 68 (task 95826160): removing the understanding-gate doctor
// readers; the check reports 68 with that change (the pin was 69).
// Lowered to 50 (task 7890cd34): removing the understanding-gate hook verbs
// and `harness delegate`; the check reports 50 with that change (the pin was 68).
// Lowered to 48 (task 9fce2cdc): removing the understanding-gate operator
// verbs; the check reports 48 with that change (the pin was 50).
// Lowered to 47 (task 9389707f): removing the understanding-before-execution
// pack core; the check reports 47 with that change (the pin was 48).
// Lowered to 43 (task 3a655f4e): removing the Risk Gate runtime modules and the
// hook envelope enrichment; the check reports 43 with that change (the pin was 47).
// Lowered to 42 (task 6e52c044): removing the Risk Gate from the install
// surfaces, validate and doctor; the check reports 42 with that change (the pin was 43).
// Lowered to 39 (task bfe5efb4): removing the `harness record`, `harness dry-run`
// and `harness explain` verbs and the files only they used; the check reports 39
// with that change (the pin was 42). One named file is gone from the history
// above: the `cli/register-record-session-group.ts` the toolchain-parity and
// stale-base-check raise notes cite was deleted by this task; the notes stay
// as the history of the measurements they recorded.
// Lowered to 37 (task e62f03ea): removing the workflows[] policy derivation
// and its validate/doctor readers; the check reports 37 with that change
// (the pin was 39).
// Lowered to 32 (task af5c3d60): removing the policy engine, the shell command
// model and the measure scripts; the check reports 32 with that change (the
// pin was 37).
// Lowered to 31 (task 973163a4): removing the pause verbs, the pause sentinel
// and the hook-side pause check; the check reports 31 with that change (the
// pin was 32).
// Lowered to 29 (task b5321c53): removing the git-context module; the check
// reports 29 with that change (the pin was 31).
// Lowered to 27 (task 82169840): removing `harness session-export` and the ledger
// client; the check reports 27 with that change (the pin was 29).
// Raised to 31 for the jscpd 5.0.11 -> 5.4.2 tooling bump (Renovate PR #765),
// with no source change: on unchanged master 5.0.11 reports 26 clones and
// 5.4.2 reports 31. Verified by diffing both `duplicates[]` sets: 5.4.2
// re-partitions the already-tolerated validate/lock/diff/write cluster
// (`cli/add/index.ts`, `cli/remove/index.ts`, `cli/pack/{add,remove,reseed}.ts`)
// into shorter windows, so it reports 5 more pairs inside that cluster and no
// pair in any other file.
// Raised to 33 (#802): escaping the interpolated value at every remaining
// exit-message site made the already-tolerated add/remove/pack/adopt sibling
// cluster byte-identical across more of its members, tipping 3 existing
// near-threshold windows over the 50-token/8-line cut (verified by diffing the
// `duplicates[]` sets against the base: the only new pairs are
// `add/index.ts`<->`remove/index.ts` and `adopt/index.ts`<->`pack/{add,reseed}.ts`,
// all inside that same cluster, no pair in any other file). Same tolerated
// category as the reseed.ts, toolchain-parity and tooling-bump raises above;
// the escape is the point of the change and deduping the cluster is a repo-wide
// refactor out of this task's scope.
// Raised to 34 for the jscpd 5.4.3 -> 5.4.4 tooling bump (Renovate PR #842),
// with no source change: on unchanged master 5.4.3 reports 33 clones and 5.4.4
// reports 34. Verified by diffing both `duplicates[]` sets: nine pairs only
// moved their boundaries, and one pair is new, the two loops in
// `cli/register-setup-group.ts` that print the asset drift lines, which were
// there before and now reach the 8-line cut.
const MAX_CLONES = 34;

// Sets process.exitCode instead of calling process.exit so the caller's
// finally-cleanup runs on every path (process.exit skips stack unwinding).
function main(outDir) {
  const result = spawnSync(
    "npx",
    [
      "jscpd",
      "src",
      "--min-tokens",
      "50",
      "--min-lines",
      "8",
      "--ignore",
      "**/*.test.ts",
      "--reporters",
      "json",
      "--output",
      outDir,
      "--silent",
    ],
    { encoding: "utf8" },
  );
  if (result.error) {
    console.error(`check-duplication: jscpd failed to spawn: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  const reportPath = path.join(outDir, "jscpd-report.json");
  if (!fs.existsSync(reportPath)) {
    console.error(
      `check-duplication: jscpd produced no report at ${reportPath}` +
        `${result.stderr ? `; stderr: ${result.stderr.slice(0, 500)}` : ""}`,
    );
    process.exitCode = 1;
    return;
  }
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  const clones = Array.isArray(report.duplicates) ? report.duplicates.length : NaN;
  if (Number.isNaN(clones)) {
    console.error("check-duplication: unexpected report shape (no duplicates[])");
    process.exitCode = 1;
    return;
  }
  if (clones > MAX_CLONES) {
    console.error(
      `check-duplication: FAIL — ${clones} clones in src/, pinned baseline is ${MAX_CLONES}.` +
        ` Extract the new duplication (see the newest entries in the jscpd output),` +
        ` or raise MAX_CLONES in scripts/check-duplication.mjs with a justification.`,
    );
    for (const d of report.duplicates.slice(-3)) {
      console.error(
        `  clone: ${d.firstFile?.name}:${d.firstFile?.start} <-> ${d.secondFile?.name}:${d.secondFile?.start} (${d.lines} lines)`,
      );
    }
    process.exitCode = 1;
    return;
  }
  const slack = MAX_CLONES - clones;
  console.log(
    `check-duplication: OK — ${clones} clones (pin ${MAX_CLONES}${
      slack > 0 ? `; consider lowering the pin by ${slack}` : ""
    })`,
  );
}

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-jscpd-"));
try {
  main(outDir);
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
