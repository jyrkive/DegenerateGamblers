// Puts the memory auditor's items into the director's direction (docs/architecture.md section 5.16). The two stages run in
// parallel and never see each other's output, so the harness joins them here: the items go at the end of the direction's
// longest list, in that list's style, or at the end of the direction when it has no list. Pure; it reads no state.

// The style of a list, which the inserted items copy.
interface ListStyle {
  // The columns before the marker (0 to 3 for a top-level list).
  indent: number;
  ordered: boolean;
  // The bullet character, or the delimiter of an ordered list ("." or ")").
  mark: string;
  // The number of the last top-level item of an ordered list.
  lastNumber: number;
}

// A top-level list in the director's text.
interface ListBlock extends ListStyle {
  // The number of top-level items; nested items are not counted.
  count: number;
  // The index of the block's last non-blank line, the line the items go after.
  last: number;
}

interface Fence {
  mark: string;
  length: number;
}

// A list item line: up to 3 spaces, a bullet or a number with its delimiter, whitespace and some text.
const ITEM_PATTERN = /^( {0,3})([-*+]|\d{1,9}[.)])[ \t]+\S/;
// "* * *" and "- - -" are rules, not items.
const THEMATIC_BREAK_PATTERN = /^ {0,3}([-*_])([ \t]*\1){2,}[ \t]*$/;
// A list marker the model put before an item of its own.
const ITEM_MARKER_PATTERN = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
const FENCE_OPENING_PATTERN = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSING_PATTERN = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

const BULLET_STYLE: ListStyle = { indent: 0, ordered: false, mark: "-", lastNumber: 0 };

// The direction with the items added, or the direction itself when there are none. Null only when both are empty.
export function mergeDirection(director: string | null, items: readonly string[]): string | null {
  const cleaned = items.map(cleanItem).filter((item) => item !== "");
  if (cleaned.length === 0) {
    return director;
  }
  if (director === null || director.trim() === "") {
    return itemLines(cleaned, BULLET_STYLE).join("\n");
  }
  const lines = director.split("\n");
  const block = longestBlock(lines);
  if (block === null) {
    return `${director.trimEnd()}\n\n${itemLines(cleaned, BULLET_STYLE).join("\n")}`;
  }
  // A text with CRLF line endings keeps them on the inserted lines.
  const ending = (lines[block.last] ?? "").endsWith("\r") ? "\r" : "";
  lines.splice(block.last + 1, 0, ...itemLines(cleaned, block).map((line) => `${line}${ending}`));
  return lines.join("\n");
}

// One item without its list marker and surrounding space; the continuation lines of a multi-line item lose their common
// indentation, so the marker is the only thing the item brings.
function cleanItem(item: string): string {
  const [first = "", ...rest] = item.trim().replace(ITEM_MARKER_PATTERN, "").trim().split(/\r?\n/);
  const indents = rest.filter((line) => line.trim() !== "").map((line) => line.length - line.trimStart().length);
  const common = indents.length === 0 ? 0 : Math.min(...indents);
  return [first, ...rest.map((line) => (line.trim() === "" ? "" : line.slice(common).trimEnd()))].join("\n");
}

// The lines of the items as list items of the given style, numbered on from its last number when it is ordered. The
// continuation lines of a multi-line item are indented under the marker.
function itemLines(items: readonly string[], style: ListStyle): string[] {
  const pad = " ".repeat(style.indent);
  return items.flatMap((item, index) => {
    const marker = style.ordered ? `${String(style.lastNumber + index + 1)}${style.mark}` : style.mark;
    const inner = " ".repeat(marker.length + 1);
    const [first = "", ...rest] = item.split("\n");
    return [`${pad}${marker} ${first}`, ...rest.map((line) => (line === "" ? "" : `${pad}${inner}${line}`))];
  });
}

// The top-level list with the most items (the first on a tie), or null when the text has none. Lines inside a code fence
// are not looked at, except that a fence inside a list item belongs to the item.
function longestBlock(lines: readonly string[]): ListBlock | null {
  const blocks: ListBlock[] = [];
  let open: ListBlock | null = null;
  let fence: Fence | null = null;
  let fenceInBlock = false;
  for (const [index, raw] of lines.entries()) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const blank = line.trim() === "";
    if (fence !== null) {
      if (open !== null && fenceInBlock && !blank) {
        open.last = index;
      }
      if (closesFence(line, fence)) {
        fence = null;
      }
      continue;
    }
    // A blank line leaves the block open: it ends only at the next line that does not belong to it.
    if (blank) {
      continue;
    }
    const item = parseItem(line);
    if (item !== null) {
      if (open !== null && item.indent > open.indent) {
        open.last = index;
      } else if (open?.indent === item.indent && open.ordered === item.ordered && open.mark === item.mark) {
        open.count += 1;
        open.last = index;
        open.lastNumber = item.lastNumber;
      } else {
        open = { ...item, count: 1, last: index };
        blocks.push(open);
      }
      continue;
    }
    if (open !== null && indentWidth(line) > open.indent) {
      open.last = index;
    } else {
      open = null;
    }
    fence = openingFence(line);
    fenceInBlock = open !== null;
  }
  let best: ListBlock | null = null;
  for (const block of blocks) {
    if (best === null || block.count > best.count) {
      best = block;
    }
  }
  return best;
}

// The style and number of a list item line, or null when the line is not one.
function parseItem(line: string): ListStyle | null {
  const match = ITEM_PATTERN.exec(line);
  if (match === null || THEMATIC_BREAK_PATTERN.test(line)) {
    return null;
  }
  const [, pad = "", marker = ""] = match;
  const ordered = /^\d/.test(marker);
  return {
    indent: pad.length,
    ordered,
    mark: ordered ? marker.slice(-1) : marker,
    lastNumber: ordered ? Number.parseInt(marker, 10) : 0,
  };
}

// The columns of leading whitespace; a tab counts as four.
function indentWidth(line: string): number {
  let width = 0;
  for (const char of line) {
    if (char === " ") {
      width += 1;
    } else if (char === "\t") {
      width += 4;
    } else {
      break;
    }
  }
  return width;
}

function openingFence(line: string): Fence | null {
  const [, marks = "", info = ""] = FENCE_OPENING_PATTERN.exec(line) ?? [];
  // The info string of a backtick fence cannot hold a backtick.
  if (marks === "" || (marks.startsWith("`") && info.includes("`"))) {
    return null;
  }
  return { mark: marks.slice(0, 1), length: marks.length };
}

// A fence closes with the same character, at least as many times.
function closesFence(line: string, fence: Fence): boolean {
  const [, marks = ""] = FENCE_CLOSING_PATTERN.exec(line) ?? [];
  return marks.startsWith(fence.mark) && marks.length >= fence.length;
}
