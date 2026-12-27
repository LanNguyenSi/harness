// The probe environment: ONE function builds the
// environment every `harness doctor` child gets, so the projection is a
// single enforcement point instead of a convention each spawn site has to
// remember. Both probe kinds go through it: the MCP health probe
// (`RealMcpProbe` in `src/probes/mcp.ts`) and the version probe
// (`defaultVersionProbe` in `src/cli/index.ts`).
//
// What the child sees:
//   - the names on PROBE_ENV_ALLOWLIST that are SET in the parent;
//   - for an MCP server, its declared `env:` as well, which wins over a
//     same-named parent entry (the same precedence `harness apply` gives a
//     declared `env` in `src/cli/apply/generate-settings.ts`);
//   - nothing else. A name outside the list never reaches the child, in
//     either direction: neither its name nor its value.
//
// Why a fixed list instead of inheriting `process.env`: doctor starts every
// enabled MCP server and every declared version command, and an operator's
// shell carries credentials (`*_TOKEN`, `*_KEY`, provider SDK variables) the
// probe has no business handing to a server binary that is only being asked
// to answer a health verb. The list is what a server needs to START and
// nothing that carries a secret by convention. `NODE_TLS_REJECT_UNAUTHORIZED`
// is deliberately NOT on the list: a manifest must not be able to make a
// probed server skip TLS verification through whatever the operator's shell
// happens to export.
//
// A server that genuinely needs a withheld variable declares it under its own
// `env:` in the manifest: that declaration is passed through verbatim, so the
// probe sees the runtime the operator gets. `withheldVariableHint` turns a
// failed probe whose stderr names a withheld variable into a line that names
// the variable and points at that escape hatch.

/**
 * The fixed list of parent environment names a probe child may inherit.
 * Entries are matched exactly (case-insensitively on Windows, where the
 * OS compares environment names without case). `LC_*` is the one prefix:
 * every locale category variable, not a literal name.
 */
export const PROBE_ENV_ALLOWLIST: readonly string[] = [
  // Base shell / identity / locale / temp.
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  // The XDG base directories.
  "XDG_CONFIG_HOME",
  "XDG_CONFIG_DIRS",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_DATA_DIRS",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  // Proxies, both cases (lowercase is what most curl/Node tooling reads,
  // uppercase is what most shells export).
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
  "ALL_PROXY",
  "all_proxy",
  // TLS trust the server may need to reach its backend at all.
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  // Node itself. Deliberately NOT `NODE_TLS_REJECT_UNAUTHORIZED`.
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_COMPILE_CACHE",
  "NODE_NO_WARNINGS",
  // Version managers and package runners an MCP `command:` is often shimmed
  // through (npx / uvx resolve the real binary through them).
  "NVM_DIR",
  "NVM_BIN",
  "NVM_INC",
  "VOLTA_HOME",
  "FNM_DIR",
  "FNM_MULTISHELL_PATH",
  "FNM_CONFIG_DIR",
  "FNM_NODE_DIST_MIRROR",
  "FNM_LOGLEVEL",
  "ASDF_DIR",
  "ASDF_DATA_DIR",
  "ASDF_CONFIG_FILE",
  "ASDF_DEFAULT_TOOL_VERSIONS_FILENAME",
  "PNPM_HOME",
  "COREPACK_HOME",
  "COREPACK_ENABLE_DOWNLOAD_PROMPT",
  "COREPACK_ENABLE_STRICT",
  "COREPACK_DEFAULT_TO_LATEST",
  "COREPACK_ROOT",
  // The four npm_config names a node-installed server needs to find its
  // cache, prefix, userconfig and registry.
  "npm_config_cache",
  "npm_config_prefix",
  "npm_config_userconfig",
  "npm_config_registry",
  // uv and virtualenvs (a python MCP server resolves its interpreter
  // through these).
  "UV_CACHE_DIR",
  "UV_PYTHON",
  "UV_PYTHON_INSTALL_DIR",
  "UV_PYTHON_DOWNLOADS",
  "UV_TOOL_DIR",
  "UV_NATIVE_TLS",
  "UV_INDEX_URL",
  "VIRTUAL_ENV",
  // Docker socket / context locators.
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_CERT_PATH",
  "DOCKER_TLS_VERIFY",
  // Windows system names. Compared without case on win32 (see
  // probeEnvAllows), so one canonical spelling each.
  "SystemRoot",
  "windir",
  "ComSpec",
  "PathExt",
  "APPDATA",
  "LOCALAPPDATA",
  "ALLUSERSPROFILE",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "USERNAME",
  "PUBLIC",
];

const LC_PREFIX = "LC_";

/** True when `name` is on PROBE_ENV_ALLOWLIST (or an `LC_*` locale name). */
export function probeEnvAllows(name: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") {
    const lower = name.toLowerCase();
    if (lower.startsWith(LC_PREFIX.toLowerCase())) return true;
    return PROBE_ENV_ALLOWLIST.some((allowed) => allowed.toLowerCase() === lower);
  }
  if (name.startsWith(LC_PREFIX)) return true;
  return PROBE_ENV_ALLOWLIST.includes(name);
}

export interface BuildProbeEnvOptions {
  /** The environment to project. Defaults to `process.env` (the production parent). */
  parentEnv?: NodeJS.ProcessEnv;
  /** Platform used for name comparison; win32 compares without case. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

export interface ProbeEnvBuild {
  /** The environment to hand to the child. */
  env: NodeJS.ProcessEnv;
  /**
   * Names set in the parent that did NOT reach the child (not allowlisted,
   * and not supplied by the declared env either). Feeds
   * {@link withheldVariableHint}.
   */
  withheldNames: string[];
}

/**
 * THE probe-environment builder: project `parentEnv` onto
 * PROBE_ENV_ALLOWLIST and overlay the server's declared `env` (which
 * wins). `declaredEnv` is `undefined` for a probe with no server behind
 * it (a version command). Used by `RealMcpProbe` and by the version probe
 * and nothing else; new spawn sites reuse it instead of forwarding
 * `process.env`.
 *
 * On win32 the overlay is deduplicated case-insensitively, so a declared
 * `Path` replaces the allowlisted `PATH` instead of adding a second
 * spelling of it (Node would pass both through to a child whose names
 * Windows then compares without case).
 */
export function buildProbeEnv(
  declaredEnv?: Readonly<Record<string, string>>,
  opts: BuildProbeEnvOptions = {},
): ProbeEnvBuild {
  const parentEnv = opts.parentEnv ?? process.env;
  const platform = opts.platform ?? process.platform;
  const env: NodeJS.ProcessEnv = {};
  const withheldNames: string[] = [];
  for (const [name, value] of Object.entries(parentEnv)) {
    if (value === undefined) continue;
    if (probeEnvAllows(name, platform)) env[name] = value;
    else withheldNames.push(name);
  }
  if (declaredEnv) {
    for (const [name, value] of Object.entries(declaredEnv)) {
      env[name] = value;
      if (platform === "win32") {
        const lower = name.toLowerCase();
        for (const kept of Object.keys(env)) {
          if (kept !== name && kept.toLowerCase() === lower) delete env[kept];
        }
      }
      const dropped = withheldNames.filter(
        (w) => (platform === "win32" ? w.toLowerCase() === name.toLowerCase() : w === name),
      );
      for (const w of dropped) withheldNames.splice(withheldNames.indexOf(w), 1);
    }
  }
  return { env, withheldNames };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * One sentence for a FAILED probe line. When the child's stderr names a
 * variable the probe withheld, the line names that variable (NAME ONLY,
 * never its value) and says to declare it under the server's `env:`;
 * otherwise it says once that the probe passes a reduced environment.
 * Only called for a failure; a healthy probe says nothing.
 *
 * Longest withheld name wins, so stderr mentioning `API_TOKEN` is reported
 * as `API_TOKEN`, not as a shorter withheld name contained in it.
 */
export function withheldVariableHint(
  stderrText: string,
  withheldNames: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = stderrText.trim();
  if (trimmed.length === 0) {
    return REDUCED_ENVIRONMENT_HINT;
  }
  const candidates = [...new Set(withheldNames)].sort((a, b) => b.length - a.length);
  for (const name of candidates) {
    const flags = platform === "win32" ? "i" : "";
    const re = new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(name)}([^A-Za-z0-9_]|$)`, flags);
    if (re.test(trimmed)) {
      return (
        `likely cause: this probe passes a reduced environment and does not pass ` +
        `\`${name}\`, which the server's output names; declare it under this server's \`env:\``
      );
    }
  }
  return REDUCED_ENVIRONMENT_HINT;
}

export const REDUCED_ENVIRONMENT_HINT =
  "the probe passes a reduced environment (a fixed allowlist of variable names, " +
  "plus a declared `env:` for an MCP server); a variable the server needs may be missing";
