import { describe, expect, it } from "vitest";
import { findScriptErrors, scriptErrorMessage } from "./script-errors.js";

// The startup of the game with a bridge handler that failed to parse (MacroChoice.gd line 230). Copied from the
// game log of 2026-10-16.
const PARSE_ERROR_LOG = [
  "Game version:",
  "  v2.0.7",
  "WARNING: HarnessBridge loaded, port 51490",
  "   at: push_warning (core/variant/variant_utility.cpp:1034)",
  "   GDScript backtrace (most recent call first):",
  "       [0] _ready (E:/DegenerateGamblers/Harness/bridge/Bridge.gd:94)",
  'SCRIPT ERROR: Parse Error: Cannot infer the type of "is_origin" variable because the value doesn\'t have a set type.',
  "   at: GDScript::reload (E:/DegenerateGamblers/Harness/bridge/handlers/events/MacroChoice.gd:230)",
  "   GDScript backtrace (most recent call first):",
  "       [0] _load_support_scripts (E:/DegenerateGamblers/Harness/bridge/Bridge.gd:155)",
  "       [1] _ready (E:/DegenerateGamblers/Harness/bridge/Bridge.gd:101)",
  'ERROR: Failed to load script "E:/DegenerateGamblers/Harness/bridge/handlers/events/MacroChoice.gd" with error "Parse error".',
  "   at: load (modules/gdscript/gdscript.cpp:2907)",
  "   GDScript backtrace (most recent call first):",
  "       [0] _load_support_scripts (E:/DegenerateGamblers/Harness/bridge/Bridge.gd:155)",
  "Done loading all card effect resources!",
  "Progress file: No valid backups found, creating new progress file",
  "",
].join("\n");

const CLEAN_LOG = [
  "Game version:",
  "  v2.0.7",
  "WARNING: HarnessBridge loaded, port 51490",
  "   at: push_warning (core/variant/variant_utility.cpp:1034)",
  "Done loading all card effect resources!",
  "Progress file: No valid backups found, creating new progress file",
  "",
].join("\n");

describe("findScriptErrors", () => {
  it("finds the SCRIPT ERROR and Failed to load lines of a parse error, in log order", () => {
    const errors = findScriptErrors(PARSE_ERROR_LOG);
    expect(errors).toEqual([
      'SCRIPT ERROR: Parse Error: Cannot infer the type of "is_origin" variable because the value doesn\'t have a set type.',
      'ERROR: Failed to load script "E:/DegenerateGamblers/Harness/bridge/handlers/events/MacroChoice.gd" with error "Parse error".',
    ]);
  });

  it("returns no lines for a clean log", () => {
    expect(findScriptErrors(CLEAN_LOG)).toEqual([]);
  });

  it("returns no lines for an empty log", () => {
    expect(findScriptErrors("")).toEqual([]);
  });

  it("does not match warnings, other errors, or the path lines under a script error", () => {
    const text = [
      "WARNING: something is odd",
      "ERROR: Cannot open the save file",
      "   at: load (modules/gdscript/gdscript.cpp:2907)",
      "       [0] _ready (E:/Harness/bridge/Bridge.gd:94)",
    ].join("\n");
    expect(findScriptErrors(text)).toEqual([]);
  });

  it("accepts CRLF line endings and trims trailing spaces", () => {
    const text = "SCRIPT ERROR: Parse Error: bad   \r\nclean line\r\n";
    expect(findScriptErrors(text)).toEqual(["SCRIPT ERROR: Parse Error: bad"]);
  });
});

describe("scriptErrorMessage", () => {
  it("names the log and the first matching lines", () => {
    const errors = findScriptErrors(PARSE_ERROR_LOG);
    const message = scriptErrorMessage(errors, "game-2026-10-16T10-00-00.000Z");
    expect(message.split("\n")[0]).toBe("the game loaded bridge scripts with errors (game log: game-2026-10-16T10-00-00.000Z):");
    expect(message).toContain(`  ${errors[0] ?? ""}`);
    expect(message).toContain(`  ${errors[1] ?? ""}`);
    expect(message).not.toContain("more");
  });

  it("says how many lines are left out beyond the first three", () => {
    const errors = ["SCRIPT ERROR: a", "SCRIPT ERROR: b", "SCRIPT ERROR: c", "SCRIPT ERROR: d", "SCRIPT ERROR: e"];
    const message = scriptErrorMessage(errors, "x.log");
    expect(message).toContain("  SCRIPT ERROR: c");
    expect(message).not.toContain("  SCRIPT ERROR: d");
    expect(message.endsWith("  ...and 2 more")).toBe(true);
  });
});
