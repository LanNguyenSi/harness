// Builtin Policy Pack: `merge-guard`.
//
// Refuses a shell call that merges a pull request past the repository's rules.
// One PreToolUse blocker, `harness pack hook merge-guard`; what it refuses is
// decided in src/runtime/merge-command.ts, and the hook
// (src/cli/pack/hook-merge-guard.ts) holds the fail directions.
//
// Opt-in only: enabled per installation via `harness pack add merge-guard`, no
// init template wires it.

import { z } from "zod";
import { PolicyUxSchema } from "../../schema/policy-ux.js";
import type { Hook, PolicyPack } from "../../schema/index.js";
import { DEFAULT_RUNTIME, type Runtime } from "../runtime.js";
import type { PackContribution, PackContributionFile } from "../types.js";
import { guardedHarnessCommand } from "./guarded-harness-command.js";

export const PACK_NAME = "merge-guard";

/**
 * Zod schema for this pack's `config:` block. Strict, so a typo'd key fails at
 * lint time. `ux` replaces the agent-facing refusal text.
 */
export const configSchema = z.object({ ux: PolicyUxSchema.optional() }).strict();

// Claude Code runs a shell command through `Bash` and through `Monitor`. The
// Codex projection expands `Bash` to Codex's shell tool names.
const PRE_TOOL_USE_MATCH_CLAUDE = "Bash|Monitor";
const PRE_TOOL_USE_MATCH_CODEX = "Bash";

// Guarded like every blocking hook line (guarded-harness-command.ts): a
// `harness` that is missing or cannot run blocks the call.
const BLOCKER_SUBCOMMAND = "pack hook merge-guard";
const GATE_NAME = "the merge guard";
const BLOCKER_COMMAND = guardedHarnessCommand(BLOCKER_SUBCOMMAND, GATE_NAME);
const BLOCKER_COMMAND_CODEX = guardedHarnessCommand(`${BLOCKER_SUBCOMMAND} --runtime codex`, GATE_NAME);

function buildHooks(runtime: Runtime): Hook[] {
  const isCodex = runtime === "codex";
  const match = isCodex ? PRE_TOOL_USE_MATCH_CODEX : PRE_TOOL_USE_MATCH_CLAUDE;
  return [
    {
      name: `policy-pack:${PACK_NAME}:pre-tool-use`,
      event: "PreToolUse",
      match,
      command: isCodex ? BLOCKER_COMMAND_CODEX : BLOCKER_COMMAND,
      blocking: "hard",
      // A hook the runtime kills at its budget is read as an allow. The hook
      // bounds its stdin read and scans the command in linear time.
      budget_ms: 5000,
      description: `Blocker: deny a ${match} call that merges a pull request past the repository's rules.`,
    },
  ];
}

function buildInstructions(pack: PolicyPack, runtime: Runtime): string {
  const description = pack.description?.trim() ?? "";
  const isCodex = runtime === "codex";
  const isOpencode = runtime === "opencode";
  const match = isCodex ? PRE_TOOL_USE_MATCH_CODEX : PRE_TOOL_USE_MATCH_CLAUDE;
  const settingsArtefact = isCodex
    ? "`harness.generated/codex/config.toml`"
    : "harness-managed `settings.json`";
  const runtimeUnsupportedNote = isOpencode
    ? " (UNSUPPORTED: opencode has no declarative hook/event wiring; this pack's hooks are not projected into any opencode artefact)"
    : "";
  const wiringSentence = isOpencode
    ? "This pack's hooks are **not wired** under `--runtime opencode`, so nothing described below fires there."
    : `While this pack is enabled, hooks are wired into the ${settingsArtefact}:`;
  return `# Policy Pack: ${PACK_NAME}

> Operator audit copy. This pack refuses a shell call that merges a pull
> request past the repository's rules.

## Runtime

${runtime}${runtimeUnsupportedNote}

## Effect

${wiringSentence}

\`PreToolUse\` blocker (\`harness ${isCodex ? `${BLOCKER_SUBCOMMAND} --runtime codex` : BLOCKER_SUBCOMMAND}\`, blocking: hard) on
\`${match}\`${isCodex ? " and Codex's other shell tool names" : ""}. The hook line is wrapped in a guard: when \`harness\` cannot be found on the
PATH the agent process sees, or ends in an unexpected way, every shell call is refused.

The hook refuses \`gh pr merge --admin\`, a \`PUT\` on the merge endpoint of a
pull request through \`gh api\`, and the \`mergePullRequest\` mutation through
\`gh api graphql\`. Every other command runs. An event or a shell command that
cannot be read is refused.

${isCodex ? "Codex contract: a refusal exits 2 with the reason on stderr." : "Claude Code contract: a refusal is a JSON deny envelope on stdout (exit 0)."}

## Protection boundary

It guards against a mistaken or hasty agent that writes such a merge openly in
a shell call. It does not guard against a command that is hidden or put
together on purpose, and it does not change what the token may do. What it does
not see and the operator controls are in \`docs/policy-packs/merge-guard.md\`.

## Pack metadata
${description ? `\n> ${description.replace(/\n/g, "\n> ")}\n` : ""}
- Source: \`builtin\`
- Pack: \`${PACK_NAME}\`
- Runtime: \`${runtime}\`
`;
}

export function resolve(
  pack: PolicyPack,
  runtime: Runtime = DEFAULT_RUNTIME,
): { contribution: PackContribution; warnings: string[] } {
  const files: PackContributionFile[] = [
    {
      relativePath: `policy-packs/${PACK_NAME}/instructions.md`,
      content: buildInstructions(pack, runtime),
    },
  ];
  return { contribution: { hooks: buildHooks(runtime), files }, warnings: [] };
}
