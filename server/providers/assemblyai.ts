import WebSocket from "ws";
import type { SttEvents, SttProvider, SttStream } from "./types";
import { ProviderError } from "./types";

const STREAMING_URL = "wss://streaming.assemblyai.com/v3/ws";
// Must match what the client's AudioWorklet sends (16 kHz mono PCM16, 50 ms frames).
const SAMPLE_RATE = 16_000;
const ENCODING = "pcm_s16le";
// After sending Terminate, wait this long for the final Termination message before dropping the socket.
const TERMINATE_GRACE_MS = 2_000;

export type AssemblyAiTurnMode = "min_latency" | "balanced" | "max_accuracy";

export interface AssemblyAiOptions {
  apiKey: string;
  speechModel: string;
  /** Turn-detection preset; individual silence values below override it. */
  mode: AssemblyAiTurnMode;
  /** Silence before a speculative "is this sentence complete?" end-of-turn check. */
  minTurnSilenceMs?: number;
  /** Silence that ends the turn regardless of content. */
  maxTurnSilenceMs?: number;
}

/** Server → client messages we act on. Shapes per https://assemblyai.com/docs/streaming/message-sequence */
type AssemblyAiMessage =
  | { type: "Begin"; id: string; configuration?: { model?: string } }
  | { type: "SpeechStarted" }
  | { type: "Turn"; transcript: string; end_of_turn: boolean }
  | { type: "Termination" }
  | { type: "Error"; error_code: number; error: string };

/**
 * AssemblyAI v3 streaming STT.
 *
 * Each `Turn` message carries the *whole* turn so far (re-transcribed, not a
 * delta), so partials map straight to `onPartial` and the turn's single final
 * (`end_of_turn: true`) becomes one `onFinal` followed by `onEndOfTurn`:
 *
 *   SpeechStarted → Turn(partial) … Turn(partial) → Turn(end_of_turn) → next turn
 *
 * End of turn is model-based: after `min_turn_silence` the model checks whether
 * the sentence looks complete (so a mid-question thinking pause usually does
 * not end the turn); after `max_turn_silence` the turn ends regardless.
 */
export class AssemblyAiStt implements SttProvider {
  readonly name = "assemblyai";
  constructor(private readonly opts: AssemblyAiOptions) {}

  open(events: SttEvents): Promise<SttStream> {
    const params = new URLSearchParams({
      speech_model: this.opts.speechModel,
      sample_rate: String(SAMPLE_RATE),
      encoding: ENCODING,
      mode: this.opts.mode,
    });
    if (this.opts.minTurnSilenceMs !== undefined) params.set("min_turn_silence", String(this.opts.minTurnSilenceMs));
    if (this.opts.maxTurnSilenceMs !== undefined) params.set("max_turn_silence", String(this.opts.maxTurnSilenceMs));

    const ws = new WebSocket(`${STREAMING_URL}?${params}`, {
      headers: { Authorization: this.opts.apiKey },
    });

    return new Promise((resolve, reject) => {
      // The stream counts as open only after `Begin`: auth and billing failures
      // arrive as an `Error` frame + close *after* the HTTP upgrade succeeds.
      let begun = false;
      let closedByUs = false;
      let lastError: string | undefined;

      const stream: SttStream = {
        sendAudio(pcm) {
          if (ws.readyState === WebSocket.OPEN) ws.send(pcm);
        },
        close() {
          closedByUs = true;
          // Terminate flushes the last turn; the server replies with Termination and closes.
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "Terminate" }));
          setTimeout(() => ws.terminate(), TERMINATE_GRACE_MS).unref();
        },
      };

      ws.on("unexpected-response", (_req, res) => {
        reject(new ProviderError(`Speech recognition rejected the connection (HTTP ${res.statusCode})`, this.name, res.statusCode));
      });

      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        let msg: AssemblyAiMessage;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          return;
        }
        switch (msg.type) {
          case "Begin":
            begun = true;
            resolve(stream);
            return;
          case "SpeechStarted":
            events.onSpeechStarted?.();
            return;
          case "Turn": {
            const text = msg.transcript?.trim() ?? "";
            if (msg.end_of_turn) {
              if (text) events.onFinal(text);
              events.onEndOfTurn();
            } else if (text) {
              events.onPartial(text);
            }
            return;
          }
          case "Error":
            lastError = msg.error;
            return;
        }
      });

      ws.on("error", (err) => {
        lastError ??= err.message;
      });

      ws.on("close", (code) => {
        const detail = lastError ?? `code ${code}`;
        if (!begun) {
          reject(new ProviderError(`Speech recognition connection failed: ${detail}`, this.name));
        } else if (!closedByUs) {
          events.onError(new ProviderError(`Speech recognition connection closed: ${detail}`, this.name));
        }
      });
    });
  }
}
