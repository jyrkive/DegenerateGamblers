// A headless game prints this engine error once at boot, from its own BootScene (not the bridge). Headless, the screen
// has no size, so the game sets a content scale factor of 0 and the engine refuses it. The error is harmless, and the
// headless filter keeps it out of the stored game log. Only the block whose frames are exactly these is dropped:
// anything else that starts the same way is kept whole.
const BLOCK_START = 'ERROR: Condition "p_factor <= 0" is true.';
const BLOCK_LINES: readonly string[] = [
  BLOCK_START,
  "   at: set_content_scale_factor (scene/main/window.cpp:1774)",
  "   GDScript backtrace (most recent call first):",
  "       [0] set_window_size_and_scale_bc_godot_is_krangled (res://singletons/Utilities.gd:691)",
  "       [1] resize_and_reposition (res://BootScene.gd:67)",
  "       [2] _ready (res://BootScene.gd:16)",
];
// The start of any backtrace frame line. A frame after the block's last line means the block is not exactly this one.
const FRAME_LINE_START = "       [";

// Filters one output stream. push returns the text to store for a chunk; end returns what is still held when the
// stream ends, untouched.
export interface LogFilter {
  push(text: string): string;
  end(): string;
}

// A filter for one stream of a headless game. It holds back a line only while the line could start the block, or
// while the block is being matched, and passes everything else through in order.
export function createHeadlessNoiseFilter(): LogFilter {
  // The raw lines of the block being matched (each with its line ending), once the first line has matched.
  let held = "";
  // How many block lines have matched so far; 0 when no block is being matched.
  let matched = 0;
  // Text after the last line ending, not yet a complete line.
  let tail = "";

  // Takes the held block lines out, for storing.
  const release = (): string => {
    const text = held;
    held = "";
    matched = 0;
    return text;
  };

  // Handles one complete line (with its line ending) and returns the text to store now.
  const feedLine = (raw: string): string => {
    const content = raw.replace(/\r?\n$/, "");
    if (matched === 0) {
      if (content === BLOCK_START) {
        held = raw;
        matched = 1;
        return "";
      }
      return raw;
    }
    if (matched < BLOCK_LINES.length) {
      if (content === BLOCK_LINES[matched]) {
        held += raw;
        matched += 1;
        return "";
      }
      // Not the block after all: store what was held, then judge this line on its own.
      const stored = release();
      return stored + feedLine(raw);
    }
    // Every line of the block has matched. A further frame means a different block, so the lines are stored whole;
    // any other line ends the block, which is dropped.
    if (content.startsWith(FRAME_LINE_START)) {
      const stored = release();
      return stored + raw;
    }
    // The block ends here and is dropped; this line is judged on its own.
    release();
    return feedLine(raw);
  };

  return {
    push: (text: string): string => {
      let stored = "";
      const input = tail + text;
      tail = "";
      let start = 0;
      for (let newline = input.indexOf("\n"); newline !== -1; newline = input.indexOf("\n", start)) {
        stored += feedLine(input.slice(start, newline + 1));
        start = newline + 1;
      }
      const rest = input.slice(start);
      // The unfinished line is held while it is part of a block, or while it could still become the block's first line.
      const withoutCr = rest.endsWith("\r") ? rest.slice(0, -1) : rest;
      if (matched > 0 || BLOCK_START.startsWith(withoutCr)) {
        tail = rest;
      } else {
        stored += rest;
      }
      return stored;
    },
    end: (): string => {
      // A block whose last line has ended, with nothing after it, is exactly the block: it is dropped.
      if (matched === BLOCK_LINES.length && tail === "") {
        release();
        return "";
      }
      const remaining = held + tail;
      held = "";
      tail = "";
      matched = 0;
      return remaining;
    },
  };
}
