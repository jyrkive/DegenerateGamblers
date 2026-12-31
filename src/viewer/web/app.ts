import type { LiveViewerEvent, ViewerEvent } from "../events.js";
import {
  applyEvent,
  currentDecision,
  decodeTokensPerSecond,
  emptyFeed,
  selectDecision,
  type DecisionCard,
  type FeedState,
} from "../feed.js";
import { GAME_HEIGHT, GAME_WIDTH, gameScale, formatSeconds, formatSpeed } from "../format.js";
import { MultipartFrameParser, STREAM_BOUNDARY } from "../multipart.js";
import { lastSignalAt, signalLost } from "../signal.js";
import { cardElement } from "./cards.js";
import { htmlElement, imageElement } from "./dom.js";
import { renderDeckAndRelics, renderHeader, renderStrip, type HeaderRefs } from "./panels.js";
import { SpeechAlert } from "./speech.js";

// The viewer page. It follows the run's events over /events, shows the game frames from /stream (live) or the saved
// decision frame (replay), and renders the feed once per animation frame. It reads the session mode from /session.

type Mode = "live" | "replay";

// The game view says "No signal" when no frame has come for this long.
const TICK_MS = 500;
// After the frame stream ends or fails, the page reconnects after this long.
const RECONNECT_MS = 1000;
// The feed follows new cards while the reader is within this distance of the bottom.
const STICK_PX = 48;

let mode: Mode = "live";
let feed: FeedState = emptyFeed();
// The time of the latest event. In replay the run's clock is this, not the wall clock.
let lastEventT = 0;
let renderedGeneration = -1;
let lastFrameAt = 0;
// Live: the blob URL of the frame on screen, the one loading into the image, and whether any frame has loaded yet.
let shownFrameUrl: string | null = null;
let loadingFrameUrl: string | null = null;
let liveFrameReady = false;
const startedAt = Date.now();
let stuck = true;
let renderScheduled = false;
const dirtyKeys = new Set<string>();
const cardElements = new Map<string, HTMLElement>();

const feedEl = htmlElement("feed");
const jumpEl = htmlElement("jump");
const thinkingEl = htmlElement("thinking");
const thinkingTextEl = htmlElement("thinking-text");
const thinkingSpeedEl = htmlElement("thinking-speed");
const headerEl = htmlElement("top");
const layoutEl = htmlElement("layout");
const gameEl = imageElement("game");
const signalEl = htmlElement("signal");
const statusContentEl = htmlElement("status-content");
const deckEl = htmlElement("deck-relics");
const speechAlert = new SpeechAlert(
  htmlElement("speech-alert"),
  imageElement("speech-emotion"),
  htmlElement("speech-text"),
);

const headerRefs: HeaderRefs = {
  title: htmlElement("title"),
  status: htmlElement("tile-status"),
  runTime: htmlElement("tile-run-time"),
  decisions: htmlElement("tile-decisions"),
  thinking: htmlElement("tile-thinking"),
  tokens: htmlElement("tile-tokens"),
  cached: htmlElement("tile-cached"),
  context: htmlElement("tile-context"),
  contextLimit: htmlElement("tile-context-limit"),
  modelTiles: [...document.querySelectorAll<HTMLElement>("[data-model-tile]")],
};

void start();

async function start(): Promise<void> {
  const session = await fetchSession();
  mode = session.mode;
  speechAlert.setVolume(session.speechVolume);
  if (mode === "live") {
    void followStream();
  }
  const source = new EventSource("/events");
  source.onmessage = (message: MessageEvent<string>) => {
    const viewerEvent = parseEvent(message.data);
    if (viewerEvent !== null) {
      lastFrameAt = lastSignalAt(lastFrameAt, viewerEvent, Date.now());
      if (viewerEvent.type !== "frame_idle") {
        apply(viewerEvent);
      }
    }
  };
  gameEl.addEventListener("load", () => {
    if (mode === "live") {
      liveFrameLoaded();
    } else {
      gameEl.hidden = false;
      signalEl.hidden = true;
    }
    applyLayout();
  });
  gameEl.addEventListener("error", () => {
    if (mode === "live") {
      liveFrameFailed();
      return;
    }
    gameEl.hidden = true;
    signalEl.hidden = false;
    signalEl.textContent = "The saved frame could not be loaded";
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

interface Session {
  mode: Mode;
  // The speech volume preference (speech.volume from the config the server started with). Absent means full.
  speechVolume?: number;
}

async function fetchSession(): Promise<Session> {
  try {
    const response = await fetch("/session");
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "mode" in body) {
      const speechVolume =
        "speechVolume" in body && typeof body.speechVolume === "number" ? body.speechVolume : undefined;
      const session: Session = {
        mode: body.mode === "replay" ? "replay" : "live",
        ...(speechVolume === undefined ? {} : { speechVolume }),
      };
      return session;
    }
  } catch {
    // The page works as a live view when the session cannot be read.
  }
  const fallback: Session = { mode: "live" };
  return fallback;
}

function parseEvent(data: string): LiveViewerEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || !("type" in value) || !("t" in value)) {
    return null;
  }
  return value as LiveViewerEvent;
}

function apply(viewerEvent: ViewerEvent): void {
  feed = applyEvent(feed, viewerEvent);
  lastEventT = Math.max(lastEventT, viewerEvent.t);
  for (const key of feed.touched) {
    dirtyKeys.add(key);
  }
  if (viewerEvent.type === "speech") {
    speechAlert.show(viewerEvent);
  }
  if (viewerEvent.type === "speech_chunk") {
    speechAlert.chunk(viewerEvent);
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
      // The card was removed, as the provisional card is when its summary or direction arrives.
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
  renderStrip(observation, statusContentEl);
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
  const speed = decodeTokensPerSecond(feed);
  thinkingEl.hidden = false;
  thinkingTextEl.textContent = `${who} ${verb}… ${formatSeconds(now - pending.since)}`;
  thinkingSpeedEl.textContent = speed === null ? "" : formatSpeed(speed);
}

// Live: reads the frame stream with fetch and shows each frame as it arrives. The stream is not the image's source, since
// an image does not report each part. When the stream ends or fails, the page reconnects after RECONNECT_MS, for as long
// as it is open.
async function followStream(): Promise<void> {
  for (;;) {
    try {
      const response = await fetch("/stream", { cache: "no-store" });
      if (response.body === null) {
        throw new Error("the frame stream has no body");
      }
      const reader = response.body.getReader();
      const parser = new MultipartFrameParser(STREAM_BOUNDARY);
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        for (const frame of parser.push(chunk.value)) {
          showLiveFrame(frame);
        }
      }
    } catch {
      // The stream failed; the page reconnects below.
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, RECONNECT_MS);
    });
  }
}

// A complete frame counts as arrived. It is loaded into the image; a frame still loading when a newer one arrives is dropped.
function showLiveFrame(png: Uint8Array): void {
  lastFrameAt = Date.now();
  if (loadingFrameUrl !== null) {
    URL.revokeObjectURL(loadingFrameUrl);
  }
  // A copy with an ArrayBuffer behind it, which the Blob constructor requires.
  loadingFrameUrl = URL.createObjectURL(new Blob([new Uint8Array(png)], { type: "image/png" }));
  gameEl.src = loadingFrameUrl;
}

// The loaded frame replaces the one on screen, and the one it replaces is revoked. A load for a frame already dropped is
// ignored.
function liveFrameLoaded(): void {
  if (loadingFrameUrl === null || gameEl.src !== loadingFrameUrl) {
    return;
  }
  if (shownFrameUrl !== null) {
    URL.revokeObjectURL(shownFrameUrl);
  }
  shownFrameUrl = loadingFrameUrl;
  loadingFrameUrl = null;
  liveFrameReady = true;
  updateSignal(Date.now());
}

// A frame the browser cannot decode is dropped and the frame on screen stays. The overlay is left to updateSignal.
function liveFrameFailed(): void {
  if (loadingFrameUrl === null || gameEl.src !== loadingFrameUrl) {
    return;
  }
  URL.revokeObjectURL(loadingFrameUrl);
  loadingFrameUrl = null;
  if (shownFrameUrl !== null) {
    gameEl.src = shownFrameUrl;
  }
}

// Live: "No signal" while no frame has come for SIGNAL_AFTER_MS, with the image hidden. Otherwise the overlay is hidden
// and the image shows once a frame has loaded.
function updateSignal(now: number): void {
  if (mode !== "live") {
    return;
  }
  if (signalLost(now, lastFrameAt, startedAt)) {
    gameEl.hidden = true;
    signalEl.hidden = false;
    signalEl.textContent = "No signal";
    return;
  }
  signalEl.hidden = true;
  gameEl.hidden = !liveFrameReady;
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
