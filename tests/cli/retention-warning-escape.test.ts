// The retention pruner's default warn sink (direct library callers of
// `pruneRetiredSnapshots`/`pruneDatedBackups` without a `warn` callback)
// prints pruning problems with control characters escaped. Each message
// names a path read from a directory listing or built from one (a live gate
// snapshot beside the target, a backup file), and a file name can carry LF
// or ESC, so an unescaped one could forge a second `warning:` line or write
// terminal escapes to the operator's terminal. Only the DEFAULT sink is
// escaped at the pruner: an injected `warn` callback receives the raw
// message, because its caller may log or return it (that is data, not a
// terminal print). The CLI injects its own sink everywhere, collects the
// raw lines, and escapes them when it prints them through its io.
//
// The default sink writes to the process's real stderr, so the library
// print case runs in a child process importing the BUILT module (the same
// helper the FIFO tests use: `npm run build` runs before `vitest`, like
// CI). The CLI case runs the built CLI in a child too, with a capturing
// stderr: the escaped warning must arrive there and the child's process
// stderr must carry no `warning:` line at all. The raw-value case needs no
// child and asserts in-process. Pattern:
// tests/cli/apply/apply-warning-escape.test.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { pruneDatedBackups } from "../../src/cli/retention.js";
import { distUrl, expectBounded, runChild } from "../_helpers/fifo-child.js";

// Built from escapes only (check:no-raw-control-bytes).
const EVIL = "evil\nwarning: fake\u001b[31m\u001b]8;;x\u0007\u009b";
const ESCAPED = "evil\\u000Awarning: fake\\u001B[31m\\u001B]8;;x\\u0007\\u009B";

const stampOf = (n: number): string => `2026-03-0${n}T08-00-00.000Z`;

let tmpHome: string;
let manifestPath: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-retention-escape-"));
  manifestPath = path.join(tmpHome, "harness.yaml");
  fs.writeFileSync(
    manifestPath,
    yamlStringify({
      version: 1,
      tools: { mcp: [], cli: [], skills: { enabled: [], source_dirs: [] }, builtin: { known: [] } },
      memory: { directories: [] },
      hooks: [],
      policies: [],
    }),
  );
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

/** Six backups (more than RETENTION_KEEP, so pruning reads the directory)
 * plus a live gate snapshot that is not readable JSON, in `dir`: the pair
 * that makes the pruner warn with the snapshot's path. */
function seedSixBackupsAndUnreadableSnapshot(dir: string, targetBase: string): void {
  fs.mkdirSync(dir, { recursive: true });
  for (let n = 1; n <= 6; n++) {
    fs.writeFileSync(path.join(dir, `${targetBase}.bak.${stampOf(n)}`), "old\n");
  }
  fs.writeFileSync(path.join(dir, "harness.gate-disable.2026-03-07T09-00-00.000Z.json"), "{ not json\n");
}

const assertEscapedWarningLine = (printed: string): string => {
  const warningLines = printed.split("\n").filter((line) => line.startsWith("warning:"));
  expect(warningLines).toHaveLength(1);
  const line = warningLines[0]!;
  expect(line).toContain(" the live snapshot ");
  expect(line).toContain(" cannot be read ");
  expect(line).toContain(ESCAPED);
  expect(line).not.toContain("\u001b");
  expect(line).not.toContain("\u0007");
  expect(line).not.toContain("\u009b");
  expect(printed).not.toContain(`\nwarning: fake\u001b[31m`);
  return line;
};

describe("the retention default warn escapes control characters in what it prints", () => {
  it("pruneDatedBackups with no warn callback prints one escaped line to the process stderr", () => {
    const dir = path.join(tmpHome, EVIL);
    seedSixBackupsAndUnreadableSnapshot(dir, "settings.json");
    const run = runChild(
      `import(${JSON.stringify(distUrl("cli/retention.js"))}).then((m) => {` +
        `m.pruneDatedBackups(process.argv[1], "bak");});`,
      [path.join(dir, "settings.json")],
    );
    expectBounded(run);
    assertEscapedWarningLine(run.stderr);
  });

  it("an injected warn callback receives the raw message (escaping is the terminal print only)", () => {
    const dir = path.join(tmpHome, EVIL);
    seedSixBackupsAndUnreadableSnapshot(dir, "settings.json");
    const seen: string[] = [];
    pruneDatedBackups(path.join(dir, "settings.json"), "bak", { warn: (m) => seen.push(m) });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain(EVIL);
    expect(seen[0]).not.toContain("\\u000A");
  });

  it("harness apply --target through the CLI escapes the pruner's warning on its injected stderr and never writes the process stderr", async () => {
    // The target (and so its backups and gate snapshots) sits in a
    // directory whose name carries the payload. The first apply installs
    // the target; then six backups and the unreadable snapshot are seeded,
    // and the second apply writes the seventh backup and prunes, which
    // warns about the snapshot. The child injects a capturing stderr: the
    // pruner's line must arrive there, escaped by the CLI's print, and the
    // child's process stderr must stay free of any `warning:` line.
    const dir = path.join(tmpHome, EVIL);
    const target = path.join(dir, "settings.json");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(target, '{"hand": 1}\n');
    const argvFor = (): string[] => ["apply", "--config", manifestPath, "--target", target, "--force"];
    const childApply = (): ReturnType<typeof runChild> =>
      runChild(
        `import(${JSON.stringify(distUrl("cli/index.js"))}).then((m) => {` +
          `const captured = [];` +
          `m.run({ argv: JSON.parse(process.argv[1]), stdout: () => {}, stderr: (s) => captured.push(s) })` +
          `.then((code) => console.log(JSON.stringify({ code, stderr: captured.join("") })));});`,
        [JSON.stringify(argvFor())],
      );
    const first = childApply();
    expectBounded(first);
    expect((first.value as { code: number }).code).toBe(0);

    seedSixBackupsAndUnreadableSnapshot(dir, "settings.json");
    fs.writeFileSync(target, '{"hand": 2}\n');
    const second = childApply();
    expectBounded(second);
    const done = second.value as { code: number; stderr: string };
    expect(done.code).toBe(0);
    assertEscapedWarningLine(done.stderr);
    expect(second.stderr).not.toContain("warning:");
  });
});
