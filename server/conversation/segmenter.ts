/**
 * Buffers streamed LLM text and emits complete speech segments.
 *
 * - Segments end at sentence boundaries (or paragraph breaks); never mid-word.
 * - Very short sentences are merged with the next one to reduce TTS calls.
 * - Very long sentences are split at clause boundaries (comma, semicolon, dash).
 */

const ABBREVIATIONS = new Set([
  "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "e.g", "i.e", "approx",
  "no", "fig", "inc", "ltd", "co", "corp", "mt", "u.s", "u.k", "a.m", "p.m", "ca", "cf", "vol",
]);

export interface SegmenterOptions {
  minChars?: number;
  maxChars?: number;
}

export class SentenceSegmenter {
  private buffer = "";
  private readonly minChars: number;
  private readonly maxChars: number;

  constructor(opts: SegmenterOptions = {}) {
    this.minChars = opts.minChars ?? 60;
    this.maxChars = opts.maxChars ?? 420;
  }

  /** Add streamed text; returns zero or more complete segments. */
  push(delta: string): string[] {
    this.buffer += delta;
    return this.drain(false);
  }

  /** Generation finished: return whatever remains as final segment(s). */
  flush(): string[] {
    return this.drain(true);
  }

  /** Text received but not yet emitted as a segment. */
  get pending(): string {
    return this.buffer;
  }

  private drain(final: boolean): string[] {
    const out: string[] = [];
    for (;;) {
      const cut = this.findCut();
      if (cut === -1) break;
      const piece = this.buffer.slice(0, cut);
      this.buffer = this.buffer.slice(cut);
      const cleaned = cleanForSpeech(piece);
      if (cleaned) out.push(cleaned);
    }
    if (final) {
      const rest = cleanForSpeech(this.buffer);
      this.buffer = "";
      if (rest) out.push(rest);
    }
    const { segments, carry } = mergeShort(out, this.minChars);
    if (carry) {
      if (final) segments.push(carry);
      // Too short to send on its own yet: keep it and merge with what follows.
      else this.buffer = `${carry} ${this.buffer.replace(/^\s+/, "")}`;
    }
    return segments;
  }

  /**
   * Index just after the end of the first complete segment in the buffer,
   * or -1 if none is complete yet.
   */
  private findCut(): number {
    const b = this.buffer;
    let lastClause = -1;
    for (let i = 0; i < b.length; i++) {
      const ch = b[i];
      // Paragraph break.
      if (ch === "\n" && b[i + 1] === "\n" && b.slice(0, i).trim().length > 0) return i + 2;

      if (ch === "." || ch === "!" || ch === "?" || ch === "…") {
        // Include trailing closing quotes/brackets.
        let j = i + 1;
        while (j < b.length && /["'”’)\]]/.test(b[j])) j++;
        if (j >= b.length) return -1; // need to see what follows
        if (!/\s/.test(b[j])) continue; // e.g. "3.14", "U.S.A"
        if (ch === "." && this.isAbbreviation(b, i)) continue;
        return j;
      }
      if ((ch === "," || ch === ";" || ch === ":" || ch === "—") && /\s/.test(b[i + 1] ?? "")) {
        lastClause = i + 1;
      }
      if (i >= this.maxChars) {
        if (lastClause > this.minChars) return lastClause;
        // Fall back to the last whitespace so we never split a word.
        const ws = b.lastIndexOf(" ", i);
        if (ws > 0) return ws + 1;
      }
    }
    return -1;
  }

  private isAbbreviation(b: string, dotIndex: number): boolean {
    const m = /([A-Za-z.]+)$/.exec(b.slice(Math.max(0, dotIndex - 12), dotIndex));
    if (!m) return false;
    const word = m[1].toLowerCase().replace(/^\.+/, "");
    if (ABBREVIATIONS.has(word)) return true;
    // Single capital letter initial, e.g. "J. R. R. Tolkien".
    return /^[A-Z]$/.test(m[1]);
  }
}

function mergeShort(pieces: string[], minChars: number): { segments: string[]; carry: string } {
  const segments: string[] = [];
  let carry = "";
  for (const p of pieces) {
    const joined = carry ? `${carry} ${p}` : p;
    if (joined.length < minChars) carry = joined;
    else {
      segments.push(joined);
      carry = "";
    }
  }
  return { segments, carry };
}

/** Strip markdown, inline web citations, and other formatting that sounds unnatural when spoken. */
export function cleanForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    // Parenthesized markdown link citations from web search, e.g. " ([nature.com](https://...))"
    .replace(/\(\s*\[[^\]]+\]\(https?:\/\/[^)]+\)(?:\s*[,;]\s*\[[^\]]+\]\(https?:\/\/[^)]+\))*\s*\)/gi, "")
    // Standalone markdown links whose label is a domain or URL, e.g. "[arxiv.org](https://...)"
    .replace(/\[(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\]]*)?\]\(https?:\/\/[^)]+\)/gi, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\[\d+(?:\s*,\s*\d+)*\]/g, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "")
    .replace(/^\s*\d+[.)]\s+/gm, "")
    .replace(/\*\*|__|\*|~~/g, "")
    .replace(/\|/g, " ")
    .replace(/\s+([.,!?;:])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}
