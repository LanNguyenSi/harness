// Direct table for the shared probe-environment builder. Reason this file
// exists next to tests/probes/mcp.test.ts: the win32 name-comparison half
// of the builder's input space cannot be driven through the production
// entry (RealMcpProbe / defaultVersionProbe) from a POSIX lane run, and
// the allowlist's *contents* (what is on the list at all) are a property
// of the list, not of one spawn.
import { describe, expect, it } from "vitest";
import {
  PROBE_ENV_ALLOWLIST,
  buildProbeEnv,
  probeEnvAllows,
  withheldVariableHint,
} from "../../src/probes/probe-env.js";

describe("probeEnvAllows (name comparison)", () => {
  it.each([
    {
      it: "win32 matches an allowlisted name without case",
      platform: "win32" as const,
      name: "pathext",
      want: true,
    },
    {
      it: "win32 matches the canonical spelling too",
      platform: "win32" as const,
      name: "PathExt",
      want: true,
    },
    {
      it: "POSIX is case-sensitive (a lowercase clone of a name is not the name)",
      platform: "linux" as const,
      name: "path",
      want: false,
    },
    {
      it: "POSIX matches the exact name",
      platform: "linux" as const,
      name: "PATH",
      want: true,
    },
    {
      it: "win32 matches an LC_* prefix without case",
      platform: "win32" as const,
      name: "lc_all",
      want: true,
    },
    {
      it: "a name that only looks allowlisted stays withheld",
      platform: "linux" as const,
      name: "PATHOLOGICAL",
      want: false,
    },
  ])("$it", (c) => {
    expect(probeEnvAllows(c.name, c.platform)).toBe(c.want);
  });
});

describe("buildProbeEnv (projection + precedence)", () => {
  it("on win32 a declared name replaces the other spelling instead of adding one", () => {
    const { env } = buildProbeEnv(
      { Path: "/declared" },
      { parentEnv: { PATH: "/parent", HOME: "/h" }, platform: "win32" },
    );
    const spellings = Object.keys(env).filter((k) => k.toLowerCase() === "path");
    expect(spellings).toEqual(["Path"]);
    expect(env["Path"]).toBe("/declared");
    expect(env["HOME"]).toBe("/h");
  });

  it("on win32 the allowlisted spelling passes through unchanged when nothing is declared", () => {
    const { env, withheldNames } = buildProbeEnv(undefined, {
      parentEnv: { Path: "C:\\Windows", SecretToken: "s" },
      platform: "win32",
    });
    expect(env["Path"]).toBe("C:\\Windows");
    expect(Object.keys(env)).not.toContain("SecretToken");
    expect(withheldNames).toContain("SecretToken");
  });

  it("keeps values byte-for-byte and reports exactly the withheld names", () => {
    const { env, withheldNames } = buildProbeEnv(
      { SERVER_URL: "https://example.invalid" },
      { parentEnv: { PATH: "/bin", API_TOKEN: "t", LANG: "en_US.UTF-8" } },
    );
    expect(env).toEqual({
      PATH: "/bin",
      LANG: "en_US.UTF-8",
      SERVER_URL: "https://example.invalid",
    });
    expect(withheldNames).toEqual(["API_TOKEN"]);
  });

  it("a declared name is not reported as withheld when the parent also set it", () => {
    const { env, withheldNames } = buildProbeEnv(
      { API_TOKEN: "declared" },
      { parentEnv: { PATH: "/bin", API_TOKEN: "parent" } },
    );
    expect(env["API_TOKEN"]).toBe("declared");
    expect(withheldNames).toEqual([]);
  });

  it("the list carries the base, toolchain and Windows names and no TLS-kill switch", () => {
    for (const name of [
      "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "TZ", "TMPDIR", "TMP", "TEMP",
      "XDG_CONFIG_HOME", "XDG_CONFIG_DIRS", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_DATA_DIRS",
      "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
      "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy",
      "ALL_PROXY", "all_proxy",
      "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE",
      "NODE_OPTIONS", "NODE_PATH", "NODE_COMPILE_CACHE", "NODE_NO_WARNINGS",
      "NVM_DIR", "VOLTA_HOME", "FNM_DIR", "ASDF_DIR", "PNPM_HOME",
      "COREPACK_HOME", "COREPACK_ROOT",
      "npm_config_cache", "npm_config_prefix", "npm_config_userconfig", "npm_config_registry",
      "UV_CACHE_DIR", "UV_TOOL_DIR", "UV_NATIVE_TLS", "VIRTUAL_ENV",
      "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "DOCKER_CONTEXT",
      "SystemRoot", "ComSpec", "PathExt", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "USERNAME",
      "SystemDrive", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS", "ProgramW6432",
    ]) {
      expect(PROBE_ENV_ALLOWLIST, `expected ${name} on the list`).toContain(name);
    }
    expect(PROBE_ENV_ALLOWLIST).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
    // Credential-shaped names the doctor probe has no reason to forward.
    for (const absent of [
      "API_TOKEN", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "ANTHROPIC_API_KEY", "UV_INDEX_URL",
    ]) {
      expect(PROBE_ENV_ALLOWLIST, `expected ${absent} NOT on the list`).not.toContain(absent);
    }
    // Names nobody asked for: desktop/session hints, node REPL/deprecation
    // toggles, and a uv locator that is not a tool a server needs to start.
    for (const absent of [
      "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE", "XDG_MENU_PREFIX",
      "NODE_REPL_HISTORY", "NODE_PENDING_DEPRECATION", "UV_ROOT",
    ]) {
      expect(PROBE_ENV_ALLOWLIST, `expected ${absent} NOT on the list`).not.toContain(absent);
    }
  });
});

describe("withheldVariableHint", () => {
  const cases: Array<{
    it: string;
    output: string;
    withheld: string[];
    platform?: NodeJS.Platform;
    /** The names the line carries, in its order; empty: the plain sentence. */
    named: string[];
  }> = [
    {
      it: "names the withheld variable the output mentions",
      output: "fatal: OAUTH_REFRESH_TOKEN is required",
      withheld: ["OAUTH_REFRESH_TOKEN"],
      named: ["OAUTH_REFRESH_TOKEN"],
    },
    {
      it: "a shorter name inside a longer one is not named (right and left boundary)",
      output: "fatal: OAUTH_REFRESH_TOKEN is required",
      withheld: ["TOKEN", "OAUTH_REFRESH", "OAUTH_REFRESH_TOKEN"],
      named: ["OAUTH_REFRESH_TOKEN"],
    },
    {
      it: "does not match inside a longer word",
      output: "fatal: MY_API_TOKENISH is required",
      withheld: ["API_TOKEN"],
      named: [],
    },
    {
      it: "does not match at the end of a longer name",
      output: "fatal: MY_API_TOKEN is required",
      withheld: ["API_TOKEN"],
      named: [],
    },
    {
      it: "names every mentioned variable, those of the last line first",
      output: "FIRST_ONE ignored\nSECOND_ONE is not set, nor THIRD_ONE\n",
      withheld: ["FIRST_ONE", "THIRD_ONE", "SECOND_ONE"],
      named: ["THIRD_ONE", "SECOND_ONE", "FIRST_ONE"],
    },
    {
      it: "names at most three",
      output: "A_ONE\nB_TWO\nC_THREE\nD_FOUR",
      withheld: ["A_ONE", "B_TWO", "C_THREE", "D_FOUR"],
      named: ["D_FOUR", "C_THREE", "B_TWO"],
    },
    {
      it: "skips the shell's bookkeeping names",
      output: "at Object._ PWD OLDPWD SHLVL MY_TOKEN",
      withheld: ["_", "PWD", "OLDPWD", "SHLVL", "MY_TOKEN"],
      named: ["MY_TOKEN"],
    },
    {
      it: "says only the reduced-environment sentence when nothing matches",
      output: "connection refused",
      withheld: ["API_TOKEN"],
      named: [],
    },
    {
      it: "says only the reduced-environment sentence on empty output",
      output: "   ",
      withheld: ["API_TOKEN"],
      named: [],
    },
    {
      it: "win32 matches the name without case",
      output: "fatal: oauth_refresh_token is required",
      withheld: ["OAUTH_REFRESH_TOKEN"],
      platform: "win32",
      named: ["OAUTH_REFRESH_TOKEN"],
    },
    {
      it: "POSIX matches the name with its case",
      output: "fatal: oauth_refresh_token is required",
      withheld: ["OAUTH_REFRESH_TOKEN"],
      named: [],
    },
  ];

  it.each(cases)("$it", (c) => {
    const hint = withheldVariableHint(c.output, c.withheld, c.platform ?? "linux");
    if (c.named.length === 0) {
      expect(hint).toMatch(/^the probe passes a reduced environment/);
    } else {
      expect(hint).toMatch(/^possible cause: .*`env:`$/);
      expect([...hint.matchAll(/`([^`]+)`/g)].map((m) => m[1])).toEqual([...c.named, "env:"]);
    }
  });
});
