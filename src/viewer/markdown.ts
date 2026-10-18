// Markdown for the model's text, parsed into a small tree. Pure: no DOM and no imports, so the tests run it in Node.
// The parser is lenient and total. Any string gives a tree, and a construct cut off by the end of the text (a stream
// still arriving) becomes a block that runs to the end, or literal text when it never closes.

export type MdHeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;
export type MdAlign = "left" | "center" | "right" | null;

export type MdInline =
  | { kind: "text"; text: string }
  | { kind: "bold"; children: MdInline[] }
  | { kind: "italic"; children: MdInline[] }
  | { kind: "strike"; children: MdInline[] }
  | { kind: "code"; text: string }
  | { kind: "link"; href: string; children: MdInline[] }
  | { kind: "break" };

export type MdBlock =
  | { kind: "paragraph"; inlines: MdInline[] }
  | { kind: "heading"; level: MdHeadingLevel; inlines: MdInline[] }
  | { kind: "code"; lang: string | null; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: MdBlock[][] }
  | { kind: "blockquote"; blocks: MdBlock[] }
  | { kind: "rule" }
  | { kind: "table"; header: MdInline[][]; align: MdAlign[]; rows: MdInline[][][] };

// Nesting limit for quotes, lists and emphasis. Deeper markup stays literal, which keeps the parse bounded.
const MAX_DEPTH = 24;

// Line patterns. A line is matched whole, so a pattern never reads past its own line.
const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>[ \t]?/;
const MARKER = /^( *)([-*+]|(\d{1,9})[.)])(?:([ \t]+)(.*))?$/;
const DELIMITER_CELL = /^:?-+:?$/;

// Inline patterns and sets.
const ASCII_PUNCTUATION = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";
const WORD_CHAR = /[\p{L}\p{N}]/u;
const URL_START = /https?:\/\/[^\s<>"]+/y;
const URL_TRAILING = ".,;:!?'*_~";
const SAFE_HREF = /^(?:https?:\/\/|mailto:)\S/i;

interface ListMarker {
  indent: number;
  ordered: boolean;
  start: number;
  // The column where the item's content starts. Lines indented to it or further belong to the item.
  contentCol: number;
  content: string;
}

interface BlockStep {
  block: MdBlock;
  next: number;
}

interface InlineStep {
  nodes: MdInline[];
  next: number;
}

interface Bracket {
  label: string;
  dest: string;
  next: number;
}

// The blocks of a Markdown text. Lines end with LF, CRLF or CR alike.
export function parseMarkdown(text: string): MdBlock[] {
  return parseBlocks(text.replace(/\r\n?/g, "\n").split("\n"), 0);
}

// The text with the markup removed: heading marks, list bullets, emphasis, code ticks and link targets. Blocks are
// joined with line breaks, so a summary's first line reads as it looks on the page.
export function markdownPlainText(text: string): string {
  return blocksPlainText(parseMarkdown(text)).trim();
}

function parseBlocks(lines: readonly string[], depth: number): MdBlock[] {
  const blocks: MdBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    if (isBlank(lineAt(lines, index))) {
      index += 1;
    } else {
      const step = readBlock(lines, index, depth);
      blocks.push(step.block);
      index = step.next;
    }
  }
  return blocks;
}

// The block that starts at this line. Every reader consumes at least its first line, so the caller always advances.
function readBlock(lines: readonly string[], index: number, depth: number): BlockStep {
  const line = lineAt(lines, index);
  const fence = openFence(line);
  if (fence !== null) {
    return readFence(lines, index, fence);
  }
  const heading = HEADING.exec(line);
  if (heading !== null) {
    return { block: headingBlock(heading), next: index + 1 };
  }
  if (isRule(line)) {
    return { block: { kind: "rule" }, next: index + 1 };
  }
  if (depth < MAX_DEPTH) {
    if (QUOTE.test(line)) {
      return readQuote(lines, index, depth);
    }
    const marker = parseMarker(line);
    if (marker !== null) {
      return readList(lines, index, marker, depth);
    }
    if (isTableStart(lines, index)) {
      return readTable(lines, index);
    }
  }
  return readParagraph(lines, index);
}

function readFence(lines: readonly string[], index: number, open: RegExpExecArray): BlockStep {
  const indent = group(open, 1).length;
  const fence = group(open, 2);
  const info = group(open, 3).trim();
  const word = /^\S+/.exec(info);
  const lang = word === null ? null : group(word, 0).toLowerCase();
  const body: string[] = [];
  let next = index + 1;
  let closed = false;
  while (next < lines.length && !closed) {
    const line = lineAt(lines, next);
    next += 1;
    const close = FENCE_CLOSE.exec(line);
    if (close !== null && group(close, 1).startsWith(fence.charAt(0)) && group(close, 1).length >= fence.length) {
      closed = true;
    } else {
      body.push(stripSpaces(line, indent));
    }
  }
  // A text that ends with a line break leaves an empty last line in an open fence. That line is not code.
  if (!closed && body.at(-1) === "") {
    body.pop();
  }
  return { block: { kind: "code", lang, text: body.join("\n") }, next };
}

function openFence(line: string): RegExpExecArray | null {
  const found = FENCE_OPEN.exec(line);
  if (found === null || (group(found, 2).startsWith("`") && group(found, 3).includes("`"))) {
    return null;
  }
  return found;
}

function headingBlock(found: RegExpExecArray): MdBlock {
  // A closing run of hashes is not part of the title.
  const title = group(found, 2).trim().replace(/(?:^|[ \t]+)#+$/, "").trim();
  return { kind: "heading", level: group(found, 1).length as MdHeadingLevel, inlines: parseInlines(title, false, 0) };
}

function readQuote(lines: readonly string[], index: number, depth: number): BlockStep {
  const inner: string[] = [];
  let next = index;
  while (next < lines.length && QUOTE.test(lineAt(lines, next))) {
    inner.push(lineAt(lines, next).replace(QUOTE, ""));
    next += 1;
  }
  return { block: { kind: "blockquote", blocks: parseBlocks(inner, depth + 1) }, next };
}

// A list. An item's lines are its marker's content and every following line indented to the content column (or a
// lazy paragraph line). Its body is parsed as blocks of its own, so a nested list is just a list in the body.
function readList(lines: readonly string[], index: number, first: ListMarker, depth: number): BlockStep {
  const items: MdBlock[][] = [];
  let marker = first;
  let at = index;
  for (;;) {
    const body: string[] = [marker.content];
    let keep = 1;
    let end = at + 1;
    let cursor = at + 1;
    while (cursor < lines.length) {
      const line = lineAt(lines, cursor);
      if (isBlank(line)) {
        body.push("");
      } else if (indentOf(line) >= marker.contentCol) {
        body.push(stripSpaces(line, marker.contentCol));
        keep = body.length;
        end = cursor + 1;
      } else if (body.at(-1) !== "" && parseMarker(line) === null && !interruptsParagraph(lines, cursor)) {
        body.push(line.trim());
        keep = body.length;
        end = cursor + 1;
      } else {
        break;
      }
      cursor += 1;
    }
    items.push(parseBlocks(body.slice(0, keep), depth + 1));

    // The next item of this list is the next non-blank line, when it is a marker of the same kind at this level or
    // deeper. Anything else ends the list.
    let probe = end;
    while (probe < lines.length && isBlank(lineAt(lines, probe))) {
      probe += 1;
    }
    const sibling = parseMarker(lineAt(lines, probe));
    if (sibling === null || !continuesList(first, sibling)) {
      return { block: { kind: "list", ordered: first.ordered, start: first.start, items }, next: end };
    }
    marker = sibling;
    at = probe;
  }
}

// Whether a marker belongs to the list that `first` starts: the same kind, at the list's column or deeper.
function continuesList(first: ListMarker, marker: ListMarker): boolean {
  return marker.ordered === first.ordered && marker.indent >= first.indent;
}

// A marker at the start of a line, or null. A rule such as `* * *` is not a marker.
function parseMarker(line: string): ListMarker | null {
  if (isRule(line)) {
    return null;
  }
  const found = MARKER.exec(line);
  if (found === null) {
    return null;
  }
  const digits = group(found, 3);
  const ordered = digits !== "";
  const indent = group(found, 1).length;
  const spacing = group(found, 4);
  const gap = spacing === "" ? 1 : spacing.length;
  return {
    indent,
    ordered,
    start: ordered ? Number(digits) : 1,
    contentCol: indent + group(found, 2).length + gap,
    content: group(found, 5),
  };
}

// A paragraph runs to the next blank line or the next block that interrupts text. Its lines keep their breaks.
function readParagraph(lines: readonly string[], index: number): BlockStep {
  const parts = [lineAt(lines, index).trim()];
  let next = index + 1;
  while (next < lines.length && !interruptsParagraph(lines, next)) {
    parts.push(lineAt(lines, next).trim());
    next += 1;
  }
  return { block: { kind: "paragraph", inlines: parseInlines(parts.join("\n"), false, 0) }, next };
}

function interruptsParagraph(lines: readonly string[], index: number): boolean {
  const line = lineAt(lines, index);
  if (isBlank(line) || openFence(line) !== null || HEADING.test(line) || QUOTE.test(line) || isRule(line)) {
    return true;
  }
  // As in CommonMark, an empty item and an ordered list that starts past 1 do not interrupt a paragraph.
  const marker = parseMarker(line);
  if (marker !== null && marker.content !== "" && (!marker.ordered || marker.start === 1)) {
    return true;
  }
  return isTableStart(lines, index);
}

function isRule(line: string): boolean {
  return RULE.test(line);
}

// A GFM table: a header row with pipes, then a delimiter row with the same number of cells.
function isTableStart(lines: readonly string[], index: number): boolean {
  const header = lineAt(lines, index);
  if (!header.includes("|")) {
    return false;
  }
  const delimiter = delimiterCells(lineAt(lines, index + 1));
  return delimiter !== null && delimiter.length === splitRow(header).length;
}

function delimiterCells(line: string): string[] | null {
  if (!line.includes("|")) {
    return null;
  }
  const cells = splitRow(line);
  return cells.every((cell) => DELIMITER_CELL.test(cell)) ? cells : null;
}

// The cells of a table row. Outer pipes are optional, and an escaped pipe stays in its cell for the inline parser.
function splitRow(line: string): string[] {
  let body = line.trim();
  if (body.startsWith("|")) {
    body = body.slice(1);
  }
  if (body.endsWith("|") && !body.endsWith("\\|")) {
    body = body.slice(0, -1);
  }
  const cells: string[] = [];
  let current = "";
  let at = 0;
  while (at < body.length) {
    const ch = body.charAt(at);
    if (ch === "\\" && body.charAt(at + 1) === "|") {
      current += "\\|";
      at += 2;
    } else if (ch === "|") {
      cells.push(current.trim());
      current = "";
      at += 1;
    } else {
      current += ch;
      at += 1;
    }
  }
  cells.push(current.trim());
  return cells;
}

function readTable(lines: readonly string[], index: number): BlockStep {
  const headerCells = splitRow(lineAt(lines, index));
  const width = headerCells.length;
  const delimiter = delimiterCells(lineAt(lines, index + 1)) ?? [];
  const align: MdAlign[] = [];
  for (let column = 0; column < width; column += 1) {
    align.push(alignOf(delimiter[column]));
  }
  const rows: MdInline[][][] = [];
  let next = index + 2;
  while (next < lines.length && !isBlank(lineAt(lines, next)) && !interruptsParagraph(lines, next)) {
    rows.push(tableRow(lineAt(lines, next), width));
    next += 1;
  }
  return { block: { kind: "table", header: tableRow(lineAt(lines, index), width), align, rows }, next };
}

// The cells of one row, padded or cut to the header's width so every row has the same number of cells.
function tableRow(line: string, width: number): MdInline[][] {
  const cells = splitRow(line);
  const row: MdInline[][] = [];
  for (let column = 0; column < width; column += 1) {
    row.push(parseInlines(cells[column] ?? "", false, 0));
  }
  return row;
}

function alignOf(cell: string | undefined): MdAlign {
  const left = cell?.startsWith(":") ?? false;
  const right = cell?.endsWith(":") ?? false;
  if (left && right) {
    return "center";
  }
  if (right) {
    return "right";
  }
  return left ? "left" : null;
}

// Inline markup in one block's text. A line break in the text becomes a break node.
function parseInlines(text: string, inLink: boolean, depth: number): MdInline[] {
  if (depth > MAX_DEPTH) {
    return [{ kind: "text", text }];
  }
  const out: MdInline[] = [];
  let plain = "";
  let at = 0;
  while (at < text.length) {
    const step = inlineAt(text, at, inLink, depth);
    if (step === null) {
      plain += text.charAt(at);
      at += 1;
    } else {
      for (const node of step.nodes) {
        if (node.kind === "text") {
          plain += node.text;
        } else {
          if (node.kind === "break") {
            plain = plain.replace(/[ \t]+$/, "");
          }
          if (plain !== "") {
            out.push({ kind: "text", text: plain });
            plain = "";
          }
          out.push(node);
        }
      }
      at = step.next;
    }
  }
  if (plain !== "") {
    out.push({ kind: "text", text: plain });
  }
  return out;
}

// The inline construct that starts at this character, or null when the character is plain text.
function inlineAt(text: string, at: number, inLink: boolean, depth: number): InlineStep | null {
  const ch = text.charAt(at);
  if (ch === "\n") {
    return { nodes: [{ kind: "break" }], next: at + 1 };
  }
  if (ch === "\\") {
    return escapeAt(text, at);
  }
  if (ch === "`") {
    return codeAt(text, at);
  }
  if (ch === "*" || ch === "_") {
    return emphasisAt(text, at, inLink, depth);
  }
  if (ch === "~") {
    return strikeAt(text, at, inLink, depth);
  }
  if (ch === "[" && !inLink) {
    return linkAt(text, at, depth);
  }
  if (ch === "!" && text.charAt(at + 1) === "[") {
    return imageAt(text, at);
  }
  if ((ch === "h" || ch === "H") && !inLink) {
    return urlAt(text, at);
  }
  return null;
}

// A backslash before punctuation is that character. A backslash at the end of a line is a hard break.
function escapeAt(text: string, at: number): InlineStep {
  const next = text.charAt(at + 1);
  if (next === "\n") {
    return { nodes: [{ kind: "break" }], next: at + 2 };
  }
  if (next !== "" && ASCII_PUNCTUATION.includes(next)) {
    return literal(next, at + 2);
  }
  return literal("\\", at + 1);
}

// A code span closes with a run of backticks of the same length. Without a closer the ticks are literal.
function codeAt(text: string, at: number): InlineStep {
  const run = runLength(text, at, "`");
  const closer = findBackticks(text, at + run, run);
  if (closer === -1) {
    return literal("`".repeat(run), at + run);
  }
  let content = text.slice(at + run, closer).replace(/\n/g, " ");
  if (content.length >= 2 && content.startsWith(" ") && content.endsWith(" ") && content.trim() !== "") {
    content = content.slice(1, -1);
  }
  return { nodes: [{ kind: "code", text: content }], next: closer + run };
}

function findBackticks(text: string, from: number, run: number): number {
  let found = text.indexOf("`", from);
  while (found !== -1) {
    const length = runLength(text, found, "`");
    if (length === run) {
      return found;
    }
    found = text.indexOf("`", found + length);
  }
  return -1;
}

// Bold, italic and their runs of asterisks or underscores. A run opens only before a non-space character, and an
// underscore inside a word (snake_case_name) is not emphasis. A run that never closes is literal.
function emphasisAt(text: string, at: number, inLink: boolean, depth: number): InlineStep {
  const sym = text.charAt(at);
  const run = runLength(text, at, sym);
  const after = text.charAt(at + run);
  const before = text.charAt(at - 1);
  const opens = after !== "" && !isSpace(after) && !(sym === "_" && isWord(before));
  if (!opens) {
    return literal(text.slice(at, at + run), at + run);
  }
  if (run >= 3) {
    const tripleCloser = findCloser(text, at + 3, sym.repeat(3));
    if (tripleCloser !== -1) {
      const inner = parseInlines(text.slice(at + 3, tripleCloser), inLink, depth + 1);
      return { nodes: [{ kind: "bold", children: [{ kind: "italic", children: inner }] }], next: tripleCloser + 3 };
    }
  }
  const marker = run >= 2 ? sym.repeat(2) : sym;
  const closer = findCloser(text, at + marker.length, marker);
  if (closer === -1) {
    return literal(marker, at + marker.length);
  }
  const children = parseInlines(text.slice(at + marker.length, closer), inLink, depth + 1);
  const node: MdInline = marker.length === 2 ? { kind: "bold", children } : { kind: "italic", children };
  return { nodes: [node], next: closer + marker.length };
}

// Strikethrough takes exactly a double tilde on each side.
function strikeAt(text: string, at: number, inLink: boolean, depth: number): InlineStep {
  const run = runLength(text, at, "~");
  const after = text.charAt(at + run);
  if (run !== 2 || after === "" || isSpace(after)) {
    return literal(text.slice(at, at + run), at + run);
  }
  const closer = findCloser(text, at + 2, "~~");
  if (closer === -1) {
    return literal("~~", at + 2);
  }
  const children = parseInlines(text.slice(at + 2, closer), inLink, depth + 1);
  return { nodes: [{ kind: "strike", children }], next: closer + 2 };
}

// The index where a run of this marker closes a span opened before `from`, or -1. A closer follows a non-space
// character and is not part of a longer run. An underscore closer must not run into a word.
function findCloser(text: string, from: number, marker: string): number {
  const sym = marker.charAt(0);
  let found = text.indexOf(marker, from);
  while (found !== -1) {
    const before = text.charAt(found - 1);
    const after = text.charAt(found + marker.length);
    const closes =
      before !== "" && !isSpace(before) && before !== sym && after !== sym && (sym !== "_" || !isWord(after));
    if (closes) {
      return found;
    }
    found = text.indexOf(marker, found + 1);
  }
  return -1;
}

function linkAt(text: string, at: number, depth: number): InlineStep | null {
  const bracket = bracketAt(text, at);
  if (bracket === null) {
    return null;
  }
  const children = parseInlines(bracket.label, true, depth + 1);
  // A link with an unsafe or relative target shows its label, without the link.
  if (!SAFE_HREF.test(bracket.dest)) {
    return { nodes: children, next: bracket.next };
  }
  return { nodes: [{ kind: "link", href: bracket.dest, children }], next: bracket.next };
}

// An image is not supported: its source shows as plain text.
function imageAt(text: string, at: number): InlineStep | null {
  const bracket = bracketAt(text, at + 1);
  if (bracket === null) {
    return null;
  }
  return literal(text.slice(at, bracket.next), bracket.next);
}

// The `[label](dest)` that starts at this bracket, or null. The label may hold nested brackets. The destination ends
// at its matching parenthesis on the same line. A title after the destination is dropped.
function bracketAt(text: string, at: number): Bracket | null {
  let nest = 0;
  let labelEnd = -1;
  let i = at;
  while (i < text.length && labelEnd === -1) {
    const ch = text.charAt(i);
    if (ch === "\\") {
      i += 2;
    } else {
      if (ch === "[") {
        nest += 1;
      } else if (ch === "]") {
        nest -= 1;
        if (nest === 0) {
          labelEnd = i;
        }
      }
      i += 1;
    }
  }
  if (labelEnd === -1 || text.charAt(labelEnd + 1) !== "(") {
    return null;
  }
  const destStart = labelEnd + 2;
  let parens = 0;
  let destEnd = -1;
  let j = destStart;
  while (j < text.length && destEnd === -1) {
    const ch = text.charAt(j);
    if (ch === "\n") {
      break;
    }
    if (ch === "\\") {
      j += 2;
    } else {
      if (ch === "(") {
        parens += 1;
      } else if (ch === ")") {
        if (parens === 0) {
          destEnd = j;
        } else {
          parens -= 1;
        }
      }
      j += 1;
    }
  }
  if (destEnd === -1) {
    return null;
  }
  const dest = text.slice(destStart, destEnd).trim().split(/\s/)[0] ?? "";
  return { label: text.slice(at + 1, labelEnd), dest, next: destEnd + 1 };
}

// A bare http or https address becomes a link. Punctuation at its end is left out of it.
function urlAt(text: string, at: number): InlineStep | null {
  if (isWord(text.charAt(at - 1))) {
    return null;
  }
  URL_START.lastIndex = at;
  const found = URL_START.exec(text);
  if (found === null) {
    return null;
  }
  const url = trimUrl(found[0]);
  if (url.length <= url.indexOf("//") + 2) {
    return null;
  }
  return { nodes: [{ kind: "link", href: url, children: [{ kind: "text", text: url }] }], next: at + url.length };
}

function trimUrl(raw: string): string {
  let url = raw;
  while (url !== "") {
    const last = url.charAt(url.length - 1);
    const unbalanced = last === ")" && countOf(url, "(") < countOf(url, ")");
    if (!unbalanced && !URL_TRAILING.includes(last)) {
      break;
    }
    url = url.slice(0, -1);
  }
  return url;
}

function blocksPlainText(blocks: readonly MdBlock[]): string {
  return blocks
    .map((block) => blockPlainText(block))
    .filter((part) => part !== "")
    .join("\n");
}

function blockPlainText(block: MdBlock): string {
  switch (block.kind) {
    case "paragraph":
    case "heading":
      return inlinesPlainText(block.inlines);
    case "code":
      return block.text;
    case "list":
      return block.items.map((item) => blocksPlainText(item)).join("\n");
    case "blockquote":
      return blocksPlainText(block.blocks);
    case "rule":
      return "";
    case "table":
      return [block.header, ...block.rows].map((row) => row.map((cell) => inlinesPlainText(cell)).join("  ")).join("\n");
  }
}

function inlinesPlainText(inlines: readonly MdInline[]): string {
  return inlines.map((inline) => inlinePlainText(inline)).join("");
}

function inlinePlainText(inline: MdInline): string {
  switch (inline.kind) {
    case "text":
    case "code":
      return inline.text;
    case "break":
      return "\n";
    case "bold":
    case "italic":
    case "strike":
    case "link":
      return inlinesPlainText(inline.children);
  }
}

// The line at this index, or an empty line past the end.
function lineAt(lines: readonly string[], index: number): string {
  return lines[index] ?? "";
}

function group(found: RegExpExecArray, index: number): string {
  return found[index] ?? "";
}

function isBlank(line: string): boolean {
  return line.trim() === "";
}

function isSpace(ch: string): boolean {
  return /\s/.test(ch);
}

function isWord(ch: string): boolean {
  return ch !== "" && WORD_CHAR.test(ch);
}

function indentOf(line: string): number {
  let count = 0;
  while (line.charAt(count) === " ") {
    count += 1;
  }
  return count;
}

// The line without up to `count` leading spaces.
function stripSpaces(line: string, count: number): string {
  let cut = 0;
  while (cut < count && line.charAt(cut) === " ") {
    cut += 1;
  }
  return line.slice(cut);
}

function runLength(text: string, at: number, ch: string): number {
  let length = 0;
  while (text.charAt(at + length) === ch) {
    length += 1;
  }
  return length;
}

function countOf(text: string, ch: string): number {
  return text.split(ch).length - 1;
}

function literal(text: string, next: number): InlineStep {
  return { nodes: [{ kind: "text", text }], next };
}
