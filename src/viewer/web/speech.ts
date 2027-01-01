import type { SpeechChunkEvent, SpeechEvent } from "../events.js";
import { StreamReadiness } from "./stream-readiness.js";

// The speech alert in the status strip: Max's emotion image on the left and the line on the right. It slides in from
// below the pane with ease-out sine, stays for HOLD_MS, and slides back out with ease-in sine. A line that arrives while
// the alert is shown replaces the text and emotion in place and resets the timer; one that arrives while the alert is
// sliding out switches it back to sliding in at once.
//
// Live lines stream in as speech_chunk packets, but generation is slower than realtime, so the page buffers
// them: the alert shows and playback starts only when StreamReadiness estimates generation will finish well
// before playback ends (at the latest on the final packet). A page that joins mid-stream (or misses the
// stream) falls back to the WAV file if no packet arrives shortly after the line, but keeps the pending
// stream: packets that arrive afterwards still take over from the file. Replay has no packets, so the
// finished WAV plays.

export const SPEECH_SLIDE_MS = 400;
export const SPEECH_HOLD_MS = 8000;
// How long a streamed line may go after showing without its first packet before the page plays its WAV file.
export const SPEECH_CHUNK_WAIT_MS = 1500;

function packetSeconds(packet: SpeechChunkEvent): number {
  let padding = 0;
  if (packet.pcm.endsWith("==")) {
    padding = 2;
  } else if (packet.pcm.endsWith("=")) {
    padding = 1;
  }
  const bytes = Math.floor(packet.pcm.length / 4) * 3 - padding;
  return Math.max(0, bytes) / 2 / packet.sampleRate;
}

interface PendingStream {
  line: SpeechEvent;
  readiness: StreamReadiness;
  packets: SpeechChunkEvent[];
}

const SHOWN_CLASS = "shown";
const LEAVING_CLASS = "leaving";

export class SpeechAlert {
  private readonly alertEl: HTMLElement;
  private readonly imageEl: HTMLImageElement;
  private readonly textEl: HTMLElement;
  private audio: HTMLAudioElement | null = null;
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private volume = 1;
  private sources: AudioBufferSourceNode[] = [];
  private streamName: number | null = null;
  private pending: PendingStream | null = null;
  private nextPlayAt = 0;
  private chunkTimer: number | undefined;
  private holdTimer: number | undefined;
  private leaveTimer: number | undefined;

  constructor(alertEl: HTMLElement, imageEl: HTMLImageElement, textEl: HTMLElement) {
    this.alertEl = alertEl;
    this.imageEl = imageEl;
    this.textEl = textEl;
  }

  // The viewer's speech volume preference (speech.volume, read from /session): applies to the line playing
  // now and to every later one, live or replayed. Absent or invalid means full volume. Clamped to 0..1,
  // which is what the page's audio sinks accept (HTMLAudioElement.volume throws outside it).
  setVolume(volume: number | undefined): void {
    this.volume = volume === undefined || Number.isNaN(volume) ? 1 : Math.min(1, Math.max(0, volume));
    if (this.gain !== null) {
      this.gain.gain.value = this.volume;
    }
    if (this.audio !== null) {
      this.audio.volume = this.volume;
    }
  }

  show(line: SpeechEvent): void {
    if (line.stream === true) {
      // Buffer the packets; the alert shows and playback starts together when generation is
      // near-certain to stay ahead. A line already showing keeps playing until then.
      this.pending = { line, readiness: new StreamReadiness(line.text), packets: [] };
      const audioUrl = line.audio;
      clearTimeout(this.chunkTimer);
      this.chunkTimer = window.setTimeout(() => {
        // No packet arrived (late joiner, or generation slower than the wait): play the WAV instead, but
        // keep the pending stream so packets arriving later still replace the file playback. The WAV's
        // header sizes are patched per packet by the worker, so a still-growing file decodes as a prefix.
        if (this.pending !== null && this.pending.packets.length === 0 && audioUrl !== null) {
          this.showLine(this.pending.line);
          this.playFile(audioUrl);
        }
      }, SPEECH_CHUNK_WAIT_MS);
      return;
    }
    this.pending = null;
    this.showLine(line);
    if (line.audio !== null) {
      this.playFile(line.audio);
    }
  }

  // One streamed packet of the line on show, played right after the packets before it.
  chunk(packet: SpeechChunkEvent): void {
    if (this.pending !== null && packet.name === this.pending.line.name) {
      this.pending.packets.push(packet);
      const ready = this.pending.readiness.observe(packetSeconds(packet), performance.now(), packet.final === true);
      if (ready) {
        this.startPending();
      }
      return;
    }
    if (packet.name !== this.streamName) {
      return;
    }
    this.schedule(packet.pcm, packet.sampleRate);
    // Keep the alert up while the line is still arriving and playing.
    this.armHoldTimer();
  }

  private showLine(line: SpeechEvent): void {
    this.textEl.textContent = line.text;
    this.imageEl.src = `/assets/max-emotions/${line.emotion}.png`;
    this.imageEl.alt = `Max: ${line.emotion}`;
    this.stopAudio();
    this.armHoldTimer();
  }

  private startPending(): void {
    const pending = this.pending;
    if (pending === null) {
      return;
    }
    this.pending = null;
    this.showLine(pending.line);
    this.streamName = pending.line.name;
    this.nextPlayAt = 0;
    for (const packet of pending.packets) {
      this.schedule(packet.pcm, packet.sampleRate);
    }
  }

  private schedule(pcmBase64: string, sampleRate: number): void {
    const ctx = (this.ctx ??= new AudioContext());
    void ctx.resume().catch(() => undefined);
    const binary = atob(pcmBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
    if (samples.length === 0) {
      // The final packet carries no audio; it only ends the stream (see chunk()).
      return;
    }
    const buffer = ctx.createBuffer(1, samples.length, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i += 1) {
      data[i] = (samples[i] ?? 0) / 32768;
    }
    // A GainNode always has one output; numberOfOutputs does not count connections, so the link to the
    // destination cannot be inferred from it. Create the node and connect it once.
    let gain = this.gain;
    if (gain === null) {
      gain = ctx.createGain();
      gain.connect(ctx.destination);
      this.gain = gain;
    }
    gain.gain.value = this.volume;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(gain);
    const startAt = Math.max(ctx.currentTime + 0.05, this.nextPlayAt);
    source.start(startAt);
    this.nextPlayAt = startAt + buffer.duration;
    this.sources.push(source);
  }

  private playFile(url: string): void {
    const audio = new Audio(url);
    audio.volume = this.volume;
    this.audio = audio;
    void audio.play().catch(() => {
      // Autoplay may be refused before the page has a user gesture; the alert still shows.
    });
  }

  private armHoldTimer(): void {
    clearTimeout(this.holdTimer);
    clearTimeout(this.leaveTimer);
    // A line arriving while the alert is sliding out switches to sliding in at once.
    this.alertEl.classList.remove(LEAVING_CLASS);
    this.alertEl.classList.add(SHOWN_CLASS);
    this.holdTimer = window.setTimeout(() => {
      this.alertEl.classList.remove(SHOWN_CLASS);
      this.alertEl.classList.add(LEAVING_CLASS);
      this.leaveTimer = window.setTimeout(() => {
        this.alertEl.classList.remove(LEAVING_CLASS);
      }, SPEECH_SLIDE_MS);
    }, SPEECH_HOLD_MS);
  }

  private stopAudio(): void {
    clearTimeout(this.chunkTimer);
    this.streamName = null;
    for (const source of this.sources) {
      try {
        source.stop();
      } catch {
        // Already stopped.
      }
      source.disconnect();
    }
    this.sources = [];
    if (this.audio !== null) {
      this.audio.pause();
      this.audio.currentTime = 0;
      this.audio = null;
    }
  }
}
