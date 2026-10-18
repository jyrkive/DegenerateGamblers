import { isJsonCode, tokenizeJson } from "../json-highlight.js";
import { parseMarkdown, type MdAlign, type MdHeadingLevel, type MdBlock, type MdInline } from "../markdown.js";
import { el } from "./dom.js";

// Elements that never take a caret. The caret goes into the block before them instead.
const CARET_SKIP = new Set(["HR", "BR"]);

// A model's text as Markdown, in a div with the classes `md` and className. Text only ever goes in as text, never as
// HTML, so the words cannot inject markup.
export function markdownElement(text: string, className: string): HTMLElement {
  return withChildren(el("div", className === "" ? "md" : `md ${className}`), blockNodes(parseMarkdown(text)));
}

// Puts the streaming caret at the end of the last text-bearing block, so it sits after the last word that arrived.
// Without such a block the caret goes at the end of the root.
export function appendCaret(root: HTMLElement, caret: HTMLElement): void {
  let target = root;
  for (;;) {
    const last = target.lastElementChild;
    if (!(last instanceof HTMLElement) || CARET_SKIP.has(last.tagName)) {
      break;
    }
    if (last instanceof HTMLPreElement) {
      // A code block takes the caret inside its code element, after the last token.
      const code = last.firstElementChild;
      target = code instanceof HTMLElement ? code : last;
      break;
    }
    target = last;
  }
  target.append(caret);
}

function blockNodes(blocks: readonly MdBlock[]): HTMLElement[] {
  return blocks.map((block) => blockElement(block));
}

function blockElement(block: MdBlock): HTMLElement {
  switch (block.kind) {
    case "paragraph":
      return withChildren(el("p"), inlineNodes(block.inlines));
    case "heading":
      return withChildren(el(headingTag(block.level), "md-h"), inlineNodes(block.inlines));
    case "code":
      return codeElement(block.lang, block.text);
    case "list":
      return listElement(block);
    case "blockquote":
      return withChildren(el("blockquote"), blockNodes(block.blocks));
    case "rule":
      return el("hr");
    case "table":
      return tableElement(block);
  }
}

function headingTag(level: MdHeadingLevel): "h1" | "h2" | "h3" | "h4" | "h5" | "h6" {
  switch (level) {
    case 1:
      return "h1";
    case 2:
      return "h2";
    case 3:
      return "h3";
    case 4:
      return "h4";
    case 5:
      return "h5";
    case 6:
      return "h6";
  }
}

// A code block. JSON is split into coloured spans; any other language stays plain monospace text.
function codeElement(lang: string | null, text: string): HTMLElement {
  const pre = el("pre", "md-code");
  if (lang !== null) {
    pre.dataset.lang = lang;
  }
  const code = withChildren(el("code"), codeNodes(lang, text));
  pre.append(code);
  return pre;
}

function codeNodes(lang: string | null, text: string): Node[] {
  if (!isJsonCode(lang, text)) {
    return [document.createTextNode(text)];
  }
  return tokenizeJson(text).map((token) =>
    token.kind === "space" ? document.createTextNode(token.text) : el("span", `tok-${token.kind}`, token.text),
  );
}

function listElement(block: Extract<MdBlock, { kind: "list" }>): HTMLElement {
  const items = block.items.map((item) => withChildren(el("li"), blockNodes(item)));
  if (!block.ordered) {
    return withChildren(el("ul"), items);
  }
  const list = el("ol");
  if (block.start !== 1) {
    list.start = block.start;
  }
  return withChildren(list, items);
}

// A table in a scrolling wrapper, so a wide table scrolls within the card instead of widening it.
function tableElement(block: Extract<MdBlock, { kind: "table" }>): HTMLElement {
  const head = withChildren(el("thead"), [rowElement(block.header, block.align, "th")]);
  const body = withChildren(el("tbody"), block.rows.map((row) => rowElement(row, block.align, "td")));
  const table = withChildren(el("table"), [head, body]);
  return withChildren(el("div", "md-table"), [table]);
}

function rowElement(
  row: readonly (readonly MdInline[])[],
  align: readonly MdAlign[],
  cellTag: "th" | "td",
): HTMLElement {
  const tr = el("tr");
  for (const [column, cell] of row.entries()) {
    const cellNode = withChildren(el(cellTag), inlineNodes(cell));
    const alignment = align[column] ?? null;
    if (alignment !== null) {
      cellNode.style.textAlign = alignment;
    }
    tr.append(cellNode);
  }
  return tr;
}

function inlineNodes(inlines: readonly MdInline[]): Node[] {
  return inlines.flatMap((inline) => inlineNode(inline));
}

function inlineNode(inline: MdInline): Node[] {
  switch (inline.kind) {
    case "text":
      return [document.createTextNode(inline.text)];
    case "bold":
      return [withChildren(el("strong"), inlineNodes(inline.children))];
    case "italic":
      return [withChildren(el("em"), inlineNodes(inline.children))];
    case "strike":
      return [withChildren(el("del"), inlineNodes(inline.children))];
    case "code":
      return [el("code", "md-inline", inline.text)];
    case "link":
      return [linkElement(inline.href, inline.children)];
    case "break":
      return [el("br")];
  }
}

function linkElement(href: string, children: readonly MdInline[]): HTMLAnchorElement {
  const link = withChildren(el("a"), inlineNodes(children));
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  // A decision card selects its frame on click. Following a link must not do that.
  link.addEventListener("click", (clickEvent: MouseEvent) => {
    clickEvent.stopPropagation();
  });
  return link;
}

function withChildren<T extends HTMLElement>(node: T, children: readonly Node[]): T {
  node.append(...children);
  return node;
}
