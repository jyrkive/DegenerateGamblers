// A lenient JSON lexer for highlighting. It never validates: partial, invalid or commented JSON still splits into
// tokens, and the texts of the tokens always join back to the input exactly. Pure, so the tests run it in Node.

export type JsonTokenKind = "key" | "string" | "number" | "literal" | "punct" | "space" | "other";

export interface JsonToken {
  kind: JsonTokenKind;
  text: string;
}

const SPACE = /[ \t\r\n]+/;
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/;
const WORD = /[A-Za-z_$][\w$]*/;
const PUNCTUATION = "{}[],:";
const LITERALS = new Set(["true", "false", "null"]);
// Adjacent tokens of these kinds are one token, so a run of unknown text is a single span.
const MERGED_KINDS = new Set<JsonTokenKind>(["other", "space"]);
const JSON_LANGS = new Set(["json", "jsonc", "json5", "jsonl", "ndjson"]);

interface Scan {
  kind: JsonTokenKind;
  end: number;
}

// The tokens of a text, in order. Every character belongs to exactly one token.
export function tokenizeJson(text: string): JsonToken[] {
  const tokens: JsonToken[] = [];
  let at = 0;
  while (at < text.length) {
    const scan = scanToken(text, at);
    const piece = text.slice(at, scan.end);
    const last = tokens.at(-1);
    if (last?.kind === scan.kind && MERGED_KINDS.has(scan.kind)) {
      tokens[tokens.length - 1] = { kind: scan.kind, text: last.text + piece };
    } else {
      tokens.push({ kind: scan.kind, text: piece });
    }
    at = scan.end;
  }
  return tokens;
}

// Whether a fenced code block holds JSON, so the page should highlight it. A block with no language is JSON when it
// opens with a brace or a bracket.
export function isJsonCode(lang: string | null, text: string): boolean {
  const name = (lang ?? "").trim().toLowerCase();
  if (name === "") {
    const opening = text.trimStart().charAt(0);
    return opening === "{" || opening === "[";
  }
  return JSON_LANGS.has(name);
}

// The token that starts at `at`. Its end is always past `at`, so the caller makes progress.
function scanToken(text: string, at: number): Scan {
  const ch = text.charAt(at);
  const space = matchLength(text, at, SPACE);
  if (space > 0) {
    return { kind: "space", end: at + space };
  }
  if (ch === '"') {
    return stringScan(text, at);
  }
  if (text.startsWith("//", at)) {
    const eol = text.indexOf("\n", at);
    return { kind: "other", end: eol === -1 ? text.length : eol };
  }
  if (text.startsWith("/*", at)) {
    const close = text.indexOf("*/", at + 2);
    return { kind: "other", end: close === -1 ? text.length : close + 2 };
  }
  if (PUNCTUATION.includes(ch)) {
    return { kind: "punct", end: at + 1 };
  }
  const number = matchLength(text, at, NUMBER);
  if (number > 0) {
    return { kind: "number", end: at + number };
  }
  const word = matchLength(text, at, WORD);
  if (word > 0) {
    const literal = LITERALS.has(text.slice(at, at + word));
    return { kind: literal ? "literal" : "other", end: at + word };
  }
  return { kind: "other", end: at + 1 };
}

// A string from its opening quote. A string cut off by the end of its line (or of the text) still counts, up to that
// line break. Only a closed string can be a key.
function stringScan(text: string, at: number): Scan {
  let cursor = at + 1;
  while (cursor < text.length) {
    const ch = text.charAt(cursor);
    if (ch === "\\") {
      cursor += 2;
    } else if (ch === '"') {
      const close = cursor + 1;
      return { kind: followedByColon(text, close) ? "key" : "string", end: close };
    } else if (ch === "\n") {
      break;
    } else {
      cursor += 1;
    }
  }
  const eol = text.indexOf("\n", at);
  return { kind: "string", end: eol === -1 ? text.length : eol };
}

function followedByColon(text: string, from: number): boolean {
  let cursor = from;
  while (cursor < text.length && matchLength(text, cursor, SPACE) > 0) {
    cursor += matchLength(text, cursor, SPACE);
  }
  return text.charAt(cursor) === ":";
}

// The length of the match of `pattern` that starts exactly at `at`, or 0.
function matchLength(text: string, at: number, pattern: RegExp): number {
  const sticky = new RegExp(pattern.source, "y");
  sticky.lastIndex = at;
  const found = sticky.exec(text);
  return found === null ? 0 : found[0].length;
}
