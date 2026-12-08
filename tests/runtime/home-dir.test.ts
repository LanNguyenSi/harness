import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  HARNESS_HOME_DIRNAME,
  HARNESS_HOME_ENV,
  HarnessHomeEnvError,
  LEGACY_HARNESS_HOME_DIRNAME,
  _resetLegacyWarningForTests,
  readHarnessHomeEnv,
  resolveHomeDir,
} from "../../src/runtime/home-dir.js";

let tmp: string;

function bufferStream(): { stream: Writable; read: () => string } {
  let buf = "";
  const stream = new Writable({
    write(chunk, _enc, cb): void {
      buf += chunk.toString();
      cb();
    },
  });
  return { stream, read: () => buf };
}

let savedEnv: string | undefined;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-home-dir-"));
  savedEnv = process.env[HARNESS_HOME_ENV];
  delete process.env[HARNESS_HOME_ENV];
  _resetLegacyWarningForTests();
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  if (savedEnv === undefined) delete process.env[HARNESS_HOME_ENV];
  else process.env[HARNESS_HOME_ENV] = savedEnv;
});

describe("resolveHomeDir — precedence", () => {
  it("tier 1: explicit homeDir wins", () => {
    const explicit = path.join(tmp, "explicit");
    fs.mkdirSync(explicit, { recursive: true });
    fs.mkdirSync(path.join(tmp, HARNESS_HOME_DIRNAME), { recursive: true });
    fs.mkdirSync(path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME, "harness.generated"), {
      recursive: true,
    });
    process.env[HARNESS_HOME_ENV] = path.join(tmp, "from-env");
    const result = resolveHomeDir({ homeDir: explicit, userHome: tmp });
    expect(result.path).toBe(explicit);
    expect(result.source).toBe("explicit");
  });

  it("tier 2: $HARNESS_HOME env wins when explicit is unset", () => {
    const envHome = path.join(tmp, "from-env");
    process.env[HARNESS_HOME_ENV] = envHome;
    fs.mkdirSync(path.join(tmp, HARNESS_HOME_DIRNAME), { recursive: true });
    fs.mkdirSync(path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME, "harness.generated"), {
      recursive: true,
    });
    const result = resolveHomeDir({ userHome: tmp });
    expect(result.path).toBe(envHome);
    expect(result.source).toBe("env");
  });

  it("tier 3: existing ~/.harness/ wins over legacy ~/.claude/", () => {
    fs.mkdirSync(path.join(tmp, HARNESS_HOME_DIRNAME), { recursive: true });
    fs.mkdirSync(path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME, "harness.generated"), {
      recursive: true,
    });
    const result = resolveHomeDir({ userHome: tmp });
    expect(result.path).toBe(path.join(tmp, HARNESS_HOME_DIRNAME));
    expect(result.source).toBe("new");
  });

  it("tier 4: falls back to ~/.claude/ when ~/.harness/ does not exist and legacy has harness.yaml", () => {
    fs.mkdirSync(path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME, "harness.yaml"),
      "version: 1\n",
    );
    const stderr = bufferStream();
    const result = resolveHomeDir({ userHome: tmp, stderr: stderr.stream });
    expect(result.path).toBe(path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME));
    expect(result.source).toBe("legacy");
    const warning = stderr.read();
    expect(warning).toMatch(/state still under legacy.*harness migrate-home/);
    // The warning must not name a specific removed-in version: the text
    // outlives any single release, and a stale "removed in vX.Y.Z" tells
    // operators on a legacy install the fallback is already gone in a
    // version they may be running (it is not). Regression guard for the
    // pre-fix "removed in v0.25.0" string (agent-tasks/4fb266a1).
    expect(warning).not.toMatch(/removed in v\d/);
  });

  it("tier 4: falls back to ~/.claude/ when only harness.generated/ exists there", () => {
    fs.mkdirSync(path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME, "harness.generated"), {
      recursive: true,
    });
    const result = resolveHomeDir({ userHome: tmp, stderr: bufferStream().stream });
    expect(result.source).toBe("legacy");
  });

  it("tier 4: deprecation warning fires at most once per process", () => {
    fs.mkdirSync(path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME, "harness.yaml"),
      "version: 1\n",
    );
    const stderr = bufferStream();
    resolveHomeDir({ userHome: tmp, stderr: stderr.stream });
    resolveHomeDir({ userHome: tmp, stderr: stderr.stream });
    resolveHomeDir({ userHome: tmp, stderr: stderr.stream });
    const lines = stderr.read().split("\n").filter((l) => l.includes("state still under legacy"));
    expect(lines).toHaveLength(1);
  });

  it("tier 4: a bare ~/.claude/ without harness state is NOT claimed (would clobber Claude Code's config)", () => {
    // Empty legacy dir or one containing only Claude Code's settings.json
    // must not trigger the legacy fallback, otherwise harness would write
    // its state into a runtime config dir it does not own.
    fs.mkdirSync(path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, LEGACY_HARNESS_HOME_DIRNAME, "settings.json"),
      "{}",
    );
    const result = resolveHomeDir({ userHome: tmp });
    expect(result.source).toBe("default-new");
    expect(result.path).toBe(path.join(tmp, HARNESS_HOME_DIRNAME));
  });

  it("tier 5: create-on-first-use target is ~/.harness/ when nothing exists yet", () => {
    // Neither ~/.harness/ nor ~/.claude/ exists. The resolver returns the
    // ~/.harness/ path without creating it; the caller is responsible for
    // mkdir + writes.
    const result = resolveHomeDir({ userHome: tmp });
    expect(result.path).toBe(path.join(tmp, HARNESS_HOME_DIRNAME));
    expect(result.source).toBe("default-new");
    expect(fs.existsSync(path.join(tmp, HARNESS_HOME_DIRNAME))).toBe(false);
  });

  it("env value beats existing-on-disk: $HARNESS_HOME=/somewhere/else is honored even when ~/.harness/ exists", () => {
    fs.mkdirSync(path.join(tmp, HARNESS_HOME_DIRNAME), { recursive: true });
    const envHome = path.join(tmp, "elsewhere");
    process.env[HARNESS_HOME_ENV] = envHome;
    const result = resolveHomeDir({ userHome: tmp });
    expect(result.path).toBe(envHome);
    expect(result.source).toBe("env");
  });
});

// $HARNESS_HOME must be an absolute path. A relative value resolves against
// the working directory of whichever process reads it (the CLI and the
// blocking hook run in different ones), and a leading "~" is only expanded by
// a shell in an assignment it parses, never in an inherited environment
// value. Both are refused with an error naming the variable and the received
// value (escaped); an empty value counts as unset.
describe("resolveHomeDir — $HARNESS_HOME must be an absolute path", () => {
  function messageOf(value: string): string {
    process.env[HARNESS_HOME_ENV] = value;
    try {
      resolveHomeDir({ userHome: tmp });
    } catch (err) {
      expect(err).toBeInstanceOf(HarnessHomeEnvError);
      expect((err as HarnessHomeEnvError).received).toBe(value);
      return (err as Error).message;
    }
    throw new Error(`resolveHomeDir accepted ${JSON.stringify(value)}`);
  }

  it.each(["state", "./state", "../x", "state/sub", " /padded"])(
    "refuses the relative value %j and says an absolute path is required",
    (value) => {
      const msg = messageOf(value);
      expect(msg).toContain(HARNESS_HOME_ENV);
      expect(msg).toContain(`got "${value}"`);
      expect(msg).toContain("must be an absolute path");
      expect(msg).toContain("relative path");
      expect(msg).not.toContain("leading");
    },
  );

  it.each(["~", "~/x", "~user/x"])("refuses the value %j that starts with ~ and names the missing expansion", (value) => {
    const msg = messageOf(value);
    expect(msg).toContain(HARNESS_HOME_ENV);
    expect(msg).toContain(`got "${value}"`);
    expect(msg).toContain("must be an absolute path");
    expect(msg).toContain('a leading "~" is not expanded');
    expect(msg).not.toContain("relative path");
  });

  it("escapes control characters of the received value in the message", () => {
    const msg = messageOf("rel\u001b[31m\nfake\u202e");
    expect(msg).toContain('got "rel\\u001B[31m\\u000Afake\\u202E"');
    expect(msg).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/);
  });

  it("escapes control characters when the value starts with ~ as well", () => {
    const msg = messageOf("~\u0007x");
    expect(msg).toContain('got "~\\u0007x"');
    expect(msg).not.toContain("\u0007");
  });

  it("the empty string counts as unset: the next tier decides", () => {
    process.env[HARNESS_HOME_ENV] = "";
    const result = resolveHomeDir({ userHome: tmp });
    expect(result).toEqual({ path: path.join(tmp, HARNESS_HOME_DIRNAME), source: "default-new" });
    expect(readHarnessHomeEnv()).toBeNull();
  });

  it("an absolute value is returned exactly as written (no normalisation)", () => {
    for (const value of ["/state", "/state/", "/a/../b", "/a//b/./c"]) {
      process.env[HARNESS_HOME_ENV] = value;
      expect(resolveHomeDir({ userHome: tmp })).toEqual({ path: value, source: "env" });
      expect(readHarnessHomeEnv()).toBe(value);
    }
  });

  // Precedence: an explicit homeDir wins over the env value and never
  // validates it; only when it is absent is the env value read, and only
  // there does an invalid one throw.
  describe("which input wins", () => {
    const explicit = (): string => path.join(tmp, "explicit");

    it("explicit homeDir only: the explicit path", () => {
      expect(resolveHomeDir({ homeDir: explicit(), userHome: tmp })).toEqual({
        path: explicit(),
        source: "explicit",
      });
    });

    it("valid env only: the env path", () => {
      process.env[HARNESS_HOME_ENV] = path.join(tmp, "from-env");
      expect(resolveHomeDir({ userHome: tmp })).toEqual({ path: path.join(tmp, "from-env"), source: "env" });
    });

    it("explicit homeDir and a valid env value: the explicit path wins", () => {
      process.env[HARNESS_HOME_ENV] = path.join(tmp, "from-env");
      expect(resolveHomeDir({ homeDir: explicit(), userHome: tmp }).source).toBe("explicit");
    });

    it("explicit homeDir and an invalid env value: the explicit path wins and the env value is not validated", () => {
      process.env[HARNESS_HOME_ENV] = "relative/state";
      expect(resolveHomeDir({ homeDir: explicit(), userHome: tmp })).toEqual({
        path: explicit(),
        source: "explicit",
      });
    });

    it("an empty explicit homeDir counts as unset, so an invalid env value throws", () => {
      process.env[HARNESS_HOME_ENV] = "relative/state";
      expect(() => resolveHomeDir({ homeDir: "", userHome: tmp })).toThrow(HarnessHomeEnvError);
    });

    it("invalid env value only: throws", () => {
      process.env[HARNESS_HOME_ENV] = "relative/state";
      expect(() => resolveHomeDir({ userHome: tmp })).toThrow(HarnessHomeEnvError);
    });

    it("empty env value only: the filesystem tiers decide", () => {
      process.env[HARNESS_HOME_ENV] = "";
      fs.mkdirSync(path.join(tmp, HARNESS_HOME_DIRNAME), { recursive: true });
      expect(resolveHomeDir({ userHome: tmp }).source).toBe("new");
    });

    it("absent env value only: the filesystem tiers decide", () => {
      delete process.env[HARNESS_HOME_ENV];
      expect(resolveHomeDir({ userHome: tmp }).source).toBe("default-new");
    });
  });
});
