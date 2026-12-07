// An apply whose target write fails after the target backup was taken still
// prints the backup prune's retention warning through the CLI's own injected
// stderr (the warning is printed as it happens, not from the result the
// failed call never returns), and never through the process stderr. The
// write failure is a mock of `node:fs` whose `renameSync` refuses the target
// while `renameFails` is set (a spy on the module namespace is not possible
// in ESM).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { EX_OK } from "../../../src/cli/exit-codes.js";
import { run } from "../../../src/cli/index.js";

const hoisted = vi.hoisted(() => ({ failRenameTo: null as string | null }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync = (from: import("node:fs").PathLike, to: import("node:fs").PathLike): void => {
    if (hoisted.failRenameTo !== null && String(to) === hoisted.failRenameTo) {
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    }
    actual.renameSync(from, to);
  };
  return { ...actual, renameSync, default: { ...actual, renameSync } };
});

const stampOf = (n: number): string => `2026-03-0${n}T08-00-00.000Z`;

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-apply-warn-throw-"));
});

afterEach(() => {
  hoisted.failRenameTo = null;
  vi.restoreAllMocks();
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("apply --target: a write failure after the backup keeps the backup prune's warning", () => {
  it("prints the warning on the injected stderr before the failure, and not on the process stderr", async () => {
    const manifestPath = path.join(tmpHome, "harness.yaml");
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
    const dir = path.join(tmpHome, "cfg");
    fs.mkdirSync(dir);
    const target = path.join(dir, "settings.json");
    fs.writeFileSync(target, '{"hand": 1}\n');
    const argv = ["apply", "--config", manifestPath, "--target", target, "--force"];
    const capture = async (): Promise<{ stderr: string; thrown: unknown; code: number | undefined }> => {
      let stderr = "";
      try {
        const code = await run({ argv, stdout: () => {}, stderr: (s) => { stderr += s; } });
        return { stderr, thrown: undefined, code };
      } catch (err) {
        return { stderr, thrown: err, code: undefined };
      }
    };
    expect((await capture()).code).toBe(EX_OK);
    for (let n = 1; n <= 6; n++) fs.writeFileSync(path.join(dir, `settings.json.bak.${stampOf(n)}`), "old\n");
    fs.writeFileSync(path.join(dir, "harness.gate-disable.2026-03-07T09-00-00.000Z.json"), "{ not json\n");
    fs.writeFileSync(target, '{"hand": 2}\n');
    hoisted.failRenameTo = target;

    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let out: { stderr: string; thrown: unknown; code: number | undefined };
    try {
      out = await capture();
    } finally {
      spy.mockRestore();
    }
    // The apply did not succeed ...
    expect(out.code === EX_OK).toBe(false);
    // ... and the prune's warning is on the injected stderr all the same.
    const lines = out.stderr.split("\n").filter((l) => l.startsWith("warning:"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("no backup was removed");
    expect(spy).not.toHaveBeenCalled();
  });
});
