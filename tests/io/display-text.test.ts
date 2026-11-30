import { describe, expect, it } from "vitest";
import { escapeControlCharsForDisplay } from "../../src/io/display-text.js";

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
});
