# Known limitations (MVP 0.1)

## What has and has not been tested

- **Automated:** 51 unit and integration tests run against mocked STT/LLM/TTS streams and a simulated audio player (`npm test`).
- **Manual, in a browser:** only a desktop Chromium-based preview pane, using `MOCK_PROVIDERS=true`, typed input and a 375 px viewport. Checked there: full turn with progressive transcript, pause/resume holding position, typed follow-up suspending the original answer and Continue resuming it, Stop, settings, transcript-hidden layout, no horizontal scrolling at 375 px, the microphone-denied error, the connection-lost banner, and transcript restoration after a server restart.
- **Not yet tested:** real provider APIs (no keys were available), live microphone capture and voice interruptions, desktop Safari, iOS Safari, Android Chrome, Bluetooth/wired headphones, built-in speakers, and lock-screen behaviour. Use [TESTING.md](TESTING.md) for the device checklist and record real end-to-end latency there (the server logs a `latency` event per answer, and Settings shows the last one).

## iPhone app

- **Tested only in the Simulator** with mock providers (questions sent from an early text field, since removed; playback, tap-to-play, follow-along scrolling, reconnect and session restore). Mic capture, echo cancellation, Bluetooth and the lock screen still need a real device.
- **Needs your server.** The app is a client of `./project.py web` on your computer, reached over the local network at an address baked in at build time. Rebuild with `./project.py ios-device` if your computer's IP changes.
- **Voice only.** There is no text entry; if the mic is unavailable, the app can still replay earlier answers.

## Mobile browsers

- **Locked screen / background:** no mobile browser guarantees microphone capture or continuous playback while the phone is locked or the tab is in the background. iOS Safari typically suspends both; Android Chrome may keep playing audio but stops or throttles capture. The app keeps the screen awake with the Wake Lock API where supported (iOS 16.4+, Android Chrome) and recovers when the page becomes visible again (resumes the audio context, re-acquires the microphone, reconnects). **Full lock-screen support is not claimed.**
- **iOS audio unlock:** playback is unlocked by the Start tap (or Send / Resume). If the browser still blocks autoplay, a "Tap to keep listening" banner appears.
- **iOS volume:** `HTMLMediaElement.volume` is read-only on iOS, so the instant local "ducking" of AI speech does not work there; playback still pauses once the server confirms speech (roughly 0.5–1 s later).
- **iOS microphone + playback:** while the microphone is active, iOS uses a voice-processing audio route; playback can be quieter or routed differently than in a normal media app. The app requests `navigator.audioSession.type = "play-and-record"` (Safari 16.4+) to reduce surprises.
- **Echo with speakers:** browsers apply echo cancellation to the microphone, but how well it cancels audio played by an `<audio>` element varies by browser and platform. With built-in speakers the assistant may hear itself. Mitigations: a higher local-VAD threshold during playback, and server-side echo rejection (a transcript whose words mostly match the sentence being played is ignored). **Headphones give much better full-duplex behaviour** and are recommended.
- **Bluetooth headsets:** opening the microphone on a Bluetooth headset can switch it to a low-quality hands-free profile (both directions), which reduces playback quality. This is OS behaviour. Headset play/pause buttons are wired to Pause/Resume via the Media Session API where supported.
- **Device changes:** output follows the system default automatically. If the input device disappears, the app re-acquires the default microphone; if that fails, it shows an error with Retry. If the browser pauses playback itself (for example when headphones are unplugged), the session goes to Paused.

## Conversation behaviour

- **End of turn** is decided by AssemblyAI's model: after 1.5 s of silence it ends the turn only if the sentence sounds complete, and after 3 s it ends regardless (`STT_MIN_TURN_SILENCE_MS` / `STT_MAX_TURN_SILENCE_MS`). These are deliberately more patient than AssemblyAI's presets, so a breath between two sentences of one question stays one turn; the cost is that answers start roughly 1.8 s after you finish speaking. A thinking pause longer than 3 s can still end the turn early. If that happens before any answer audio plays, the next utterance is merged into the question and the answer regenerated.
- **Speech-recognition billing is per connection time**, not per second of audio: AssemblyAI charges while the streaming socket is open (the mic is on), even during silence.
- **Interruption detection latency** depends on the STT provider's partial transcripts (the first arrives roughly 250 ms after words are recognised, under good conditions). Very short interruptions without recognisable words are ignored by design.
- **Intent classification** uses rules for pause/continue/stop and a small LLM for everything else, so it can occasionally misread a follow-up as a topic change or the reverse. Ambiguous cases fall back to "clarification", which never discards the original answer.
- **Only one suspended answer** is kept (per the spec). A new topic discards it.
- **Resume granularity is a sentence.** No word-level timestamps are used; resuming after a voice interruption or clarification restarts the interrupted sentence.
- **Heard-text highlighting** in the transcript aligns by word count and can be off by a word or two where the model used formatting that was stripped before speech.
- **Speech-only formatting:** the model is told not to use lists or markdown; any that slips through is stripped before TTS but still appears in the transcript.
- **No optional spoken acknowledgment** ("I'll look into that") is played before long reasoning. The UI shows "Thinking…" instead. No filler speech is generated.

## Platform / operations

- **Single process, in-memory state.** No database; sessions are lost on restart (the client then restores its transcript into a new session, but a partially played answer cannot be resumed). Do not run multiple instances without sticky sessions — and even then, sessions are not shared.
- **No authentication.** Spending is capped only by the configured rate limits. Put the deployment behind access control.
- **Per-sentence TTS:** ElevenLabs' streaming endpoint is used, but each sentence's audio is collected before being sent to the browser (so it can be played with an `<audio>` element and positions tracked per segment). Time to first audio is therefore first-sentence generation + synthesis time.
- **Reasoning-effort values** are passed through as selected; a model that does not support the chosen level will return an error (shown with Retry). "Model default" omits the parameter.
- **Mobile data use:** with `mp3_44100_128`, speech uses about 1 MB per minute. Use `mp3_44100_64` to halve it.
