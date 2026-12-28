// The probe environment: ONE function builds the
// environment every `harness doctor` probe child gets, so the projection is a
// single enforcement point instead of a convention each spawn site has to
// remember. Both probe kinds go through it: the MCP health probe
// (`RealMcpProbe` in `src/probes/mcp.ts`) and the version probe
// (`defaultVersionProbe` in `src/cli/index.ts`). The two helper children
// doctor runs for its own health (`npm prefix -g` in
// `src/cli/doctor/npm-bin-path.ts`, and `claude mcp list` through
// `src/cli/doctor/claude-mcp.ts`) get the same projection extended with the
// few names each cannot work without
// (`buildProbeEnvWithNames`, `NPM_PREFIX_CHILD_ENV_NAMES`,
// `CLAUDE_LIST_CHILD_ENV_NAMES`), so no doctor child inherits the operator's
// environment.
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
// to answer a health verb. The list is what a server needs to START.
//
// The list is chosen by name; values are not looked at. A proxy URL or
// `npm_config_registry` reaches the child unchanged, with a user and password
// in it if it holds one. `UV_INDEX_URL` is not on the list.
//
// `NODE_TLS_REJECT_UNAUTHORIZED` is not on the list either: a value exported
// in the operator's shell does not reach the child unless the manifest
// declares it.
//
// A server that needs a withheld variable declares it under its own `env:` in
// the manifest, which is passed through verbatim. `withheldVariableHint` turns
// a failed probe whose output names a withheld variable into a line that names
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
  "SystemDrive",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "ProgramW6432",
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
 * it (a version command). Used by `RealMcpProbe`, by the version probe, and
 * by {@link buildProbeEnvWithNames} (the two doctor helper children), and
 * nothing else; new spawn sites reuse it instead of forwarding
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

/** Names the shell keeps for itself: in an output they are not a missing setting. */
const SHELL_BOOKKEEPING_NAMES: ReadonlySet<string> = new Set(["_", "PWD", "OLDPWD", "SHLVL"]);

const MAX_NAMED = 3;

/**
 * One sentence for a FAILED probe line. When the server's output names
 * variables the probe withheld, the line names them (NAMES ONLY, never a
 * value), at most three, those of the last line first, and says to declare
 * them under the server's `env:`; otherwise it says once that the probe passes
 * a reduced environment. Only called for a failure; a healthy probe says
 * nothing.
 */
export function withheldVariableHint(
  outputText: string,
  withheldNames: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string {
  const flags = platform === "win32" ? "i" : "";
  const patterns = withheldNames
    .filter((name) => !SHELL_BOOKKEEPING_NAMES.has(name))
    .map((name) => ({
      name,
      re: new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(name)}([^A-Za-z0-9_]|$)`, flags),
    }))
    .filter((p) => p.re.test(outputText));
  const named = new Set<string>();
  for (const line of outputText.split("\n").reverse()) {
    for (const { name, re } of patterns) if (re.test(line)) named.add(name);
  }
  if (named.size === 0) return REDUCED_ENVIRONMENT_HINT;
  const list = [...named]
    .slice(0, MAX_NAMED)
    .map((name) => `\`${name}\``)
    .join(", ");
  return (
    `possible cause: this probe passes a reduced environment and does not pass ${list}, ` +
    "named in the server's output; declare what the server needs under this server's `env:`"
  );
}

export const REDUCED_ENVIRONMENT_HINT =
  "the probe passes a reduced environment (a fixed allowlist of variable names, " +
  "plus a declared `env:` for an MCP server); a variable the server needs may be missing";

/**
 * Names a doctor helper child needs ON TOP of {@link PROBE_ENV_ALLOWLIST}.
 * Compared without case on every platform (unlike the allowlist, which only
 * does that on win32): `npm` reads its `npm_config_*` names case
 * insensitively wherever it runs, so a shell that exported
 * `NPM_CONFIG_PREFIX` must not lose it here.
 */
export const NPM_PREFIX_CHILD_ENV_NAMES: readonly string[] = [
  "PREFIX",
  "DESTDIR",
  "npm_config_prefix",
  "npm_config_userconfig",
  "npm_config_globalconfig",
];

/** The one name `claude mcp list` needs on top of the allowlist. */
export const CLAUDE_LIST_CHILD_ENV_NAMES: readonly string[] = ["CLAUDE_CONFIG_DIR"];

/**
 * The environment of a doctor HELPER child (`npm prefix -g`,
 * `claude mcp list`): the same allowlist projection {@link buildProbeEnv}
 * gives a probe, extended with `extraNames` taken from the parent in
 * whatever case the parent spells them. One function for both, so neither
 * spawn site can quietly go back to inheriting `process.env`.
 *
 * An extra name already on the allowlist (`npm_config_prefix`,
 * `npm_config_userconfig`) is simply kept in the parent's own spelling,
 * which is what the case-insensitive match is for.
 *
 * The child environment is built in ONE pass over the parent, in the
 * parent's own key order: `npm` compares duplicate-cased `npm_config_*`
 * names by reading them in order, so a shell that set `NPM_CONFIG_PREFIX`
 * before `npm_config_prefix` must see the same winner in the child as in
 * the shell. Appending the extras after the allowlisted names would
 * reorder them and make npm answer differently under doctor.
 */
export function buildProbeEnvWithNames(
  extraNames: readonly string[],
  opts: BuildProbeEnvOptions = {},
): NodeJS.ProcessEnv {
  const parentEnv = opts.parentEnv ?? process.env;
  const platform = opts.platform ?? process.platform;
  const wanted = new Set(extraNames.map((name) => name.toLowerCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(parentEnv)) {
    if (value === undefined) continue;
    if (probeEnvAllows(name, platform) || wanted.has(name.toLowerCase())) env[name] = value;
  }
  return env;
}

/**
 * The sentence a failed version-command line says (`tools.cli[]`,
 * `tools.mcp[]`, `hooks[]`, `memory.router`). A version command has no
 * declared `env:` behind it, so its child sees the allowlist projection only.
 */
export const VERSION_PROBE_REDUCED_ENV =
  "the version probe runs with a reduced environment (a fixed allowlist of variable names)";

/**
 * The extra clause a `claude mcp list` line carries for a server that failed
 * to connect: doctor ran the list with a reduced environment, so the server
 * the list started inherited a projection of it, and the manifest's `env:` is
 * where a missing name is declared. Because `claude mcp list` starts servers
 * from Claude's own registry, declaring the name is only half the fix: the
 * server must be registered again afterwards to pick it up (the same recipe
 * the not-registered line in `src/cli/doctor/claude-mcp.ts` words).
 */
export const CLAUDE_LIST_FAILED_ENV_HINT =
  "harness doctor started this with a reduced environment (a fixed allowlist of variable names, " +
  "plus `CLAUDE_CONFIG_DIR`), and the server it started inherits it; declare what the server " +
  "needs under that server's `env:` in harness.yaml, then register it again with " +
  "`claude mcp remove --scope user <name>` and `claude mcp add-json --scope user <name> ...`";
