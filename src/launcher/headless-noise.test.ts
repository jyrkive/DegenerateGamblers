import { describe, expect, it } from "vitest";
import { createHeadlessNoiseFilter, type LogFilter } from "./headless-noise.js";

// The boot error of a headless game, as the engine writes it, one line at a time.
const BLOCK_LINES = [
  'ERROR: Condition "p_factor <= 0" is true.',
  "   at: set_content_scale_factor (scene/main/window.cpp:1774)",
  "   GDScript backtrace (most recent call first):",
  "       [0] set_window_size_and_scale_bc_godot_is_krangled (res://singletons/Utilities.gd:691)",
  "       [1] resize_and_reposition (res://BootScene.gd:67)",
  "       [2] _ready (res://BootScene.gd:16)",
];
const BLOCK = BLOCK_LINES.map((line) => `${line}\n`).join("");
const BEFORE = "Game version:\n  v2.0.7\n";
const AFTER = "Done loading all card effect resources!\n";

// Feeds the chunks through a new filter in order, then ends the stream, and returns everything stored.
function run(chunks: readonly string[]): string {
  const filter: LogFilter = createHeadlessNoiseFilter();
  const stored = chunks.map((chunk) => filter.push(chunk));
  return [...stored, filter.end()].join("");
}

// The text as single UTF-16 code units, one chunk each.
function characters(text: string): string[] {
  const chars: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    chars.push(text.charAt(index));
  }
  return chars;
}

describe("createHeadlessNoiseFilter", () => {
  it("drops the whole block when it arrives in one chunk, and keeps the text around it", () => {
    expect(run([BEFORE + BLOCK + AFTER])).toBe(BEFORE + AFTER);
  });

  it("drops the block when the stream is split at every character", () => {
    const text = BEFORE + BLOCK + AFTER;
    for (let split = 0; split <= text.length; split += 1) {
      expect(run([text.slice(0, split), text.slice(split)]), `split at ${String(split)}`).toBe(BEFORE + AFTER);
    }
  });

  it("drops the block when the stream arrives one character at a time", () => {
    const text = BEFORE + BLOCK + AFTER;
    expect(run(characters(text))).toBe(BEFORE + AFTER);
  });

  it("drops the block when it is split into three chunks inside its lines", () => {
    const text = BEFORE + BLOCK + AFTER;
    const first = BEFORE.length + 10;
    const second = BEFORE.length + BLOCK.length - 20;
    expect(run([text.slice(0, first), text.slice(first, second), text.slice(second)])).toBe(BEFORE + AFTER);
  });

  it("drops the block with CRLF line endings", () => {
    const crlf = (text: string): string => text.replace(/\n/g, "\r\n");
    expect(run([crlf(BEFORE + BLOCK + AFTER)])).toBe(crlf(BEFORE + AFTER));
    expect(run(characters(crlf(BEFORE + BLOCK + AFTER)))).toBe(crlf(BEFORE + AFTER));
  });

  it("drops each of two blocks in a row", () => {
    expect(run([BLOCK + BLOCK])).toBe("");
    expect(run([BEFORE + BLOCK + BLOCK + AFTER])).toBe(BEFORE + AFTER);
  });

  it("drops a block that ends the stream, once its last line has ended", () => {
    expect(run([BEFORE + BLOCK])).toBe(BEFORE);
  });

  it("keeps the text after a block whose next line is not a frame", () => {
    expect(run([`${BLOCK}ERROR: something else\n`])).toBe("ERROR: something else\n");
  });

  it("keeps a block whose frame differs, whole", () => {
    const changed = [...BLOCK_LINES];
    changed[4] = "       [1] resize_and_reposition (res://BootScene.gd:68)";
    const text = changed.map((line) => `${line}\n`).join("");
    expect(run([text])).toBe(text);
    expect(run(characters(text))).toBe(text);
  });

  it("keeps a block whose first frame is another function, whole", () => {
    const changed = [...BLOCK_LINES];
    changed[3] = "       [0] set_window_size_and_scale (res://singletons/Utilities.gd:691)";
    const text = changed.map((line) => `${line}\n`).join("");
    expect(run([text])).toBe(text);
  });

  it("keeps a block that has a further frame after its last one, whole", () => {
    const extra = `${BLOCK}       [3] _init (res://BootScene.gd:1)\n`;
    expect(run([extra])).toBe(extra);
    expect(run(characters(extra))).toBe(extra);
  });

  it("keeps an error with a different constant or message, whole", () => {
    const other = BLOCK.replace("p_factor <= 0", "p_factor <= 1");
    expect(run([other])).toBe(other);
    const message = BLOCK.replace("is true.", "is false.");
    expect(run([message])).toBe(message);
  });

  it("keeps a line that starts like the block's first line and then differs, and the lines that follow it", () => {
    const text = 'ERROR: Condition "p_factor <= 0" is true.\n   at: somewhere else\n';
    expect(run([text])).toBe(text);
    expect(run(characters(text))).toBe(text);
  });

  it("keeps a block that starts again before it is complete, and drops the complete one that follows", () => {
    const partial = BLOCK_LINES.slice(0, 3).map((line) => `${line}\n`).join("");
    expect(run([partial + BLOCK])).toBe(partial);
  });

  it("flushes a block that is cut short at the end of the stream, untouched", () => {
    const cut = BLOCK.slice(0, BLOCK.indexOf("[1]") + 8);
    expect(run([BEFORE + cut])).toBe(BEFORE + cut);
    expect(run(characters(BEFORE + cut))).toBe(BEFORE + cut);
  });

  it("flushes a last frame that has no line ending, untouched", () => {
    const unfinished = BLOCK.slice(0, -1);
    expect(run([unfinished])).toBe(unfinished);
  });

  it("flushes a line that could have started the block but did not, without losing it", () => {
    expect(run(["ERR", "OR: other\n"])).toBe("ERROR: other\n");
    expect(run(["ERR"])).toBe("ERR");
  });

  it("passes text through in order when there is no block", () => {
    const text = "one\r\ntwo\nthree";
    expect(run(["one\r\nt", "wo\nthr", "ee"])).toBe(text);
  });
});
