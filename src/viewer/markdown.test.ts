import { describe, expect, it } from "vitest";
import { markdownPlainText, parseMarkdown, type MdBlock, type MdInline } from "./markdown.js";

// The inline nodes of a text that parses to one paragraph.
function inlinesOf(text: string): MdInline[] {
  const [block] = parseMarkdown(text);
  if (block?.kind !== "paragraph") {
    throw new Error(`expected a paragraph, got ${String(block?.kind)}`);
  }
  return block.inlines;
}

// A small seeded generator (mulberry32), so the random cases are the same on every run.
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function randomText(random: () => number, alphabet: string, maxLength: number): string {
  const length = Math.floor(random() * (maxLength + 1));
  let text = "";
  for (let i = 0; i < length; i += 1) {
    text += alphabet.charAt(Math.floor(random() * alphabet.length));
  }
  return text;
}

describe("parseMarkdown blocks", () => {
  it("reads a plain paragraph and an empty text", () => {
    expect(parseMarkdown("Hello world")).toEqual<MdBlock[]>([
      { kind: "paragraph", inlines: [{ kind: "text", text: "Hello world" }] },
    ]);
    expect(parseMarkdown("")).toEqual([]);
    expect(parseMarkdown("   \n\n  ")).toEqual([]);
  });

  it("reads ATX headings from one to six hashes, and drops a closing run of hashes", () => {
    const blocks = parseMarkdown("# One\n## Two ##\n###### Six");
    expect(blocks).toEqual<MdBlock[]>([
      { kind: "heading", level: 1, inlines: [{ kind: "text", text: "One" }] },
      { kind: "heading", level: 2, inlines: [{ kind: "text", text: "Two" }] },
      { kind: "heading", level: 6, inlines: [{ kind: "text", text: "Six" }] },
    ]);
  });

  it("needs a space after the hashes for a heading", () => {
    expect(parseMarkdown("#hashtag")).toEqual<MdBlock[]>([
      { kind: "paragraph", inlines: [{ kind: "text", text: "#hashtag" }] },
    ]);
  });

  it("reads a fenced code block, with the first word of the info string as its language", () => {
    expect(parseMarkdown("```JSON {title}\n{\"a\": 1}\n```")).toEqual<MdBlock[]>([
      { kind: "code", lang: "json", text: "{\"a\": 1}" },
    ]);
    expect(parseMarkdown("```\nplain\n```")).toEqual<MdBlock[]>([{ kind: "code", lang: null, text: "plain" }]);
  });

  it("closes a tilde fence with a tilde fence of at least the same length", () => {
    expect(parseMarkdown("~~~\na\n```\nb\n~~~~\nafter")).toEqual<MdBlock[]>([
      { kind: "code", lang: null, text: "a\n```\nb" },
      { kind: "paragraph", inlines: [{ kind: "text", text: "after" }] },
    ]);
  });

  it("keeps a shorter closing fence as content", () => {
    expect(parseMarkdown("````\n```\nstill code\n`````")).toEqual<MdBlock[]>([
      { kind: "code", lang: null, text: "```\nstill code" },
    ]);
  });

  it("runs an unclosed fence to the end of the text", () => {
    expect(parseMarkdown("```json\n{\"a\":\n  1")).toEqual<MdBlock[]>([
      { kind: "code", lang: "json", text: "{\"a\":\n  1" },
    ]);
    // A text that ends with a line break does not leave an empty code line behind.
    expect(parseMarkdown("```json\n{\"a\": 1}\n")).toEqual<MdBlock[]>([
      { kind: "code", lang: "json", text: "{\"a\": 1}" },
    ]);
    expect(parseMarkdown("```")).toEqual<MdBlock[]>([{ kind: "code", lang: null, text: "" }]);
  });

  it("reads bullet and ordered lists", () => {
    expect(parseMarkdown("- a\n* b\n+ c")).toEqual<MdBlock[]>([
      {
        kind: "list",
        ordered: false,
        start: 1,
        items: [
          [{ kind: "paragraph", inlines: [{ kind: "text", text: "a" }] }],
          [{ kind: "paragraph", inlines: [{ kind: "text", text: "b" }] }],
          [{ kind: "paragraph", inlines: [{ kind: "text", text: "c" }] }],
        ],
      },
    ]);
    const ordered = parseMarkdown("3) x\n4. y");
    expect(ordered).toHaveLength(1);
    expect(ordered[0]).toMatchObject({ kind: "list", ordered: true, start: 3 });
  });

  it("nests lists by indentation under the parent's content column", () => {
    const [outer] = parseMarkdown("- a\n  - b\n    - c\n- d");
    expect(outer).toMatchObject({ kind: "list", ordered: false });
    if (outer?.kind !== "list") {
      throw new Error("expected a list");
    }
    expect(outer.items).toHaveLength(2);
    const firstItem = outer.items[0] ?? [];
    expect(firstItem[0]).toEqual({ kind: "paragraph", inlines: [{ kind: "text", text: "a" }] });
    const middle = firstItem[1];
    expect(middle).toMatchObject({ kind: "list", ordered: false });
    if (middle?.kind !== "list") {
      throw new Error("expected a nested list");
    }
    const deepest = middle.items[0]?.[1];
    expect(deepest).toMatchObject({ kind: "list", items: [[{ kind: "paragraph" }]] });
  });

  it("keeps a continuation line of an item inside the item", () => {
    const [list] = parseMarkdown("1. first\n   more\n2. second");
    expect(list).toMatchObject({ kind: "list", ordered: true, start: 1 });
    if (list?.kind !== "list") {
      throw new Error("expected a list");
    }
    expect(list.items).toHaveLength(2);
    expect(list.items[0]).toEqual<MdBlock[]>([
      { kind: "paragraph", inlines: [{ kind: "text", text: "first" }, { kind: "break" }, { kind: "text", text: "more" }] },
    ]);
  });

  it("reads a fenced block inside a list item", () => {
    const [list] = parseMarkdown("- call:\n  ```json\n  {\"a\": 1}\n  ```");
    if (list?.kind !== "list") {
      throw new Error("expected a list");
    }
    expect(list.items[0]?.[1]).toEqual({ kind: "code", lang: "json", text: "{\"a\": 1}" });
  });

  it("reads blockquotes recursively", () => {
    expect(parseMarkdown("> quote\n> > deep")).toEqual<MdBlock[]>([
      {
        kind: "blockquote",
        blocks: [
          { kind: "paragraph", inlines: [{ kind: "text", text: "quote" }] },
          {
            kind: "blockquote",
            blocks: [{ kind: "paragraph", inlines: [{ kind: "text", text: "deep" }] }],
          },
        ],
      },
    ]);
  });

  it("reads thematic breaks in all three forms", () => {
    expect(parseMarkdown("---\n\n***\n\n___\n\n- - -")).toEqual<MdBlock[]>([
      { kind: "rule" },
      { kind: "rule" },
      { kind: "rule" },
      { kind: "rule" },
    ]);
  });

  it("reads a GFM table with alignment from the delimiter row", () => {
    expect(parseMarkdown("| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 | 3 |")).toEqual<MdBlock[]>([
      {
        kind: "table",
        header: [[{ kind: "text", text: "a" }], [{ kind: "text", text: "b" }], [{ kind: "text", text: "c" }]],
        align: ["left", "center", "right"],
        rows: [
          [[{ kind: "text", text: "1" }], [{ kind: "text", text: "2" }], [{ kind: "text", text: "3" }]],
        ],
      },
    ]);
  });

  it("tolerates ragged table rows by padding or cutting them to the header", () => {
    const [table] = parseMarkdown("| a | b |\n|---|---|\n| 1 |\n| 1 | 2 | 3 |");
    if (table?.kind !== "table") {
      throw new Error("expected a table");
    }
    expect(table.align).toEqual([null, null]);
    expect(table.rows).toEqual([
      [[{ kind: "text", text: "1" }], []],
      [[{ kind: "text", text: "1" }], [{ kind: "text", text: "2" }]],
    ]);
  });

  it("does not read a pipe line without a delimiter row as a table", () => {
    expect(parseMarkdown("a | b\nc | d")).toEqual<MdBlock[]>([
      {
        kind: "paragraph",
        inlines: [{ kind: "text", text: "a | b" }, { kind: "break" }, { kind: "text", text: "c | d" }],
      },
    ]);
  });

  it("keeps a single newline inside a paragraph as a break, and a blank line as a separator", () => {
    expect(parseMarkdown("one\ntwo\n\nthree")).toEqual<MdBlock[]>([
      {
        kind: "paragraph",
        inlines: [{ kind: "text", text: "one" }, { kind: "break" }, { kind: "text", text: "two" }],
      },
      { kind: "paragraph", inlines: [{ kind: "text", text: "three" }] },
    ]);
  });

  it("reads CRLF and bare CR line endings like LF", () => {
    const lf = parseMarkdown("# T\n\nline one\nline two\n- item");
    expect(parseMarkdown("# T\r\n\r\nline one\r\nline two\r\n- item")).toEqual(lf);
    expect(parseMarkdown("# T\r\rline one")).toEqual(parseMarkdown("# T\n\nline one"));
  });

  it("keeps HTML as literal text", () => {
    expect(parseMarkdown("<script>alert(1)</script>")).toEqual<MdBlock[]>([
      { kind: "paragraph", inlines: [{ kind: "text", text: "<script>alert(1)</script>" }] },
    ]);
    expect(inlinesOf("<b>bold</b>")).toEqual<MdInline[]>([{ kind: "text", text: "<b>bold</b>" }]);
  });
});

describe("parseMarkdown inline", () => {
  it("reads bold, italic, strikethrough and code spans", () => {
    expect(inlinesOf("**bold** and *it* and ~~gone~~ and `x*y`")).toEqual<MdInline[]>([
      { kind: "bold", children: [{ kind: "text", text: "bold" }] },
      { kind: "text", text: " and " },
      { kind: "italic", children: [{ kind: "text", text: "it" }] },
      { kind: "text", text: " and " },
      { kind: "strike", children: [{ kind: "text", text: "gone" }] },
      { kind: "text", text: " and " },
      { kind: "code", text: "x*y" },
    ]);
  });

  it("reads underscore emphasis and double-underscore bold", () => {
    expect(inlinesOf("__strong__ _em_")).toEqual<MdInline[]>([
      { kind: "bold", children: [{ kind: "text", text: "strong" }] },
      { kind: "text", text: " " },
      { kind: "italic", children: [{ kind: "text", text: "em" }] },
    ]);
  });

  it("keeps an underscore inside a word literal", () => {
    expect(inlinesOf("snake_case_name")).toEqual<MdInline[]>([{ kind: "text", text: "snake_case_name" }]);
  });

  it("keeps a lone asterisk between spaces literal", () => {
    expect(inlinesOf("2 * 3 * 4")).toEqual<MdInline[]>([{ kind: "text", text: "2 * 3 * 4" }]);
  });

  it("keeps unclosed markers literal", () => {
    expect(inlinesOf("a **b")).toEqual<MdInline[]>([{ kind: "text", text: "a **b" }]);
    expect(inlinesOf("a `b")).toEqual<MdInline[]>([{ kind: "text", text: "a `b" }]);
    expect(inlinesOf("[abc")).toEqual<MdInline[]>([{ kind: "text", text: "[abc" }]);
    expect(inlinesOf("[abc](")).toEqual<MdInline[]>([{ kind: "text", text: "[abc](" }]);
  });

  it("reads a code span closed by a backtick run of the same length", () => {
    expect(inlinesOf("``a`b``")).toEqual<MdInline[]>([{ kind: "code", text: "a`b" }]);
  });

  it("reads a link with an http or https target", () => {
    expect(inlinesOf("[site](https://example.com/x)")).toEqual<MdInline[]>([
      { kind: "link", href: "https://example.com/x", children: [{ kind: "text", text: "site" }] },
    ]);
    expect(inlinesOf("[mail](mailto:a@b.c)")).toEqual<MdInline[]>([
      { kind: "link", href: "mailto:a@b.c", children: [{ kind: "text", text: "mail" }] },
    ]);
  });

  it("reads emphasis inside a link label", () => {
    expect(inlinesOf("[**b**](https://a.b)")).toEqual<MdInline[]>([
      {
        kind: "link",
        href: "https://a.b",
        children: [{ kind: "bold", children: [{ kind: "text", text: "b" }] }],
      },
    ]);
  });

  it("shows a link with an unsafe or relative target as its label only", () => {
    expect(inlinesOf("[x](javascript:alert(1))")).toEqual<MdInline[]>([{ kind: "text", text: "x" }]);
    expect(inlinesOf("[y](data:text/html,hi)")).toEqual<MdInline[]>([{ kind: "text", text: "y" }]);
    expect(inlinesOf("[z](/relative/path)")).toEqual<MdInline[]>([{ kind: "text", text: "z" }]);
    expect(inlinesOf("[w](JavaScript:alert(1))")).toEqual<MdInline[]>([{ kind: "text", text: "w" }]);
  });

  it("auto-links a bare https address and leaves the punctuation after it as text", () => {
    expect(inlinesOf("see https://example.com/a).")).toEqual<MdInline[]>([
      { kind: "text", text: "see " },
      { kind: "link", href: "https://example.com/a", children: [{ kind: "text", text: "https://example.com/a" }] },
      { kind: "text", text: ")." },
    ]);
  });

  it("does not auto-link inside a word", () => {
    expect(inlinesOf("xhttps://example.com")).toEqual<MdInline[]>([{ kind: "text", text: "xhttps://example.com" }]);
  });

  it("shows an image as the plain text of its source", () => {
    expect(inlinesOf("![alt text](https://x.y/z.png)")).toEqual<MdInline[]>([
      { kind: "text", text: "![alt text](https://x.y/z.png)" },
    ]);
  });

  it("reads a backslash before punctuation as that character", () => {
    expect(inlinesOf("\\*not italic\\*")).toEqual<MdInline[]>([{ kind: "text", text: "*not italic*" }]);
    expect(inlinesOf("a\\b")).toEqual<MdInline[]>([{ kind: "text", text: "a\\b" }]);
  });

  it("reads two trailing spaces before a newline as a break without the spaces", () => {
    expect(inlinesOf("a  \nb")).toEqual<MdInline[]>([
      { kind: "text", text: "a" },
      { kind: "break" },
      { kind: "text", text: "b" },
    ]);
  });
});

describe("markdownPlainText", () => {
  it("drops the heading mark", () => {
    expect(markdownPlainText("## Title")).toBe("Title");
  });

  it("drops the bullet and the emphasis", () => {
    expect(markdownPlainText("- **bold** item")).toBe("bold item");
  });

  it("keeps a link's label and drops its target", () => {
    expect(markdownPlainText("a [link](https://x.y) here")).toBe("a link here");
  });

  it("drops code ticks and strikethrough marks", () => {
    expect(markdownPlainText("`code` and ~~gone~~")).toBe("code and gone");
  });

  it("joins blocks with line breaks", () => {
    expect(markdownPlainText("# T\nbody")).toBe("T\nbody");
  });

  it("gives an empty string for an empty text or a rule", () => {
    expect(markdownPlainText("")).toBe("");
    expect(markdownPlainText("---")).toBe("");
  });
});

describe("parseMarkdown totality", () => {
  it("does not throw on random strings of markdown-significant characters", () => {
    const random = seeded(20_261_018);
    const alphabet = "*_#>|[]()~\n-0123456789. `!\\h:/tp";
    for (let i = 0; i < 400; i += 1) {
      const text = randomText(random, alphabet, 160);
      expect(() => parseMarkdown(text)).not.toThrow();
      expect(() => markdownPlainText(text)).not.toThrow();
    }
  });

  it("does not throw on deep nesting", () => {
    const quotes = "> ".repeat(200) + "deep";
    const emphasis = "*_".repeat(200) + "x";
    expect(() => parseMarkdown(quotes)).not.toThrow();
    expect(() => parseMarkdown(emphasis)).not.toThrow();
  });
});
