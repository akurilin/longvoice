# Architecture

A visual tour of how Long Voice works. For setup, configuration and deployment see the [developer guide](DEVELOPER_GUIDE.md).

## The big picture

The apps (the web page and the native iPhone app) only capture audio and play it back. Everything else happens on the server: one `Session` per conversation drives speech recognition, the model and the voice, and remembers exactly what the listener has heard. API keys never leave the server. Both apps speak the same WebSocket protocol ([protocol.ts](../shared/protocol.ts), mirrored in [Protocol.swift](../ios/LongVoice/Model/Protocol.swift)).

```mermaid
flowchart TB
    subgraph Browser["Web app (browser) or iPhone app (SwiftUI)"]
        direction LR
        mic["🎙️ Mic<br/>16 kHz audio frames"]
        ui["📜 Transcript & controls"]
        player["🔊 Audio player<br/>one clip per sentence"]
    end

    subgraph Server["Node server"]
        session["Session<br/>state machine + orchestrator"]
    end

    subgraph Providers["Cloud providers (swappable)"]
        direction LR
        stt["AssemblyAI<br/>speech-to-text"]
        llm["OpenAI<br/>answers, web search,<br/>interruption classifier"]
        tts["ElevenLabs<br/>text-to-speech"]
    end

    Browser <== "WebSocket:<br/>mic audio, controls, playback position ⇄<br/>audio clips, transcript, state" ==> session
    session <--> stt
    session <--> llm
    session <--> tts
```

## One question, start to finish

Text streams from the model sentence by sentence, and each sentence is turned into its own audio clip. The first sentence can start playing while the model is still writing the rest.

```mermaid
sequenceDiagram
    actor U as You
    participant B as Browser
    participant S as Session
    participant A as AssemblyAI
    participant O as OpenAI
    participant E as ElevenLabs

    U->>B: speak
    B->>S: mic audio (50 ms frames)
    S->>A: stream audio
    A-->>S: partial transcripts…
    A-->>S: end of turn + final transcript
    S->>O: question + what you've heard so far
    loop while the model writes
        O-->>S: text
        S->>S: split into sentences
    end
    loop each sentence, ~10 s ahead of playback
        S->>E: synthesize sentence
        E-->>S: mp3
        S->>B: audio clip
        B-->>S: started / progress / ended
        S->>S: mark words as heard
    end
    Note over S: the next question's context includes<br/>only what you actually heard
```

## Session states

The session is an explicit state machine ([stateMachine.ts](../server/conversation/stateMachine.ts)). The UI's status label comes straight from it. "Resting" means **Listening** when the mic is on and **Ready** (idle) when it's off. Turning the mic off only changes the resting state; an answer that's playing keeps going.

```mermaid
stateDiagram-v2
    state "Ready (idle)" as idle
    state "Listening" as listening
    state "Thinking" as processing
    state "Preparing" as generating
    state "Speaking" as speaking
    state "Paused" as paused
    state "Interrupted" as interrupted

    idle --> listening: Go live
    listening --> idle: End live
    listening --> processing: question
    processing --> generating: first text
    generating --> speaking: first audio plays
    speaking --> listening: answer finished / stop

    speaking --> paused: pause
    paused --> speaking: resume
    speaking --> interrupted: you start talking
    interrupted --> speaking: it was just noise
```

A few simplifications keep the diagram readable:
- Questions can also be typed from **Ready**, without the mic.
- Thinking and Preparing can be paused, interrupted or stopped just like Speaking.
- Any state can fail into **Error**, which you retry or dismiss.
- With the mic off, finishing or stopping lands in **Ready** instead of **Listening**.

## When you interrupt

The browser lowers the volume the instant it hears you. The server then waits for real words, not noise, and not the assistant's own voice echoing back, before pausing the answer. Once you finish speaking, it decides what you meant.

```mermaid
flowchart TD
    talk["You speak while an answer is playing"] --> duck["Browser ducks the volume instantly"]
    duck --> words{"Real words?<br/>(not filler, not echo)"}
    words -- no --> keep["Keep playing"]
    words -- yes --> hold["Pause the answer, wait for you to finish"]
    hold --> rule{"Simple command?"}
    rule -- "pause / wait" --> paused["Stay paused"]
    rule -- "continue / go on" --> resume["Resume the answer"]
    rule -- "stop / never mind" --> stop["Stop the answer"]
    rule -- "anything else" --> early{"Heard any of<br/>the answer yet?"}
    early -- no --> merge["You were still asking:<br/>merge and answer again"]
    early -- yes --> classify{"Small model decides"}
    classify -- clarification --> followup["Answer the follow-up<br/>original waits On hold"]
    classify -- "new topic" --> redirect["Drop the original<br/>answer the new question"]
    classify -- ignore --> resume
```

When unsure, the classifier picks **clarification**, because that never throws the original answer away. Saying "continue" later picks it back up at the start of the sentence you talked over.

## The audio pipeline

Each sentence is a **segment** that moves through these stages. Tracking them separately is what makes exact resume, tap-to-play and "the model only knows what you heard" possible.

```mermaid
stateDiagram-v2
    [*] --> queued: model wrote a sentence
    queued --> synthesizing: buffer below ~10 s
    synthesizing --> ready: mp3 back from ElevenLabs
    ready --> playing: browser reports "started"
    playing --> played: browser reports "ended"
    played --> [*]
```

Three rules keep it efficient and glitch-free:

- **Backpressure.** The model writes freely (text is cheap), but the voice only synthesizes about 10 seconds ahead of what's playing. Interrupting wastes very little speech.
- **Playback epochs.** Every jump, resume or stop starts a new epoch, and audio clips or playback reports from older epochs are dropped. No stale audio plays after a change of plan.
- **Replay.** Tapping a sentence or Resume on a stopped or older answer rebuilds its segments from the saved text, and only the sentences you actually listen to get synthesized again.

## Where things live

| Area | Files |
|---|---|
| Session orchestration | [session.ts](../server/conversation/session.ts), [stateMachine.ts](../server/conversation/stateMachine.ts), [responseRun.ts](../server/conversation/responseRun.ts) |
| Sentences, intents, prompts | [segmenter.ts](../server/conversation/segmenter.ts), [intents.ts](../server/conversation/intents.ts), [prompts.ts](../server/conversation/prompts.ts) |
| Provider adapters | [providers/](../server/providers) (interfaces in [types.ts](../server/providers/types.ts), plus mocks) |
| HTTP + WebSocket server | [app.ts](../server/app.ts) |
| Wire protocol | [protocol.ts](../shared/protocol.ts) |
| Browser glue, player, mic | [controller.ts](../web/src/controller.ts), [lib/](../web/src/lib) |
| iPhone app: state + glue, audio engine, player, socket | [AppModel.swift](../ios/LongVoice/Model/AppModel.swift), [Audio/](../ios/LongVoice/Audio), [Socket.swift](../ios/LongVoice/Net/Socket.swift) |

## The iPhone app's audio

The web app plays clips through an `<audio>` element. The iPhone app plays them through the same `AVAudioEngine` that records the mic, so iOS's echo cancellation subtracts the answer from what the mic hears and the assistant doesn't interrupt itself on the speaker. Ducking is a real volume change, and with the `audio` background mode it keeps going with the screen locked.

```mermaid
flowchart LR
    mic["🎙️ Mic"] --> vp["inputNode<br/>(voice processing = echo cancellation)"] --> chunk["16 kHz PCM16<br/>50 ms chunks"] --> ws["WebSocket"]
    ws --> dec["mp3 → PCM"] --> pn["playerNode"] --> tp["timePitch<br/>(speed, pitch kept)"] --> out["🔊 Speaker / headphones"]
```

Going live or ending live rebuilds the engine. A playback-only engine never opens the mic (no orange dot) and uses the higher-quality `.playback` audio session; going live switches to `.playAndRecord` with voice processing. The player saves its position across the rebuild and carries on from the same frame.
