import type { Observation } from "../../protocol/observation.js";
import {
  headerTitle,
  phaseLabel,
  runCostUsd,
  runElapsedMs,
  statusText,
  type DecisionCard,
  type FeedState,
} from "../feed.js";
import { contextPercent, formatCount, formatDuration, formatPercent, formatTokens, formatUsd } from "../format.js";
import { statusTable, type StatusRow, type StatusTable } from "../status.js";
import { el } from "./dom.js";

export interface HeaderRefs {
  title: HTMLElement;
  status: HTMLElement;
  runTime: HTMLElement;
  decisions: HTMLElement;
  thinking: HTMLElement;
  tokens: HTMLElement;
  cached: HTMLElement;
  cost: HTMLElement;
  budget: HTMLElement;
  context: HTMLElement;
  contextLimit: HTMLElement;
}

// The header title and the stat tiles. `now` is the run's clock: wall time when live, the last event's time in replay.
export function renderHeader(feed: FeedState, now: number, refs: HeaderRefs): void {
  const totals = feed.totals;
  const promptTokens = totals.promptTokens;
  const summarizeAt = feed.run?.summarizeAtTokens ?? 0;
  const budget = feed.run?.maxCostUsdPerRun ?? null;
  setText(refs.title, headerTitle(feed.run));
  setText(refs.status, statusText(feed));
  setText(refs.runTime, formatDuration(runElapsedMs(feed, now)));
  setText(refs.decisions, formatCount(totals.decisions));
  setText(refs.thinking, formatDuration(totals.thinkingMs));
  setText(refs.tokens, formatTokens(promptTokens + totals.completionTokens));
  setText(refs.cached, `cached ${formatPercent(totals.cachedTokens, promptTokens)}`);
  setText(refs.cost, formatUsd(runCostUsd(feed)));
  setText(refs.budget, budget === null ? "of budget" : `of ${formatUsd(budget)} budget`);
  setText(refs.context, `${String(contextPercent(totals.lastPromptTokens, summarizeAt))}%`);
  setText(refs.contextLimit, summarizeAt > 0 ? `of ${formatTokens(summarizeAt)} tokens` : "of summary limit");
}

function setText(element: HTMLElement, text: string): void {
  element.replaceChildren(text);
}

// The status strip under the game: the place, then a table with one row per side. The table is a render of
// statusTable(); the phase is not here, the feed shows the phases.
export function renderStrip(observation: Observation | null, container: HTMLElement): void {
  container.replaceChildren();
  if (observation === null) {
    container.append(el("span", "muted", "Waiting for the first decision."));
    return;
  }
  const table = statusTable(observation);
  if (table.place !== null) {
    container.append(el("p", "status-place", table.place));
  }
  if (table.rows.length === 0) {
    container.append(el("p", "muted", "No run state in this observation."));
    return;
  }
  container.append(statusTableElement(table));
}

function statusTableElement(table: StatusTable): HTMLTableElement {
  const columns: { label: string; numeric: boolean }[] = [{ label: "Side", numeric: false }, { label: "HP", numeric: true }];
  if (table.showShield) {
    columns.push({ label: "Shield", numeric: true });
  }
  if (table.showAdvantage) {
    columns.push({ label: "Advantage", numeric: true });
  }
  columns.push({ label: "Score", numeric: true }, { label: "Chips", numeric: true });

  const node = el("table", "status-table");
  const head = el("tr");
  for (const column of columns) {
    head.append(el("th", column.numeric ? "num" : "", column.label));
  }
  const thead = el("thead");
  thead.append(head);
  const body = el("tbody");
  for (const row of table.rows) {
    const line = el("tr", row.side);
    line.append(el("td", "side", row.name));
    line.append(hpCell(row));
    if (table.showShield) {
      line.append(el("td", "num", row.shield));
    }
    if (table.showAdvantage) {
      line.append(el("td", "num", row.advantage));
    }
    line.append(el("td", "num", row.score), el("td", "num", row.chips));
    body.append(line);
  }
  node.append(thead, body);
  return node;
}

// The HP cell: a bar with the figures beside it, both right-aligned in the cell.
function hpCell(row: StatusRow): HTMLTableCellElement {
  const cell = el("td", "num");
  const wrap = el("div", "hp-cell");
  const bar = el("div", "bar");
  const fill = el("div", row.side === "foe" ? "bar-fill foe" : "bar-fill");
  const percent = row.maxHp > 0 ? Math.min(100, Math.max(0, (row.hp / row.maxHp) * 100)) : 0;
  fill.style.width = `${String(percent)}%`;
  bar.append(fill);
  wrap.append(bar, el("span", "", row.hpText));
  cell.append(wrap);
  return cell;
}

// The current decision: its phase, the game's dialogue, the prompt and the legal actions, with the chosen one marked.
export function renderDecision(card: DecisionCard | null, container: HTMLElement): void {
  container.replaceChildren();
  if (card === null) {
    container.append(el("p", "muted", "Waiting for the first decision."));
    return;
  }
  container.append(el("div", "decision-phase", `${phaseLabel(card.phase)} · decision #${String(card.seq)}`));
  const observation = card.observation;
  if (observation.dialogue !== null && observation.dialogue !== "") {
    container.append(el("p", "dialogue", observation.dialogue));
  }
  const decision = observation.decision;
  if (decision === null) {
    container.append(el("p", "muted", "No decision at this point in the game."));
    return;
  }
  container.append(el("p", "prompt", decision.prompt));
  const list = el("ol", "actions");
  for (const action of decision.actions) {
    list.append(el("li", action.id === card.actionId ? "chosen" : "", action.label));
  }
  container.append(list);
}

// The run's relics and lucky charms, with their text, and the deck size.
export function renderInventory(observation: Observation | null, container: HTMLElement): void {
  container.replaceChildren();
  const run = observation?.run ?? null;
  if (run === null) {
    return;
  }
  container.append(el("div", "strip-label", `Deck: ${formatCount(run.deck.length)} cards`));
  container.append(sectionTitle("Relics"));
  container.append(itemList(run.relics.map((relic) => ({ name: relic.name, text: relic.text }))));
  container.append(sectionTitle("Lucky charms"));
  container.append(itemList(run.luckyCharms.map((charm) => ({ name: charm.name, text: charm.text }))));
}

function sectionTitle(text: string): HTMLElement {
  return el("h3", "strip-label", text);
}

function itemList(items: readonly { name: string; text: string }[]): HTMLElement {
  if (items.length === 0) {
    return el("p", "muted", "none");
  }
  const list = el("ul", "inventory-list");
  for (const item of items) {
    const row = el("li");
    row.append(el("strong", "", item.name), el("span", "item-text", item.text));
    list.append(row);
  }
  return list;
}
