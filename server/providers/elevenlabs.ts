import type { TtsProvider, TtsRequest, TtsResult } from "./types";
import { ProviderError, isAbortError } from "./types";

export interface ElevenLabsOptions {
  apiKey: string;
  modelId: string;
  /** e.g. mp3_44100_128 */
  outputFormat: string;
}

/**
 * ElevenLabs streaming TTS (`POST /v1/text-to-speech/{voice_id}/stream`).
 *
 * Each call synthesizes one sentence-level segment. `previous_text` /
 * `next_text` keep prosody continuous across segments.
 */
export class ElevenLabsTts implements TtsProvider {
  readonly name = "elevenlabs";
  private readonly bitrateKbps: number;

  constructor(private readonly opts: ElevenLabsOptions) {
    const m = /^mp3_\d+_(\d+)$/.exec(opts.outputFormat);
    if (!m) throw new Error(`Unsupported ELEVENLABS_OUTPUT_FORMAT "${opts.outputFormat}" (use an mp3_* format)`);
    this.bitrateKbps = Number(m[1]);
  }

  async synthesize(req: TtsRequest): Promise<TtsResult> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.once(req);
      } catch (err) {
        if (isAbortError(err) || req.signal.aborted) throw err;
        lastErr = err;
        const status = err instanceof ProviderError ? err.status : undefined;
        if (status && status >= 400 && status < 500 && status !== 429) break; // not retryable
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    throw lastErr;
  }

  private async once(req: TtsRequest): Promise<TtsResult> {
    const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(req.voiceId)}/stream?output_format=${this.opts.outputFormat}`;
    const res = await fetch(url, {
      method: "POST",
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(30_000)]),
      headers: {
        "xi-api-key": this.opts.apiKey,
        "content-type": "application/json",
        accept: "audio/mpeg",
      },
      body: JSON.stringify({
        text: req.text,
        model_id: this.opts.modelId,
        ...(req.previousText ? { previous_text: req.previousText.slice(-500) } : {}),
        ...(req.nextText ? { next_text: req.nextText.slice(0, 500) } : {}),
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      let detail = "";
      try {
        const j = JSON.parse(body);
        detail = j?.detail?.message ?? j?.detail?.status ?? "";
      } catch {
        /* ignore */
      }
      throw new ProviderError(`Speech synthesis failed (HTTP ${res.status}${detail ? `: ${detail}` : ""})`, this.name, res.status);
    }
    const audio = Buffer.from(await res.arrayBuffer());
    if (audio.length === 0) throw new ProviderError("Speech synthesis returned no audio", this.name);
    return {
      audio,
      mimeType: "audio/mpeg",
      durationMs: Math.round((audio.length * 8) / this.bitrateKbps),
    };
  }

  async listVoices(): Promise<{ id: string; name: string }[]> {
    const res = await fetch("https://api.elevenlabs.io/v1/voices", {
      headers: { "xi-api-key": this.opts.apiKey },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new ProviderError(`Could not list voices (HTTP ${res.status})`, this.name, res.status);
    const j = (await res.json()) as { voices?: { voice_id: string; name: string }[] };
    return (j.voices ?? []).map((v) => ({ id: v.voice_id, name: v.name }));
  }
}
