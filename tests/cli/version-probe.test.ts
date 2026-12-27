// `defaultVersionProbe` (src/cli/index.ts) is the version command
// `harness doctor` runs (wired in `register-inspect-group.ts`). Its own
// contract (stdout capture, argv fidelity, a 5s limit that also ends a
// hung command's whole process group, and the reduced environment the child
// runs with) is not reachable through the doctor tests, which inject a fake
// probe. The reduced-environment half is pinned through `doctor` itself in
// tests/cli/doctor.test.ts; this file covers the probe's own behaviour.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultVersionProbe } from "../../src/cli/index.js";

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function makeScript(contents: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-version-probe-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "version.sh");
  fs.writeFileSync(file, contents, "utf8");
  fs.chmodSync(file, 0o755);
  return file;
}

// Poll until the pid is gone (ESRCH). A process killed by the group SIGKILL
// can be a not-yet-reaped zombie for a moment after it dies, during which
// signal 0 still succeeds; only an ESRCH proves it is gone.
async function expectDead(pid: number): Promise<void> {
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
      throw err;
    }
    if (Date.now() >= deadline) {
      throw new Error(`pid ${pid} is still alive after the version probe returned`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("defaultVersionProbe", () => {
  it.each([
    {
      it: "returns the trimmed stdout of a successful command",
      body: `#!/bin/sh\necho "  1.2.3  "\n`,
      args: [] as string[],
      want: "1.2.3",
    },
    {
      it: "passes every argv token through without shell interpretation",
      body: `#!/bin/sh\necho "$1"\n`,
      args: ["--version; echo pwned"],
      want: "--version; echo pwned",
    },
    {
      it: "returns null when the command exits non-zero",
      body: `#!/bin/sh\necho 1.2.3\nexit 4\n`,
      args: [] as string[],
      want: null,
    },
    {
      it: "returns null for an empty argv",
      body: `#!/bin/sh\nexit 0\n`,
      args: [] as string[],
      want: null,
      emptyArgv: true,
    },
  ])("$it", (c) => {
    const script = makeScript(c.body);
    const out = defaultVersionProbe(c.emptyArgv ? [] : [script, ...c.args]);
    expect(out).toBe(c.want);
  });

  it("answers at once for a command that cannot be started", () => {
    const start = Date.now();
    expect(defaultVersionProbe(["definitely-not-a-real-version-bin"])).toBeNull();
    expect(Date.now() - start).toBeLessThan(1500);
  });

  it.skipIf(process.platform === "win32")("answers null when the temp directory is missing", () => {
    const script = makeScript("#!/bin/sh\necho 1.2.3\n");
    const before = process.env.TMPDIR;
    process.env.TMPDIR = path.join(path.dirname(script), "missing");
    try {
      expect(defaultVersionProbe([script])).toBeNull();
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
  });

  // POSIX only: the group kill is the POSIX path; win32 has no process
  // groups and no detach.
  it.skipIf(process.platform === "win32")(
    "ends a version command that hangs and its trapped grandchild within its limit",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-version-probe-hang-"));
      cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      const script = path.join(dir, "hang.sh");
      fs.writeFileSync(
        script,
        `#!/bin/sh
( trap '' TERM; exec sleep 600 ) &
echo $! > '${dir}/grand'
echo $$ > '${dir}/pid'
trap '' TERM
sleep 600
`,
        "utf8",
      );
      fs.chmodSync(script, 0o755);
      const start = Date.now();
      expect(defaultVersionProbe([script])).toBeNull();
      const elapsed = Date.now() - start;
      // The 5s limit fires SIGKILL on the direct child, and the group is
      // SIGKILLed after the call, so the trapped grandchild dies with the
      // run, never waiting on the command itself.
      expect(elapsed).toBeGreaterThanOrEqual(5000 - 400);
      expect(elapsed).toBeLessThan(12_000);
      await expectDead(Number(fs.readFileSync(path.join(dir, "pid"), "utf8").trim()));
      await expectDead(Number(fs.readFileSync(path.join(dir, "grand"), "utf8").trim()));
    },
    30_000,
  );
});
