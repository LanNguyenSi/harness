# `harness init --interactive`

Guided wizard that detects the operator's environment, picks a profile, and writes a starting `harness.yaml`. It composes the read-only detection (`harness init --probe`) with the `solo` / `team` / `full` profile templates.

The wizard is one of three ways to bootstrap a manifest:

| Mode | When to use |
|---|---|
| `harness init --template minimal\|solo\|team\|full` | Non-interactive, automation-friendly. CI scripts, fresh-VM provisioning, anything that needs a known starting state. |
| `harness init --probe` | Read-only environment dump as JSON. Debug what the harness sees before committing to a manifest. |
| `harness init --interactive` | First-time setup on a developer machine. Wizard walks you through the choices. |

## Wizard flow

1. **Environment probe.** The wizard runs the same detection as `--probe` and prints a summary to stderr (existing Claude Code / Codex config homes, existing manifest, MCP servers already registered in Claude Code's user-scope registry `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`), harness binary version). The probe never blocks the flow, it just reports.

2. **Overwrite guard.** If the resolved manifest (`~/.harness/harness.yaml` by default, legacy `~/.claude/harness.yaml` on a pre-`v0.24.0` install) already exists, the wizard asks before overwriting. Default is `false`, so a stray return key never blows away a hand-edited manifest. Decline and the wizard exits with no write. Before an existing manifest is overwritten (after that confirmation, or with `--force`) and the new content differs, the old file is copied to `<manifest>.bak.<timestamp>` beside it and the path is printed; if the copy cannot be written, the wizard ends with an error and the manifest is unchanged.

3. **Profile selection.** Four choices, with different external-account assumptions:

    - **Solo** (no external accounts): `memory-router` + the `branch-protection` policy pack (Write/Edit refused on a protected branch). Single-operator baseline.
    - **Team** (requires an agent-tasks account, hosted or self-hosted): Solo + the `agent-tasks` MCP server + `grounding-mcp`.
    - **Full** (requires agent-tasks on PATH): Team + the reference tool inventory (the `gh` CLI entry, skills, version floors, min-version floors on the MCP entries).
    - **Custom (advanced)**: à-la-carte composer (see [Custom flow](#custom-flow) below). Pick discrete packs / MCPs; the wizard composes a validate-clean manifest from your selection.

    Before anything is written the wizard resolves the binaries the profile needs on `PATH` and offers `npm i -g` for the missing ones. Each is named with its pinned exact version (`name@version`, one pin per package in `src/cli/init/dependencies.ts`; Renovate keeps them current through the regex manager in `renovate.json`), and the dependency table, the install prompt, the install command and the "install manually" hint all name that same spec, so what the operator approves is what lands. A binary already on `PATH` is not touched, whatever version it is.

4. **Agent-tasks warning (Team / Full).** If you pick `team` or `full` but the probe did not find an `agent-tasks` entry in that user-scope registry, the wizard asks whether to proceed. The manifest will still be written, but two preconditions need to land before the bridge is usable: (a) `agent-tasks-mcp-bridge` on PATH and registered with Claude Code (`claude mcp add-json --scope user`), (b) a token in the OS keychain or `AGENT_TASKS_TOKEN` env. Default is `true` because the common case is "I am setting up everything from scratch and agent-tasks is about to land alongside this manifest". After the manifest write the wizard prints a reminder line with the `agent-tasks-mcp-bridge login` recovery path.

5. **Agent-tasks auth probe (Team / Full / Custom-with-bridge).** After a successful `npm i -g` of the missing packages, the wizard runs `agent-tasks-mcp-bridge status` against the freshly installed binary. Three observed outcomes:
   - **Token present, validates against the backend**: prints `✓ agent-tasks token validated against the backend.` and continues.
   - **Token present, validation fails** (backend unreachable, expired token, wrong base URL): prints an informational warning naming the bridge's reason and continues. The wizard does not block on this because the recovery path (`agent-tasks-mcp-bridge status` once your endpoint is reachable) is not actionable from inside the wizard.
   - **No token stored**: opens a three-option dialog: (a) run `agent-tasks-mcp-bridge login` interactively now (recommended; the bridge prompts for a token with TTY masking and stores it via the OS keychain), (b) skip and run login manually later, (c) abort the wizard with a pointer to the hosted signup URL and the re-run command. After a successful login the wizard re-probes to confirm.

6. **Memory directory.** Free-text input. Default is `~/.claude/projects/{project}/memory` (the `{project}` token is expanded per-session by the memory router). Press return to accept.

7. **Write confirmation.** Last chance to bail.

8. **Validate.** After the write, the wizard runs `harness validate` and reports the error / warning counts and the per-diagnostic details. A non-zero error count makes the wizard exit `1` so CI scripts notice; the manifest stays on disk for inspection.

9. **Runtime wire-now multiselect.** A checkbox prompt offers `claude-code` and `codex` (`opencode` is not a wizard wire target: it is wired with `harness apply --runtime opencode`, never by this wizard). Whichever runtimes the probe found configured are pre-checked, so the common single-runtime case is one Enter press. For each ticked runtime:
   - `claude-code` → `harness apply --target ~/.claude/settings.json --merge` is run; the merge summary, `wired into …`, and `verify: …` lines print to stderr.
   - `codex` → `harness apply --runtime codex --install` writes `harness.generated/codex/config.toml`, then replaces only the marked harness-managed hook block in `~/.codex/config.toml`. Operator-owned model/auth/sandbox/MCP settings stay outside that block.
   - Unchecking everything skips wiring entirely; the manual fallback commands print so the operator can wire later by hand.
   - Selecting both runtimes runs the two applies sequentially. `harness.generated/.last-apply` keeps the generated files of both runtimes, and `harness.lock` does not depend on the runtime: it hashes the manifest's assets and memory directories plus the `--target` settings file, which the Codex apply carries forward. No follow-up apply is needed.

   The `claude-code` wire-now branch passes `overwriteDrift: true` (auto-confirmed) to `apply`. This is the deliberate "start from scratch" intent of `init --interactive`: any pre-existing `~/.harness/harness.generated/settings.json` (legacy `~/.claude/harness.generated/settings.json`) that drifted out of the last-apply snapshot is overwritten by the freshly-rendered settings rather than refused with `outcome: "drift-refuse"`. Ad-hoc `harness apply` (outside the wizard) keeps the strict drift safeguard unchanged. If `targetWritten` still ends up false for any other reason, the wizard prints a clear stderr message and a `recoveryHint` instead of leaving the operator with a "wired into …" line that never landed.

### MCP registration

Every enabled `tools.mcp[]` server is registered with Claude Code via
`claude mcp add-json --scope user` (harness itself never writes
`~/.claude.json`); this requires the `claude` CLI on `$PATH`. If the CLI
is missing, the wizard warns and prints the equivalent
`claude mcp add-json --scope user <name> '<json>'` commands to run by
hand instead of failing. `harness doctor` has a "Claude Code MCP
Registration" section that re-verifies the live registration via
`claude mcp list`.

## Custom flow

Custom is for power users who want a manifest narrower or wider than the named profiles. The wizard branches into two checkbox prompts:

1. **Policy packs**: pre-checked: none (settings.json carries no pack signal today). Surface: `branch-protection`.
2. **MCP servers / routers**: pre-checked from `detect()`: any MCP name found in the user-scope registry (`~/.claude.json`) is ticked. Surface: `agent-tasks`, `grounding-mcp`, `memory-router` (wired under `memory.router`, not `tools.mcp[]`; the composer puts it in the right slot), and `codebase-oracle` (requires `ORACLE_SCAN_ROOT` + `OPENAI_API_KEY` env vars that the wizard does NOT prompt for; an advisory prints when ticked).

Acceptance:

- **Empty selection** across both prompts aborts the wizard with no write.
- **A Custom selection** rejoins the shared tail (dependency check → memory dir → confirm → write → validate → wire-now multiselect), so write semantics are identical to the named profiles.

## Ctrl-C semantics

Pressing Ctrl-C at any prompt surfaces an `ExitPromptError` from `@inquirer/prompts`. The wizard catches it, prints `Aborted: Ctrl-C received during prompt; no manifest written.` to stderr, and exits with code 0. No partial write ever lands on disk.

## Acceptance test

```bash
# Fresh ~/.harness/ → solo manifest → validate clean
rm -rf ~/.harness/harness.yaml
harness init --interactive  # answer: Solo, accept default memory dir, write
harness validate            # expect: no validation findings
```

## Limitations (will land later)

- **Custom-profile per-field editing.** Whole packs / MCPs are pickable; field-level edits (e.g. tweaking a pack's `protectedBranches` config, an MCP entry's env block) still require hand-editing the YAML.
