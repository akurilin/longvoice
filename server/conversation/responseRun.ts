import { randomUUID } from "node:crypto";
import type { AudioSegment, ResponseState, SourceCitation, TurnMetrics } from "../../shared/protocol";
import { SentenceSegmenter } from "./segmenter";

function normalizeSourceUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.searchParams.get("utm_source") === "openai") u.searchParams.delete("utm_source");
    return u.toString();
  } catch {
    return null;
  }
}

/** Word count, the shared unit for mapping transcript positions to spoken sentences. */
export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/**
 * Internal segment record. Tracks the four distinct stages the spec requires:
 * text generated (segment exists) → text sent to TTS (synthesizing) → audio
 * generated (ready, `audio` set) → audio actually played (playing/played,
 * `playedOffsetMs`, reported by the client).
 */
export interface SegmentRecord {
  id: string;
  index: number;
  text: string;
  status: "queued" | "synthesizing" | "ready" | "playing" | "played";
  audio?: Buffer;
  mimeType?: string;
  durationMs?: number;
  playedOffsetMs: number;
  /** Playback epoch in which this segment's audio was sent to the client. */
  sentEpoch?: number;
}

export type ResponseKind = "answer" | "clarification";

export class ResponseRun {
  readonly id = randomUUID();
  readonly segmenter = new SentenceSegmenter();
  readonly llmAbort = new AbortController();
  readonly metrics: TurnMetrics;

  text = "";
  sources: SourceCitation[] = [];
  generationComplete = false;
  generating = false;
  generationError?: Error;
  segments: SegmentRecord[] = [];

  ttsBusy = false;
  ttsAbort?: AbortController;

  cancelled = false;
  suspended = false;
  /** Where playback restarts after a resume/reset (applies to the first segment sent). */
  resumeFrom?: { index: number; offsetMs: number };

  constructor(
    readonly kind: ResponseKind,
    readonly userMessageId: string,
    public assistantMessageId: string,
    readonly turnEndedAt: number,
  ) {
    this.metrics = { responseId: this.id };
  }

  addSource(source: SourceCitation): boolean {
    const url = normalizeSourceUrl(source.url);
    if (!url) return false;
    const title = source.title?.trim() || undefined;
    const existing = this.sources.find((s) => s.url === url);
    if (existing) {
      if (!existing.title && title) {
        existing.title = title;
        return true;
      }
      return false;
    }
    this.sources.push(title ? { url, title } : { url });
    return true;
  }

  addSegments(texts: string[]): SegmentRecord[] {
    const added = texts.map((text) => ({
      id: randomUUID(),
      index: this.segments.length,
      text,
      status: "queued" as const,
      playedOffsetMs: 0,
    }));
    for (const seg of added) {
      seg.index = this.segments.length;
      this.segments.push(seg);
    }
    return added;
  }

  /** True once any audio of this response has started playing for the user. */
  hasHeardAnything(): boolean {
    return this.segments.some((s) => s.status === "played" || s.status === "playing");
  }

  firstUnplayedIndex(): number {
    const i = this.segments.findIndex((s) => s.status !== "played");
    return i === -1 ? this.segments.length : i;
  }

  /** What the user has actually heard (played segments + proportional part of the current one). */
  heardText(): string {
    const parts: string[] = [];
    for (const s of this.segments) {
      if (s.status === "played") parts.push(s.text);
      else if (s.status === "playing" || (s.playedOffsetMs > 0 && s.status === "ready")) {
        const ratio = s.durationMs ? Math.min(1, s.playedOffsetMs / s.durationMs) : 0;
        const words = s.text.split(/\s+/);
        const n = Math.floor(words.length * ratio);
        if (n > 0) parts.push(words.slice(0, n).join(" "));
        break;
      } else break;
    }
    return parts.join(" ");
  }

  /** Text around the current playback position, used for echo detection. */
  recentlySpokenText(): string {
    const i = this.firstUnplayedIndex();
    return this.segments
      .slice(Math.max(0, i - 1), i + 2)
      .map((s) => s.text)
      .join(" ");
  }

  /** Milliseconds of synthesized audio not yet played. */
  bufferedAheadMs(): number {
    let ms = 0;
    for (const s of this.segments) {
      if (s.status === "ready" || s.status === "playing") {
        ms += Math.max(0, (s.durationMs ?? 0) - s.playedOffsetMs);
      }
    }
    return ms;
  }

  /** Everything generated and everything played. */
  isFinished(): boolean {
    return (
      this.generationComplete &&
      !this.generating &&
      this.segmenter.pending.trim() === "" &&
      this.segments.every((s) => s.status === "played")
    );
  }

  /**
   * Prepare to replay from the current position in a new playback epoch.
   * With `fromSegmentStart`, restart the interrupted sentence from its start.
   */
  prepareResume(fromSegmentStart: boolean): void {
    const i = this.firstUnplayedIndex();
    const seg = this.segments[i];
    if (seg && seg.audio) {
      this.resumeFrom = { index: i, offsetMs: fromSegmentStart ? 0 : Math.max(0, seg.playedOffsetMs - 300) };
    } else {
      this.resumeFrom = undefined;
    }
    for (const s of this.segments) {
      s.sentEpoch = undefined;
      if (s.status === "playing") s.status = s.audio ? "ready" : "queued";
      if (s.status !== "played" && fromSegmentStart) s.playedOffsetMs = 0;
    }
    if (seg && !fromSegmentStart && this.resumeFrom) seg.playedOffsetMs = this.resumeFrom.offsetMs;
  }

  /**
   * Make playback start at the sentence containing word `wordIndex` (counted
   * across the whole answer, the same way the transcript counts words).
   * Earlier sentences count as heard; that sentence and later ones play again,
   * reusing audio that's already synthesized. Past the end → the last sentence.
   * Callers abort any in-flight synthesis first.
   */
  seekToWord(wordIndex: number): void {
    if (this.segments.length === 0) return;
    let target = this.segments.length - 1;
    let words = 0;
    for (const s of this.segments) {
      words += countWords(s.text);
      if (wordIndex < words) {
        target = s.index;
        break;
      }
    }
    this.resumeFrom = undefined;
    for (const s of this.segments) {
      s.sentEpoch = undefined;
      if (s.index < target) {
        s.status = "played";
        s.playedOffsetMs = s.durationMs ?? 0;
      } else {
        s.status = s.audio ? "ready" : "queued";
        s.playedOffsetMs = 0;
      }
    }
  }

  toState(): ResponseState {
    return {
      id: this.id,
      text: this.text,
      generationComplete: this.generationComplete,
      suspended: this.suspended,
      segments: this.segments.map(
        (s): AudioSegment => ({
          id: s.id,
          responseId: this.id,
          text: s.text,
          audioDurationMs: s.durationMs,
          playedOffsetMs: s.playedOffsetMs,
          status: s.status === "synthesizing" ? "queued" : s.status,
        }),
      ),
    };
  }
}
