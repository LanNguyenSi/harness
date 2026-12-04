import { describe, expect, it } from "vitest";
import {
  escapeControlCharsForDisplay,
  escapeControlCharsPerLineForDisplay,
} from "../../src/io/display-text.js";

// Every control character in these inputs is built from a `\u` escape,
// never a raw byte (ci.yml's check:no-raw-control-bytes). The expected
// outputs are written as escaped backslashes: "\\u000A" in this source
// is the six characters backslash-u-0-0-0-A.
describe("escapeControlCharsForDisplay", () => {
  it("renders each control character class as its visible \\uXXXX escape", () => {
    expect(escapeControlCharsForDisplay("a\nb")).toBe("a\\u000Ab");
    expect(escapeControlCharsForDisplay("a\rb")).toBe("a\\u000Db");
    expect(escapeControlCharsForDisplay("a\tb")).toBe("a\\u0009b");
    expect(escapeControlCharsForDisplay("a\u001b[31mb")).toBe("a\\u001B[31mb");
    expect(escapeControlCharsForDisplay("a\u0000b")).toBe("a\\u0000b");
    expect(escapeControlCharsForDisplay("a\u007fb")).toBe("a\\u007Fb");
    expect(escapeControlCharsForDisplay("a\u0085b")).toBe("a\\u0085b");
    expect(escapeControlCharsForDisplay("a\u009bb")).toBe("a\\u009Bb");
  });

  it("pins both range ends: the last control character is escaped, the first one outside is not", () => {
    expect(escapeControlCharsForDisplay("\u001f")).toBe("\\u001F");
    expect(escapeControlCharsForDisplay("\u009f")).toBe("\\u009F");
    expect(escapeControlCharsForDisplay("\u0080")).toBe("\\u0080");
    expect(escapeControlCharsForDisplay("\u0020")).toBe(" ");
    expect(escapeControlCharsForDisplay("\u00a0")).toBe("\u00a0");
  });

  it("escapes every control character of a run, in order, in one pass", () => {
    // The exact forge shape the CLI test pins: a newline that would open
    // a second line plus an escape sequence that would colorize it.
    expect(escapeControlCharsForDisplay("\nwarning: fake\u001b[31m")).toBe(
      "\\u000Awarning: fake\\u001B[31m",
    );
  });

  it("passes printable ASCII, non-ASCII letters, emoji and backslashes through unchanged", () => {
    expect(escapeControlCharsForDisplay("plain warning text [ok]")).toBe(
      "plain warning text [ok]",
    );
    expect(escapeControlCharsForDisplay("ä")).toBe("ä");
    expect(escapeControlCharsForDisplay("warning: ⚠️ hook")).toBe("warning: ⚠️ hook");
    expect(escapeControlCharsForDisplay("back\\slash \\u0041 already")).toBe(
      "back\\slash \\u0041 already",
    );
  });

  it("keeps an empty string empty and an escaped-looking sequence literal", () => {
    expect(escapeControlCharsForDisplay("")).toBe("");
    // A six-character \u0041 typed by the manifest stays six characters;
    // the helper never interprets, only renders.
    expect(escapeControlCharsForDisplay("\\u0041")).toBe("\\u0041");
  });

  // Bidi and line-separator class. Every character is written as a `\u`
  // escape in this source, never as a raw character.
  it("renders each bidi mark, embedding, override, isolate and line separator as a visible escape", () => {
    expect(escapeControlCharsForDisplay("a\u200Eb")).toBe("a\\u200Eb");
    expect(escapeControlCharsForDisplay("a\u200Fb")).toBe("a\\u200Fb");
    expect(escapeControlCharsForDisplay("a\u2028b")).toBe("a\\u2028b");
    expect(escapeControlCharsForDisplay("a\u2029b")).toBe("a\\u2029b");
  });

  it("pins both ends of the embedding/override range U+202A-U+202E and the isolate range U+2066-U+2069", () => {
    expect(escapeControlCharsForDisplay("\u202A")).toBe("\\u202A");
    expect(escapeControlCharsForDisplay("\u202B")).toBe("\\u202B");
    expect(escapeControlCharsForDisplay("\u202C")).toBe("\\u202C");
    expect(escapeControlCharsForDisplay("\u202D")).toBe("\\u202D");
    expect(escapeControlCharsForDisplay("\u202E")).toBe("\\u202E");
    expect(escapeControlCharsForDisplay("\u2066")).toBe("\\u2066");
    expect(escapeControlCharsForDisplay("\u2067")).toBe("\\u2067");
    expect(escapeControlCharsForDisplay("\u2068")).toBe("\\u2068");
    expect(escapeControlCharsForDisplay("\u2069")).toBe("\\u2069");
  });

  it("leaves the neighbours of every new range untouched", () => {
    for (const ch of ["\u200D", "\u2010", "\u2027", "\u202F", "\u2030", "\u2065", "\u206A", "\u2060"]) {
      expect(escapeControlCharsForDisplay(`a${ch}b`)).toBe(`a${ch}b`);
    }
    // U+2029 + 1 is U+202A, which IS escaped; U+2029 itself is the last
    // line separator and the one below U+2028 is U+2027 (untouched above).
    expect(escapeControlCharsForDisplay("\u2029\u202A")).toBe("\\u2029\\u202A");
  });

  it("escapes old and new classes together in one pass, in order", () => {
    expect(escapeControlCharsForDisplay("\n\u202Ex\u2066\u0085\u2029")).toBe(
      "\\u000A\\u202Ex\\u2066\\u0085\\u2029",
    );
  });

  it("is idempotent: escaping twice equals escaping once", () => {
    const input = "a\n\u202E\u2066\u200F\u2028\u001bz";
    const once = escapeControlCharsForDisplay(input);
    expect(escapeControlCharsForDisplay(once)).toBe(once);
  });

  it("single-escapes a validate diagnostic that is escaped at more than one site", () => {
    // `harness add` prints `escapeControlCharsForDisplay(fmtDiagnostic(d))` and
    // the apply/warning print loops escape the same string once more; this
    // report line is therefore single-escaped, never doubled, at every site.
    const raw = "hooks[x\u001b\u000a\u202ey].command: path does not exist";
    const once = escapeControlCharsForDisplay(raw);
    expect(once).toBe("hooks[x\\u001B\\u000A\\u202Ey].command: path does not exist");
    expect(escapeControlCharsForDisplay(once)).toBe(once);
  });

  it("renders U+061C ARABIC LETTER MARK as a visible escape and leaves its neighbours alone", () => {
    expect(escapeControlCharsForDisplay("a\u061Cb")).toBe("a\\u061Cb");
    expect(escapeControlCharsForDisplay("a\u061Bb")).toBe("a\u061Bb");
    expect(escapeControlCharsForDisplay("a\u061Db")).toBe("a\u061Db");
  });
});

// The print choke point of src/cli/index.ts escapes an exit message one line
// at a time, so the message keeps the layout it was written with while every
// line is still rendered rather than echoed.
describe("escapeControlCharsPerLineForDisplay", () => {
  it("keeps each LF of a multi-line message a line break", () => {
    expect(escapeControlCharsPerLineForDisplay("line one\nline two\nline three")).toBe(
      "line one\nline two\nline three",
    );
    expect(escapeControlCharsPerLineForDisplay("")).toBe("");
    expect(escapeControlCharsPerLineForDisplay("\n")).toBe("\n");
  });

  it("escapes every line's control characters, including the AC's BEL, ESC, U+202E and U+2028", () => {
    expect(escapeControlCharsPerLineForDisplay("a\u0007b\nc\u001b[31md\u202Ee\u2028f")).toBe(
      "a\\u0007b\nc\\u001B[31md\\u202Ee\\u2028f",
    );
  });

  it("escapes a CR that ends a line but leaves the LF that follows it a line break", () => {
    expect(escapeControlCharsPerLineForDisplay("one\r\ntwo")).toBe("one\\u000D\ntwo");
  });

  it("is idempotent, so an already-escaped or already-clean message is unchanged", () => {
    const escapedOnce = escapeControlCharsPerLineForDisplay("a\nb\u202Ec\u0007");
    expect(escapeControlCharsPerLineForDisplay(escapedOnce)).toBe(escapedOnce);
    // A message whose site escaped the value upstream passes through the
    // choke point untouched: printable text plus real line breaks.
    expect(escapeControlCharsPerLineForDisplay("warning: fake\\u0007 x\ny")).toBe(
      "warning: fake\\u0007 x\ny",
    );
  });

  it("equals a single escape pass for a message with no line break", () => {
    const one = "x\u0000\u2066\u0085y";
    expect(escapeControlCharsPerLineForDisplay(one)).toBe(escapeControlCharsForDisplay(one));
  });
});

