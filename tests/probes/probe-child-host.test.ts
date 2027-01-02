// A file of its own because these rows need a whole harness process: the
// built CLI or a host script that imports the built probe, signalled from
// outside. Only that shows how the process ends and whether it can end.
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MAIN_JS = path.join(REPO_ROOT, "dist", "cli", "main.js");
const PROBE_URL = pathToFileURL(path.join(REPO_ROOT, "dist", "probes", "mcp.js")).href;

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-probe-host-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A pid the test must not leave behind; killed by number if it still lives. */
function killLater(pidFile: string): void {
  cleanups.unshift(() => {
    try {
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      if (pid > 1) process.kill(pid, "SIGKILL");
    } catch {
      /* never started, or already gone */
    }
  });
}

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A server or command that only SIGKILL ends; it writes its pid when it is up. */
function stubbornScript(dir: string): { command: string[]; pidFile: string } {
  const pidFile = path.join(dir, "pid");
  const script = path.join(dir, "stubborn.js");
  fs.writeFileSync(
    script,
    `for (const s of ["SIGINT", "SIGQUIT", "SIGTERM", "SIGHUP"]) process.on(s, () => {});
process.stdin.resume();
require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => process.exit(0), 60000);
`,
  );
  killLater(pidFile);
  return { command: [process.execPath, script], pidFile };
}

function start(args: string[], dir: string) {
  const child: ChildProcess = spawn(process.execPath, args, {
    // Nothing of the developer's machine: no `claude`, no `npm`, a fresh HOME.
    env: { HOME: dir, PATH: dir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.unshift(() => child.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (d) => (stdout += String(d)));
  child.stderr!.on("data", (d) => (stderr += String(d)));
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal })),
  );
  return { child, ended, stdout: () => stdout, stderr: () => stderr };
}

describe.skipIf(process.platform === "win32")("probe children of a signalled harness", () => {
  function doctorManifest(dir: string, entry: "server" | "version command", command: string[]) {
    const list = JSON.stringify(command);
    const body =
      entry === "server"
        ? `      command: ${list}\n      health: { verb: ping, timeout_ms: 30000 }`
        : `      command: [unused]\n      min_version: "1.0.0"\n      version_command: ${list}`;
    const file = path.join(dir, "harness.yaml");
    fs.writeFileSync(
      file,
      `version: 1\ntools:\n  mcp:\n    - name: stubborn\n${body}\n  builtin:\n    known: []\nhooks: []\npolicies: []\n`,
    );
    return file;
  }

  it.each([
    { signal: "SIGINT" as const, entry: "server" as const },
    { signal: "SIGTERM" as const, entry: "server" as const },
    { signal: "SIGQUIT" as const, entry: "server" as const },
    { signal: "SIGHUP" as const, entry: "version command" as const },
    { signal: "SIGINT" as const, entry: "version command" as const },
  ])("$signal ends `harness doctor` by that signal and kills a hung $entry", async (c) => {
    const dir = tmpDir();
    const { command, pidFile } = stubbornScript(dir);
    const manifest = doctorManifest(dir, c.entry, command);
    const host = start([MAIN_JS, "doctor", "--config", manifest], dir);
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== "", "the child");
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    const sent = Date.now();
    host.child.kill(c.signal);
    expect(await host.ended).toEqual({ code: null, signal: c.signal });
    // Not after the version command's 5s limit, and not after a probe timeout.
    expect(Date.now() - sent).toBeLessThan(3000);
    await until(() => !alive(pid), "the probe child to be gone");
  }, 40_000);

  /**
   * A host that probes `command` through the built library. `atRelease` makes
   * it act while harness releases a probe child. The hook sees a release as a
   * child being taken out of a Set, so it depends on `live` in
   * `src/probes/probe-child.ts` being a Set.
   * - "signal": signals the host itself at the first release.
   * - "next": starts a second probe of `next` at the first release.
   * - "overlap": starts it two immediates after the first release, and signals
   *   the host at the second release, before the first one has finished.
   * - "then-start": signals the host at the first release and then starts the
   *   probe of `next`.
   */
  function libraryHost(dir: string, command: string[], next?: string[]): string {
    const file = path.join(dir, "host.mjs");
    fs.writeFileSync(
      file,
      `const { RealMcpProbe } = await import(${JSON.stringify(PROBE_URL)});
const { ChildProcess } = await import("node:child_process");
const { stat } = await import("node:fs");
const [own, atRelease, signal] = process.argv.slice(2);
let seen = 0;
if (own === "on") process.on(signal, () => { seen += 1; });
if (own === "once") process.once(signal, () => { seen += 1; });
const probe = (command) => new RealMcpProbe().call({
  name: "s", command, enabled: true, health: { verb: "ping", timeout_ms: 30000 },
});
let second;
const startSecond = () => { second = probe(${JSON.stringify(next ?? null)}); };
const remove = Set.prototype.delete;
let releases = 0;
Set.prototype.delete = function (value) {
  const removed = remove.call(this, value);
  if (atRelease && value instanceof ChildProcess) {
    releases += 1;
    const kill = () => process.kill(process.pid, signal);
    if (releases === 1) {
      if (atRelease === "signal" || atRelease === "then-start") kill();
      if (atRelease === "next" || atRelease === "then-start") queueMicrotask(startSecond);
      if (atRelease === "overlap") setImmediate(() => setImmediate(startSecond));
    } else if (releases === 2 && atRelease === "overlap") kill();
  }
  return removed;
};
// Called from an I/O callback: a command that cannot be started is then
// released before the event loop has polled again.
const result = await new Promise((resolve) => stat(".", () => resolve(probe(${JSON.stringify(command)}))));
await second;
process.stdout.write(JSON.stringify({ seen, kind: result.outcome.kind }));
`,
    );
    return file;
  }

  const ERROR_SEEN = '{"seen":1,"kind":"error"}';

  // The SIGQUIT row ends its host by SIGQUIT, which can leave a crash report of
  // `node` on macOS.
  it.each([
    { signal: "SIGINT" as const, own: "none", ends: { code: null, signal: "SIGINT" }, out: "" },
    { signal: "SIGQUIT" as const, own: "none", ends: { code: null, signal: "SIGQUIT" }, out: "" },
    { signal: "SIGHUP" as const, own: "none", ends: { code: null, signal: "SIGHUP" }, out: "" },
    { signal: "SIGINT" as const, own: "on", ends: { code: 0, signal: null }, out: ERROR_SEEN },
    { signal: "SIGINT" as const, own: "once", ends: { code: 0, signal: null }, out: ERROR_SEEN },
  ])("a library host keeps its say over $signal (own listener: $own)", async (c) => {
    const dir = tmpDir();
    const { command, pidFile } = stubbornScript(dir);
    const host = start([libraryHost(dir, command), c.own, "", c.signal], dir);
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== "", "the child");
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    host.child.kill(c.signal);
    expect(await host.ended, host.stderr()).toEqual(c.ends);
    expect(host.stdout()).toBe(c.out);
    await until(() => !alive(pid), "the server to be gone");
  }, 40_000);

  const unstartable = ["/nonexistent/harness-probe"];
  it.each([
    { release: "of a child that ran", at: "signal", command: [process.execPath, "-e", "process.exit(1)"] },
    { release: "of a child that could not be started", at: "signal", command: unstartable },
    { release: "of the later of two children", at: "overlap", command: unstartable, next: unstartable },
    { release: "before a start that throws", at: "then-start", command: unstartable, next: ["\0"] },
  ])("a signal in the release $release ends a library host", async (c) => {
    const dir = tmpDir();
    const host = start([libraryHost(dir, c.command, c.next), "none", c.at, "SIGTERM"], dir);
    expect(await host.ended, host.stderr()).toEqual({ code: null, signal: "SIGTERM" });
    expect(host.stdout()).toBe("");
  }, 30_000);

  it("keeps listening for a child that starts while the last one is released", async () => {
    const dir = tmpDir();
    const { command, pidFile } = stubbornScript(dir);
    const first = [process.execPath, "-e", "process.exit(1)"];
    const host = start([libraryHost(dir, first, command), "none", "next", "SIGTERM"], dir);
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== "", "the child");
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    host.child.kill("SIGTERM");
    expect(await host.ended, host.stderr()).toEqual({ code: null, signal: "SIGTERM" });
    await until(() => !alive(pid), "the second server to be gone");
  }, 40_000);

  it("can end although a grandchild in its own session still holds the pipes", async () => {
    const dir = tmpDir();
    const grand = path.join(dir, "grand");
    killLater(grand);
    const launcher = path.join(dir, "launcher.js");
    fs.writeFileSync(
      launcher,
      `const g = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "inherit" });
require("fs").writeFileSync(${JSON.stringify(grand)}, String(g.pid));
process.exit(1);
`,
    );
    const host = start([libraryHost(dir, [process.execPath, launcher]), "none", "", "SIGINT"], dir);
    expect(await host.ended, host.stderr()).toEqual({ code: 0, signal: null });
    expect(alive(Number(fs.readFileSync(grand, "utf8")))).toBe(true);
  }, 30_000);
});
