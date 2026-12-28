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
import {
  VERSION_PROBE_PROGRAM_NOT_FOUND,
  VERSION_PROBE_PROGRAM_UNSTARTABLE,
} from "../../src/probes/version-probe.js";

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
  ])("$it", async (c) => {
    const script = makeScript(c.body);
    const out = await defaultVersionProbe(c.emptyArgv ? [] : [script, ...c.args]);
    expect(out).toBe(c.want);
  });

  it("answers at once for a program that does not exist, and tells that from a command spawn refuses", async () => {
    const start = Date.now();
    // A program that is simply not there is a missing install, not a probe
    // problem: that is the answer the doctor lines render as "not found".
    expect(await defaultVersionProbe(["definitely-not-a-real-version-bin"])).toBe(
      VERSION_PROBE_PROGRAM_NOT_FOUND,
    );
    expect(await defaultVersionProbe(["/nonexistent-dir-for-harness-tests/bin"])).toBe(
      VERSION_PROBE_PROGRAM_NOT_FOUND,
    );
    // An argv `spawn` itself refuses is a failed probe, not a throw and not a
    // statement about whether the program exists.
    expect(await defaultVersionProbe(["\0"])).toBeNull();
    expect(Date.now() - start).toBeLessThan(1500);
  });

  // A missing program reached through a shell (`sh -c "no-such-bin --version"`) answers with exit 127, which
  // carries no more information than any other non-zero exit of that shell:
  // it stays a plain failed probe, so the doctor line keeps its
  // reduced-environment sentence.
  it.skipIf(process.platform === "win32")(
    "answers null when a shell cannot find the program inside it",
    async () => {
      expect(
        await defaultVersionProbe(["/bin/sh", "-c", "definitely-not-a-real-version-bin --version"]),
      ).toBeNull();
    },
  );

  // ENOENT from `spawn` has two causes, and only one of them is a missing
  // install: an existing script's shebang names an interpreter that does not
  // exist. Telling them apart by looking the program up after the failed
  // start is what lets the doctor line name the real cause; both answers
  // carry no environment sentence, and every other start failure (EACCES:
  // the file exists but may not be executed) stays a failed probe that
  // keeps the sentence.
  it.skipIf(process.platform === "win32").each([
    {
      it: "answers not-found for a program that does not exist",
      make: false,
      shebang: "#!/bin/sh",
      mode: 0o755,
      onPath: false,
      want: "not-found",
    },
    {
      it: "answers unstartable for an existing script whose shebang interpreter is missing",
      make: true,
      shebang: "#!/nonexistent-dir-for-harness-tests/interpreter",
      mode: 0o755,
      onPath: false,
      want: "unstartable",
    },
    {
      it: "answers unstartable for the same script found on the PATH the child got",
      make: true,
      shebang: "#!/nonexistent-dir-for-harness-tests/interpreter",
      mode: 0o755,
      onPath: true,
      want: "unstartable",
    },
    {
      it: "answers unstartable for the same script found in the working directory through an empty PATH entry",
      make: true,
      shebang: "#!/nonexistent-dir-for-harness-tests/interpreter",
      mode: 0o755,
      onPath: true,
      pathEntry: "",
      want: "unstartable",
    },
    {
      it: "answers null on win32, where an installed .cmd shim fails to start the same way",
      make: false,
      shebang: "#!/bin/sh",
      mode: 0o755,
      onPath: false,
      platform: "win32",
      want: null,
    },
    {
      it: "answers null for a file that exists but may not be executed (EACCES)",
      make: true,
      shebang: "#!/bin/sh",
      mode: 0o644,
      onPath: false,
      want: null,
    },
  ])("$it", async (c) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-version-probe-enoent-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const script = path.join(dir, "probe-target");
    if (c.make) {
      fs.writeFileSync(script, `${c.shebang}\necho 1.2.3\n`, "utf8");
      fs.chmodSync(script, c.mode);
    }
    if (c.onPath) {
      const [savedPath, savedCwd] = [process.env.PATH, process.cwd()];
      cleanups.push(() => {
        process.env.PATH = savedPath;
        process.chdir(savedCwd);
      });
      process.env.PATH = `${c.pathEntry ?? dir}:${savedPath ?? ""}`;
      if (c.pathEntry === "") process.chdir(dir);
    }
    if (c.platform !== undefined) {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      cleanups.push(() => Object.defineProperty(process, "platform", platform));
      Object.defineProperty(process, "platform", { ...platform, value: c.platform });
    }
    const out = await defaultVersionProbe([c.onPath ? "probe-target" : script]);
    if (c.want === "not-found") expect(out).toBe(VERSION_PROBE_PROGRAM_NOT_FOUND);
    else if (c.want === "unstartable") expect(out).toBe(VERSION_PROBE_PROGRAM_UNSTARTABLE);
    else expect(out).toBeNull();
  });

  const LIMIT = 64 * 1024;
  const writes = (count: number, char = "v") => `process.stdout.write("${char}".repeat(${count}))`;

  it.each([
    { it: "keeps an output of exactly 64 KiB", code: writes(LIMIT), want: LIMIT },
    { it: "fails an output of one byte more", code: writes(LIMIT + 1), want: null },
    // Three bytes each: 65,535 bytes, then 65,538.
    { it: "counts bytes and keeps the characters", code: writes(21_845, "\u20ac"), want: 21_845, char: "\u20ac" },
    { it: "fails more bytes than 64 KiB in fewer characters", code: writes(21_846, "\u20ac"), want: null },
    {
      it: "fails a command that never stops writing, without waiting for the limit",
      // It ignores the write errors of a closed pipe, so only a kill ends it.
      code: `process.stdout.on("error", () => {}); setInterval(() => process.stdout.write("v".repeat(65536)), 5)`,
      want: null,
    },
  ])("$it", async (c) => {
    const start = Date.now();
    const out = await defaultVersionProbe([process.execPath, "-e", c.code]);
    expect(out).toBe(c.want === null ? null : (c.char ?? "v").repeat(c.want));
    expect(Date.now() - start).toBeLessThan(4000);
  }, 20_000);

  // The command exits at once; what it forked into a session of its own
  // writes into the same pipe a moment later.
  it.skipIf(process.platform === "win32").each([
    { it: "reads output that arrives just after the exit", sh: "echo 1.2.3", want: "1.2.3" },
    { it: "fails output that goes over the limit after the exit", sh: "head -c 70000 /dev/zero", want: null },
  ])("$it", async (c) => {
    const shell = JSON.stringify(["-c", `sleep 0.1; ${c.sh}`]);
    const code = `require("child_process").spawn("/bin/sh", ${shell}, { detached: true, stdio: "inherit" }).unref()`;
    expect(await defaultVersionProbe([process.execPath, "-e", code])).toBe(c.want);
  });

  it.skipIf(process.platform === "win32")(
    "returns the output although a grandchild in its own session holds stdout",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-version-probe-escaped-"));
      const grand = path.join(dir, "grand");
      cleanups.push(() => {
        process.kill(Number(fs.readFileSync(grand, "utf8")), "SIGKILL");
        fs.rmSync(dir, { recursive: true, force: true });
      });
      const code = `const g = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "inherit" }); require("fs").writeFileSync(${JSON.stringify(grand)}, String(g.pid)); g.unref(); console.log("1.2.3")`;
      const start = Date.now();
      expect(await defaultVersionProbe([process.execPath, "-e", code])).toBe("1.2.3");
      expect(Date.now() - start).toBeLessThan(4000);
    },
    20_000,
  );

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
      expect(await defaultVersionProbe([script])).toBeNull();
      const elapsed = Date.now() - start;
      // At the 5s limit the whole group is SIGKILLed, with no grace for a
      // command that ignores SIGTERM, so the trapped grandchild dies with it.
      expect(elapsed).toBeGreaterThanOrEqual(5000 - 400);
      expect(elapsed).toBeLessThan(6500);
      await expectDead(Number(fs.readFileSync(path.join(dir, "pid"), "utf8").trim()));
      await expectDead(Number(fs.readFileSync(path.join(dir, "grand"), "utf8").trim()));
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "ends what a successful command left running in its group",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-version-probe-left-"));
      cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      const script = makeScript(
        `#!/bin/sh\nsleep 600 >/dev/null 2>&1 &\necho $! > '${dir}/grand'\necho 1.2.3\n`,
      );
      expect(await defaultVersionProbe([script])).toBe("1.2.3");
      await expectDead(Number(fs.readFileSync(path.join(dir, "grand"), "utf8").trim()));
    },
  );
});
