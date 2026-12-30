// The merge-guard hook reads the shell command of an event and refuses a pull
// request merge past the repository's rules. A new entry point, so a new file:
// one table of commands through the hook entry under both runtimes, one of
// event shapes, and the fail directions.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { runPackHookMergeGuardCli, type PackHookMergeGuardOptions } from "../../src/cli/pack/hook-merge-guard.js";
import { parseManifest, type Manifest } from "../../src/schema/index.js";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-merge-guard-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
/** Manifest paths that do not load. */
const MISSING = path.join(scratch, "missing.yaml");
const BROKEN = path.join(scratch, "broken.yaml");
fs.writeFileSync(BROKEN, "version: [\n");

const manifest = (enabled = true): Manifest =>
  parseManifest({ version: 1, policy_packs: [{ name: "merge-guard", enabled }] });

type Verdict = "refused" | "passed";

/** Run the hook and check the whole contract of its verdict under the runtime. */
async function judge(
  stdin: string,
  opts: Omit<PackHookMergeGuardOptions, "stdin" | "stdout" | "stderr"> = { manifest: manifest() },
): Promise<{ verdict: Verdict; reason: string; stderr: string }> {
  const out = { stdout: "", stderr: "" };
  const sink = (key: "stdout" | "stderr"): Writable =>
    new Writable({
      write(chunk, _enc, cb) {
        out[key] += String(chunk);
        cb();
      },
    });
  const result = await runPackHookMergeGuardCli({
    ...opts,
    stdin: Readable.from([stdin]),
    stdout: sink("stdout"),
    stderr: sink("stderr"),
  });
  if (result.exitCode === 2) {
    expect(out.stdout).toBe("");
    return { verdict: "refused", reason: out.stderr, stderr: out.stderr };
  }
  expect(result.exitCode).toBe(0);
  if (out.stdout === "") return { verdict: "passed", reason: "", stderr: out.stderr };
  expect(opts.runtime ?? "claude-code").toBe("claude-code");
  const envelope = JSON.parse(out.stdout) as { decision: string; reason: string; hookSpecificOutput: unknown };
  expect(envelope).toEqual({
    decision: "block",
    reason: envelope.reason,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: envelope.reason,
    },
  });
  return { verdict: "refused", reason: envelope.reason, stderr: out.stderr };
}

const bash = (command: unknown): string => JSON.stringify({ tool_name: "Bash", tool_input: { command } });

const ADMIN = "gh pr merge 5 --admin";
const ENDPOINT = "repos/o/r/pulls/5/merge";
const nest = (levels: number, inner: string): string => "$(".repeat(levels) + inner + ")".repeat(levels);

const REFUSED: string[] = [
  // --admin, wherever gh reads it
  ADMIN,
  "gh pr merge --admin --squash 5",
  "gh pr merge 5 -sd --body x --admin",
  "gh pr merge 5 --admin=true",
  "gh pr merge 5 --admin=1",
  "gh pr merge 5 '--admin'",
  "gh -R o/r pr merge 5 --admin",
  "gh pr -R o/r merge 5 --admin",
  "gh --repo=o/r pr merge 5 --admin",
  "gh pr --admin=true merge 5",
  "/opt/homebrew/bin/gh pr merge 5 --admin",
  "\\gh pr merge \"$N\" --admin",
  // the merge endpoint with the method PUT
  `gh api -X PUT ${ENDPOINT}`,
  `gh api -XPUT ${ENDPOINT}`,
  `gh api -X=PUT ${ENDPOINT}`,
  `gh api --method PUT ${ENDPOINT}`,
  `gh api --method=put ${ENDPOINT}`,
  `gh api -iX PUT ${ENDPOINT}`,
  `gh api -X GET ${ENDPOINT} -f merge_method=squash -X PUT`,
  `gh -X PUT api ${ENDPOINT}`,
  "gh api -X PUT /repos/o/r/pulls/5/merge/",
  "gh api -X PUT 'repos/o/r/pulls/5/merge?x=1'",
  "gh api -X PUT https://api.github.com/repos/o/r/pulls/5/merge",
  "gh api -X PUT https://ghe.example/api/v3/repos/o/r/pulls/5/merge",
  "gh api -X PUT repos/{owner}/{repo}/pulls/5/merge",
  'gh api -X PUT "repos/$REPO/pulls/${N}/merge"',
  "gh api -X PUT repos/o/r/pulls/$(gh pr view --json number -q .number)/merge",
  "gh api -X PUT repositories/123/pulls/5/merge",
  `gh api -H 'Accept: x' -q .sha -X PUT ${ENDPOINT}`,
  `gh api -p x -t x -F a=b -X PUT ${ENDPOINT}`,
  `gh api --header x --raw-field a=b --jq x --template x --preview x --input x --hostname x --cache 1h -X PUT ${ENDPOINT}`,
  `gh api -X PUT -- ${ENDPOINT}`,
  // the merge mutation
  "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
  "gh api graphql --raw-field=query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
  "gh api graphql -F id=1 --field 'query=mutation { mergePullRequest(input: {}) { x } }'",
  "gh api graphql -f query=\"$(cat <<'EOF'\nmutation { mergePullRequest(input: {}) { x } }\nEOF\n)\"",
  // behind separators, keywords and brackets
  `cd x && ${ADMIN}`,
  `cd x;${ADMIN};echo`,
  `false || ${ADMIN}`,
  `sleep 1 & ${ADMIN}`,
  `${ADMIN} 2>&1 | tail -1`,
  `echo a\n${ADMIN}\necho b`,
  `(${ADMIN})`,
  `{ ${ADMIN}; }`,
  `if true; then ${ADMIN}; fi`,
  `if ${ADMIN}; then echo; fi`,
  `if false; then echo; elif ${ADMIN}; then echo; fi`,
  `if false; then echo; else ${ADMIN}; fi`,
  `while ${ADMIN}; do break; done`,
  `until ${ADMIN}; do break; done`,
  `coproc ${ADMIN}`,
  `time ! { ${ADMIN}; }`,
  `time -p ! ${ADMIN}`,
  `for n in 1 2; do gh pr merge $n --admin; done`,
  `! ${ADMIN}`,
  `m() { ${ADMIN}; }; m`,
  `function m { ${ADMIN}; }; m`,
  `case $x in a) ${ADMIN};; esac`,
  `echo "$(case $x in b) echo;; a) ${ADMIN};; esac)"`,
  `x=$(case $x in a) echo;; (b) echo;; esac; ${ADMIN})`,
  "gh pr merge 5 \\\n  --squash \\\n  --admin",
  "gh pr me\\\nrge 5 --admin",
  "gh pr merge 5 >out 2>&1 --admin",
  `2>/dev/null ${ADMIN}`,
  "gh pr merge 5 &>out --admin",
  "gh pr merge 5 >|out --admin",
  'gh pr merge 5 $"--admin"',
  `echo $((1<<2)); ${ADMIN}`,
  `((x = 1 << 2))\n${ADMIN}`,
  `((x = 1 + (1 << 2)))\n${ADMIN}`,
  `echo $(a=(case); ${ADMIN})`,
  `echo a#b; ${ADMIN}`,
  `echo # it's a note\n${ADMIN}`,
  // substitutions, second scans
  `echo $(${ADMIN})`,
  `echo "$(${ADMIN})"`,
  `echo "\${X:-$(${ADMIN})}"`,
  `echo \${X:-'}'$(${ADMIN})}`,
  `echo \${X:-"}"}; ${ADMIN}; echo "x"`,
  `echo \${X:-\\"}; ${ADMIN}`,
  `echo "\${X:-it's}"; ${ADMIN}`,
  `echo "\${X//'"'/}"; ${ADMIN}`,
  `echo \`${ADMIN}\``,
  `echo "\`${ADMIN}\`"`,
  `echo "\`bash -c \\"${ADMIN}\\"\`"`,
  `diff <(${ADMIN}) x`,
  "gh pr merge <(echo) --admin",
  `bash -c '${ADMIN}'`,
  `sh -c "${ADMIN}"`,
  `/bin/zsh -lc '${ADMIN}'`,
  `bash -euo pipefail -c '${ADMIN}'`,
  `bash --rcfile x -c '${ADMIN}'`,
  `bash --init-file x -O extglob +o posix -c '${ADMIN}'`,
  `sh -c "gh \\"pr\\" merge 5 --admin"`,
  `bash -c -- '${ADMIN}'`,
  `bash -c $'echo\\n${ADMIN}'`,
  `eval "${ADMIN}"`,
  `eval gh pr merge 5 '--admin'`,
  `eval -- "${ADMIN}"`,
  `bash -c "bash -c '${ADMIN}'"`,
  // assignments and prefixes
  `GH_TOKEN=x A[1]=y ${ADMIN}`,
  `env -i -u HOME A=b ${ADMIN}`,
  `env -C . ${ADMIN}`,
  `env -S '${ADMIN}'`,
  `env -S'gh pr merge' 5 --admin`,
  `command ${ADMIN}`,
  `exec -a x ${ADMIN}`,
  `nohup ${ADMIN} &`,
  `time -p ${ADMIN}`,
  `/usr/bin/time -f %e -o out ${ADMIN}`,
  `timeout -k 5 --signal KILL 30 ${ADMIN}`,
  `nice -n 5 ${ADMIN}`,
  `sudo -nu bot -- ${ADMIN}`,
  `sudo --user bot ${ADMIN}`,
  `echo 5 | xargs -n 1 gh pr merge --admin`,
  "echo 5 | xargs --max-args 1 -I {} gh pr merge {} --admin",
  `echo 5 | xargs -I{} gh api -X PUT repos/o/r/pulls/{}/merge`,
  // heredocs: the rest of the line, what follows, and what the shell runs in the body
  `cat <<'EOF' && ${ADMIN}\ntext\nEOF`,
  `cat <<'EOF'\ntext\nEOF\n${ADMIN}`,
  `cat <<-EOF\n\ttext\n\tEOF\n${ADMIN}`,
  `cat <<-EOF\n\t\\\n\tEOF\n${ADMIN}`,
  `cat <<A <<'B'\na\nA\nb\nB\n${ADMIN}`,
  `cat <<EOF\n$(${ADMIN})\nEOF`,
  `x=$(cat <<'EOF'\ntext\nEOF); ${ADMIN}`,
  `cat <<EOF\n\\\nEOF\n${ADMIN}`,
  `cat <<EOF\ntext \\\\\nEOF\n${ADMIN}`,
  `cat <<'EOF'\ntext \\\nEOF\n${ADMIN}`,
  `cat <<<text\n${ADMIN}`,
  // the shell runs the first line before it meets the open quote
  `${ADMIN}\necho "open`,
  // deeper than the scanner follows
  nest(40, "echo"),
];

const PASSED: string[] = [
  "",
  "gh",
  "gh pr merge 5",
  "gh pr merge 5 --squash --delete-branch",
  "gh pr merge 5 --auto --squash",
  "gh pr merge 5 --disable-auto",
  "gh pr merge 5 --admin=false",
  'gh pr merge 5 --body "--admin"',
  "gh pr merge 5 -b --admin",
  "gh pr merge 5 -t --admin --match-head-commit --admin",
  "gh pr merge 5 -A --admin -F --admin -R --admin",
  "gh pr merge 5 --author-email --admin --body-file --admin --subject --admin --repo --admin",
  "gh pr merge 5 -- --admin",
  "gh pr merge 5 # --admin",
  "gh pr --admin merge 5",
  "gh pr view 5 --admin",
  "gh issue merge --admin",
  "git merge --admin",
  "ship merge 5 --admin",
  "ghx pr merge 5 --admin",
  // other calls of the API
  `gh api ${ENDPOINT}`,
  `gh api -X PUT ${ENDPOINT} -X GET`,
  `gh api -X POST ${ENDPOINT}`,
  `gh api -H PUT ${ENDPOINT}`,
  "gh api -X PUT repos/o/r/pulls/5/update-branch",
  "gh api -X PUT repos/o/r/pulls/5/reviews/1",
  "gh api -X PUT repos/o/r/issues/5/merge",
  "gh api -X PUT repos/o/r/contents/docs/pulls/5/merge",
  `gh api -X PUT x -f path=${ENDPOINT}`,
  "gh api graphql -f query='{ viewer { login } }'",
  "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {}) { x } }'",
  "gh api graphql -f query='{ viewer { login } }' -q .data.mergePullRequest",
  "gh api repos/o/r/issues/5/comments -f body='mergePullRequest'",
  "gh api repos/o/graphql -f body='mergePullRequest'",
  // the words as text of another command
  `git commit -m "${ADMIN}"`,
  `git commit -m '$(${ADMIN})'`,
  `git commit -m "fix: x; ${ADMIN}"`,
  `git commit -m "say \\"; ${ADMIN}"`,
  `git commit -m "\\$(${ADMIN})"`,
  `git commit -m "$(cat <<'EOF'\nit's; ${ADMIN}\n\`${ADMIN}\` $(${ADMIN})\n)\nEOF\n)"`,
  `git commit -F - <<'EOF'\n${ADMIN}\nEOF`,
  `git commit -F - <<EOF\n${ADMIN}\n"; ${ADMIN}\nEOF\necho`,
  `cat <<\\EOF\n$(${ADMIN})\nEOF`,
  `cat <<"END X"\n${ADMIN}\nEOF\n${ADMIN}\nEND X`,
  `cat <<'EOF'\nEOFX\n${ADMIN}\nEOF`,
  `cat <<-'EOF'\n\t${ADMIN}\n\tEOF`,
  `cat <<'EOF'\n\tEOF\n${ADMIN}\nEOF`,
  `cat <<'EOF'\nEOF)\n${ADMIN}\nEOF`,
  `cat <<EOF\ntext \\\nEOF\n${ADMIN}\nEOF`,
  `cat <<EOF\ntext \\\n\\\nEOF\n${ADMIN}\nEOF`,
  `cat <<A <<B\n${ADMIN}\nA\n${ADMIN}\nB`,
  `echo ${ADMIN}`,
  `grep -rn 'gh pr merge --admin' docs`,
  `rg "x|${ADMIN}"`,
  `echo a\\; ${ADMIN}`,
  `echo x # ; ${ADMIN}`,
  `a=(${ADMIN})`,
  `a=(\n${ADMIN}\n)`,
  `bash script.sh -c '${ADMIN}'`,
  `bash -x '${ADMIN}'`,
  `python3 -c '${ADMIN}'`,
  "> gh pr merge 5 --admin",
  `echo $'it\\'s; ${ADMIN}'`,
  `echo \${X:-"}; ${ADMIN}"}`,
  `echo \${X:-; ${ADMIN} }`,
  // the shell fails on these as well
  `echo "open; ${ADMIN}`,
  `echo 'open; ${ADMIN}`,
  `echo $(${ADMIN}`,
  `echo $(${ADMIN}\necho`,
  `echo \`${ADMIN}`,
  `${ADMIN}; echo "open`,
  // a substitution within the depth that is followed
  nest(20, "echo"),
];

describe("merge-guard: the command decides, the same under both runtimes", () => {
  it.each<[Verdict, string]>([
    ...REFUSED.map((c): [Verdict, string] => ["refused", c]),
    ...PASSED.map((c): [Verdict, string] => ["passed", c]),
  ])("%s: %j", async (verdict, command) => {
    for (const runtime of ["claude-code", "codex"]) {
      expect((await judge(bash(command), { manifest: manifest(), runtime })).verdict, runtime).toBe(verdict);
    }
  });

  const RIGHTS = "it merges a pull request with administrator rights, past the rules of the repository";
  const DEEP = "it is nested too deep to be judged";
  const NO_MANIFEST = "the harness manifest could not be loaded, and the operator has to repair it";
  // Whole texts under both runtimes: the loader's message names commands that
  // write a manifest without this pack, so nothing of it may reach the agent.
  it.each<[string, string, PackHookMergeGuardOptions, string, string]>([
    ["an admin merge", ADMIN, { manifest: manifest() }, RIGHTS, `${RIGHTS}. Such a merge needs the operator: stop and ask.`],
    [
      "too deep a command",
      nest(40, "echo"),
      { manifest: manifest() },
      DEEP,
      `${DEEP}. A merge past the rules of the repository needs the operator.`,
    ],
    ...[MISSING, BROKEN].map((configPath): [string, string, PackHookMergeGuardOptions, string, string] => [
      `an admin merge with ${path.basename(configPath)} as the manifest`,
      ADMIN,
      { configPath },
      `${RIGHTS}; ${NO_MANIFEST}`,
      `${RIGHTS}. Such a merge needs the operator: stop and ask. Also, ${NO_MANIFEST}.`,
    ]),
  ])("%s: names the operator as the only way", async (_name, command, opts, diagnostic, text) => {
    const line = `harness pack hook merge-guard: BLOCK: ${diagnostic}\n`;
    const reason = `merge-guard: refusing this command: ${text}`;
    expect(await judge(bash(command), opts)).toEqual({ verdict: "refused", reason, stderr: line });
    const codex = `${line}${reason}\n`;
    expect(await judge(bash(command), { ...opts, runtime: "codex" })).toEqual({
      verdict: "refused",
      reason: codex,
      stderr: codex,
    });
  });

  const UX = { cannot: "Not this merge.", required: ["the operator"], run: ["ask ${WHO}"] };
  const UX_TEXT = "Not this merge.\n\nRequired:\n- the operator\n\nRun:\n  ask ${WHO}";
  const withUx = (ux: unknown): Manifest =>
    parseManifest({ version: 1, policy_packs: [{ name: "merge-guard", config: { ux } }] });
  it.each<[string, string, unknown, string, string]>([
    ["replaces the text of a recognised merge", ADMIN, UX, UX_TEXT, "BLOCK"],
    ["does not replace the sentence of a command not read to its end", nest(40, "echo"), UX, DEEP, "BLOCK"],
    ["is ignored with a warning when it is malformed", ADMIN, { cannot: "x" }, "stop and ask.", "harness pack hook merge-guard: config.ux ignored"],
  ])("config.ux %s", async (_name, command, ux, text, note) => {
    const run = await judge(bash(command), { manifest: withUx(ux) });
    expect(run.verdict).toBe("refused");
    if (text === UX_TEXT) expect(run.reason).toBe(UX_TEXT);
    else expect(run.reason).toContain(text);
    expect(run.stderr).toContain(note);
  });

  it("reads a long command in linear time", async () => {
    // Each form costs minutes at this size when its scan is quadratic.
    const n = 200_000;
    for (const [open, close] of [["(", ""], ["env ", ""], ["<<E ", ""], ["$(<<E\nE)", ""], ["a=1 ", ""], ["`", "`"], ['"', '"']]) {
      const started = Date.now();
      await judge(bash(`echo ${open?.repeat(n)}${close?.repeat(n)}`));
      expect(Date.now() - started, open).toBeLessThan(10_000);
    }
  }, 90_000);
});

describe("merge-guard: event shapes", () => {
  const argv = ["bash", "-lc", ADMIN];
  const UNREADABLE = "names no shell command that can be read";
  it.each<[string, string, unknown]>([
    ["administrator rights", "tool_input.command", { tool_name: "Bash", tool_input: { command: ADMIN } }],
    ["administrator rights", "raw_input.cmd", { tool_name: "exec_command", raw_input: { cmd: ADMIN } }],
    ["administrator rights", "input.command", { tool: "shell", input: { command: ADMIN } }],
    ["administrator rights", "an argument vector with a shell", { tool_name: "shell", tool_input: { command: argv } }],
    ["administrator rights", "an argument vector without a shell", { tool_name: "shell", input: { cmd: ADMIN.split(" ") } }],
    ["administrator rights", "an input given as JSON text", { tool_name: "shell", raw_input: JSON.stringify({ command: argv }) }],
    ["administrator rights", "a merge in the second field only", { tool_input: { command: "ls", cmd: ADMIN } }],
    ["administrator rights", "another tool that runs a command", { tool_name: "Monitor", tool_input: { command: ADMIN } }],
    ["passed", "an argument vector that only names the words", { tool_input: { command: ["echo", ADMIN] } }],
    ["passed", "JSON text without a merge", { tool_name: "shell", raw_input: '{"command":"ls"}' }],
    ["passed", "another tool without a command", { tool_name: "Read", tool_input: { file_path: "/x" } }],
    // what cannot be read is refused
    [UNREADABLE, "a shell call without a command", { tool_name: "functions.exec_command", tool_input: {} }],
    [UNREADABLE, "neither a tool name nor a command", {}],
    [UNREADABLE, "a command that is an object", { tool_name: "Monitor", tool_input: { command: { a: 1 } } }],
    [UNREADABLE, "a vector that is not all text", { tool_name: "shell", tool_input: { command: ["ls", 1] } }],
    ["is not a JSON object", "an event that is no object", ["ls"]],
  ])("%s: %s", async (expected, _name, event) => {
    const run = await judge(JSON.stringify(event));
    if (expected === "passed") expect(run.verdict).toBe("passed");
    else expect(run.reason).toContain(expected);
  });
});

describe("merge-guard: fail directions", () => {
  it.each<[Verdict, string, string, PackHookMergeGuardOptions, string]>([
    ["refused", "an event that is not JSON", "{", { manifest: manifest() }, "not a JSON object"],
    ["passed", "another command and a manifest that does not load", bash("ls"), { configPath: BROKEN }, "allowing"],
    ["passed", "a merge and a disabled pack", bash(ADMIN), { manifest: manifest(false) }, "enabled:false"],
    ["passed", "a merge and no such pack", bash(ADMIN), { manifest: parseManifest({ version: 1 }) }, "not declared"],
    ["refused", "unread arguments", bash("ls"), { unreadArguments: ["x"] }, 'did not read these arguments: ["x"]'],
    ["refused", "an empty --config", bash("ls"), { configPath: "" }, "--config got an empty value"],
    ["refused", "an unknown runtime", bash("ls"), { runtime: "other" }, 'unknown --runtime "other"'],
  ])("%s: %s", async (verdict, _name, stdin, opts, diagnostic) => {
    const run = await judge(stdin, opts);
    expect(run.verdict).toBe(verdict);
    expect(run.stderr).toContain(diagnostic);
  });
});
