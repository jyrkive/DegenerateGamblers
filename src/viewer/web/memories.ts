import type { Memory, MemoryLink } from "../../memory/types.js";
import {
  ancestorsOf,
  childRows,
  conditionLabel,
  depthOf,
  linksTo,
  visibleRows,
  type BrowseRow,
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
  links: MemoryLink[];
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
let links: MemoryLink[] = [];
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
  const rows = visibleRows(memories, links, query, sort);
  if (rows.length === 0) {
    listPane.replaceChildren(el("div", "mem-empty", memories.length === 0 ? "No memories yet." : "No memory matches."));
    return;
  }
  listPane.replaceChildren(...rows.map((row) => listRow(row)));
}

function listRow(item: BrowseRow): HTMLElement {
  const row = el("button", "mem-row");
  row.type = "button";
  if (sort === "tree" && query === "") {
    row.style.paddingLeft = `${String(10 + depthOf(item.path) * 16)}px`;
  }
  if (item.kind === "link") {
    // A link is shown at its own path, with the note it stands for; clicking it selects that note.
    row.classList.add("link");
    row.append(
      el("span", "mem-row-title", item.title),
      el("span", "mem-row-path", `${item.path} → ${item.link.target}`),
    );
    row.addEventListener("click", () => {
      select(item.link.target);
    });
    return row;
  }
  const memory = item.memory;
  row.classList.toggle("selected", memory.path === selected);
  // An auto-created parent has no text; it is only a heading for its children.
  row.classList.toggle("empty", memory.text === "");
  row.append(el("span", "mem-row-title", memory.title), el("span", "mem-row-path", memory.path));
  row.addEventListener("click", () => {
    select(memory.path);
  });
  return row;
}

function renderDetail(): void {
  // A path that names a link shows the note the link stands for.
  const target = links.find((link) => link.path === selected)?.target ?? selected;
  const memory = memories.find((candidate) => candidate.path === target);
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
  const linkedFrom = linksTo(links, memory.path);
  if (linkedFrom.length > 0) {
    const list = el("ul", "mem-children");
    for (const link of linkedFrom) {
      list.append(el("li", "mem-link-from", link.path));
    }
    nodes.push(el("h3", "mem-section", "Linked from"), list);
  }
  const children = childRows(memories, links, memory.path);
  if (children.length > 0) {
    const list = el("ul", "mem-children");
    for (const child of children) {
      const item = el("li");
      if (child.kind === "link") {
        item.classList.add("link");
        item.append(crumbLink(child.link.target, `${child.path} → ${child.title}`));
      } else {
        item.append(crumbLink(child.path, child.title));
      }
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
    links = listing.links;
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
