import type { LlmProvider, LlmRequest, SttEvents, SttProvider, SttStream, TtsProvider, TtsRequest, TtsResult } from "./types";

/**
 * Offline providers for local development without API keys (MOCK_PROVIDERS=true).
 * They exercise the real pipeline — segmentation, backpressure, playback,
 * interruptions — with fake content.
 */

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      },
      { once: true },
    );
  });

const MOCK_PARAGRAPHS = [
  "This is a mock answer, generated locally so you can try the interface without any API keys.",
  "In a real session, a reasoning model would write a detailed explanation here, and a speech service would read it aloud sentence by sentence.",
  "Each sentence becomes its own audio segment, which is why the transcript highlights the part you have already heard.",
  "You can interrupt at any time. Say pause, or press the pause button, and playback stops at the current position.",
  "Ask a follow-up question and this answer is put on hold while the follow-up is answered.",
  "When you say continue, the original answer resumes from the start of the sentence where you interrupted it.",
  "If you change the subject instead, this answer is abandoned and a new one begins.",
  "Generation runs ahead of playback, but only by a few seconds of audio, so little speech is synthesized that you will never hear.",
  "That buffer is configurable on the server with the audio buffer setting.",
  "The mock voice is just a soft tone, roughly as long as the sentence would take to say.",
  "That is the end of this mock answer.",
];

export class MockLlm implements LlmProvider {
  readonly name = "mock";
  async *stream(req: LlmRequest): AsyncIterable<string> {
    const last = req.input[req.input.length - 1]?.content ?? "";
    if (req.webSearch && /\b(search|recent|latest|today|news|current|solved)\b/i.test(last)) {
      req.onActivity?.("searching");
      await sleep(350, req.signal);
      req.onActivity?.(null);
      req.onSource?.({ url: "https://example.com/mock-source", title: "Mock Web Source" });
    }
    await sleep(600, req.signal);
    const intro = `You asked: ${last.replace(/[.?!]+$/, "")}. `;
    const isFollowUp = /follow-up/.test(req.instructions);
    const paragraphs = isFollowUp ? MOCK_PARAGRAPHS.slice(0, 2) : MOCK_PARAGRAPHS;
    const text = intro + paragraphs.join(" ");
    for (const word of text.split(/(?<= )/)) {
      await sleep(25, req.signal);
      yield word;
    }
  }
}

export class MockTts implements TtsProvider {
  readonly name = "mock";
  async synthesize(req: TtsRequest): Promise<TtsResult> {
    await sleep(150, req.signal);
    const durationMs = Math.max(600, Math.round(req.text.length * 55));
    return { audio: toneWav(req.text, durationMs), mimeType: "audio/wav", durationMs };
  }
  async listVoices() {
    return [
      { id: "mock-voice-a", name: "Mock voice A" },
      { id: "mock-voice-b", name: "Mock voice B" },
    ];
  }
}

/** Quiet tone bursts, one per word, so playback progress is audible. */
export function toneWav(text: string, durationMs: number, sampleRate = 8000): Buffer {
  const n = Math.round((durationMs / 1000) * sampleRate);
  const words = Math.max(1, text.split(/\s+/).length);
  const samplesPerWord = n / words;
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const posInWord = (i % samplesPerWord) / samplesPerWord;
    const env = posInWord < 0.75 ? Math.sin((posInWord / 0.75) * Math.PI) : 0;
    const v = Math.sin((2 * Math.PI * 196 * i) / sampleRate) * env * 0.08;
    data.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const MOCK_QUESTIONS = [
  "Why did the Roman Republic collapse?",
  "Can you explain that last point in more detail?",
  "Continue.",
  "How do noise-cancelling headphones work?",
];

/**
 * Energy-based fake STT: detects speech by loudness and, at the end of each
 * spoken turn, "transcribes" it as the next canned question.
 */
export class MockStt implements SttProvider {
  readonly name = "mock";
  private turn = 0;

  async open(events: SttEvents): Promise<SttStream> {
    let speaking = false;
    let speechMs = 0;
    let silenceMs = 0;
    let lastPartialAt = 0;
    return {
      sendAudio: (pcm: Buffer) => {
        const samples = pcm.length / 2;
        if (samples === 0) return;
        let sum = 0;
        for (let i = 0; i < samples; i++) {
          const v = pcm.readInt16LE(i * 2) / 32768;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / samples);
        const ms = (samples / 16000) * 1000;
        if (rms > 0.03) {
          silenceMs = 0;
          speechMs += ms;
          if (!speaking && speechMs > 200) {
            speaking = true;
            events.onSpeechStarted?.();
          }
          if (speaking && speechMs - lastPartialAt > 500) {
            lastPartialAt = speechMs;
            events.onPartial(`(mock) hearing speech… ${(speechMs / 1000).toFixed(1)}s`);
          }
        } else {
          silenceMs += ms;
          if (speaking && silenceMs > 900) {
            speaking = false;
            speechMs = 0;
            lastPartialAt = 0;
            events.onFinal(MOCK_QUESTIONS[this.turn++ % MOCK_QUESTIONS.length]);
            events.onEndOfTurn();
          } else if (!speaking && silenceMs > 300) {
            speechMs = 0;
          }
        }
      },
      close() {},
    };
  }
}
