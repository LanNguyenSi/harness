// Every HarnessExitError site that repeats an operator-, argv- or
// file-supplied value escapes that value with escapeControlCharsForDisplay at
// its own site, so a value carrying an LF (plus ESC and a RLO override) cannot
// break an exit line or forge terminal escapes. Each test below drives a real
// CLI route whose message interpolates such a value, and asserts the printed
// line is escape-free (no raw control char reaches stderr) and stayed a single
// line, with the value rendered as its visible \uXXXX form. The formatter
// formatValidationErrors escapes each schema issue's path and message, and the
// three formatNameList helpers escape each file-supplied name. Returned library
// values stay raw: the escape is display-only. The sites that wrap a library
// error into a `HarnessExitError` around the value it repeats (the gate group,
// uninstall, the pack remove lists, the git-ref and ref-parse lines, adopt's
// JSON refusal, the override-layer refusal) live in
// exit-error-wrapped-sites-escape.test.ts, the three manifest-validation
// re-raises in manifest-validation-escape.test.ts, and the two errors that
// reach run()'s unexpected-error branch unwrapped in
// unexpected-error-escape.test.ts.
//
// Every control character in these inputs is built from a JS escape, never a
// raw byte (check:no-raw-control-bytes).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli/index.js";
import { remove } from "../../src/cli/remove/index.js";
import { add } from "../../src/cli/add/index.js";
import { migrateHome } from "../../src/cli/migrate-home/index.js";
import { formatValidationErrors } from "../../src/io/validate-before-write.js";
import { HarnessExitError } from "../../src/cli/exit-codes.js";

// A single path/argv segment carrying BEL, an LF, ESC and a RLO override.
const RAW = "ev\u0007il\nfake\u001b[31m\u202e";
// The same value after escapeControlCharsForDisplay (upper-case hex escapes).
const ESC = "ev\\u0007il\\u000Afake\\u001B[31m\\u202E";

const MANIFEST = "version: 1\nhooks: []\npolicies: []\ntools:\n  builtin: { known: [] }\n";

interface Out {
  stderr: string;
  stdout: string;
  code: number;
}

async function exec(argv: string[]): Promise<Out> {
  let stderr = "";
  let stdout = "";
  const code = await run({
    argv,
    stdout: (s: string) => {
      stdout += s;
    },
    stderr: (s: string) => {
      stderr += s;
    },
  });
  return { stderr, stdout, code };
}

function noRaw(text: string): void {
  for (const ch of ["\u0007", "\u001b", "\u202e"]) {
    expect(text).not.toContain(ch);
  }
  // No output line starts with the forged text: a site that escaped every
  // control character of the payload EXCEPT its LF would print the rest of the
  // value (`fake` plus the rendered ESC) as a line of its own, which the raw
  // scan above cannot see. This is the residual the per-site escapes close.
  for (const line of text.split("\n")) {
    expect(line.startsWith("fake")).toBe(false);
  }
}

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "harness-exit-sites-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("loader.ts exit messages escape the file path and the read/YAML error", () => {
  it("not-found escapes the path segment's LF (not-found site :148)", async () => {
    const r = await exec(["validate", "--config", path.join(tmp, RAW, "harness.yaml")]);
    expect(r.code).toBe(66);
    expect(r.stderr).toContain(ESC);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
    expect(r.stderr.startsWith("manifest not found: ")).toBe(true);
  });

  it("could-not-be-read escapes the fs error that names the path (:153)", async () => {
    const dir = path.join(tmp, RAW);
    fs.mkdirSync(dir);
    const r = await exec(["validate", "--config", dir]);
    expect(r.code).toBe(66);
    expect(r.stderr).toContain("could not be read:");
    expect(r.stderr).toContain(ESC);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("not-valid-YAML escapes the path and the YAML error (:161)", async () => {
    const file = path.join(tmp, RAW + ".yaml");
    fs.writeFileSync(file, "version: a: b\n");
    const r = await exec(["validate", "--config", file]);
    expect(r.code).toBe(66);
    expect(r.stderr).toContain("is not valid YAML (");
    expect(r.stderr).toContain(ESC);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });
});

describe("add / remove / apply / adopt / init not-found escape the target path", () => {
  it("harness add escapes the missing target (:52)", async () => {
    const r = await exec(["add", "mcp", "m", "--command", "c", "--config", path.join(tmp, RAW + ".yaml")]);
    expect(r.code).toBe(66);
    expect(r.stderr).toContain(ESC);
    expect(r.stderr).toContain("; run `harness init` first");
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("harness remove escapes the missing target (:52)", async () => {
    const r = await exec(["remove", "hook", "h", "--config", path.join(tmp, RAW + ".yaml")]);
    expect(r.code).toBe(66);
    expect(r.stderr).toContain(ESC);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("harness adopt escapes the missing manifest (:126)", async () => {
    const settings = path.join(tmp, "settings.json");
    fs.writeFileSync(settings, "{}");
    const r = await exec(["adopt", settings, "--config", path.join(tmp, RAW + ".yaml")]);
    expect(r.code).toBe(66);
    expect(r.stderr).toContain(ESC);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("harness adopt escapes the missing settings file (:132)", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    fs.writeFileSync(manifest, MANIFEST);
    const r = await exec(["adopt", path.join(tmp, RAW + ".json"), "--config", manifest]);
    expect(r.code).toBe(66);
    expect(r.stderr).toContain("cannot adopt: file does not exist:");
    expect(r.stderr).toContain(ESC);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("harness apply escapes the manifest-not-found path (:802)", async () => {
    const r = await exec(["apply", "--config", path.join(tmp, RAW + ".yaml"), "--target", path.join(tmp, "t.json")]);
    expect(r.code).toBe(66);
    expect(r.stderr).toContain(ESC);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });
});

describe("remove unknown type, not-found entry and the available-name list escape argv / file values", () => {
  it("unknown remove type escapes the argv type (register.ts:25)", async () => {
    const r = await exec(["remove", RAW, "name", "--config", path.join(tmp, "harness.yaml")]);
    expect(r.code).toBe(64);
    expect(r.stderr).toContain(`unknown remove type "${ESC}"`);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("a file-supplied available entry name escapes its LF (remove/index.ts formatNameList)", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    // The mcp key is a YAML double-quoted scalar; the file holds the literal
    // \n, \u0007 and \u202E escape sequences, which YAML decodes into a raw
    // LF, BEL and RLO inside the parsed key name.
    fs.writeFileSync(manifest, 'version: 1\ntools:\n  mcp:\n    - { name: "evil\\n\\u0007\\u202Efake", command: "x" }\n');
    const r = await exec(["remove", "mcp", "nosuch", "--config", manifest]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("evil\\u000A\\u0007\\u202Efake");
    noRaw(r.stderr);
    // Header line + the (escaped) entry line + trailing newline: the entry's
    // control characters did not add a line.
    expect(r.stderr.split("\n")).toHaveLength(3);
    expect(r.stderr.split("\n")[1]).toBe("  - evil\\u000A\\u0007\\u202Efake");
  });

  it("the argv name in the not-found entry message escapes (remove/index.ts:63)", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    fs.writeFileSync(manifest, MANIFEST);
    const r = await exec(["remove", "hook", RAW, "--config", manifest]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`hook entry "${ESC}" not found.`);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(3);
  });
});

describe("register-inspect-group unknown pillar and list category escape argv", () => {
  it("describe escapes an unknown --pillar (:43)", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    fs.writeFileSync(manifest, MANIFEST);
    const r = await exec(["describe", "--pillar", RAW, "--config", manifest]);
    expect(r.code).toBe(64);
    expect(r.stderr).toContain(`unknown pillar "${ESC}"`);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("list escapes an unknown category (:184)", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    fs.writeFileSync(manifest, MANIFEST);
    const r = await exec(["list", RAW, "--config", manifest]);
    expect(r.code).toBe(64);
    expect(r.stderr).toContain(`unknown list category "${ESC}"`);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });
});

describe("formatValidationErrors escapes each schema issue's path and message", () => {
  it("escapes control characters inside a path and a message, one entry per line", () => {
    const s = formatValidationErrors([
      { path: "hooks.\u0007evil", message: "bad \u001b char\nwith LF" },
    ]);
    expect(s).toBe("  hooks.\\u0007evil: bad \\u001B char\\u000Awith LF");
  });

  it("keeps one entry per line: the joining newline between entries survives", () => {
    const s = formatValidationErrors([
      { path: "a", message: "one" },
      { path: "b", message: "two" },
    ]);
    expect(s.split("\n")).toHaveLength(2);
  });

  it("a file-supplied schema-error path reaches the CLI escaped (add schema gate)", async () => {
    // The manifest's mcp key carries an LF, BEL and RLO (YAML escapes), and its
    // empty value fails the schema, so a validation issue is reported at a path
    // that embeds the key name; the formatter escapes the path and message.
    // A top-level key carrying an LF, BEL and RLO (YAML escapes). The strict
    // schema rejects it with "Unrecognized key: <name>", so the file-supplied
    // key name reaches the issue message; the formatter escapes it.
    const manifest = path.join(tmp, "harness.yaml");
    fs.writeFileSync(manifest, 'version: 1\n"evil\\n\\u0007\\u202Efake": 1\n');
    const r = await exec(["add", "mcp", "newmcp", "--command", "c", "--config", manifest]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("fails schema validation:");
    expect(r.stderr).toContain('Unrecognized key: "evil\\u000A\\u0007\\u202Efake"');
    noRaw(r.stderr);
  });
});

describe("the escape helpers keep the shared assertions honest", () => {
  it("noRaw rejects a raw control character and a forged second line", () => {
    expect(() => noRaw("header\n\u0007forged")).toThrow();
    expect(() => noRaw("a\u0007b")).toThrow();
    expect(() => noRaw("a\u001bb")).toThrow();
    expect(() => noRaw("a\u202eb")).toThrow();
    // The forged line alone (every character printable, because only the LF
    // escaped the site's escape): the second half of the guard is what fails.
    expect(() => noRaw("header\nfake\\u001B[31m")).toThrow();
    expect(() => noRaw("header\n  - fine\n")).not.toThrow();
  });
});

describe("harness apply --target escapes the target path", () => {
  it("target-not-a-regular-file escapes the target (:966)", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    fs.writeFileSync(manifest, MANIFEST);
    const dir = path.join(tmp, RAW);
    fs.mkdirSync(dir);
    const r = await exec(["apply", "--config", manifest, "--target", dir]);
    expect(r.code).toBe(66);
    expect(r.stderr).toContain("exists but is not a regular file");
    expect(r.stderr).toContain(ESC);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("cannot --merge escapes the target and the parse error (:976)", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    fs.writeFileSync(manifest, MANIFEST);
    const target = path.join(tmp, RAW + ".json");
    fs.writeFileSync(target, "not json\n");
    const r = await exec(["apply", "--config", manifest, "--target", target, "--merge"]);
    expect(r.code).toBe(66);
    expect(r.stderr).toContain("cannot --merge into");
    expect(r.stderr).toContain(ESC);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });
});

describe("harness diff escapes paths and the git-ref", () => {
  it("not-a-git-work-tree escapes the directory (:42)", async () => {
    const dir = path.join(tmp, RAW);
    fs.mkdirSync(dir);
    const manifest = path.join(dir, "harness.yaml");
    fs.writeFileSync(manifest, MANIFEST);
    const r = await exec(["diff", "--since", "HEAD", "--config", manifest]);
    expect(r.code).toBe(69);
    expect(r.stderr).toContain(ESC);
    noRaw(r.stderr);
    expect(r.stderr.split("\n")).toHaveLength(2);
  });

  it("diff --since-apply with no .last-apply escapes the path (:304)", async () => {
    const dir = path.join(tmp, RAW);
    fs.mkdirSync(dir);
    const manifest = path.join(dir, "harness.yaml");
    fs.writeFileSync(manifest, MANIFEST);
    const r = await exec(["diff", "--since-apply", "--config", manifest]);
    expect(r.code).toBe(66);
    expect(r.stderr).toContain(ESC);
    noRaw(r.stderr);
  });
});

describe("migrate-home escapes the created path when mkdir fails", () => {
  it("the failed-to-create message escapes the user-home path", () => {
    const home = path.join(tmp, RAW);
    fs.mkdirSync(home);
    fs.mkdirSync(path.join(home, ".claude"));
    fs.writeFileSync(path.join(home, ".claude", "harness.yaml"), MANIFEST);
    // A file at the new-root name makes the recursive mkdir throw; the error
    // text and newPath both carry the payload.
    fs.writeFileSync(path.join(home, ".harness"), "blocker\n");
    let err: unknown;
    try {
      migrateHome({ apply: true, userHome: home, stdout: { write: () => {} } as never, stderr: { write: () => {} } as never });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HarnessExitError);
    const msg = (err as HarnessExitError).message;
    expect(msg).toContain("failed to create ");
    expect(msg).toContain(ESC);
    noRaw(msg);
    // The message is a single line (no forged second line).
    expect(msg.split("\n")).toHaveLength(1);
  });
});

describe("the escape is display-only: returned library values keep the raw bytes", () => {
  it("remove() returns the entry name raw while its not-found message escapes", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    // A hook entry whose name carries a raw control character.
    fs.writeFileSync(manifest, 'version: 1\nhooks: [{ name: "ev\u0007il", command: "c" }]\n');
    // Success path: the declared hook is removed and returned with its raw name.
    const result = await remove("hook", "ev\u0007il", { configPath: manifest });
    expect(result.name).toBe("ev\u0007il");
    expect(result.applied).toBe(true);
  });

  it("add() returns the target path raw", async () => {
    const manifest = path.join(tmp, "harness.yaml");
    fs.writeFileSync(manifest, MANIFEST);
    const result = await add(
      { type: "hook", entry: { name: "h", command: "c", event: "PreToolUse", blocking: false } },
      { configPath: manifest, dryRun: true },
    );
    expect(result.path).toBe(path.resolve(manifest));
  });
});
