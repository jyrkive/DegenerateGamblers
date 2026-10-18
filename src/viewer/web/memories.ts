import type { Memory } from "../../memory/types.js";
import {
  ancestorsOf,
  childrenOf,
  conditionLabel,
  depthOf,
  visibleMemories,
  type MemorySort,
} from "../memory-browse.js";
import { el, htmlElement } from "./dom.js";
import { markdownElement } from "./markdown.js";

// The memory browser page: a searchable list of the agents' memories on the left, the selected memory on the right. It
// polls /api/memories, so a memory an agent saves shows up while the page is open.

const POLL_MS = 5000;

interface Listing {
  database: string;
  memories: Memory[];
}

const countTile = htmlElement("mem-count");
const refreshedTile = htmlElement("mem-refreshed");
const searchBox = htmlElement("mem-search");
const listPane = htmlElement("mem-list");
const detailPane = htmlElement("mem-detail");
const databaseLine = htmlElement("mem-db");
const treeButton = htmlElement("mem-sort-tree");
const recentButton = htmlElement("mem-sort-recent");

let memories: Memory[] = [];
let lastBody = "";
let query = "";
let sort: MemorySort = "tree";
let selected = decodeURIComponent(location.hash.slice(1));
let showRaw = false;

function render(): void {
  countTile.textContent = String(memories.length);
  treeButton.classList.toggle("active", sort === "tree");
  recentButton.classList.toggle("active", sort === "recent");
  renderList();
  renderDetail();
}

function renderList(): void {
  const rows = visibleMemories(memories, query, sort);
  if (rows.length === 0) {
    listPane.replaceChildren(el("div", "mem-empty", memories.length === 0 ? "No memories yet." : "No memory matches."));
    return;
  }
  listPane.replaceChildren(...rows.map((memory) => listRow(memory)));
}

function listRow(memory: Memory): HTMLElement {
  const row = el("button", "mem-row");
  row.type = "button";
  row.classList.toggle("selected", memory.path === selected);
  // An auto-created parent has no text; it is only a heading for its children.
  row.classList.toggle("empty", memory.text === "");
  if (sort === "tree" && query === "") {
    row.style.paddingLeft = `${String(10 + depthOf(memory.path) * 16)}px`;
  }
  row.append(el("span", "mem-row-title", memory.title), el("span", "mem-row-path", memory.path));
  row.addEventListener("click", () => {
    select(memory.path);
  });
  return row;
}

function renderDetail(): void {
  const memory = memories.find((candidate) => candidate.path === selected);
  if (memory === undefined) {
    detailPane.replaceChildren(
      el("div", "mem-empty", selected === "" ? "Pick a memory from the list." : `No memory at "${selected}".`),
    );
    return;
  }
  const crumbs = el("div", "mem-crumbs");
  for (const ancestor of ancestorsOf(memory.path)) {
    crumbs.append(crumbLink(ancestor, ancestor.slice(ancestor.lastIndexOf("/") + 1)), " / ");
  }
  crumbs.append(memory.path.slice(memory.path.lastIndexOf("/") + 1));

  const conditions = el("div", "mem-chips");
  if (memory.conditions.length === 0) {
    conditions.append(el("span", "mem-note", "None: loaded by hand only."));
  }
  for (const condition of memory.conditions) {
    conditions.append(el("span", condition.kind === "always" ? "mem-chip always" : "mem-chip", conditionLabel(condition)));
  }

  const nodes: HTMLElement[] = [
    el("h2", "mem-title", memory.title),
    crumbs,
    metaList(memory),
    el("h3", "mem-section", "Loads when (any of)"),
    conditions,
    textHeader(),
    memory.text === ""
      ? el("div", "mem-note", "No text: this note only groups its children.")
      : showRaw
        ? el("pre", "mem-raw", memory.text)
        : markdownElement(memory.text, "mem-text"),
  ];
  const children = childrenOf(memories, memory.path);
  if (children.length > 0) {
    const list = el("ul", "mem-children");
    for (const child of children) {
      const item = el("li");
      item.append(crumbLink(child.path, child.title));
      list.append(item);
    }
    nodes.push(el("h3", "mem-section", "Children"), list);
  }
  detailPane.replaceChildren(...nodes);
}

function metaList(memory: Memory): HTMLElement {
  const list = el("dl", "mem-meta");
  const rows: [string, string][] = [
    ["Path", memory.path],
    ["Updated", formatTime(memory.updatedAt)],
    ["Created", formatTime(memory.createdAt)],
    ["Written by", memory.authorModel ?? "by hand"],
    ["Run", memory.authorRunId ?? "none"],
    ["Length", `${String(memory.text.length)} characters`],
  ];
  for (const [label, value] of rows) {
    list.append(el("dt", "", label), el("dd", "", value));
  }
  return list;
}

// The "Text" heading with its Markdown/raw toggle.
function textHeader(): HTMLElement {
  const header = el("h3", "mem-section", "Text ");
  const toggle = el("button", "mem-crumb", showRaw ? "(show as Markdown)" : "(show raw)");
  toggle.type = "button";
  toggle.addEventListener("click", () => {
    showRaw = !showRaw;
    renderDetail();
  });
  header.append(toggle);
  return header;
}

function crumbLink(path: string, label: string): HTMLElement {
  const link = el("button", "mem-crumb", label);
  link.type = "button";
  link.addEventListener("click", () => {
    select(path);
  });
  return link;
}

function select(path: string): void {
  selected = path;
  history.replaceState(null, "", `#${encodeURIComponent(path)}`);
  render();
  detailPane.scrollTop = 0;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

async function refresh(): Promise<void> {
  try {
    const response = await fetch("/api/memories", { cache: "no-store" });
    if (!response.ok) {
      refreshedTile.textContent = `error ${String(response.status)}`;
      return;
    }
    const body = await response.text();
    refreshedTile.textContent = new Date().toLocaleTimeString();
    if (body === lastBody) {
      return;
    }
    lastBody = body;
    const listing = JSON.parse(body) as Listing;
    memories = listing.memories;
    databaseLine.textContent = listing.database;
    render();
  } catch {
    refreshedTile.textContent = "offline";
  }
}

searchBox.addEventListener("input", () => {
  query = searchBox instanceof HTMLInputElement ? searchBox.value : "";
  renderList();
});
treeButton.addEventListener("click", () => {
  sort = "tree";
  render();
});
recentButton.addEventListener("click", () => {
  sort = "recent";
  render();
});
window.addEventListener("hashchange", () => {
  selected = decodeURIComponent(location.hash.slice(1));
  render();
});

render();
void refresh();
setInterval(() => {
  void refresh();
}, POLL_MS);
