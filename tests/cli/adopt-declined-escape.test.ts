// `harness adopt` prints `adoption declined; <manifest path> unchanged` when
// the operator answers no. The manifest path is the resolved `--config`
// value, arbitrary operator text, so an embedded newline could forge a
// second diagnostic-looking line and a bidi override could reorder the rest
// of the line on screen. The CLI prints the visible \uXXXX form; the
// result's own `manifestPath` stays raw. The CLI cannot inject the y/N
// answer, so the adopt() call is stubbed to return the declined outcome.
import { describe, expect, it, vi } from "vitest";
import { run } from "../../src/cli/index.js";

// Built from escapes only (check:no-raw-control-bytes).
const EVIL = "evil\nwarning: fake\u202Etail";
const ESCAPED = "evil\\u000Awarning: fake\\u202Etail";

const stub = vi.hoisted(() => ({ result: null as unknown }));

vi.mock("../../src/cli/adopt/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/adopt/index.js")>();
  return { ...actual, adopt: async () => stub.result };
});

describe("harness adopt escapes the manifest path in the declined line", () => {
  it("prints one escaped line, no raw newline or bidi override; the result stays raw", async () => {
    const result = {
      outcome: "declined",
      applied: false,
      manifestPath: EVIL,
      deadSettingsMcpNames: [],
      driftCount: 1,
      hookDriftCount: 1,
      mcpDriftCount: 0,
    };
    stub.result = result;
    let out = "";
    const code = await run({
      argv: ["adopt", "settings.json", "--config", "unused.yaml"],
      stdout: (s) => {
        out += s;
      },
      stderr: () => {},
    });
    expect(code).toBe(0);
    const lines = out.split("\n").filter((l) => l.startsWith("adoption declined"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(`adoption declined; ${ESCAPED} unchanged`);
    expect(out).not.toContain("\u202E");
    expect(out).not.toContain("\nwarning: fake");
    // The returned value is raw.
    expect(result.manifestPath).toBe(EVIL);
  });

  it("the success line prints the adopted names, settings path and manifest path escaped", async () => {
    stub.result = {
      outcome: "applied",
      applied: true,
      settingsPath: EVIL,
      manifestPath: EVIL,
      deadSettingsMcpNames: [],
      driftCount: 3,
      hookDriftCount: 1,
      mcpDriftCount: 1,
      adoptedNames: [EVIL],
      adoptedMcpNames: [EVIL],
      replacedMcpNames: [EVIL],
    };
    let out = "";
    const code = await run({
      argv: ["adopt", "settings.json", "--config", "unused.yaml"],
      stdout: (s) => {
        out += s;
      },
      stderr: () => {},
    });
    expect(code).toBe(0);
    const lines = out.split("\n").filter((l) => l.startsWith("adopted "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      `adopted 1 hook (${ESCAPED}) + 1 MCP server (${ESCAPED}); replaced existing manifest entry for: ${ESCAPED} from ${ESCAPED} into ${ESCAPED}`,
    );
    expect(out).not.toContain("\u202e");
    expect(out).not.toContain("\nwarning: fake");
  });
});
