# Policy Pack: `merge-guard`

Refuse a shell call that merges a pull request past the repository's
rules: `gh pr merge --admin`, or a direct call of the merge endpoint or
merge mutation through `gh api`.

Branch rules (required reviews, required checks) are enforced by the
forge, but a token with administrator rights can step past them, and an
agent that is stuck on a red check may reach for exactly that. This pack
stops that call in the agent's own shell and sends the agent to the
operator.

## Status

Opt-in. No `harness init` template enables it; add it with:

```bash
harness pack add merge-guard
harness apply --target ~/.claude/settings.json --merge   # Claude Code; then restart it
harness apply --runtime codex --install                  # Codex, if you use it; then restart it
```

Codex runs a new hook only once you trust it in its startup hook review.
An installation that does not add the pack is not changed by it.

## How it works

The pack contributes one hook: a **PreToolUse blocker**
(`harness pack hook merge-guard`, `blocking: hard`, budget 5000 ms) on
the shell tools only:

| Runtime | Matcher | Command |
|---|---|---|
| claude-code | `Bash\|Monitor` | `harness pack hook merge-guard` |
| codex | `Bash\|shell\|exec_command\|functions.exec_command` | `harness pack hook merge-guard --runtime codex` |

The hook reads the command of the event, splits it the way a shell does
and judges every simple command in it. It loads the manifest only for a
command it recognises as such a merge, so an ordinary shell call does not
depend on the manifest.

## What is refused

| Call | Refused when |
|---|---|
| `gh pr merge` | `--admin` is given (also `--admin=true`; `--admin=false` is not a refusal) |
| `gh api` on the merge endpoint of a pull request (`repos/<owner>/<repo>/pulls/<number>/merge` or `repositories/<id>/pulls/<number>/merge`, also with variables) | the method is `PUT` |
| `gh api graphql` | a field names the `mergePullRequest` mutation |

A merge inside `$(...)`, backticks, `sh -c`, `bash -c`, `zsh -c` or
`eval`, or behind `env`, `command`, `exec`, `nohup`, `time`, `timeout`,
`nice`, `sudo` or `xargs`, is refused as well. Every other command runs:
a plain `gh pr merge`, `--auto`, a `GET` on the merge endpoint, and text
that only names these words in a commit message, a quoted argument, a
comment or a heredoc body.

## Protection boundary

The pack guards against a mistaken or hasty agent that writes such a
merge openly in a shell call. It does not guard against an agent that
works around it on purpose.

It does **not** see:

- a command that is hidden or put together: an alias or a shell function,
  a script file or another tool that calls `gh` itself, a binary,
  subcommand, option, endpoint, method or query held only in a variable,
  text piped or fed into a shell, a query read from a file;
- what follows a double-quoted `${...}` that has a double quote inside or
  next to single quotes;
- another client, such as `curl`, a script with an SDK, or an MCP tool;
- other write routes, such as a push to the default branch or a direct
  ref update;
- a shell without the hook: the operator's own terminal, and opencode,
  which wires no hooks.

It also does not change what the token may do. Where an agent must not
be able to merge past the rules at all, give it a token without
administrator rights.

## Failure modes

The hook fails **closed** on what it can see: an event that cannot be
read, a shell call whose command cannot be read, a command nested more
than 32 levels deep, and a recognised merge while the manifest does not
load are refused. When `harness` is missing from the agent's `PATH`, or
ends with any exit code other than 0 and 2, the guarded hook line refuses
**every shell call** (see
[Missing or broken `harness` binary](branch-protection.md#missing-or-broken-harness-binary-path-drift);
the line is built the same way for this pack, and the hand-removal
recovery is the group with matcher `Bash|Monitor`, for Codex the hook
table of this pack). `harness doctor` reports that state as an error.

It cannot fail closed on a timeout. A hook the runtime kills at its
5000 ms budget is read as an allow. The time to read a command grows with
its length and nesting, so a very long hostile command can use up the
budget and run; that is outside the boundary above.

## Block contract per runtime

| Runtime | Refusal | Allow |
|---|---|---|
| claude-code | a JSON deny envelope on stdout, exit 0; when the envelope cannot be written, the reason on stderr, exit 2 | nothing on stdout, exit 0 |
| codex (`--runtime codex`) | the reason on stderr, exit 2 | nothing on stdout, exit 0 |

Unread arguments, an unknown `--runtime`, an empty `--config` and a hook
line the parser rejects refuse with exit 2, as for the
[branch-protection hook](branch-protection.md#block-contract-per-runtime).

## Configuration

```yaml
policy_packs:
  - name: merge-guard
```

`config:` takes one optional key, `ux` (`cannot` + `required[]` +
`run[]`), which replaces the agent-facing text of a refused merge. No
`${VAR}` is substituted in it. A command refused because it is nested too
deep, an unreadable event and a manifest that does not load keep their
fixed sentences. Any other key is rejected by `harness validate` and
`harness doctor`. The pack ships no default `ux`, so
`harness pack reseed merge-guard` has nothing to pull in.

```yaml
policy_packs:
  - name: merge-guard
    config:
      ux:
        cannot: "You cannot merge past the repository's rules."
        required:
          - "a merge by the operator"
        run:
          - "report the pull request to the operator and stop"
```

The hook reads the manifest at the default location (see `HARNESS_HOME`
in [`docs/CLI.md`](../CLI.md)); the generated line carries no `--config`
and no `--project`. If the entry exists only in a manifest you apply
with `--config`, or only in a `--project` override layer, and the default
manifest loads without it, the wired hook lets a merge run. Keep the
entry in the default manifest.

## Switch it off (operator only)

For a merge you decided on yourself, the simplest way is your own
terminal: the hook only runs inside the agent's session. To switch the
gate off for the agent, from an un-hooked operator shell:

- Claude Code: `harness gate disable` without `--matcher` lists the hook
  groups; `harness gate disable --matcher 'Bash|Monitor'` takes this
  pack's group out, `harness gate enable` restores it.
- Codex: `harness gate disable --runtime codex --matcher 'Bash|shell'`,
  then `harness gate enable --runtime codex`.
- Permanently: set `enabled: false` on the entry and re-run `harness
  apply` for each runtime you use, or `harness pack
  remove --force merge-guard` and re-apply (without
  `--force` the command refuses a pack that was applied).

`--matcher` is a substring filter over the matcher of each group.
`--matcher Bash` therefore removes **every** group whose matcher contains
`Bash`, your own hooks on `Bash` included, and a group of yours with the
matcher `Bash|Monitor` shares this pack's group. Read the listing first.

Nothing in the CLI stops an agent with a shell from running these verbs
or editing the manifest; that is part of the boundary above.

## Test fixtures

- `tests/cli/pack-hook-merge-guard.test.ts`, the hook under both runtimes: which commands are refused, the event shapes, the fail directions and `config.ux`
- `tests/policy-packs/expand.test.ts`, the matcher and the guarded line per runtime
- `tests/cli/guarded-hook-host.test.ts` and `tests/cli/doctor-guarded-hook-path.test.ts`, the warnings that name what the pack blocks
