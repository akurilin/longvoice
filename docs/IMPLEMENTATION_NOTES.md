# Implementation notes

## Pre-implementation research (November 2026)

- **OpenAI Responses API** — streaming via `stream: true` emits `response.output_text.delta` events, then `response.completed` / `response.incomplete` / `response.failed`. Reasoning effort is `reasoning: { effort }`; current GPT-5.x models accept `none | low | medium | high | xhigh` (defaults differ per model). The official `openai` Node SDK (v7) is used, with `store: false`. Structured output (`text.format: json_schema`) is used for the interruption classifier.
- **ElevenLabs TTS** — `POST /v1/text-to-speech/{voice_id}/stream?output_format=mp3_*` streams MP3. `previous_text` / `next_text` keep prosody continuous across separately generated clips (not supported by `eleven_v3`, so the default is `eleven_multilingual_v2`).
- **AssemblyAI live STT** (replaced Deepgram) — WebSocket `wss://streaming.assemblyai.com/v3/ws`, `Authorization: <key>` header, `speech_model=assemblyai-stt-3-7-realtime-agent`, `encoding=pcm_s16le`, 20–1000 ms binary audio chunks (we send 50 ms). Each `Turn` message carries the whole turn so far; `end_of_turn: true` marks the single formatted final. Turn detection: `mode` preset plus `min_turn_silence` (speculative completeness check) and `max_turn_silence` (forced end). Auth and billing failures arrive as an `Error` frame and close code 1008 *after* the upgrade, so the adapter treats the stream as open only once `Begin` arrives. Billed per second of open session.
- **Mobile browser restrictions** that shaped the design: audio must be unlocked in a user gesture (iOS); `HTMLMediaElement.volume` is read-only on iOS; audio contexts are suspended in the background; Screen Wake Lock is available on iOS 16.4+ and Chrome; `navigator.audioSession` exists on Safari 16.4+; microphone requires a secure context.

## Plan as implemented

1. **Milestone 1 — pipeline.** Mic → AudioWorklet (16 kHz PCM16, 50 ms frames) → WebSocket → speech recognition (Deepgram at first, now AssemblyAI) → end-of-turn → Responses API stream → sentence segmenter → ElevenLabs → binary segment frames → `<audio>` playback. Transcript, state display, basic errors.
2. **Milestone 2 — playback control.** Pause/resume/stop, playback speed (pitch-preserving `playbackRate`), audio segment queue with backpressure, segment-level position tracking reported by the client.
3. **Milestone 3 — interruptions.** Server-confirmed interruption (substantive, non-echo words while busy) pauses playback; local energy VAD ducks instantly. Rule-based commands + LLM classifier; clarification suspends the answer (its LLM generation continues in the background); continuation resumes it at the interrupted sentence in a new playback epoch.
4. **Milestone 4 — reliability.** Reconnection with resend of missing segments, page-reload hold, transcript restore after server loss, retry that continues cut-off answers, wake lock, media-session buttons, device-change and visibility handling. Real-device testing is still outstanding (see TESTING.md).

## Why these choices

- **Per-sentence synthesis** instead of one long TTS stream: gives natural segment IDs for position tracking, bounded waste on interruptions, simple backpressure, and works with a plain `<audio>` element on every browser (MediaSource is unavailable for MP3 on older iOS). Cost: one HTTP request per sentence and first-audio latency of one sentence.
- **A single `<audio>` element** rather than Web Audio buffers: survives iOS autoplay rules after one unlock, and preserves pitch at 0.75×–2×.
- **Server-authoritative state with a client-side optimistic pause:** the buttons act locally at once, while the server remains the single source of truth for what was heard.
- **Playback epochs** rather than per-response sequence numbers: a resumed (older) response legitimately plays after a newer one, so ordering is by "current playback context", not by response age.
