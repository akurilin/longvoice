# Manual device testing (Milestone 4)

Automated tests cover the conversation logic with mocked providers (`npm test`). Before a manual pass, run `npm run test:live` to confirm the real providers work end to end (spoken question → transcript → spoken answer → typed follow-up); see the Testing section of the [developer guide](DEVELOPER_GUIDE.md#testing). The checks below need real devices, real API keys and HTTPS (use a tunnel such as `cloudflared tunnel --url http://localhost:5173` during development). **None of these have been run yet**; fill in the results.

## Matrix

| Browser / device | Wired headphones | Bluetooth headphones | Built-in speakers | Notes |
|---|---|---|---|---|
| Desktop Chrome | | | | |
| Desktop Safari | | | | |
| iOS Safari | | | | |
| Android Chrome | | | | |

## Checklist (from the acceptance tests in the spec)

For each cell above:

1. Tap **Start**, grant the microphone. Status shows "Listening…" immediately.
2. Ask a complex question ("Why did the Roman Republic collapse?"). Expect Thinking → Preparing response → Speaking, with a multi-minute spoken answer and the transcript filling in.
3. Ask a simple question ("What's the capital of Australia?"). Expect a short answer.
4. Select **Deep** depth; ask a broad question; time the answer (target ≈ 5 minutes when warranted).
5. Say **"pause"** mid-answer → audio stops, status Paused. Say **"continue"** → resumes at the start of the interrupted sentence.
6. Use the **Pause/Resume buttons** → resumes from the exact position.
7. Mid-answer, ask **"Can you explain that last point in more detail?"** → the original shows "On hold"; the follow-up is answered; nothing resumes on its own.
8. Say **"Continue"** → the original answer resumes.
9. Mid-answer, say **"Actually, let's talk about something else — how do volcanoes form?"** → the original shows "Stopped"; a new answer starts.
10. While it says "Thinking…", add to the question ("…specifically the late republic") → no audio from the first version plays; one merged question is answered.
11. Turn on airplane mode mid-answer → "Connection lost" banner; transcript stays. Turn it off → reconnects and continues (buffered audio keeps playing meanwhile).
12. Deny microphone permission → clear error with recovery steps; typing still works.
13. Leave the session idle for several minutes → the assistant never speaks on its own.
14. Check there is no horizontal scrolling and all controls are reachable one-handed.
15. With speakers (no headphones): does the assistant interrupt itself? Note how often.
16. Switch tabs / lock the screen for 30 s mid-answer, come back → note what happened (paused? continued? recovered?).
17. Bluetooth headset play/pause button → pauses/resumes.
18. Change playback speed to 1.5× and 2× → pitch preserved, no gaps.

## Latency log

The server logs one `latency` line per answer (milliseconds measured from the end of the user's turn), and Settings shows the latest one.

| Date | Device / network | Model + effort | First text (ms) | First audio ready (ms) | Playback started (ms) | Interruption detected (approx. ms) |
|---|---|---|---|---|---|---|
| | | | | | | |
