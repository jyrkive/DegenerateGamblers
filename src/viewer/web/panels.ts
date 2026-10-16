import type { Observation } from "../../protocol/observation.js";
import { headerTitle, modelTilesShown, runCostUsd, runElapsedMs, statusText, type FeedState } from "../feed.js";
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
  // The tiles of the model: hidden when the run has no model.
  modelTiles: HTMLElement[];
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
  for (const tile of refs.modelTiles) {
    tile.hidden = !modelTilesShown(feed);
  }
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

// The table's columns, in order: Side; HP as the bar, the current HP and "/max"; the optional Shield and Advantage;
// Score as the score and "/max"; Chips. Each slash sits in a column of its own, so it lines up across the rows.
function statusTableElement(table: StatusTable): HTMLTableElement {
  const node = el("table", "status-table");
  node.append(statusHead(table), statusBody(table));
  return node;
}

function statusHead(table: StatusTable): HTMLTableSectionElement {
  const head = el("tr");
  head.append(el("th", "side", "Side"), groupHeader("HP", 3));
  if (table.showShield) {
    head.append(el("th", "num", "Shield"));
  }
  if (table.showAdvantage) {
    head.append(el("th", "num", "Advantage"));
  }
  head.append(groupHeader("Score", 2), el("th", "num", "Chips"));
  const thead = el("thead");
  thead.append(head);
  return thead;
}

function groupHeader(text: string, span: number): HTMLTableCellElement {
  const cell = el("th", "group", text);
  cell.colSpan = span;
  return cell;
}

function statusBody(table: StatusTable): HTMLTableSectionElement {
  const body = el("tbody");
  for (const row of table.rows) {
    const line = el("tr", row.side);
    line.append(
      el("td", "side", row.name),
      barCell(row),
      el("td", "num joined", row.hpText),
      el("td", "slash", `/${row.maxHpText}`),
    );
    if (table.showShield) {
      line.append(el("td", "num", row.shield));
    }
    if (table.showAdvantage) {
      line.append(el("td", "num", row.advantage));
    }
    line.append(
      el("td", "num joined", row.score),
      el("td", "slash", row.maxScore === null ? "" : `/${row.maxScore}`),
      el("td", "num", row.chips),
    );
    body.append(line);
  }
  return body;
}

// The HP bar, filled to the share of the maximum that is left. Its width is fixed, so the bars line up.
function barCell(row: StatusRow): HTMLTableCellElement {
  const cell = el("td", "bar-cell");
  const bar = el("div", "bar");
  const fill = el("div", row.side === "foe" ? "bar-fill foe" : "bar-fill");
  const percent = row.maxHp > 0 ? Math.min(100, Math.max(0, (row.hp / row.maxHp) * 100)) : 0;
  fill.style.width = `${String(percent)}%`;
  bar.append(fill);
  cell.append(bar);
  return cell;
}

// The run's deck size, its relics and its lucky charms, each with its text. Lucky charms show only when there are any.
export function renderDeckAndRelics(observation: Observation | null, container: HTMLElement): void {
  container.replaceChildren();
  const run = observation?.run ?? null;
  if (run === null) {
    return;
  }
  container.append(el("p", "deck-size", `Deck: ${formatCount(run.deck.length)} cards`));
  container.append(el("h3", "pane-label", "Relics"));
  container.append(itemList(run.relics.map((relic) => ({ name: relic.name, text: relic.text }))));
  if (run.luckyCharms.length > 0) {
    container.append(el("h3", "pane-label", "Lucky charms"));
    container.append(itemList(run.luckyCharms.map((charm) => ({ name: charm.name, text: charm.text }))));
  }
}

function itemList(items: readonly { name: string; text: string }[]): HTMLElement {
  if (items.length === 0) {
    return el("p", "muted", "none");
  }
  const list = el("ul", "item-list");
  for (const item of items) {
    const row = el("li");
    row.append(el("strong", "", item.name), el("span", "item-text", item.text));
    list.append(row);
  }
  return list;
}
