# Known limitations

## Testing

- **Automated tests cover the conversation logic only** (`./project.py test`): `LocalSession` against scripted providers and a fake player. Audio, speech recognition and the UI are checked by hand in the Simulator with the fake mic (`./project.py ios-sim --fake-mic`, then `./project.py ios-sim-say "…"`).
- **Real-device coverage is thin.** Echo cancellation on the speaker, Bluetooth headsets and long lock-screen sessions need more time on real phones.

## Audio

- **Quieter playback while live.** With the mic on, iOS uses its voice-processing route, so answers play quieter than in a normal media app. This is the price of echo cancellation.
- **Bluetooth headsets** can drop to a low-quality hands-free profile once the mic opens. This is OS behaviour.
- **Mobile data:** with `mp3_44100_128`, speech uses about 1 MB per minute. Use `mp3_44100_64` to halve it.

## Conversation behaviour

- **End of turn** is decided by AssemblyAI's model: after 1.5 s of silence it ends the turn only if the sentence sounds complete, and after 3 s it ends regardless (`STT_MIN_TURN_SILENCE_MS` / `STT_MAX_TURN_SILENCE_MS`). These are deliberately patient, so answers start roughly 1.8 s after you finish speaking. If a pause ends the turn before any answer audio plays, the next utterance is merged into the question and the answer regenerated.
- **Speech-recognition billing is per connection time:** AssemblyAI charges while the streaming socket is open (the mic is on), even during silence.
- **Intent classification** uses rules for pause/continue/stop and a small model for everything else, so it can occasionally misread a follow-up as a topic change or the reverse. Ambiguous cases fall back to "clarification", which never discards the original answer.
- **Only one answer on hold.** A new topic discards it.
- **Resume granularity is a sentence.** No word-level timestamps are used; resuming after a voice interruption restarts the interrupted sentence.
- **Heard-text highlighting** aligns by word count and can be off by a word or two where formatting was stripped before speech.
- **Reasoning-effort values** are passed through as selected; a model that doesn't support the chosen level returns an error (shown with Retry).

## Operations

- **No persistence beyond the app.** Conversations live in memory on the phone.
- **Keys are bundled into the build** you install on your own phone. Don't share that build.
