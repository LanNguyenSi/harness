// Recognises a pull request merge past the repository's rules in one shell
// command: `gh pr merge --admin`, a PUT on the merge endpoint through `gh api`,
// and the `mergePullRequest` mutation through `gh api graphql`.
//
// Protection boundary: this guards against a mistaken or hasty agent that
// writes such a merge openly in a shell call. Not seen, on purpose: a command
// that is hidden or put together (an alias, a script file, the binary, the
// subcommand, the endpoint or the method held only in a variable, text piped
// into a shell), another client than `gh`, and other write routes. A form
// outside the boundary is documented in docs/CLI.md, not parsed here.
//
// The scanner reads the command once and keeps only what decides where a
// simple command starts and ends: separators, quotes, escapes, comments,
// redirections, heredocs and substitutions. Text that a shell parses a second
// time (backticks, `sh -c`, `eval`, a heredoc body with an unquoted delimiter)
// is scanned again one level deeper. The number of levels is bounded, so the
// time stays linear in the length of the command.

export type MergeFinding =
  /** `gh pr merge` with `--admin`. */
  | "admin-merge"
  /** `gh api` with the method PUT on the merge endpoint. */
  | "merge-endpoint"
  /** `gh api graphql` with the `mergePullRequest` mutation. */
  | "merge-mutation"
  /** Nested deeper than the scanner follows, so the command was not read to its end. */
  | "too-deep";

/** Levels of substitution, `sh -c` and `eval` that are followed. */
const MAX_DEPTH = 32;

interface Word {
  /** The text after quote removal; a substitution leaves an empty `$()` or `${}`. */
  text: string;
  /** The text as written. */
  raw: string;
  /** Any part was quoted or escaped, so the word is no reserved word. */
  quoted: boolean;
}

/** The first merge past the rules in a command given as shell text. */
export function findMergeInShellText(text: string): MergeFinding | undefined {
  return guardDepth(() => new Scanner(text, 0).run());
}

/** The first merge past the rules in a command given as an argument vector. */
export function findMergeInArgv(argv: readonly string[]): MergeFinding | undefined {
  return guardDepth(() => judge(argv.map((text) => ({ text, raw: text, quoted: true })), 0));
}

class TooDeep extends Error {}
/** The text ends inside a quote or a substitution: a shell refuses it as well. */
class Unterminated extends Error {}

function guardDepth(scan: () => MergeFinding | undefined): MergeFinding | undefined {
  try {
    return scan();
  } catch (err) {
    if (err instanceof TooDeep) return "too-deep";
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Scanner: shell text to simple commands
// ---------------------------------------------------------------------------

/** What an open bracket of a command list is; `case` stays open until `esac`. */
type Open = "paren" | "arith" | "array" | "case";

interface Heredoc {
  delimiter: string;
  stripTabs: boolean;
  /** An unquoted delimiter: the shell runs the substitutions of the body. */
  expands: boolean;
}

/** Reserved words a command can follow directly. */
const LEADING_WORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{", "}", "coproc"]);

const ANSI_C_ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r" };

class Scanner {
  private pos = 0;
  private found: MergeFinding | undefined;

  constructor(
    private readonly src: string,
    private depth: number,
  ) {
    if (depth > MAX_DEPTH) throw new TooDeep();
  }

  run(): MergeFinding | undefined {
    return this.untilUnterminated(() => this.list(false));
  }

  /** The substitutions of a heredoc body; everything else in it is text. */
  runBody(): MergeFinding | undefined {
    return this.untilUnterminated(() => void this.quotedText(undefined));
  }

  private untilUnterminated(scan: () => void): MergeFinding | undefined {
    try {
      scan();
      return this.found;
    } catch (err) {
      // `list` has returned at the end of an earlier line that merges; the
      // shell runs nothing of the line that does not end.
      if (err instanceof Unterminated) return undefined;
      throw err;
    }
  }

  private record(finding: MergeFinding | undefined): void {
    this.found ??= finding;
  }

  private nested<T>(scan: () => T): T {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) throw new TooDeep();
    const result = scan();
    this.depth -= 1;
    return result;
  }

  /**
   * A command list: up to the end of the text, or up to the `)` that closes
   * the substitution it stands in.
   */
  private list(inSubstitution: boolean): void {
    const src = this.src;
    const open: Open[] = [];
    let heredocs: Heredoc[] = [];
    let words: Word[] = [];
    let word: { start: number; text: string; quoted: boolean } | undefined;
    /** What the next word is, when it follows a redirection operator. */
    let target: "file" | Omit<Heredoc, "delimiter" | "expands"> | undefined;

    const append = (text: string, quoted: boolean, start: number): void => {
      word ??= { start, text: "", quoted: false };
      word.text += text;
      word.quoted ||= quoted;
    };
    const endWord = (): void => {
      if (word === undefined) return;
      const done: Word = { text: word.text, raw: src.slice(word.start, this.pos), quoted: word.quoted };
      word = undefined;
      if (target !== undefined) {
        if (target !== "file") heredocs.push({ ...target, delimiter: done.text, expands: !done.quoted });
        target = undefined;
        return;
      }
      if (words.length === 0 && !done.quoted) {
        if (LEADING_WORDS.has(done.text)) return;
        if (done.text === "case" && open.at(-1) !== "array") open.push("case");
        if (done.text === "esac" && open.at(-1) === "case") open.pop();
      }
      words.push(done);
      // `function name { command; }`: the body starts after the name.
      if (words.length === 2 && words[0]?.text === "function") words = [];
    };
    const endCommand = (): void => {
      endWord();
      target = undefined;
      if (words.length > 0 && open.at(-1) !== "array") this.record(judge(words, this.depth));
      words = [];
    };

    while (this.pos < src.length) {
      const start = this.pos;
      const c = src.charAt(start);
      switch (c) {
        case " ":
        case "\t":
          endWord();
          this.pos += 1;
          break;
        case "\n":
          endCommand();
          this.pos += 1;
          for (const heredoc of heredocs) this.heredocBody(heredoc, inSubstitution);
          heredocs = [];
          if (!inSubstitution && this.found !== undefined) return;
          break;
        case ";":
        case "|":
          endCommand();
          this.pos += 1;
          break;
        case "&":
          if (src.charAt(start + 1) === ">") {
            endWord();
          } else {
            endCommand();
          }
          this.pos += 1;
          break;
        case "(": {
          const array = word !== undefined && !word.quoted && word.text.endsWith("=");
          const arith = src.charAt(start - 1) === "(" || open.at(-1) === "arith";
          endCommand();
          open.push(array ? "array" : arith ? "arith" : "paren");
          this.pos += 1;
          break;
        }
        case ")":
          endCommand();
          this.pos += 1;
          if (open.length === 0 && inSubstitution) return;
          // In a `case` the bracket ends a pattern, and the `case` stays open.
          if (open.at(-1) !== "case") open.pop();
          break;
        case "<":
        case ">": {
          if (src.charAt(start + 1) === "(") {
            this.pos += 2;
            this.nested(() => this.list(true));
            append("$()", false, start);
            break;
          }
          // `2>file`: the digits name a descriptor and are no argument.
          if (word !== undefined && !word.quoted && /^\d+$/.test(word.text)) word = undefined;
          endWord();
          if (src.startsWith("<<", start) && open.at(-1) !== "arith") {
            const stripTabs = src.charAt(start + 2) === "-";
            this.pos += stripTabs ? 3 : 2;
            // In `<<<text` the third bracket makes the target a plain word again.
            target = { stripTabs };
            break;
          }
          this.pos += 1;
          if (/[<>&|]/.test(src.charAt(this.pos))) this.pos += 1;
          target = "file";
          break;
        }
        case "#":
          if (word === undefined) {
            const end = src.indexOf("\n", start);
            this.pos = end === -1 ? src.length : end;
          } else {
            append(c, false, start);
            this.pos += 1;
          }
          break;
        case "\\":
          this.pos += 2;
          if (src.charAt(start + 1) !== "\n") append(src.charAt(start + 1), true, start);
          break;
        case "'":
          append(this.singleQuoted(), true, start);
          break;
        case '"':
          this.pos += 1;
          append(this.quotedText('"'), true, start);
          break;
        case "`":
          append(this.backticks(false), false, start);
          break;
        case "$":
          if (src.charAt(start + 1) === "'") {
            append(this.ansiQuoted(), true, start);
          } else if (src.charAt(start + 1) === '"') {
            this.pos += 1;
          } else {
            append(this.dollar(false), false, start);
          }
          break;
        default:
          append(c, false, start);
          this.pos += 1;
      }
    }
    if (inSubstitution) throw new Unterminated();
    endCommand();
  }

  /** `'...'`, from its opening quote. */
  private singleQuoted(): string {
    const end = this.src.indexOf("'", this.pos + 1);
    if (end === -1) throw new Unterminated();
    const text = this.src.slice(this.pos + 1, end);
    this.pos = end + 1;
    return text;
  }

  /** `$'...'`, from its dollar sign. */
  private ansiQuoted(): string {
    let text = "";
    this.pos += 2;
    for (;;) {
      const c = this.src.charAt(this.pos);
      if (c === "") throw new Unterminated();
      this.pos += 1;
      if (c === "'") return text;
      if (c === "\\") {
        const escaped = this.src.charAt(this.pos);
        text += ANSI_C_ESCAPES[escaped] ?? escaped;
        this.pos += 1;
      } else {
        text += c;
      }
    }
  }

  /** The inside of `"..."` up to the closing quote, or a heredoc body up to its end. */
  private quotedText(end: '"' | undefined): string {
    let text = "";
    while (this.pos < this.src.length) {
      const c = this.src.charAt(this.pos);
      if (c === end) {
        this.pos += 1;
        return text;
      }
      if (c === "$") {
        text += this.dollar(true);
      } else if (c === "`") {
        text += this.backticks(true);
      } else if (c === "\\") {
        const escaped = this.src.charAt(this.pos + 1);
        if (escaped !== "\n") text += '$`"\\'.includes(escaped) ? escaped : c + escaped;
        this.pos += 2;
      } else {
        text += c;
        this.pos += 1;
      }
    }
    if (end !== undefined) throw new Unterminated();
    return text;
  }

  /** An expansion, from its dollar sign. `$NAME` stays as written. */
  private dollar(inQuotes: boolean): string {
    const next = this.src.charAt(this.pos + 1);
    if (next === "(") {
      this.pos += 2;
      this.nested(() => this.list(true));
      return "$()";
    }
    if (next === "{") {
      this.pos += 2;
      this.nested(() => this.parameter(inQuotes));
      return "${}";
    }
    this.pos += 1;
    return "$";
  }

  /** The inside of `${...}`, up to its closing brace. */
  private parameter(inQuotes: boolean): void {
    while (this.pos < this.src.length) {
      const c = this.src.charAt(this.pos);
      if (c === "$") this.dollar(inQuotes);
      else if (c === "`") this.backticks(inQuotes);
      // In double quotes zsh takes a single quote as text and bash pairs it; `'"'` ends only in bash.
      else if (c === "'" && (!inQuotes || this.src.startsWith(`'"'`, this.pos))) this.singleQuoted();
      else {
        this.pos += c === "\\" ? 2 : 1;
        if (c === '"') this.quotedText('"');
        if (c === "}") return;
      }
    }
    throw new Unterminated();
  }

  /** An old-style substitution, from its opening backtick. */
  private backticks(inQuotes: boolean): string {
    let inner = "";
    this.pos += 1;
    for (;;) {
      const c = this.src.charAt(this.pos);
      if (c === "") throw new Unterminated();
      this.pos += 1;
      if (c === "`") break;
      if (c === "\\") {
        const escaped = this.src.charAt(this.pos);
        inner += (inQuotes ? '$`\\"' : "$`\\").includes(escaped) ? escaped : c + escaped;
        this.pos += 1;
      } else {
        inner += c;
      }
    }
    this.record(new Scanner(inner, this.depth + 1).run());
    return "$()";
  }

  /** Skip one heredoc body, from the start of its first line. */
  private heredocBody(heredoc: Heredoc, inSubstitution: boolean): void {
    const src = this.src;
    const start = this.pos;
    let end = src.length;
    this.pos = src.length;
    /** A backslash joined text of the line before, so this line ends no body. */
    let joined = false;
    for (let at = start; at < src.length; ) {
      const newline = src.indexOf("\n", at);
      const lineEnd = newline === -1 ? src.length : newline;
      let from = at;
      if (heredoc.stripTabs) while (src.charAt(from) === "\t") from += 1;
      if (!joined && src.startsWith(heredoc.delimiter, from)) {
        const after = from + heredoc.delimiter.length;
        // bash also ends the body at `EOF)` when the bracket closes the substitution.
        if (after === lineEnd || (inSubstitution && src.charAt(after) === ")")) {
          end = at;
          this.pos = after;
          break;
        }
      }
      let backslashes = 0;
      while (src.charAt(lineEnd - 1 - backslashes) === "\\") backslashes += 1;
      joined = heredoc.expands && backslashes % 2 === 1 && (joined || lineEnd - from > 1);
      at = lineEnd + 1;
    }
    // A further heredoc of the same line starts behind the delimiter's line end.
    if (src.charAt(this.pos) === "\n") this.pos += 1;
    if (heredoc.expands) this.record(new Scanner(src.slice(start, end), this.depth + 1).runBody());
  }
}

// ---------------------------------------------------------------------------
// Simple commands
// ---------------------------------------------------------------------------

/** The options of a command that take a value, and the arguments it reads before the command it runs. */
interface ValueOptions {
  short: string;
  long: readonly string[];
  operands?: number;
}

const PREFIXES: ReadonlyMap<string, ValueOptions> = new Map([
  ["env", { short: "uCP", long: ["unset", "chdir"] }],
  ["command", { short: "", long: [] }],
  ["exec", { short: "a", long: [] }],
  ["nohup", { short: "", long: [] }],
  ["time", { short: "fo", long: ["format", "output"] }],
  ["timeout", { short: "ks", long: ["kill-after", "signal"], operands: 1 }],
  ["nice", { short: "n", long: ["adjustment"] }],
  [
    "sudo",
    {
      short: "CDghpRrTtUu",
      long: ["close-from", "chdir", "group", "host", "prompt", "chroot", "role", "command-timeout", "type", "other-user", "user"],
    },
  ],
  [
    "xargs",
    {
      short: "adEIJLnPRSs",
      long: ["arg-file", "delimiter", "max-lines", "max-args", "max-procs", "max-chars", "process-slot-var"],
    },
  ],
]);

const SHELLS = new Set(["sh", "bash", "zsh"]);
const SHELL_OPTIONS: ValueOptions = { short: "oO", long: [] };
const SHELL_FILE_OPTIONS = new Set(["--rcfile", "--init-file"]);

/** `env -S text`: env splits the text into the command it runs. */
const ENV_SPLIT_STRING = /^(?:-[^-uCPS]*S|--split-string(?:=|$))(.*)$/s;

const ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;

/** Whether an option word takes the word after it as its value. */
function takesNextWord(option: string, options: ValueOptions): boolean {
  if (option.startsWith("--")) return options.long.includes(option.slice(2));
  // The first letter that takes a value takes the rest of the word, if any.
  for (let i = 1; i < option.length; i += 1) {
    if (options.short.includes(option.charAt(i))) return i === option.length - 1;
  }
  return false;
}

/** The finding of one simple command, behind its assignments and prefixes. */
function judge(words: readonly Word[], depth: number): MergeFinding | undefined {
  const text = (i: number): string => words[i]?.text ?? "";
  const rescan = (first: string, from: number): MergeFinding | undefined =>
    new Scanner([first, ...words.slice(from).map((w) => w.text)].join(" "), depth + 1).run();

  let i = 0;
  for (;;) {
    while (ASSIGNMENT.test(text(i))) i += 1;
    if (i >= words.length) return undefined;
    const name = text(i).slice(text(i).lastIndexOf("/") + 1);
    i += 1;
    if (name === "gh") return judgeGh(words.slice(i));
    if (name === "eval") return rescan("", text(i) === "--" ? i + 1 : i);
    if (SHELLS.has(name)) return judgeShell(words, i, depth);
    const prefix = PREFIXES.get(name);
    if (prefix === undefined) return undefined;
    while (text(i).startsWith("-")) {
      const option = text(i);
      i += 1;
      if (option === "--") break;
      const split = name === "env" ? ENV_SPLIT_STRING.exec(option) : null;
      if (split !== null) return rescan(split[1] ?? "", i);
      if (takesNextWord(option, prefix)) i += 1;
    }
    i += prefix.operands ?? 0;
    // `time` is a reserved word too: `time { command; }`, `time ! command`.
    if (name === "time") while (LEADING_WORDS.has(text(i))) i += 1;
  }
}

/** `sh [options] -c text`: the text is the first word that is no option. */
function judgeShell(words: readonly Word[], from: number, depth: number): MergeFinding | undefined {
  let runsText = false;
  let i = from;
  for (; i < words.length; i += 1) {
    const option = words[i]?.text ?? "";
    if (!/^[-+]./.test(option)) break;
    if (/^-[A-Za-z]*c/.test(option)) runsText = true;
    if (SHELL_FILE_OPTIONS.has(option) || takesNextWord(option, SHELL_OPTIONS)) i += 1;
  }
  const command = words[i];
  return runsText && command !== undefined ? new Scanner(command.text, depth + 1).run() : undefined;
}

// ---------------------------------------------------------------------------
// gh
// ---------------------------------------------------------------------------

const MERGE_OPTIONS: ValueOptions = {
  short: "AbFtR",
  long: ["author-email", "body", "body-file", "subject", "repo", "match-head-commit"],
};
const API_OPTIONS: ValueOptions = {
  short: "HfFqtpX",
  long: ["header", "raw-field", "field", "jq", "template", "preview", "method", "input", "hostname", "cache"],
};

interface GhOption {
  /** Without dashes. */
  name: string;
  value: string | undefined;
  /** The word that holds the value, as written. */
  raw: string;
}

/**
 * Find a subcommand the way gh does: an option in front of it without `=`
 * takes the next word, and every word that names no subcommand is an argument
 * of the last one found.
 */
function subcommand(args: readonly Word[], path: readonly string[]): Word[] | undefined {
  const rest: Word[] = [];
  let found = 0;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as Word;
    if (found === path.length) return rest.concat(args.slice(i));
    if (arg.text === "--") return undefined;
    if (arg.text.startsWith("-")) {
      rest.push(arg);
      const next = args[i + 1];
      if (next !== undefined && !arg.text.includes("=") && (arg.text.startsWith("--") || arg.text.length === 2)) {
        rest.push(next);
        i += 1;
      }
    } else if (arg.text === path[found]) {
      found += 1;
    } else {
      return undefined;
    }
  }
  return found === path.length ? rest : undefined;
}

/** Options and operands the way gh reads them; everything behind `--` is an operand. */
function readOptions(args: readonly Word[], options: ValueOptions): { options: GhOption[]; operands: string[] } {
  const read: GhOption[] = [];
  const operands: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const { text, raw } = args[i] as Word;
    if (text === "--") {
      for (i += 1; i < args.length; i += 1) operands.push((args[i] as Word).text);
    } else if (text.startsWith("--")) {
      const equals = text.indexOf("=");
      const name = text.slice(2, equals === -1 ? undefined : equals);
      if (equals === -1 && options.long.includes(name)) {
        i += 1;
        read.push({ name, value: args[i]?.text, raw: args[i]?.raw ?? "" });
      } else {
        read.push({ name, value: equals === -1 ? undefined : text.slice(equals + 1), raw });
      }
    } else if (text.startsWith("-") && text.length > 1) {
      let at = 1;
      while (at < text.length && !options.short.includes(text.charAt(at))) at += 1;
      if (at === text.length) continue;
      const name = text.charAt(at);
      const attached = text.slice(at + 1);
      if (attached.length > 0) {
        read.push({ name, value: attached.replace(/^=/, ""), raw });
      } else {
        i += 1;
        read.push({ name, value: args[i]?.text, raw: args[i]?.raw ?? "" });
      }
    } else {
      operands.push(text);
    }
  }
  return { options: read, operands };
}

function judgeGh(args: readonly Word[]): MergeFinding | undefined {
  const merge = subcommand(args, ["pr", "merge"]);
  if (merge !== undefined) {
    const admin = readOptions(merge, MERGE_OPTIONS).options.some(
      (o) => o.name === "admin" && !/^(?:0|f|false)$/i.test(o.value ?? ""),
    );
    return admin ? "admin-merge" : undefined;
  }
  const api = subcommand(args, ["api"]);
  if (api === undefined) return undefined;
  const { options, operands } = readOptions(api, API_OPTIONS);
  // Without the query and empty segments, so slashes at the ends do not count.
  const endpoint = (operands[0] ?? "").replace(/[?#].*$/s, "").split("/").filter((s) => s !== "");
  if (endpoint.at(-1) === "graphql" && !endpoint.includes("repos")) {
    const mutation = options.some(
      // As written too: the usual multi-line form is a heredoc in a substitution.
      (o) => ["f", "F", "raw-field", "field"].includes(o.name) && `${o.value ?? ""}\n${o.raw}`.includes("mergePullRequest"),
    );
    return mutation ? "merge-mutation" : undefined;
  }
  const method = options.filter((o) => o.name === "X" || o.name === "method").at(-1)?.value;
  return method?.toUpperCase() === "PUT" && isMergeEndpoint(endpoint) ? "merge-endpoint" : undefined;
}

/**
 * `.../repos/<owner>/<repo>/pulls/<number>/merge`, also with owner and
 * repository in one variable, or `.../repositories/<id>/pulls/<number>/merge`.
 * What stands in front (scheme, host, `api/v3`) is not looked at.
 */
function isMergeEndpoint(segments: readonly string[]): boolean {
  const pulls = segments.length - 3;
  if (segments[pulls] !== "pulls" || segments[pulls + 2] !== "merge") return false;
  return segments[pulls - 3] === "repos" || segments[pulls - 2] === "repos" || segments[pulls - 2] === "repositories";
}
