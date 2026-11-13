import { clockTime } from "../format.js";
import {
  phaseLabel,
  type DecisionCard,
  type DirectionCard,
  type FeedCard,
  type MemoryRow,
  type NoticeCard,
  type ProvisionalCard,
  type ResultView,
  type SetupCard,
  type SummaryCard,
} from "../feed.js";
import { markdownPlainText } from "../markdown.js";
import { el } from "./dom.js";
import { appendCaret, markdownElement } from "./markdown.js";

// One feed card as an element. The page replaces a card's element when its state changes.
export function cardElement(card: FeedCard, onSelect: (seq: number) => void): HTMLElement {
  switch (card.kind) {
    case "decision":
      return decisionElement(card, onSelect);
    case "summary":
      return summaryElement(card);
    case "direction":
      return directionElement(card);
    case "notice":
      return noticeElement(card);
    case "setup":
      return setupElement(card);
    case "provisional":
      return provisionalElement(card);
  }
}

// The blinking mark at the end of text that is still arriving.
function caretElement(): HTMLElement {
  return el("span", "caret");
}

function decisionElement(card: DecisionCard, onSelect: (seq: number) => void): HTMLElement {
  const node = el("article", "card decision-card");
  node.dataset.key = card.key;
  node.addEventListener("click", () => {
    onSelect(card.seq);
  });

  const head = el("div", "card-head");
  head.append(el("span", "", clockTime(card.t)), el("span", "", `#${String(card.seq)}`), el("span", "chip", phaseLabel(card.phase)));
  if (card.thinkingMs > 0) {
    head.append(el("span", "", `${(card.thinkingMs / 1000).toFixed(1)}s`));
  }
  node.append(head);

  for (const warning of card.warnings) {
    node.append(el("div", "warn", warning));
  }
  if (card.reasoning !== null && card.reasoning !== "") {
    const reasoning = markdownElement(card.reasoning, "reasoning");
    if (card.streamKey !== null) {
      appendCaret(reasoning, caretElement());
    }
    node.append(reasoning);
  }
  if (card.label !== null) {
    node.append(el("div", "action", `→ ${card.label}`));
  }
  if (card.invalid !== null) {
    node.append(el("div", "warn", `invalid answer: ${card.invalid}`));
  }
  if (card.result !== null) {
    node.append(...resultNodes(card.result));
  }
  node.append(...memoryNodes(card.memory));
  return node;
}

// The memory block of a move: one row per recalled memory and per op. A failed op is a red row.
function memoryNodes(rows: readonly MemoryRow[]): HTMLElement[] {
  return rows.map((row) => el("div", row.bad ? "memory-row bad" : "memory-row", row.text));
}

// The result of the act. Accepted is the default and has no marker. A refusal is a red row with its kind and text once.
// Dialogue shows in italics and notes in muted type; game entries follow them, smaller and dimmed. Phase entries are not
// shown.
function resultNodes(result: ResultView): HTMLElement[] {
  const nodes: HTMLElement[] = [];
  if (!result.accepted) {
    const kind = result.refusal === null ? "" : `: ${result.refusal.replace(/_/g, " ")}`;
    const refused = el("div", "result bad", `refused${kind}`);
    if (result.text !== null && result.text.trim() !== "") {
      refused.append(el("div", "refusal-text", result.text));
    }
    nodes.push(refused);
  }
  const games: HTMLElement[] = [];
  for (const entry of result.entries) {
    if (entry.text.trim() === "") {
      continue;
    }
    if (entry.kind === "dialogue") {
      nodes.push(el("p", "log-dialogue", entry.text));
    } else if (entry.kind === "note") {
      nodes.push(el("p", "log-note", entry.text));
    } else if (entry.kind === "game") {
      games.push(el("p", "log-game", entry.text));
    }
  }
  return [...nodes, ...games];
}

function summaryElement(card: SummaryCard): HTMLElement {
  return foldedElement("summary", `Summary ${String(card.index)}`, card, null);
}

// A direction is folded like a summary, under its own label and colour. Both open at once: their text is what the
// player came to read. The director's reasoning, when there is any, sits dimmed above its text. A direction card is
// touched once, when it arrives, so a collapse by hand is not undone by a re-render.
function directionElement(card: DirectionCard): HTMLElement {
  return foldedElement("direction", `Direction ${String(card.index)}`, card, card.reasoning);
}

// A collapsible card: the label and the first line of the text form the heading, and the full text opens under it, after
// the reasoning when there is one.
function foldedElement(
  kind: "summary" | "direction",
  label: string,
  card: SummaryCard | DirectionCard,
  reasoning: string | null,
): HTMLElement {
  const node = el("details", `card ${kind}`);
  node.setAttribute("open", "");
  node.dataset.key = card.key;
  const firstLine = card.text.split("\n").find((line) => line.trim() !== "") ?? "";
  const plain = markdownPlainText(firstLine);
  const preview = plain.length > 90 ? `${plain.slice(0, 90)}…` : plain;
  node.append(el("summary", "", `${label}: ${preview}`));
  if (reasoning !== null && reasoning !== "") {
    node.append(markdownElement(reasoning, "reasoning dimmed"));
  }
  node.append(markdownElement(card.text, `${kind}-text`));
  return node;
}

function noticeElement(card: NoticeCard): HTMLElement {
  const node = el("div", "card notice", `${clockTime(card.t)}  ${card.text}`);
  node.dataset.key = card.key;
  return node;
}

// A starting-screen choice the harness made: a notice row, with the action's label.
function setupElement(card: SetupCard): HTMLElement {
  const node = el("div", "card notice setup", `${clockTime(card.t)}  Harness chose: ${card.label}`);
  node.dataset.key = card.key;
  return node;
}

function provisionalHeading(card: ProvisionalCard): string {
  if (card.source === "summary") {
    return "Summarizing…";
  }
  return card.waiting ? "Waiting for memory audit…" : "Directing…";
}

// The summary or direction being written. Its reasoning shows dimmed until its text starts; the caret follows the text
// that is arriving. A director's memory searches show a progress line under the text.
function provisionalElement(card: ProvisionalCard): HTMLElement {
  const node = el("div", `card ${card.source} provisional`);
  node.dataset.key = card.key;
  node.append(el("div", "provisional-heading", provisionalHeading(card)));
  const streaming = card.streamKey !== null;
  if (card.reasoning !== "") {
    const reasoning = markdownElement(card.reasoning, "reasoning dimmed");
    if (streaming && card.text === "") {
      appendCaret(reasoning, caretElement());
    }
    node.append(reasoning);
  }
  if (card.text !== "") {
    const text = markdownElement(card.text, `${card.source}-text`);
    if (streaming) {
      appendCaret(text, caretElement());
    }
    node.append(text);
  }
  if (card.searches > 0) {
    node.append(el("div", "search-progress", `Searching memories… (request ${String(card.searches)})`));
  }
  return node;
}
