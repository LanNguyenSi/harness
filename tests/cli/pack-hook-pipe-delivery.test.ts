// A hook's refusal must reach the host through a real pipe whose reader is
// slow. Two things used to cut it: a manifest load error of any size was
// embedded whole in the deny envelope (so the output outgrew the 64 KiB pipe
// buffer), and the entry point called process.exit while the rest was still
// queued, which on macOS cut stdout at the buffer size. A cut envelope is not
// JSON, so Claude Code saw no refusal.
//
// A reader that is gone is a third case: the host closed its end of a pipe, a
// write gets EPIPE, and the hook must still end with a decision's exit code,
// never a crash (exit 1, which both hosts read as allow). A Codex block is
// exit 2 whatever happens to the pipes. A Claude Code block is exit 0 only
// when its envelope was written; with stdout closed the envelope is lost and
// exit 0 would read as an allow, so that block exits 2 with the reason on
// stderr.
//
// Output that cannot be written for another reason (a read-only descriptor, a
// file that may not grow) is a failure of a verb, and changes nothing for a
// hook. A write that only fits in part (a file size limit, a full disk) is
// continued until the system names the error, and then counts the same way.
//
// These tests run dist/cli/main.js with piped stdio and a reader that starts
// late or never, or with a descriptor that refuses the write. Build first (`npm run build`).

import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { BLOCK_TEXT_MAX_BYTES } from "../../src/runtime/bounded-text.js";
import { goldenEnvelope } from "../_helpers/branch-protection-envelope.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MAIN_JS = path.join(REPO_ROOT, "dist", "cli", "main.js");
const QUEUED_STDOUT_PRELOAD = path.join(REPO_ROOT, "tests", "_helpers", "queued-stdout-preload.cjs");

// The reader starts this long after the child; well inside the drain bound,
// well past the time the child needs to write and want to exit.
const READER_DELAY_MS = 250;
// Failure-path deadline for a child that never exits.
const KILL_AFTER_MS = 30_000;
const TEST_TIMEOUT_MS = 90_000;
// A pipe buffer holds 64 KiB on macOS and Linux; the queued payload is well over it.
const PIPE_BUFFER_BYTES = 64 * 1024;
const QUEUED_BYTES = 8 * PIPE_BUFFER_BYTES;
// A load error far over the pipe buffer: every entry is one schema issue.
const INVALID_HOOK_ENTRIES = 100_000;

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

function tmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface PipeRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  hung: boolean;
}

/** Run the CLI with piped stdio; stdout and stderr are read only after `readerDelayMs`. */
async function runWithSlowReader(opts: {
  args: string[];
  stdin?: string;
  /** Write `stdin` but never close it, so a hook that waits for the event runs into its timeout. */
  keepStdinOpen?: boolean;
  preloadQueuedBytes?: number;
  preloadQueuedStderrBytes?: number;
  readerDelayMs?: number;
  /** Close the parent's read end of the child's stdout before the child writes. */
  closeStdout?: boolean;
  /** Close the parent's read end of the child's stderr before the child writes. */
  closeStderr?: boolean;
  /** Give the child this descriptor as stdout, instead of a pipe. */
  stdoutFd?: number;
  /** Give the child this descriptor as stderr, instead of a pipe. */
  stderrFd?: number;
  /**
   * Run the child under `ulimit -f` with this many units (512 or 1024 bytes,
   * by shell), so a write past that size of a file fails with EFBIG.
   */
  fileSizeLimit?: number;
  /** Remove `cwd` before the child starts in it, so `process.cwd()` throws there. */
  removeCwd?: boolean;
  extraEnv?: Record<string, string>;
  cwd: string;
  home: string;
}): Promise<PipeRun> {
  expect(fs.existsSync(MAIN_JS), "run `npm run build` first").toBe(true);
  const env = { ...process.env };
  delete env["CLAUDE_CODE_SESSION_ID"];
  delete env["CLAUDE_SESSION_ID"];
  delete env["CODEX_SESSION_ID"];
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  env["HARNESS_HOME"] = opts.home;
  env["HOME"] = opts.home;
  Object.assign(env, opts.extraEnv);
  const nodeArgs: string[] = [];
  if (opts.preloadQueuedBytes !== undefined || opts.preloadQueuedStderrBytes !== undefined) {
    nodeArgs.push("--require", QUEUED_STDOUT_PRELOAD);
    if (opts.preloadQueuedBytes !== undefined) {
      env["HARNESS_TEST_QUEUED_STDOUT_BYTES"] = String(opts.preloadQueuedBytes);
    }
    if (opts.preloadQueuedStderrBytes !== undefined) {
      env["HARNESS_TEST_QUEUED_STDERR_BYTES"] = String(opts.preloadQueuedStderrBytes);
    }
  }
  const argv = [process.execPath, ...nodeArgs, MAIN_JS, ...opts.args];
  if (opts.fileSizeLimit !== undefined) {
    argv.unshift("/bin/sh", "-c", `ulimit -f ${opts.fileSizeLimit} && exec "$0" "$@"`);
  }
  if (opts.removeCwd === true) {
    argv.unshift("/bin/sh", "-c", 'rmdir "$PWD" && exec "$0" "$@"');
  }
  const child = spawn(argv[0] as string, argv.slice(1), {
    cwd: opts.cwd,
    stdio: ["pipe", opts.stdoutFd ?? "pipe", opts.stderrFd ?? "pipe"],
    env,
  });
  const pid = child.pid as number;
  cleanups.push(() => {
    // Only signal a child this run still owns. Once the child has exited
    // (either a clean `exitCode` or a `signalCode` death) its pid is back in
    // the OS's reusable pool, so an unconditional kill could land on an
    // unrelated process that reused the pid since. A live child has both
    // still null.
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already exited
    }
  });
  child.stdin?.on("error", () => undefined);
  if (opts.keepStdinOpen === true) child.stdin?.write(opts.stdin ?? "");
  else child.stdin?.end(opts.stdin ?? "");
  // Paused: nothing is read, so the pipes back up, until the reader starts.
  child.stdout?.pause();
  child.stderr?.pause();
  // The child needs far longer than this to start and write, so its first
  // write lands on a pipe nobody reads any more.
  if (opts.closeStdout === true) child.stdout?.destroy();
  if (opts.closeStderr === true) child.stderr?.destroy();
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout?.on("data", (c: Buffer) => out.push(c));
  child.stderr?.on("data", (c: Buffer) => err.push(c));
  const ended = Promise.all(
    [child.stdout, child.stderr].flatMap((s) =>
      s === null ? [] : [new Promise<void>((resolve) => s.once("close", () => resolve()))],
    ),
  );
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  setTimeout(() => {
    child.stdout?.resume();
    child.stderr?.resume();
  }, opts.readerDelayMs ?? READER_DELAY_MS);
  let hung = false;
  const killer = setTimeout(() => {
    hung = true;
    child.kill("SIGKILL");
  }, KILL_AFTER_MS);
  const { code, signal } = await exited;
  await ended;
  clearTimeout(killer);
  return { code, signal, stdout: Buffer.concat(out), stderr: Buffer.concat(err), hung };
}

/** A descriptor of a new file in `dir`, closed after the run: read-only, or open for writing. */
function fileFd(dir: string, flags: "r" | "w"): number {
  const file = path.join(dir, `sink-${flags}`);
  fs.writeFileSync(file, "");
  const fd = fs.openSync(file, flags);
  cleanups.push(() => fs.closeSync(fd));
  return fd;
}

function oversizedManifest(dir: string): string {
  const configPath = path.join(dir, "harness.yaml");
  fs.writeFileSync(
    configPath,
    `version: 1\npolicy_packs:\n  - name: branch-protection\n    enabled: true\nhooks:\n${"  - 1\n".repeat(INVALID_HOOK_ENTRIES)}`,
  );
  return configPath;
}

/**
 * A real repository with `branch` checked out (unborn). The default `master`
 * is protected, so a write inside it is refused.
 */
function protectedRepo(branch = "master", subdir = "repo"): string {
  const repo = path.join(tmpDir("harness-pipe-repo-"), subdir);
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["-c", `init.defaultBranch=${branch}`, "init", "-q"], {
    cwd: repo,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    stdio: "ignore",
  });
  return repo;
}

/** A valid manifest that enables the pack, so a write on `master` is refused for the branch. */
function packManifest(): string {
  const dir = tmpDir("harness-pipe-cfg-");
  const configPath = path.join(dir, "harness.yaml");
  fs.writeFileSync(configPath, "version: 1\npolicy_packs:\n  - name: branch-protection\n    enabled: true\n");
  return configPath;
}

/**
 * Like packManifest, plus a `config.ux` block the schema rejects, so the hook
 * writes its `config.ux ignored` warning to stderr before it asks git for the
 * branch (an await), i.e. while run() is still pending.
 */
function packManifestWithBadUx(): string {
  const dir = tmpDir("harness-pipe-cfg-ux-");
  const configPath = path.join(dir, "harness.yaml");
  fs.writeFileSync(
    configPath,
    [
      "version: 1",
      "policy_packs:",
      "  - name: branch-protection",
      "    enabled: true",
      "    config:",
      "      ux:",
      "        cannot: x",
      "        required: []",
      "        run: [y]",
      "",
    ].join("\n"),
  );
  return configPath;
}

function writeEventIn(repo: string): string {
  return JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: "Write",
    cwd: repo,
    tool_input: { file_path: path.join(repo, "x.txt"), content: "x" },
  });
}

const EVENT = JSON.stringify({
  hook_event_name: "PreToolUse",
  tool_name: "Write",
  cwd: os.tmpdir(),
  tool_input: { file_path: path.join(os.tmpdir(), "harness-pipe-delivery", "x.txt"), content: "x" },
});

describe("branch-protection: an oversized manifest load error through a slow pipe reader", () => {
  it(
    "claude-code: a complete, parseable deny envelope, exit 0",
    async () => {
      const dir = tmpDir("harness-pipe-claude-");
      const configPath = oversizedManifest(dir);
      expect(fs.statSync(configPath).size).toBeGreaterThan(PIPE_BUFFER_BYTES);
      const run = await runWithSlowReader({
        args: ["pack", "hook", "branch-protection", "--config", configPath],
        stdin: EVENT,
        cwd: dir,
        home: dir,
      });
      expect(run.hung).toBe(false);
      expect(run.code).toBe(0);
      const text = run.stdout.toString("utf8");
      expect(text.endsWith("\n")).toBe(true);
      const env = JSON.parse(text) as {
        decision: string;
        reason: string;
        hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string; hookEventName: string };
      };
      expect(env.decision).toBe("block");
      expect(env.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(env.hookSpecificOutput.hookEventName).toBe("PreToolUse");
      expect(env.reason).toContain("the harness manifest could not be loaded");
      expect(env.reason).toMatch(/\n\[truncated \d+ bytes\]$/);
      expect(env.hookSpecificOutput.permissionDecisionReason).toBe(env.reason);
      expect(Buffer.byteLength(env.reason)).toBeLessThanOrEqual(BLOCK_TEXT_MAX_BYTES + 64);
      // The note on stderr is bounded the same way and arrives whole.
      const note = run.stderr.toString("utf8");
      expect(note).toMatch(/\[truncated \d+ bytes\]\n$/);
      expect(run.stderr.length).toBeLessThan(PIPE_BUFFER_BYTES);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "codex: exit 2 with the bounded reason complete on stderr",
    async () => {
      const dir = tmpDir("harness-pipe-codex-");
      const configPath = oversizedManifest(dir);
      const run = await runWithSlowReader({
        args: ["pack", "hook", "branch-protection", "--config", configPath, "--runtime", "codex"],
        stdin: EVENT,
        cwd: dir,
        home: dir,
      });
      expect(run.hung).toBe(false);
      expect(run.code).toBe(2);
      expect(run.stdout.length).toBe(0);
      const text = run.stderr.toString("utf8");
      // The diagnostic line, then the reason: each cut with its own marker.
      expect(text).toContain("harness pack hook branch-protection: BLOCK: the harness manifest could not be loaded");
      expect(text).toContain("branch-protection: refusing Write: the harness manifest could not be loaded");
      expect(text.match(/\[truncated \d+ bytes\]/g)).toHaveLength(2);
      expect(text.endsWith("]\n")).toBe(true);
      expect(run.stderr.length).toBeLessThan(2 * (BLOCK_TEXT_MAX_BYTES + 128) + 512);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("the entry point drains stdout before it exits", () => {
  it(
    "output queued past the pipe buffer reaches a slow reader whole (any verb that exits through main.ts)",
    async () => {
      const dir = tmpDir("harness-pipe-drain-");
      const run = await runWithSlowReader({
        args: ["--version"],
        preloadQueuedBytes: QUEUED_BYTES,
        cwd: dir,
        home: dir,
      });
      expect(run.hung).toBe(false);
      expect(run.code).toBe(0);
      const text = run.stdout.toString("utf8");
      expect(text.startsWith("Q".repeat(QUEUED_BYTES))).toBe(true);
      expect(text.slice(QUEUED_BYTES)).toMatch(/^\d+\.\d+\.\d+\S*\n$/);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a reader that never reads does not hold the exit past the bound",
    async () => {
      const dir = tmpDir("harness-pipe-never-");
      const started = Date.now();
      const run = await runWithSlowReader({
        args: ["--version"],
        preloadQueuedBytes: QUEUED_BYTES,
        // Starts after the drain bound has long passed.
        readerDelayMs: 4000,
        cwd: dir,
        home: dir,
      });
      expect(run.hung).toBe(false);
      expect(run.code).toBe(0);
      // The child exited without waiting for the reader: the reader got a cut stream.
      expect(run.stdout.length).toBeLessThan(QUEUED_BYTES);
      expect(Date.now() - started).toBeLessThan(KILL_AFTER_MS);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "output queued on stderr past the pipe buffer reaches a slow reader whole",
    async () => {
      const dir = tmpDir("harness-pipe-drain-err-");
      const run = await runWithSlowReader({
        args: ["--version"],
        preloadQueuedStderrBytes: QUEUED_BYTES,
        cwd: dir,
        home: dir,
      });
      expect(run.hung).toBe(false);
      expect(run.code).toBe(0);
      expect(run.stderr.toString("utf8")).toBe("E".repeat(QUEUED_BYTES));
      expect(run.stdout.toString("utf8")).toMatch(/^\d+\.\d+\.\d+\S*\n$/);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a rejection that escapes run() drains stdout before it exits 70",
    async () => {
      const dir = tmpDir("harness-pipe-reject-");
      // One enabled MCP server makes `doctor` reach a real spawn; under the
      // test runner's VITEST variable the spawn guard throws a
      // HermeticSpawnViolationError, which run() rethrows to the entry point.
      const configPath = path.join(dir, "harness.yaml");
      fs.writeFileSync(
        configPath,
        "version: 1\ntools:\n  mcp:\n    - name: x\n      command: [/usr/bin/true]\n",
      );
      const run = await runWithSlowReader({
        args: ["doctor", "--config", configPath],
        preloadQueuedBytes: QUEUED_BYTES,
        extraEnv: { VITEST: "true" },
        cwd: dir,
        home: dir,
      });
      expect(run.hung).toBe(false);
      expect(run.code).toBe(70);
      expect(run.stderr.toString("utf8")).toContain("Refusing to spawn a REAL");
      expect(run.stdout.toString("utf8")).toBe("Q".repeat(QUEUED_BYTES));
    },
    TEST_TIMEOUT_MS,
  );
});

// The host may close a read end before the hook has written: the write gets
// EPIPE, which a stream with no 'error' listener turns into an uncaught
// exception (exit 1, read as allow by both hosts). Each row asserts the exit
// code of the decision: a Claude Code block is 0 with its envelope delivered,
// or 2 with the reason on stderr when stdout is closed; a Codex block is 2.
describe("a closed reader and the exit code of a block", () => {
  const CLOSED: ReadonlyArray<{ name: string; closeStdout: boolean; closeStderr: boolean }> = [
    { name: "stdout", closeStdout: true, closeStderr: false },
    { name: "stderr", closeStdout: false, closeStderr: true },
    { name: "stdout and stderr", closeStdout: true, closeStderr: true },
  ];

  for (const closed of CLOSED) {
    it(
      closed.closeStdout
        ? `claude-code: a protected-branch block with the ${closed.name} reader closed exits 2 (the envelope is lost) and delivers the reason on what is still open`
        : `claude-code: a protected-branch block with the ${closed.name} reader closed exits 0 and delivers the envelope`,
      async () => {
        const repo = protectedRepo();
        const run = await runWithSlowReader({
          args: ["pack", "hook", "branch-protection", "--config", packManifest()],
          stdin: writeEventIn(repo),
          closeStdout: closed.closeStdout,
          closeStderr: closed.closeStderr,
          cwd: repo,
          home: repo,
        });
        expect(run.hung).toBe(false);
        expect(run.signal).toBeNull();
        expect(run.code).toBe(closed.closeStdout ? 2 : 0);
        if (!closed.closeStdout) {
          const env = JSON.parse(run.stdout.toString("utf8")) as {
            decision: string;
            reason: string;
            hookSpecificOutput: { permissionDecision: string };
          };
          expect(env.decision).toBe("block");
          expect(env.hookSpecificOutput.permissionDecision).toBe("deny");
          expect(env.reason).toContain('protected branch "master"');
        }
        if (!closed.closeStderr) {
          const text = run.stderr.toString("utf8");
          expect(text).not.toMatch(/Unhandled|node:events/);
          if (closed.closeStdout) {
            expect(text).toContain("the block envelope could not be written to stdout");
            expect(text).toContain("exiting 2");
            expect(text).toContain('refusing Write on protected branch "master"');
          } else {
            expect(text).not.toMatch(/EPIPE|could not be written/);
          }
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      `claude-code: an allow with the ${closed.name} reader closed exits 0 and writes no envelope`,
      async () => {
        const repo = protectedRepo("feature");
        const run = await runWithSlowReader({
          args: ["pack", "hook", "branch-protection", "--config", packManifest()],
          stdin: writeEventIn(repo),
          closeStdout: closed.closeStdout,
          closeStderr: closed.closeStderr,
          cwd: repo,
          home: repo,
        });
        expect(run.hung).toBe(false);
        expect(run.signal).toBeNull();
        expect(run.code).toBe(0);
        expect(run.stdout.length).toBe(0);
        if (!closed.closeStderr) expect(run.stderr.toString("utf8")).not.toContain("could not be written");
      },
      TEST_TIMEOUT_MS,
    );

    it(
      `codex: a protected-branch block with the ${closed.name} reader closed exits 2 and delivers what is still open`,
      async () => {
        const repo = protectedRepo();
        const run = await runWithSlowReader({
          args: ["pack", "hook", "branch-protection", "--config", packManifest(), "--runtime", "codex"],
          stdin: writeEventIn(repo),
          closeStdout: closed.closeStdout,
          closeStderr: closed.closeStderr,
          cwd: repo,
          home: repo,
        });
        expect(run.hung).toBe(false);
        expect(run.signal).toBeNull();
        expect(run.code).toBe(2);
        if (!closed.closeStderr) {
          const text = run.stderr.toString("utf8");
          expect(text).toContain("refusing Write on protected branch");
          expect(text).not.toMatch(/EPIPE|Unhandled|node:events/);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      `a plain verb (--version) with the ${closed.name} reader closed exits 0`,
      async () => {
        const dir = tmpDir("harness-pipe-verb-");
        const run = await runWithSlowReader({
          args: ["--version"],
          closeStdout: closed.closeStdout,
          closeStderr: closed.closeStderr,
          cwd: dir,
          home: dir,
        });
        expect(run.hung).toBe(false);
        expect(run.signal).toBeNull();
        expect(run.code).toBe(0);
      },
      TEST_TIMEOUT_MS,
    );
  }
});

// A verb that writes synchronously inside run() can have its EPIPE emitted
// before the exit path attaches a listener (Node 26.15 does so for the entry
// module), so the entry point needs its listeners before run().
describe("a verb that writes after start-up keeps its exit code with that reader closed", () => {
  it.each([
    { name: "describe, stdout closed", args: () => ["describe", "--config", packManifest()], closeStdout: true, code: 0 },
    { name: "an unknown verb, stderr closed", args: () => ["no-such-verb"], closeStderr: true, code: 64 },
  ])(
    "$name: exit $code",
    async ({ args, closeStdout, closeStderr, code }) => {
      const dir = tmpDir("harness-pipe-late-");
      const run = await runWithSlowReader({ args: args(), closeStdout, closeStderr, cwd: dir, home: dir });
      expect(run.hung).toBe(false);
      expect(run.signal).toBeNull();
      expect(run.code).toBe(code);
      expect(run.stderr.toString("utf8")).not.toMatch(/EPIPE|Unhandled|node:events/);
    },
    TEST_TIMEOUT_MS,
  );
});

// A write that fails for another reason than a closed reader loses output
// somebody asked for. A read-only descriptor gives EBADF. A file that may not
// grow gives EFBIG on the write of the output only, as a full disk does: the
// empty write of the drain succeeds there.
describe("stdout that cannot be written", () => {
  const describeArgs = () => ["describe", "--config", packManifest()];

  it.each([
    { name: "describe, stdout read-only", args: describeArgs, sink: "r" as const, code: 1, message: /EBADF/ },
    { name: "describe, stdout a file that may not grow", args: describeArgs, sink: "w" as const, code: 1, message: /EFBIG/ },
    // Nothing but the empty write of the drain reaches stdout here.
    {
      name: "export to a file, stdout read-only",
      args: () => ["export", "--config", packManifest(), "-o", path.join(tmpDir("harness-pipe-out-"), "o.yaml")],
      sink: "r" as const,
      code: 1,
      message: /EBADF/,
    },
    { name: "an unknown verb keeps its code, stdout read-only", args: () => ["no-such-verb"], sink: "r" as const, code: 64 },
  ])(
    "$name: exit $code",
    async ({ args, sink, code, message }) => {
      const dir = tmpDir("harness-pipe-unwritable-");
      const run = await runWithSlowReader({
        args: args(),
        stdoutFd: fileFd(dir, sink),
        fileSizeLimit: sink === "w" ? 0 : undefined,
        cwd: dir,
        home: dir,
      });
      expect(run.hung).toBe(false);
      expect(run.signal).toBeNull();
      expect(run.code).toBe(code);
      const text = run.stderr.toString("utf8");
      expect(text).not.toMatch(/Unhandled|node:events/);
      if (message === undefined) {
        expect(text).not.toContain("could not write to stdout");
      } else {
        expect(text).toMatch(/^(wrote .*\n)?harness: could not write to stdout.*\n$/);
        expect(text).toMatch(message);
      }
    },
    TEST_TIMEOUT_MS,
  );

  // Here run() warns on stderr about the manifest's old place, so both streams
  // have failed before the drain: Node 22 then delivers the error of stdout
  // only on the tick after it.
  it(
    "describe that also writes to stderr, both read-only: exit 1",
    async () => {
      const dir = tmpDir("harness-pipe-unwritable-both-");
      fs.mkdirSync(path.join(dir, ".claude"));
      fs.copyFileSync(packManifest(), path.join(dir, ".claude", "harness.yaml"));
      const run = await runWithSlowReader({
        args: ["describe"],
        stdoutFd: fileFd(dir, "r"),
        stderrFd: fileFd(dir, "r"),
        // Unset, so that the old place under HOME is looked up.
        extraEnv: { HARNESS_HOME: "" },
        cwd: dir,
        home: dir,
      });
      expect(run.hung).toBe(false);
      expect(run.signal).toBeNull();
      expect(run.code).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a read-only stderr is not reported: describe exits 0",
    async () => {
      const dir = tmpDir("harness-pipe-unwritable-err-");
      const run = await runWithSlowReader({ args: describeArgs(), stderrFd: fileFd(dir, "r"), cwd: dir, home: dir });
      expect(run.hung).toBe(false);
      expect(run.code).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it.each([
    { name: "claude-code allow", branch: "feature", runtimeArgs: [], code: 0 },
    { name: "claude-code block (the envelope is lost)", branch: "master", runtimeArgs: [], code: 2 },
    { name: "codex allow", branch: "feature", runtimeArgs: ["--runtime", "codex"], code: 0 },
    { name: "codex block", branch: "master", runtimeArgs: ["--runtime", "codex"], code: 2 },
  ])(
    "the hook keeps the exit code of its decision, stdout read-only: $name exits $code",
    async ({ branch, runtimeArgs, code }) => {
      const repo = protectedRepo(branch);
      const run = await runWithSlowReader({
        args: ["pack", "hook", "branch-protection", "--config", packManifest(), ...runtimeArgs],
        stdin: writeEventIn(repo),
        stdoutFd: fileFd(tmpDir("harness-pipe-unwritable-hook-"), "r"),
        cwd: repo,
        home: repo,
      });
      expect(run.hung).toBe(false);
      expect(run.signal).toBeNull();
      expect(run.code).toBe(code);
      expect(run.stderr.toString("utf8")).not.toContain("harness: could not write to stdout");
    },
    TEST_TIMEOUT_MS,
  );
});

describe("stdout that takes only part of the output", () => {
  /** A manifest whose export is far larger than any file size limit used here. */
  function largeManifest(): string {
    const configPath = path.join(tmpDir("harness-pipe-cfg-large-"), "harness.yaml");
    const tools = Array.from({ length: 3000 }, (_, i) => `      - Tool${i}\n`).join("");
    fs.writeFileSync(configPath, `version: 1\ntools:\n  builtin:\n    known:\n${tools}`);
    return configPath;
  }

  async function exportWhole(configPath: string, dir: string): Promise<Buffer> {
    const run = await runWithSlowReader({ args: ["export", "--config", configPath], cwd: dir, home: dir });
    expect(run.code).toBe(0);
    expect(run.stdout.length).toBeGreaterThan(8 * 1024);
    return run.stdout;
  }

  it(
    "export under a file size limit: exit 1, the error on stderr, the part that fitted in the file",
    async () => {
      const dir = tmpDir("harness-pipe-partial-");
      const configPath = largeManifest();
      const whole = await exportWhole(configPath, dir);
      const run = await runWithSlowReader({
        args: ["export", "--config", configPath],
        stdoutFd: fileFd(dir, "w"),
        fileSizeLimit: 8,
        cwd: dir,
        home: dir,
      });
      expect(run.hung).toBe(false);
      expect(run.signal).toBeNull();
      expect(run.code).toBe(1);
      expect(run.stderr.toString("utf8")).toMatch(/^harness: could not write to stdout \(EFBIG.*\n$/);
      const written = fs.readFileSync(path.join(dir, "sink-w"));
      expect(written.length).toBeGreaterThan(0);
      expect(written.length).toBeLessThan(whole.length);
      expect(whole.subarray(0, written.length).equals(written)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  // The system takes each write only in part, or not at all, without an error.
  // A preload stands in for it at fs.writeSync, for descriptor 1 only.
  it.each([
    { name: "pieces of 1000 bytes: all of it, exit 0", piece: 1000, code: 0 },
    { name: "no byte at all: exit 1", piece: 0, code: 1 },
  ])(
    "writes without an error, $name",
    async ({ piece, code }) => {
      const dir = tmpDir("harness-pipe-pieces-");
      const preload = path.join(dir, "short-writes.cjs");
      fs.writeFileSync(
        preload,
        [
          'const fs = require("node:fs");',
          "const real = fs.writeSync;",
          "fs.writeSync = (fd, buf, offset = 0, ...rest) => {",
          "  if (fd !== 1) return real(fd, buf, offset, ...rest);",
          `  return ${piece} === 0 ? 0 : real(fd, buf, offset, Math.min(${piece}, buf.length - offset));`,
          "};",
          'require("node:module").syncBuiltinESMExports();',
        ].join("\n"),
      );
      const configPath = largeManifest();
      const whole = await exportWhole(configPath, dir);
      const run = await runWithSlowReader({
        args: ["export", "--config", configPath],
        stdoutFd: fileFd(dir, "w"),
        extraEnv: { NODE_OPTIONS: `--require ${preload}` },
        cwd: dir,
        home: dir,
      });
      expect(run.hung).toBe(false);
      expect(run.signal).toBeNull();
      expect(run.code).toBe(code);
      const written = fs.readFileSync(path.join(dir, "sink-w"));
      if (code === 0) {
        expect(written.equals(whole)).toBe(true);
        expect(run.stderr.length).toBe(0);
      } else {
        expect(written.length).toBe(0);
        expect(run.stderr.toString("utf8")).toMatch(/^harness: could not write to stdout \(no progress.*\n$/);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "claude-code block whose envelope fits only in part: exit 2",
    async () => {
      // A long path, so that the envelope is longer than one unit of the limit.
      const repo = protectedRepo("master", path.join("r".repeat(200), "r".repeat(200)));
      const envelope = goldenEnvelope(repo);
      expect(Buffer.byteLength(envelope)).toBeGreaterThan(1024);
      const dir = tmpDir("harness-pipe-partial-hook-");
      const run = await runWithSlowReader({
        args: ["pack", "hook", "branch-protection", "--config", packManifest()],
        stdin: writeEventIn(repo),
        stdoutFd: fileFd(dir, "w"),
        fileSizeLimit: 1,
        cwd: repo,
        home: repo,
      });
      expect(run.hung).toBe(false);
      expect(run.signal).toBeNull();
      expect(run.code).toBe(2);
      expect(run.stderr.toString("utf8")).toContain("the block envelope could not be written to stdout (EFBIG");
      const written = fs.readFileSync(path.join(dir, "sink-w"), "utf8");
      expect(written.length).toBeGreaterThan(0);
      expect(written.length).toBeLessThan(envelope.length);
      expect(envelope.startsWith(written)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );
});

// The warning for a bad `config.ux` is written while run() is still awaiting
// git. A closed reader's EPIPE is emitted then, before the exit path attaches
// its listener, so without an earlier listener it is an uncaught exception
// (exit 1, read as allow by both hosts).
describe("a closed reader at the early config.ux warning does not turn a block into a crash", () => {
  it(
    "claude-code: stderr reader closed, a protected-branch block still exits 0 with the deny envelope",
    async () => {
      const repo = protectedRepo();
      const run = await runWithSlowReader({
        args: ["pack", "hook", "branch-protection", "--config", packManifestWithBadUx()],
        stdin: writeEventIn(repo),
        closeStderr: true,
        cwd: repo,
        home: repo,
      });
      expect(run.hung).toBe(false);
      expect(run.signal).toBeNull();
      expect(run.code).toBe(0);
      const env = JSON.parse(run.stdout.toString("utf8")) as {
        decision: string;
        reason: string;
        hookSpecificOutput: { permissionDecision: string };
      };
      expect(env.decision).toBe("block");
      expect(env.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(env.reason).toContain('protected branch "master"');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "claude-code: both readers closed, a protected-branch block exits 2 (the envelope is lost), not a crash",
    async () => {
      const repo = protectedRepo();
      const run = await runWithSlowReader({
        args: ["pack", "hook", "branch-protection", "--config", packManifestWithBadUx()],
        stdin: writeEventIn(repo),
        closeStdout: true,
        closeStderr: true,
        cwd: repo,
        home: repo,
      });
      expect(run.hung).toBe(false);
      expect(run.signal).toBeNull();
      expect(run.code).toBe(2);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "codex: stderr reader closed, a protected-branch block still exits 2",
    async () => {
      const repo = protectedRepo();
      const run = await runWithSlowReader({
        args: ["pack", "hook", "branch-protection", "--config", packManifestWithBadUx(), "--runtime", "codex"],
        stdin: writeEventIn(repo),
        closeStderr: true,
        cwd: repo,
        home: repo,
      });
      expect(run.hung).toBe(false);
      expect(run.signal).toBeNull();
      expect(run.code).toBe(2);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "an allow keeps exit 0 (claude-code and codex) with the stderr reader closed",
    async () => {
      for (const runtimeArgs of [[], ["--runtime", "codex"]]) {
        // A repository on an unprotected branch: git is asked the same way as for a block.
        const dir = protectedRepo("feature");
        const run = await runWithSlowReader({
          args: ["pack", "hook", "branch-protection", "--config", packManifestWithBadUx(), ...runtimeArgs],
          stdin: writeEventIn(dir),
          closeStderr: true,
          cwd: dir,
          home: dir,
        });
        expect(run.hung).toBe(false);
        expect(run.signal).toBeNull();
        expect(run.code).toBe(0);
        expect(run.stdout.length).toBe(0);
      }
    },
    TEST_TIMEOUT_MS,
  );
});

// A Claude Code block is exit 0 plus the envelope. The envelope write is
// awaited for at most the drain bound; only a write that failed or a stream
// that is closed turns the block into exit 2. An open stdout, however slow
// its reader, keeps exit 0.
describe("a Claude Code block on an open stdout keeps exit 0 and its envelope", () => {
  it(
    "the exact stdout bytes are the envelope and one newline, exit 0",
    async () => {
      const repo = protectedRepo();
      const run = await runWithSlowReader({
        args: ["pack", "hook", "branch-protection", "--config", packManifest()],
        stdin: writeEventIn(repo),
        cwd: repo,
        home: repo,
      });
      expect(run.hung).toBe(false);
      expect(run.code).toBe(0);
      expect(run.stdout.toString("utf8")).toBe(goldenEnvelope(repo));
      expect(run.stderr.toString("utf8")).not.toContain("could not be written");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "the envelope queued behind a full pipe reaches a reader that starts late, exit 0",
    async () => {
      const repo = protectedRepo();
      const run = await runWithSlowReader({
        args: ["pack", "hook", "branch-protection", "--config", packManifest()],
        stdin: writeEventIn(repo),
        preloadQueuedBytes: QUEUED_BYTES,
        cwd: repo,
        home: repo,
      });
      expect(run.hung).toBe(false);
      expect(run.code).toBe(0);
      expect(run.stdout.toString("utf8")).toBe("Q".repeat(QUEUED_BYTES) + goldenEnvelope(repo));
      expect(run.stderr.toString("utf8")).not.toContain("could not be written");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a reader that does not read within the bound is a slow reader, not a failed write: exit 0",
    async () => {
      const repo = protectedRepo();
      const run = await runWithSlowReader({
        args: ["pack", "hook", "branch-protection", "--config", packManifest()],
        stdin: writeEventIn(repo),
        preloadQueuedBytes: QUEUED_BYTES,
        // Starts after the write wait and the drain bound have both passed.
        readerDelayMs: 4000,
        cwd: repo,
        home: repo,
      });
      expect(run.hung).toBe(false);
      expect(run.signal).toBeNull();
      expect(run.code).toBe(0);
      expect(run.stderr.toString("utf8")).not.toContain("could not be written");
    },
    TEST_TIMEOUT_MS,
  );
});

// Arguments no option took (everything after a `--`, or a stray word) may
// include `--runtime`, so the hook cannot know which host asks: exit 2 with a
// one-line reason on stderr is what both hosts read as a block.
const UNREAD_PREFIX = "harness pack hook branch-protection: BLOCK: the hook did not read these arguments: ";
const UNREAD_SUFFIX =
  '. A "--" or a stray word in the hook line causes this, so no tool call is judged and every one is refused. ' +
  "Ask the operator to correct the hook line.\n";

/** A HOME whose default manifest enables the pack, so no row needs `--config`. */
function homeWithPackManifest(): string {
  const home = tmpDir("harness-pipe-unread-");
  fs.writeFileSync(
    path.join(home, "harness.yaml"),
    "version: 1\npolicy_packs:\n  - name: branch-protection\n    enabled: true\n",
  );
  return home;
}

async function runHookLine(args: string[], branch: string, home: string): Promise<PipeRun> {
  const repo = protectedRepo(branch);
  return runWithSlowReader({ args, stdin: writeEventIn(repo), cwd: home, home, readerDelayMs: 0 });
}

const HOOK = ["pack", "hook", "branch-protection"];
const CODEX = ["--runtime", "codex"];

describe("branch-protection: arguments the hook did not read refuse the call", () => {
  it.each<[string, string[], string[]]>([
    ["`--` before pack", ["--", ...HOOK, ...CODEX], CODEX],
    ["`--` before hook", ["pack", "--", "hook", "branch-protection", ...CODEX], CODEX],
    ["`--` before branch-protection", ["pack", "hook", "--", "branch-protection", ...CODEX], CODEX],
    ["`--` before the options", [...HOOK, "--", ...CODEX], CODEX],
    ["a stray word", [...HOOK, "codex"], ["codex"]],
    ["an empty argument", [...HOOK, ""], [""]],
    ["unread arguments next to a read --runtime", [...HOOK, ...CODEX, "--", "--config", "/nowhere"], ["--config", "/nowhere"]],
    ["a dropped --cwd", [...HOOK, "--", "--cwd", "/nowhere"], ["--cwd", "/nowhere"]],
  ])(
    "%s: exit 2, the reason on stderr, on a protected and on an unprotected branch",
    async (_name, args, unread) => {
      const home = homeWithPackManifest();
      for (const branch of ["master", "feat/x"]) {
        const run = await runHookLine(args, branch, home);
        expect(run.hung).toBe(false);
        expect(run.code).toBe(2);
        expect(run.stdout.toString("utf8")).toBe("");
        expect(run.stderr.toString("utf8")).toBe(`${UNREAD_PREFIX}${JSON.stringify(unread)}${UNREAD_SUFFIX}`);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "refuses before the event is read and the manifest is loaded",
    async () => {
      const home = tmpDir("harness-pipe-unread-bare-");
      const run = await runWithSlowReader({
        args: [...HOOK, "codex"],
        stdin: "not json",
        keepStdinOpen: true,
        cwd: home,
        home,
        readerDelayMs: 0,
      });
      expect(run.hung).toBe(false);
      expect(run.code).toBe(2);
      expect(run.stdout.toString("utf8")).toBe("");
      expect(run.stderr.toString("utf8")).toBe(`${UNREAD_PREFIX}["codex"]${UNREAD_SUFFIX}`);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "merge-guard answers them itself as well, in its own name",
    async () => {
      const run = await runHookLine(["pack", "hook", "merge-guard", "--", ...CODEX], "feat/x", homeWithPackManifest());
      expect(run.code).toBe(2);
      expect(run.stdout.toString("utf8")).toBe("");
      expect(run.stderr.toString("utf8")).toBe(
        `${UNREAD_PREFIX.replace("branch-protection", "merge-guard")}${JSON.stringify(CODEX)}${UNREAD_SUFFIX}`,
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "cuts a long list and escapes its control characters, keeping one whole line",
    async () => {
      const hostile = `\n\u001b\u007f\u009b\u202e${"o".repeat(20_000)}`;
      const run = await runHookLine([...HOOK, hostile], "feat/x", homeWithPackManifest());
      expect(run.code).toBe(2);
      const text = run.stderr.toString("utf8");
      expect(text.startsWith(`${UNREAD_PREFIX}["\\n\\u001b\\u007F\\u009B\\u202Eooo`)).toBe(true);
      expect(text).toMatch(/o \[truncated \d+ bytes\]\. A "--"/);
      expect(text.endsWith(UNREAD_SUFFIX)).toBe(true);
      expect(text.indexOf("\n")).toBe(text.length - 1);
      expect(run.stderr.length).toBeLessThan(1024);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a `--` that leaves nothing unread changes nothing: refused on master, allowed on a feature branch",
    async () => {
      const home = homeWithPackManifest();
      const refused = await runHookLine(["--", ...HOOK], "master", home);
      expect(refused.code).toBe(0);
      const envelope = JSON.parse(refused.stdout.toString("utf8")) as { decision: string; reason: string };
      expect(envelope.decision).toBe("block");
      expect(envelope.reason).toContain('on protected branch "master"');
      const allowed = await runHookLine(["--", ...HOOK], "feat/x", home);
      expect(allowed.code).toBe(0);
      expect(allowed.stdout.toString("utf8")).toBe("");
      expect(allowed.stderr.toString("utf8")).toContain("allowing");
    },
    TEST_TIMEOUT_MS,
  );
});

// An empty path option (most often an unset shell variable) would leave the
// hook on the default manifest or the event cwd: it refuses like unread
// arguments do, with exit 2 and one line.
const emptyLine = (flag: string): string =>
  `harness pack hook branch-protection: BLOCK: ${flag} got an empty value (most often an unset shell variable), ` +
  "so no tool call is judged and every one is refused. Ask the operator to correct the hook line.\n";

describe("branch-protection: an empty path option refuses the call", () => {
  it.each<[string, string[], string]>([
    ["--config", [...HOOK, "--config", ""], "--config"],
    ["--config= under codex", [...HOOK, ...CODEX, "--config="], "--config"],
    ["--cwd", [...HOOK, "--cwd", ""], "--cwd"],
    ["--cwd= under codex", [...HOOK, ...CODEX, "--cwd="], "--cwd"],
  ])(
    "%s: exit 2 and one line naming the flag, on a protected and on an unprotected branch",
    async (_name, args, flag) => {
      const home = homeWithPackManifest();
      for (const branch of ["master", "feat/x"]) {
        const run = await runHookLine(args, branch, home);
        expect(run.hung).toBe(false);
        expect(run.code).toBe(2);
        expect(run.stdout.toString("utf8")).toBe("");
        expect(run.stderr.toString("utf8")).toBe(emptyLine(flag));
      }
    },
    TEST_TIMEOUT_MS,
  );

  it.each(["--config", "--cwd"])(
    "%s: refuses before the event is read, with a default manifest that does not declare the pack",
    async (flag) => {
      const home = tmpDir("harness-pipe-empty-bare-");
      fs.writeFileSync(path.join(home, "harness.yaml"), "version: 1\n");
      const run = await runWithSlowReader({
        args: [...HOOK, flag, ""],
        stdin: "not json",
        keepStdinOpen: true,
        cwd: home,
        home,
        readerDelayMs: 0,
      });
      expect(run.hung).toBe(false);
      expect(run.code).toBe(2);
      expect(run.stdout.toString("utf8")).toBe("");
      expect(run.stderr.toString("utf8")).toBe(emptyLine(flag));
    },
    TEST_TIMEOUT_MS,
  );
});

// A line the command-line parser rejects never reaches the hook's action. A
// host reads a usage error's 64 as an allow, so every `pack hook` call that
// fails ends with 2 and says so after the parser's own line.
const HOOK_CALL_FAILED =
  "harness pack hook: BLOCK: the hook did not finish (see above), so no tool call is judged " +
  "and every one is refused. Ask the operator to correct the hook line, or the cause of the error above.\n";

const unknownOption = (name: string): string => `error: unknown option '${name}'\n`;
const missingValue = (flags: string): string => `error: option '${flags}' argument missing\n`;

describe("branch-protection: a hook line the parser rejects refuses the call", () => {
  it.each<[string, string[], string]>([
    ["an unknown option", [...HOOK, "--bogus"], unknownOption("--bogus")],
    ["an unknown option under codex", [...HOOK, ...CODEX, "--bogus"], unknownOption("--bogus")],
    ["--config without a value", [...HOOK, "--config"], missingValue("--config <path>")],
    ["--cwd without a value", [...HOOK, "--cwd"], missingValue("--cwd <path>")],
    ["--project without a value", [...HOOK, "--project"], missingValue("--project <name>")],
    ["--runtime without a value", [...HOOK, "--runtime"], missingValue("--runtime <name>")],
    ["an empty --config next to an unknown option", [...HOOK, "--config", "", "--bogus"], unknownOption("--bogus")],
    ["an unknown option before pack", ["--bogus", ...HOOK], unknownOption("--bogus")],
    ["a value before pack that names a pack subcommand", ["--project", "reseed", ...HOOK], unknownOption("--project")],
    ["an unknown option before hook", ["pack", "--bogus", "hook", "branch-protection"], unknownOption("--bogus")],
    [
      "an unknown option before branch-protection",
      ["pack", "hook", "--bogus", "branch-protection"],
      unknownOption("--bogus"),
    ],
    ["an unknown subcommand", ["pack", "hook", "nosuch"], "error: unknown command 'nosuch'\n"],
    ["an option with a value before pack", ["--config", "/p", ...HOOK], unknownOption("--config")],
    ["an option with a value before hook", ["pack", ...CODEX, "hook", "branch-protection"], unknownOption("--runtime")],
    ["--config with a value before hook", ["pack", "--config", "/p", "hook", "branch-protection"], unknownOption("--config")],
    ["an empty argument before pack", ["", ...HOOK], "error: unknown command ''\n"],
  ])(
    "%s: exit 2, the reason on stderr, on a protected and on an unprotected branch",
    async (_name, args, parserLine) => {
      const home = homeWithPackManifest();
      for (const branch of ["master", "feat/x"]) {
        const run = await runHookLine(args, branch, home);
        expect(run.hung).toBe(false);
        expect(run.code).toBe(2);
        expect(run.stdout.toString("utf8")).toBe("");
        expect(run.stderr.toString("utf8")).toBe(`${parserLine}${HOOK_CALL_FAILED}`);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it.each<[string, string[]]>([
    ["both words as a name and an option value of add mcp", ["add", "mcp", "pack", "--command", "hook", "--bogus"]],
    ["both words as arguments of apply", ["apply", "pack", "hook"]],
    ["both words after another pack subcommand", ["pack", "add", "hook", "--bogus"]],
  ])(
    "%s: a failing call of another command keeps exit 64",
    async (_name, args) => {
      const run = await runHookLine(args, "feat/x", homeWithPackManifest());
      expect(run.code).toBe(64);
      expect(run.stderr.toString("utf8")).not.toContain("harness pack hook: BLOCK");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "an unexpected error of the hook ends with 2 as well, not with 70",
    async () => {
      const home = homeWithPackManifest();
      const run = await runWithSlowReader({
        args: HOOK,
        stdin: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: {} }),
        cwd: tmpDir("harness-pipe-removed-cwd-"),
        removeCwd: true,
        home,
        readerDelayMs: 0,
      });
      expect(run.code).toBe(2);
      expect(run.stdout.toString("utf8")).toBe("");
      const text = run.stderr.toString("utf8");
      expect(text).toContain("uv_cwd");
      expect(text.endsWith(HOOK_CALL_FAILED)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "`pack hook` without a subcommand: exit 2, the help block and the refusal on stderr",
    async () => {
      const run = await runHookLine(["pack", "hook"], "feat/x", homeWithPackManifest());
      expect(run.code).toBe(2);
      expect(run.stdout.toString("utf8")).toBe("");
      const text = run.stderr.toString("utf8");
      expect(text.startsWith("Usage: harness pack hook ")).toBe(true);
      expect(text.endsWith(HOOK_CALL_FAILED)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "keeps the parser's line escaped",
    async () => {
      const run = await runHookLine([...HOOK, "--a\n\u001bb"], "feat/x", homeWithPackManifest());
      expect(run.code).toBe(2);
      expect(run.stderr.toString("utf8")).toBe(`${unknownOption("--a\\u000A\\u001Bb")}${HOOK_CALL_FAILED}`);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "refuses before the event is read and the manifest is loaded",
    async () => {
      const home = tmpDir("harness-pipe-rejected-bare-");
      const run = await runWithSlowReader({
        args: [...HOOK, "--bogus"],
        stdin: "not json",
        keepStdinOpen: true,
        cwd: home,
        home,
        readerDelayMs: 0,
      });
      expect(run.hung).toBe(false);
      expect(run.code).toBe(2);
      expect(run.stdout.toString("utf8")).toBe("");
      expect(run.stderr.toString("utf8")).toBe(`${unknownOption("--bogus")}${HOOK_CALL_FAILED}`);
    },
    TEST_TIMEOUT_MS,
  );

  it.each(["--help", "--version"])(
    "%s on the hook line still prints and ends with 0",
    async (flag) => {
      const run = await runHookLine([...HOOK, flag], "master", homeWithPackManifest());
      expect(run.code).toBe(0);
      expect(run.stdout.toString("utf8")).not.toBe("");
      expect(run.stderr.toString("utf8")).toBe("");
    },
    TEST_TIMEOUT_MS,
  );
});
