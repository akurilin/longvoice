# Long Voice

A voice-first web app for long-form, thoughtful conversations with an AI. Ask a question, listen to a detailed spoken answer (2–5 minutes by default), and interrupt at any time to pause, ask a follow-up, or change the subject. The original answer is kept and resumes when you say "continue".

- **Frontend:** React + TypeScript + Vite + Tailwind CSS + Zustand (`client/`)
- **Backend:** Node.js + TypeScript, WebSocket (`server/`)
- **Providers (swappable adapters):** AssemblyAI (streaming STT), OpenAI Responses API (reasoning), ElevenLabs (TTS)
- **Shared protocol types:** `shared/protocol.ts`

## Why

Existing AI tools tend to fall at one of two extremes:

- **Real-time voice assistants** optimize for low latency using lighter models, producing brief one- or two-sentence bursts that trade away depth and completeness.
- **Full-strength frontier LLMs** can give thorough, extensive answers, but they are designed around text—having long answers read aloud requires extra friction, and they aren't built for natural, real-time spoken conversation.

Long Voice bridges those two worlds: a real-time, long-form voice conversation with a capable model that is happy to speak at length without trying to wrap up in a single sentence. It is built for listening—such as while walking or travelling—while still letting you interrupt naturally to pause, ask a follow-up, or change topics without losing your place.

## Quick start

Requires Node.js 20.11+ (developed on Node 24) and Python 3 for the `project.py` launcher. Everything goes through one entry point, which installs npm dependencies on first run:

| Command | What it does |
|---|---|
| `./project.py web` | Start the app with real providers (keys from `.env`) |
| `./project.py web --mock` | Start the app with fake providers, no keys needed |
| `./project.py stop` | Stop all running web instances of this project |
| `./project.py test` | Mocked unit + integration tests |
| `./project.py test-live` | Paid end-to-end smoke test against the real providers |

Try the full interface without any API keys (fake speech recognition, model and voice):

```bash
./project.py web --mock
```

Open http://localhost:5173. In mock mode, typed questions work fully; spoken input is "transcribed" as canned questions.

### With real providers

```bash
cp .env.example .env
```

Fill in `OPENAI_API_KEY`, `ASSEMBLYAI_API_KEY` and `ELEVENLABS_API_KEY`, then:

```bash
./project.py web
```

The Vite dev server (port 5173) proxies `/ws` to the backend. The launcher gives the backend the first free port from 8787 up, so it won't collide with other local apps (`--port` picks one explicitly). Microphone access requires a secure context: `localhost` works; for testing on a phone over your LAN you need HTTPS (see below).

## How it works

```
Browser                                   Server (one Session per conversation)
───────                                   ─────────────────────────────────────
Mic → AudioWorklet (16 kHz PCM16) ──ws──▶ STT adapter (AssemblyAI live)
                                            │ partials / finals / end-of-turn
                                            ▼
                                          Session state machine + orchestrator
                                            │ context = what the user actually heard
                                            ▼
                                          LLM adapter (Responses API, streaming)
                                            │ text deltas
                                            ▼
                                          SentenceSegmenter → TTS adapter (ElevenLabs)
                                            │ one mp3 per sentence, gated by backpressure
<audio> player ◀── binary segment frames ───┘
   │ started / progress / ended (segment id + offset)
   └────────────────────────────────────▶ playback position tracking
```

Key design points:

- **Explicit state machine** (`server/conversation/stateMachine.ts`): `idle → listening → processing → generating → speaking`, plus `paused`, `interrupted`, `error`. Pure and unit-tested; the `Session` performs side effects.
- **Four stages tracked per segment**: text generated, sent to TTS, audio generated, audio played. The LLM's view of the conversation uses only what the user *heard* (`heardText`), not everything generated.
- **Backpressure**: TTS synthesizes the next sentence only while less than `AUDIO_BUFFER_AHEAD_MS` (default 10 s) of unplayed audio is buffered. The LLM keeps generating text freely (cheap); TTS spending stays close to what is actually heard.
- **Stale-audio protection**: every audio segment carries a *playback epoch*. The server increments the epoch whenever playback is redirected (new turn, resume, stop); the client drops audio and the server drops playback reports from older epochs.
- **Interruptions**: the client ducks audio instantly when its local energy detector hears speech. The server confirms with the speech recognizer: substantive words that are not an echo of the assistant's own sentence pause playback (`interrupted`). When the turn ends, the utterance is interpreted:
  - Rules first (instant, no LLM): "pause / hold on / wait", "continue / go on / keep going", "stop / never mind". Fillers like "mm-hmm" are ignored.
  - Otherwise a small classifier model decides **clarification** (suspend the answer, answer the follow-up, wait), **redirect** (abandon the answer), or **ignore**. On classifier failure, keyword heuristics decide; uncertain cases default to clarification, which preserves the original answer.
  - If the user speaks again before hearing any of the answer (they were still forming the question), the utterances are merged and the answer regenerated.
- **One suspended answer at a time.** A new clarification replaces the previous clarification; the original stays on hold. A redirect or Stop discards it.
- **Resume positions**: button pause/resume continues from the exact offset. Voice-initiated pause/resume and resuming after a clarification restart the interrupted sentence from its beginning (sentence boundary), so no words are lost under the user's own speech.
- **Recovery**: transcript and generated text survive any failure. Retry continues a cut-off answer instead of restarting it. On reconnection the server resends only the audio the client never received; after a page reload the server holds playback (paused) at the last confirmed position; if the server lost the session (restart), the client's transcript is sent back to restore context.

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Backend (tsx watch, port 8787) + Vite dev server (port 5173) |
| `npm test` | Unit + integration tests (Vitest, mocked provider streams) |
| `npm run test:live` | End-to-end smoke test against the real providers (costs a few cents) |
| `npm run typecheck` | TypeScript check for client, server, shared and tests |
| `npm run build` | Build the client into `dist/client` |
| `npm start` | Production server: serves `dist/client` and the WebSocket on `PORT` |

## Configuration

All configuration is via environment variables; see [.env.example](.env.example) for the full list with defaults. Highlights:

| Variable | Default | Notes |
|---|---|---|
| `OPENAI_API_KEY`, `ASSEMBLYAI_API_KEY`, `ELEVENLABS_API_KEY` | — | Required unless `MOCK_PROVIDERS=true` |
| `LLM_MODELS` | `gpt-5.5,gpt-5.4,gpt-5.4-mini` | Models offered in Settings |
| `CLASSIFIER_MODEL` | `gpt-5.4-mini` | Interruption intent classification |
| `OPENAI_BASE_URL` | OpenAI | Any Responses-API–compatible endpoint |
| `ASSEMBLYAI_SPEECH_MODEL` | `assemblyai-stt-3-7-realtime-agent` | Streaming speech model |
| `STT_TURN_MODE` | `balanced` | End-of-turn preset (`min_latency` / `balanced` / `max_accuracy`) |
| `STT_MIN_TURN_SILENCE_MS` | `1500` | Silence before a complete-sounding sentence ends the turn |
| `STT_MAX_TURN_SILENCE_MS` | `3000` | Silence that always ends a turn; raise it if pauses cut questions off |
| `AUDIO_BUFFER_AHEAD_MS` | `10000` | TTS lookahead (backpressure) |
| `ELEVENLABS_MODEL_ID` | `eleven_multilingual_v2` | Quality-first; `eleven_flash_v2_5` is faster |
| `SESSION_MAX_MINUTES` | `120` | Hard session length cap |
| `LLM_REQUESTS_PER_DAY`, `TTS_CHARS_PER_DAY`, `STT_MINUTES_PER_DAY` | 500 / 1M / 600 | Process-wide spending caps |

## Deployment

Long Voice is a single Node process (HTTP + WebSocket) with in-memory state. Run **one instance** (sessions are not shared between processes) behind an HTTPS-terminating proxy or platform (Fly.io, Render, Railway, a VM with Caddy/nginx, etc.).

```bash
npm ci
npm run build
NODE_ENV=production PORT=8080 npm start
```

- HTTPS is required in production (`REQUIRE_HTTPS` defaults to true when `NODE_ENV=production`). Behind a proxy, make sure it sets `X-Forwarded-Proto`; plain-HTTP requests are redirected. The proxy must allow WebSocket upgrades on `/ws` and long-lived connections (idle timeout ≥ 60 s; the server pings every 20 s).
- Set `TRUST_PROXY=true` only behind a proxy you control, so per-IP limits use `X-Forwarded-For`.
- **There is no user authentication in this MVP.** Anyone who can reach the URL can spend your API credits up to the configured limits. For anything beyond personal use, put the app behind access control at the proxy/platform (basic auth, Cloudflare Access, Tailscale, a VPN, etc.).
- For phone testing on a LAN during development, use an HTTPS tunnel (e.g. `cloudflared tunnel --url http://localhost:5173` or `ngrok http 5173`) — browsers block microphone access on plain HTTP origins other than localhost.

## Privacy

- Speech audio is streamed to the speech-recognition provider (AssemblyAI); conversation text is sent to the reasoning provider (OpenAI or the configured compatible endpoint); answer text is sent to the voice provider (ElevenLabs). Their data-handling policies apply.
- The app does not record or store microphone audio. Transcripts live in server memory only for the session (and up to `SESSION_IDLE_TTL_MINUTES` after a disconnect, to allow reconnection) and are never written to disk.
- Logs contain event names, model names, sizes and latencies — never API keys, audio, or conversation text (unless you set `LOG_CONTENT=true`).
- OpenAI requests are sent with `store: false`.

## Testing

`npm test` runs:

- `tests/stateMachine.test.ts` — every transition of the conversation state machine.
- `tests/text.test.ts` — sentence segmentation, markdown stripping, voice-command rules, echo detection, heard-text tracking, context building, rate limiting.
- `tests/session.test.ts` — integration tests of the full session with mocked STT/LLM/TTS streams and a simulated audio player: complete turns, depth instructions, backpressure, pause/resume, clarification + continue, replacing a clarification, topic change, interruption during generation (no stale audio), echo/backchannel rejection, LLM failure + continuation retry, TTS failure, STT failure, idle silence, stop, reconnection.
- `tests/websocket.test.ts` — the real HTTP/WebSocket server end to end with mock providers.

### Live smoke test (real providers)

`npm run test:live` checks the happy path against the real AssemblyAI, OpenAI and ElevenLabs APIs, using the keys in `.env`. Run it before a manual QA pass. It is excluded from `npm test` because each run costs a few cents and uses about 2,000 ElevenLabs credits.

It boots the real server and plays the browser's part ([tests/live/endToEnd.live.ts](tests/live/endToEnd.live.ts)):

1. Streams a recorded spoken question ([tests/live/fixtures/question.wav](tests/live/fixtures/question.wav), "How do ocean tides work?") as 50 ms mic frames, and checks the transcript.
2. Waits for a complete spoken answer (brief depth), fake-playing each audio segment so backpressure keeps synthesis going.
3. Sends a typed follow-up that only makes sense in context, and checks the answer stays on topic.

Each run saves the transcript and every answer's audio as mp3 under `test-results/live/<timestamp>/`, so you can listen to what the app produced.

Browser behaviour has been checked only in a desktop Chromium-based preview with mock providers and typed input (no microphone available there). See [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md) and the device checklist in [docs/TESTING.md](docs/TESTING.md).

## Project layout

```
client/              React app (Vite root)
  public/pcm-worklet.js   mic downsampling AudioWorklet
  src/controller.ts       glue: socket ↔ player ↔ mic ↔ store
  src/lib/                player, mic + local VAD, socket, wake lock
  src/components/         status orb, transcript, controls, settings
server/
  app.ts               HTTP + WebSocket server, session registry, limits
  conversation/        state machine, session orchestrator, segmenter, intents, prompts
  providers/           STT / LLM / TTS adapters (+ mocks) behind interfaces in types.ts
shared/protocol.ts     wire protocol and spec data types
tests/                 Vitest unit + integration tests
docs/                  implementation notes, limitations, device test checklist
```

## Swapping providers

Implement the relevant interface in `server/providers/types.ts` (`SttProvider`, `LlmProvider`, `TtsProvider`, `IntentClassifier`) and select it in `server/providers/index.ts`. The session never talks to a vendor SDK directly. The LLM request already carries a model, instructions and message list, so adding tools (web search, location) later means extending `LlmProvider` without touching the audio pipeline.
