import type { PlaybackReport, SegmentHeader } from "@shared/protocol";

interface Item {
  header: SegmentHeader;
  url: string;
  started: boolean;
}

/** 0.1 s of silence, played inside the Start tap to unlock audio on iOS. */
function silentWavUrl(): string {
  const samples = 800;
  const buf = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + samples * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true);
  v.setUint32(28, 16000, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, samples * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

export interface PlayerCallbacks {
  report(r: PlaybackReport): void;
  /** Autoplay was blocked; the user must tap to continue. */
  onBlocked(): void;
  /** The browser paused playback on its own (e.g. headphones unplugged). */
  onExternalPause(): void;
  onPlayingChange(playing: boolean): void;
}

/**
 * Plays server audio segments in order through a single <audio> element.
 *
 * A single element is used because iOS only allows programmatic playback on
 * an element that was first played inside a user gesture. HTMLAudioElement
 * also gives pitch-preserving playback-rate changes for 0.75×–2× speeds.
 */
export class AudioPlayer {
  epoch = 0;
  /** Segments received in the current epoch (sent to the server on reconnect). */
  readonly receivedIds = new Set<string>();
  private readonly el: HTMLAudioElement;
  private queue: Item[] = [];
  private current?: Item;
  private held = false;
  private rate = 1;
  private lastProgressAt = 0;
  private expectingPause = false;
  private volumeControllable = true;

  constructor(private readonly cb: PlayerCallbacks) {
    this.el = new Audio();
    this.el.preload = "auto";
    const pitchEl = this.el as HTMLAudioElement & { preservesPitch?: boolean; webkitPreservesPitch?: boolean };
    pitchEl.preservesPitch = true;
    pitchEl.webkitPreservesPitch = true;
    this.el.addEventListener("ended", () => this.onEnded());
    this.el.addEventListener("timeupdate", () => this.onTimeUpdate());
    this.el.addEventListener("error", () => this.onError("Audio could not be decoded"));
    this.el.addEventListener("pause", () => this.onPauseEvent());
    this.el.addEventListener("playing", () => this.cb.onPlayingChange(true));
  }

  /** Call synchronously inside a user gesture (e.g. the Start tap). */
  unlock(): void {
    if (this.current) return;
    this.el.src = silentWavUrl();
    this.el.play().catch(() => {});
    // iOS ignores element.volume (always 1); detect that so ducking falls back to pausing.
    try {
      this.el.volume = 0.5;
      this.volumeControllable = this.el.volume === 0.5;
      this.el.volume = 1;
    } catch {
      this.volumeControllable = false;
    }
  }

  get isPlaying(): boolean {
    return !!this.current && !this.el.paused;
  }
  get canDuck(): boolean {
    return this.volumeControllable;
  }

  reset(epoch: number, paused: boolean): void {
    this.epoch = epoch;
    this.receivedIds.clear();
    this.held = paused;
    this.stopCurrent();
    for (const item of this.queue) URL.revokeObjectURL(item.url);
    this.queue = [];
  }

  enqueue(header: SegmentHeader, audio: Uint8Array): void {
    if (header.epoch !== this.epoch) return; // stale audio from an earlier response
    if (this.receivedIds.has(header.segmentId)) return;
    this.receivedIds.add(header.segmentId);
    const blob = new Blob([audio as BlobPart], { type: header.mimeType });
    this.queue.push({ header, url: URL.createObjectURL(blob), started: false });
    if (!this.current && !this.held) void this.playNext();
  }

  pause(): void {
    this.held = true;
    if (this.current && !this.el.paused) {
      this.expectingPause = true;
      this.el.pause();
      this.reportProgress(true);
    }
  }

  resume(fromSegmentStart = false): void {
    this.held = false;
    this.unduck();
    if (this.current) {
      if (fromSegmentStart) this.el.currentTime = 0;
      this.el.play().catch((err) => this.onPlayError(err));
    } else {
      void this.playNext();
    }
  }

  setRate(rate: number): void {
    this.rate = rate;
    this.el.defaultPlaybackRate = rate;
    this.el.playbackRate = rate;
  }

  duck(): void {
    if (this.volumeControllable) this.el.volume = 0.2;
  }

  unduck(): void {
    if (this.volumeControllable) this.el.volume = 1;
  }

  private stopCurrent(): void {
    if (this.current) {
      this.expectingPause = true;
      this.el.pause();
      this.el.removeAttribute("src");
      this.el.load();
      URL.revokeObjectURL(this.current.url);
      this.current = undefined;
      this.cb.onPlayingChange(false);
    }
  }

  private async playNext(): Promise<void> {
    if (this.current || this.held) return;
    const item = this.queue.shift();
    if (!item) {
      this.cb.onPlayingChange(false);
      return;
    }
    this.current = item;
    this.el.src = item.url;
    this.el.defaultPlaybackRate = this.rate;
    this.el.playbackRate = this.rate;
    if (item.header.startOffsetMs > 0) {
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        this.el.addEventListener("loadedmetadata", done, { once: true });
        this.el.addEventListener("error", done, { once: true });
      });
      if (this.current !== item) return;
      try {
        this.el.currentTime = item.header.startOffsetMs / 1000;
      } catch {
        /* resume from the start of the segment instead */
      }
    }
    if (this.held) return; // paused while loading; resume() will start it
    this.el.playbackRate = this.rate;
    this.el.play().then(
      () => this.onStarted(item),
      (err) => this.onPlayError(err),
    );
  }

  private onStarted(item: Item): void {
    if (this.current !== item || item.started) return;
    item.started = true;
    this.cb.report({
      event: "started",
      epoch: this.epoch,
      segmentId: item.header.segmentId,
      offsetMs: Math.round(this.el.currentTime * 1000),
      durationMs: this.durationMs(),
    });
  }

  private onPlayError(err: unknown): void {
    const item = this.current;
    if (!item) return;
    if (err instanceof DOMException && err.name === "NotAllowedError") {
      this.held = true;
      this.cb.onBlocked();
      return;
    }
    if (err instanceof DOMException && err.name === "AbortError") return; // superseded by reset
    this.onError(err instanceof Error ? err.message : "Playback failed");
  }

  private onEnded(): void {
    const item = this.current;
    if (!item) return;
    if (!item.started) this.onStarted(item);
    this.cb.report({ event: "ended", epoch: this.epoch, segmentId: item.header.segmentId, durationMs: this.durationMs() });
    URL.revokeObjectURL(item.url);
    this.current = undefined;
    void this.playNext();
  }

  private onError(message: string): void {
    const item = this.current;
    if (!item || !this.el.getAttribute("src")) return;
    this.cb.report({ event: "error", epoch: this.epoch, segmentId: item.header.segmentId, message });
    URL.revokeObjectURL(item.url);
    this.current = undefined;
    void this.playNext();
  }

  private onTimeUpdate(): void {
    const item = this.current;
    if (!item) return;
    if (!item.started && !this.el.paused) this.onStarted(item);
    this.reportProgress(false);
  }

  private onPauseEvent(): void {
    this.cb.onPlayingChange(false);
    if (this.expectingPause) {
      this.expectingPause = false;
      return;
    }
    // Paused by the browser/OS (not by us), e.g. output device removed.
    if (this.current && !this.el.ended && !this.held) {
      this.held = true;
      this.reportProgress(true);
      this.cb.onExternalPause();
    }
  }

  private reportProgress(force: boolean): void {
    const item = this.current;
    if (!item || !item.started) return;
    const now = performance.now();
    if (!force && now - this.lastProgressAt < 500) return;
    this.lastProgressAt = now;
    this.cb.report({
      event: "progress",
      epoch: this.epoch,
      segmentId: item.header.segmentId,
      offsetMs: Math.round(this.el.currentTime * 1000),
    });
  }

  private durationMs(): number | undefined {
    const d = this.el.duration;
    return Number.isFinite(d) && d > 0 ? Math.round(d * 1000) : undefined;
  }
}
