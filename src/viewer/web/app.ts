import type { ViewerEvent } from "../events.js";
import {
  applyEvent,
  currentDecision,
  emptyFeed,
  selectDecision,
  type DecisionCard,
  type FeedState,
} from "../feed.js";
import { GAME_HEIGHT, GAME_WIDTH, gameScale, formatSeconds } from "../format.js";
import { cardElement } from "./cards.js";
import { htmlElement, imageElement } from "./dom.js";
import { renderDeckAndRelics, renderHeader, renderStrip, type HeaderRefs } from "./panels.js";

// The viewer page. It follows the run's events over /events, shows the game frames from /stream (live) or the saved
// decision frame (replay), and renders the feed once per animation frame. It reads the session mode from /session.

type Mode = "live" | "replay";

// The game view says "No signal" when no frame has come for this long.
const SIGNAL_AFTER_MS = 3000;
const TICK_MS = 500;
// The feed follows new cards while the reader is within this distance of the bottom.
const STICK_PX = 48;

let mode: Mode = "live";
let feed: FeedState = emptyFeed();
// The time of the latest event. In replay the run's clock is this, not the wall clock.
let lastEventT = 0;
let renderedGeneration = -1;
let lastFrameAt = 0;
const startedAt = Date.now();
let stuck = true;
let renderScheduled = false;
const dirtyKeys = new Set<string>();
const cardElements = new Map<string, HTMLElement>();

const feedEl = htmlElement("feed");
const jumpEl = htmlElement("jump");
const thinkingEl = htmlElement("thinking");
const headerEl = htmlElement("top");
const layoutEl = htmlElement("layout");
const gameEl = imageElement("game");
const signalEl = htmlElement("signal");
const stripEl = htmlElement("status-strip");
const deckEl = htmlElement("deck-relics");

const headerRefs: HeaderRefs = {
  title: htmlElement("title"),
  status: htmlElement("tile-status"),
  runTime: htmlElement("tile-run-time"),
  decisions: htmlElement("tile-decisions"),
  thinking: htmlElement("tile-thinking"),
  tokens: htmlElement("tile-tokens"),
  cached: htmlElement("tile-cached"),
  cost: htmlElement("tile-cost"),
  budget: htmlElement("tile-budget"),
  context: htmlElement("tile-context"),
  contextLimit: htmlElement("tile-context-limit"),
};

void start();

async function start(): Promise<void> {
  mode = await fetchMode();
  if (mode === "live") {
    gameEl.src = "/stream";
  }
  const source = new EventSource("/events");
  source.onmessage = (message: MessageEvent<string>) => {
    const viewerEvent = parseEvent(message.data);
    if (viewerEvent !== null) {
      apply(viewerEvent);
    }
  };
  gameEl.addEventListener("load", () => {
    if (mode === "live") {
      lastFrameAt = Date.now();
    }
    gameEl.hidden = false;
    signalEl.hidden = true;
    applyLayout();
  });
  gameEl.addEventListener("error", () => {
    gameEl.hidden = true;
    signalEl.hidden = false;
    signalEl.textContent = mode === "live" ? "No signal" : "The saved frame could not be loaded";
  });
  // The header's height changes with its text, and the window's size changes both.
  new ResizeObserver(() => {
    applyLayout();
  }).observe(headerEl);
  window.addEventListener("resize", () => {
    applyLayout();
  });
  applyLayout();
  feedEl.addEventListener("scroll", () => {
    stuck = feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < STICK_PX;
    if (stuck) {
      jumpEl.hidden = true;
    }
  });
  jumpEl.addEventListener("click", () => {
    stuck = true;
    feedEl.scrollTop = feedEl.scrollHeight;
    jumpEl.hidden = true;
  });
  setInterval(tick, TICK_MS);
  scheduleRender();
}

async function fetchMode(): Promise<Mode> {
  try {
    const response = await fetch("/session");
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "mode" in body && body.mode === "replay") {
      return "replay";
    }
  } catch {
    // The page works as a live view when the session cannot be read.
  }
  return "live";
}

function parseEvent(data: string): ViewerEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || !("type" in value) || !("t" in value)) {
    return null;
  }
  return value as ViewerEvent;
}

function apply(viewerEvent: ViewerEvent): void {
  feed = applyEvent(feed, viewerEvent);
  lastEventT = Math.max(lastEventT, viewerEvent.t);
  for (const key of feed.touched) {
    dirtyKeys.add(key);
  }
  scheduleRender();
}

// The run's clock: wall time while live, the last event's time in replay.
function nowMs(): number {
  return mode === "live" ? Date.now() : lastEventT;
}

function scheduleRender(): void {
  if (renderScheduled) {
    return;
  }
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    render();
  });
}

function render(): void {
  if (feed.generation !== renderedGeneration) {
    renderedGeneration = feed.generation;
    feedEl.replaceChildren();
    cardElements.clear();
    stuck = true;
    for (const card of feed.cards) {
      dirtyKeys.add(card.key);
    }
  }
  renderCards();
  renderPanels();
}

function renderCards(): void {
  const keys = [...dirtyKeys];
  dirtyKeys.clear();
  let added = false;
  for (const key of keys) {
    const card = feed.cards.find((candidate) => candidate.key === key);
    if (card === undefined) {
      // The card was removed, as the provisional summary card is when the summary arrives.
      cardElements.get(key)?.remove();
      cardElements.delete(key);
      continue;
    }
    const element = cardElement(card, onSelect);
    const previous = cardElements.get(key);
    if (previous !== undefined) {
      previous.replaceWith(element);
    } else {
      feedEl.append(element);
      added = true;
    }
    cardElements.set(key, element);
  }
  refreshSelection();
  if (stuck) {
    feedEl.scrollTop = feedEl.scrollHeight;
  } else if (added) {
    jumpEl.hidden = false;
  }
}

// Replay only: a click on a decision shows its frame and panels; a second click on it returns to the newest.
function onSelect(seq: number): void {
  if (mode !== "replay") {
    return;
  }
  feed = selectDecision(feed, feed.selectedSeq === seq ? null : seq);
  renderPanels();
  refreshSelection();
}

function refreshSelection(): void {
  const selectedKey = mode === "replay" ? currentDecision(feed)?.key ?? null : null;
  for (const [key, element] of cardElements) {
    element.classList.toggle("selected", key === selectedKey);
  }
}

function renderPanels(): void {
  const now = nowMs();
  const decision = currentDecision(feed);
  const observation = decision?.observation ?? feed.latest;
  renderHeader(feed, now, headerRefs);
  renderStrip(observation, stripEl);
  renderDeckAndRelics(observation, deckEl);
  renderGame(decision);
  renderThinking(now);
}

// Live: the stream is the image. Replay: the selected decision's saved frame, if there is one.
function renderGame(decision: DecisionCard | null): void {
  if (mode === "live") {
    return;
  }
  if (decision === null) {
    showMessage("Waiting for the first decision.");
    return;
  }
  if (decision.frame === null) {
    showMessage("No frame was saved for this decision.");
    return;
  }
  const source = `/frames/${decision.frame}`;
  if (gameEl.getAttribute("src") !== source) {
    gameEl.src = source;
  }
}

function showMessage(text: string): void {
  gameEl.hidden = true;
  signalEl.hidden = false;
  signalEl.textContent = text;
}

function renderThinking(now: number): void {
  const pending = feed.pending;
  if (mode !== "live" || pending === null) {
    thinkingEl.hidden = true;
    return;
  }
  const who = feed.run?.model ?? "The model";
  const verb = pending.kind === "summary" ? "is summarizing" : "is thinking";
  thinkingEl.hidden = false;
  thinkingEl.textContent = `${who} ${verb}… ${formatSeconds(now - pending.since)}`;
}

// Live: "No signal" once no frame has come for SIGNAL_AFTER_MS.
function updateSignal(now: number): void {
  if (mode !== "live") {
    return;
  }
  const since = lastFrameAt === 0 ? startedAt : lastFrameAt;
  if (now - since > SIGNAL_AFTER_MS) {
    gameEl.hidden = true;
    signalEl.hidden = false;
    signalEl.textContent = "No signal";
  }
}

function tick(): void {
  const now = nowMs();
  renderHeader(feed, now, headerRefs);
  renderThinking(now);
  updateSignal(Date.now());
}

// The game is drawn at a whole-number scale that leaves room for the feed beside it and the panels below it. A scale of
// 2 or more gives the wide layout (feed on the left, game on the right); otherwise the page stacks in one column.
const WIDE_MIN_PX = 1100;
const MIN_WIDE_SCALE = 2;

function applyLayout(): void {
  const headerHeight = headerEl.offsetHeight;
  const scale = gameScale(window.innerWidth, window.innerHeight, headerHeight);
  const wide = scale >= MIN_WIDE_SCALE && window.innerWidth >= WIDE_MIN_PX;
  const style = document.documentElement.style;
  style.setProperty("--header-h", `${String(headerHeight)}px`);
  style.setProperty("--game-w", `${String(GAME_WIDTH * scale)}px`);
  style.setProperty("--game-h", `${String(GAME_HEIGHT * scale)}px`);
  layoutEl.dataset.mode = wide ? "wide" : "single";
  gameEl.style.width = `${String(GAME_WIDTH * scale)}px`;
  gameEl.style.height = `${String(GAME_HEIGHT * scale)}px`;
}
