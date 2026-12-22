#!/usr/bin/env node
// Opt the binary into reading the operator's real harness home dir
// (`~/.harness/harness.yaml` preferred, `~/.claude/harness.yaml` as
// legacy fallback) when no --config / --home is supplied. The loader
// (`resolvePaths`)
// refuses that fallback unless this flag is set, so tests that forget to
// inject `homeDir` / `generatedDir` fail loudly instead of silently
// reading/writing the operator's runtime dir. Recurring class, two prior
// incidents (v0.21.1 preflight stage + v0.22.0 approveUnderstanding leak)
// are documented in CHANGELOG; this guard catches the next one at write
// time rather than after the fact.
//
// Caveat for future contributors: `resolvePaths` is only safe to call
// from code that runs AFTER this env-var assignment. The call sites today
// are all lazy (inside function bodies), so the import-time ordering does
// not matter; if you add a TOP-LEVEL `resolvePaths()` in any module on
// `index.js`'s import graph, you must either inject explicit
// homeDir/configPath there or hoist this assignment above the import.
process.env["HARNESS_ALLOW_REAL_GENERATED_DIR"] = "1";

import { drainStdio, watchStdio } from "./drain-stdio.js";
import { EX_SOFTWARE } from "./exit-codes.js";
import { run } from "./index.js";

// A verb whose reader has gone (`harness --version | true`) keeps its own exit
// code. The listeners go on before run(): Node 26.15 can emit the EPIPE of a
// synchronous write before the callback below runs, so the listener that
// drainStdio attaches there comes too late. Any other write error on stdout (a
// full disk) is recorded: the output is the result of a verb, so a verb that
// would end with 0 ends with 1. The hook's exit code is its decision and stays.
const stdoutFailure = watchStdio();

const EXIT_OUTPUT_NOT_WRITTEN = 1;

run().then(
  async (code) => {
    // process.exit drops what is still queued for a pipe whose reader is
    // behind, so wait (bounded) for stdout and stderr first.
    await drainStdio();
    // A stream that has already failed does not make drainStdio wait, and its
    // 'error' event may still be pending. A tick lets it arrive; a turn of the
    // event loop (setImmediate) must not be used here, it also delivers a
    // pending SIGXFSZ (a file size limit), which then kills the process.
    await new Promise<void>((resolve) => process.nextTick(resolve));
    const failure = stdoutFailure();
    if (code !== 0 || failure === undefined) process.exit(code);
    process.stderr.write(`harness: could not write to stdout (${failure.message})\n`);
    await drainStdio();
    process.exit(EXIT_OUTPUT_NOT_WRITTEN);
  },
  async (err) => {
    // Without this `.catch()`, an error
    // re-thrown past `run()`'s own top-level catch — today that is only
    // `HermeticSpawnViolationError` (see src/cli/index.ts's `run()` and
    // src/runtime/hermetic-spawn-guard.ts) — would surface as an unhandled
    // rejection with a raw stack trace instead of a formatted message and
    // a clean non-zero exit.
    process.stderr.write(`${(err as Error).message ?? err}\n`);
    await drainStdio();
    process.exit(EX_SOFTWARE);
  },
);
