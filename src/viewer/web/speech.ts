import type { SpeechEvent } from "../events.js";

// The speech alert in the status strip: Max's emotion image on the left and the line on the right. It slides in from
// below the pane with ease-out sine, stays for HOLD_MS, and slides back out with ease-in sine. A line that arrives while
// the alert is shown replaces the text and emotion in place and resets the timer; one that arrives while the alert is
// sliding out switches it back to sliding in at once.

export const SPEECH_SLIDE_MS = 400;
export const SPEECH_HOLD_MS = 8000;

const SHOWN_CLASS = "shown";
const LEAVING_CLASS = "leaving";

export class SpeechAlert {
  private readonly alertEl: HTMLElement;
  private readonly imageEl: HTMLImageElement;
  private readonly textEl: HTMLElement;
  private audio: HTMLAudioElement | null = null;
  private holdTimer: number | undefined;
  private leaveTimer: number | undefined;

  constructor(alertEl: HTMLElement, imageEl: HTMLImageElement, textEl: HTMLElement) {
    this.alertEl = alertEl;
    this.imageEl = imageEl;
    this.textEl = textEl;
  }

  show(line: Pick<SpeechEvent, "text" | "emotion" | "audio">): void {
    this.textEl.textContent = line.text;
    this.imageEl.src = `/assets/max-emotions/${line.emotion}.png`;
    this.imageEl.alt = `Max: ${line.emotion}`;
    this.stopAudio();
    if (line.audio !== null) {
      const audio = new Audio(line.audio);
      this.audio = audio;
      void audio.play().catch(() => {
        // Autoplay may be refused before the page has a user gesture; the alert still shows.
      });
    }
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
    if (this.audio !== null) {
      this.audio.pause();
      this.audio.currentTime = 0;
      this.audio = null;
    }
  }
}
