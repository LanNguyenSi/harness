// `harness pack hook merge-guard`: PreToolUse blocker for the `merge-guard`
// policy pack.
//
// Reads the shell command of the runtime's PreToolUse event and refuses it when
// it merges a pull request past the repository's rules: `gh pr merge --admin`,
// or a direct call of the merge endpoint. What counts is decided in one place,
// src/runtime/merge-command.ts, which also names the protection boundary.
//
// Fail directions: an event that cannot be read, and a shell call whose command
// cannot be read, are refused. The manifest is loaded only for a recognised
// command, to honour `enabled: false`, so an ordinary shell call never depends
// on it; one that does not load refuses the recognised command. The loader's
// message is not repeated: the agent reads this output, and the message names
// commands that write a manifest without this pack. The pack's `config.ux`
// replaces the agent-facing text of a recognised merge.

import { PACK_NAME } from "../../policy-packs/builtin/merge-guard.js";
import { renderAgentFacing } from "../../runtime/agent-facing.js";
import { findMergeInArgv, findMergeInShellText, type MergeFinding } from "../../runtime/merge-command.js";
import { expandToolNameAliases } from "../../runtime/tool-name-aliases.js";
import { type Manifest } from "../../schema/index.js";
import { type LoaderOptions } from "../loader.js";
import { loadManifestOrInjected, parseConfigUx, pickString } from "./hook-bootstrap.js";
import { openHookGate, type HookGateOptions, type HookGateResult } from "./hook-gate.js";

export interface PackHookMergeGuardOptions extends LoaderOptions, HookGateOptions {
  /** Inject a manifest (test). */
  manifest?: Manifest;
}

const FOUND: Readonly<Record<MergeFinding, string>> = {
  "admin-merge": "it merges a pull request with administrator rights, past the rules of the repository",
  "merge-endpoint": "it merges a pull request by a direct call of the merge endpoint",
  "merge-mutation": "it merges a pull request by a direct call of the merge mutation",
  "too-deep": "it is nested too deep to be judged",
};

type Command = string | string[];

/** The object in one input field; a string is read as JSON text. */
function inputFields(input: unknown): Record<string, unknown> {
  let value = input;
  if (typeof input === "string") {
    try {
      value = JSON.parse(input);
    } catch {
      return {};
    }
  }
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/**
 * Every command of the event: `command` or `cmd` under tool_input, raw_input
 * or input, as shell text or as an argument vector. Undefined when one is
 * neither, or when a shell call (or a call without a tool name) has none.
 */
function readCommands(event: Record<string, unknown>): Command[] | undefined {
  const commands: Command[] = [];
  for (const holder of ["tool_input", "raw_input", "input"]) {
    const fields = inputFields(event[holder]);
    for (const value of [fields["command"], fields["cmd"]]) {
      if (value === undefined || value === null) continue;
      if (typeof value === "string") commands.push(value);
      else if (Array.isArray(value) && value.every((v): v is string => typeof v === "string")) commands.push(value);
      else return undefined;
    }
  }
  const tool = pickString(event["tool_name"], event["tool"]);
  const isShellCall = tool === undefined || expandToolNameAliases("Bash").includes(tool);
  return commands.length === 0 && isShellCall ? undefined : commands;
}

function findMerge(commands: readonly Command[]): MergeFinding | undefined {
  for (const command of commands) {
    const finding = typeof command === "string" ? findMergeInShellText(command) : findMergeInArgv(command);
    if (finding !== undefined) return finding;
  }
  return undefined;
}

export async function runPackHookMergeGuardCli(opts: PackHookMergeGuardOptions = {}): Promise<HookGateResult> {
  const gate = openHookGate(PACK_NAME, opts);
  const refused = gate.refuseHookLine({ "--config": opts.configPath });
  if (refused !== undefined) return refused;
  const read = await gate.readEvent();
  if (read.kind === "refused") return read.result;

  const commands = readCommands(read.event);
  if (commands === undefined) {
    const detail = "the event names no shell command that can be read";
    return await gate.block(detail, `merge-guard: refusing the tool call: ${detail}, so it cannot be judged.`);
  }
  const finding = findMerge(commands);
  if (finding === undefined) return gate.allow("no merge past the rules, allowing");

  let manifest: Manifest;
  try {
    ({ manifest } = loadManifestOrInjected(opts, opts.manifest));
  } catch {
    const detail = "the harness manifest could not be loaded, and the operator has to repair it";
    return await gate.block(
      `${FOUND[finding]}; ${detail}`,
      `merge-guard: refusing this command: ${FOUND[finding]}. Such a merge needs the operator: stop and ask. Also, ${detail}.`,
    );
  }
  const pack = manifest.policy_packs.find((p) => p.name === PACK_NAME);
  if (!pack) return gate.allow(`pack "${PACK_NAME}" not declared in manifest, allowing`);
  if (!pack.enabled) return gate.allow(`pack "${PACK_NAME}" is enabled:false, allowing`);
  // A command that was not read to its end keeps the fixed sentence.
  if (finding === "too-deep") {
    return await gate.block(
      FOUND[finding],
      `merge-guard: refusing this command: ${FOUND[finding]}. A merge past the rules of the repository needs the operator.`,
    );
  }
  const ux = parseConfigUx(pack.config["ux"], gate.stderr, "harness pack hook merge-guard");
  return await gate.block(
    FOUND[finding],
    ux !== undefined
      ? renderAgentFacing(ux, {})
      : `merge-guard: refusing this command: ${FOUND[finding]}. Such a merge needs the operator: stop and ask.`,
  );
}
