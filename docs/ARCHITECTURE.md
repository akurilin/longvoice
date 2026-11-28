# Architecture

A visual tour of how the Long Voice iPhone app works.

## The big picture

Everything runs on the phone. `LocalSession` drives one conversation: speech recognition, the model and the voice, and it remembers exactly what the listener has heard. It calls the providers directly with keys bundled at build time (from `.env`, via `./project.py`) or entered in Settings.

```mermaid
flowchart TB
    subgraph App["iPhone app (SwiftUI)"]
        direction LR
        ui["📜 Transcript & controls<br/>AppModel"]
        session["LocalSession<br/>state machine + orchestrator"]
        audio["🎙️🔊 AudioEngine<br/>mic + SegmentPlayer"]
    end

    subgraph Providers["Cloud providers (swappable)"]
        direction LR
        stt["AssemblyAI<br/>(or Apple on-device)<br/>speech-to-text"]
        llm["OpenAI<br/>answers, web search,<br/>interruption classifier"]
        tts["ElevenLabs<br/>text-to-speech"]
    end

    ui <--> session
    session <--> audio
    session <--> stt
    session <--> llm
    session <--> tts
```

## One question, start to finish

Text streams from the model sentence by sentence, and each sentence becomes its own audio clip. The first sentence can start playing while the model is still writing the rest.

```mermaid
sequenceDiagram
    actor U as You
    participant P as SegmentPlayer / Mic
    participant S as LocalSession
    participant A as AssemblyAI
    participant O as OpenAI
    participant E as ElevenLabs

    U->>P: speak
    P->>A: 16 kHz audio (50 ms chunks)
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
        S->>P: audio clip
        P-->>S: started / progress / ended
        S->>S: mark the sentence as heard
    end
    Note over S: the next question's context includes<br/>only what you actually heard
```

## Session states

The session is an explicit state machine ([StateMachine.swift](../ios/LongVoice/Conversation/StateMachine.swift)). The status label comes straight from it. "Resting" means **Listening** when the mic is on and **Ready** (idle) when it's off. Turning the mic off only changes the resting state; an answer that's playing keeps going.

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
- Questions can also be typed, without the mic.
- Thinking and Preparing can be paused, interrupted or stopped just like Speaking.
- Any state can fail into **Error**, which you retry or dismiss.
- With the mic off, finishing or stopping lands in **Ready** instead of **Listening**.

## When you interrupt

The session waits for real words, not noise, and not the assistant's own voice echoing back, before pausing the answer. Once you finish speaking, it decides what you meant.

```mermaid
flowchart TD
    talk["You speak while an answer is playing"] --> words{"Real words?<br/>(not filler, not echo)"}
    words -- no --> keep["Keep playing"]
    words -- yes --> hold["Pause the answer, wait for you to finish"]
    hold --> rule{"Simple command?"}
    rule -- "pause / wait" --> paused["Stay paused"]
    rule -- "continue / go on" --> resume["Resume the answer"]
    rule -- "stop / never mind" --> stop["Stop the answer"]
    rule -- "anything else" --> early{"Has any of<br/>the answer played?"}
    early -- no --> merge["You were still asking:<br/>merge and answer again"]
    early -- yes --> classify{"Small model decides"}
    classify -- clarification --> followup["Answer the follow-up<br/>original waits On hold"]
    classify -- "new topic" --> redirect["Drop the original<br/>answer the new question"]
    classify -- ignore --> resume
```

When unsure, the classifier picks **clarification**, because that never throws the original answer away. Saying "continue" later picks it back up at the start of the sentence you talked over. Echo filtering only applies while audio is audible, only against sentences already spoken, and never to commands.

## The audio pipeline

Each sentence is a **segment** that moves through these stages. Tracking them separately is what makes exact resume, tap-to-play and "the model only knows what you heard" possible.

```mermaid
stateDiagram-v2
    [*] --> queued: model wrote a sentence
    queued --> synthesizing: buffer below ~10 s
    synthesizing --> ready: mp3 back from ElevenLabs
    ready --> playing: player reports "started"
    playing --> played: player reports "ended"
    played --> [*]
```

`played` is the playback cursor. Separately, a segment is marked **heard** only when it really played to its end, so skipping ahead by tapping a sentence, or audio that fails to decode, never tells the model you heard something you didn't.

Three rules keep it efficient and glitch-free:

- **Backpressure.** The model writes freely (text is cheap), but the voice only synthesizes about 10 seconds ahead of what's playing. Interrupting wastes very little speech.
- **Playback epochs.** Every jump, resume or stop starts a new epoch, and audio clips or playback reports from older epochs are dropped. No stale audio plays after a change of plan.
- **Replay.** Tapping a sentence or Resume on a stopped or older answer rebuilds its segments from the saved text, and only the sentences you actually listen to get synthesized again.

## The audio engine

Clips play through the same `AVAudioEngine` that records the mic, so iOS's echo cancellation subtracts the answer from what the mic hears and the assistant doesn't interrupt itself on the speaker. With the `audio` background mode it keeps going with the screen locked.

```mermaid
flowchart LR
    mic["🎙️ Mic"] --> vp["inputNode<br/>(voice processing = echo cancellation)"] --> chunk["16 kHz PCM16<br/>50 ms chunks"] --> stt["Speech recognition"]
    tts["ElevenLabs mp3"] --> dec["mp3 → PCM"] --> pn["playerNode"] --> tp["timePitch<br/>(speed, pitch kept)"] --> out["🔊 Speaker / headphones"]
```

Going live or ending live rebuilds the engine. A playback-only engine never opens the mic (no orange dot) and uses the higher-quality `.playback` audio session; going live switches to `.playAndRecord` with voice processing. The player saves its position across the rebuild and carries on from the same frame.

## Where things live

| Area | Files |
|---|---|
| Session orchestration | [LocalSession.swift](../ios/LongVoice/Conversation/LocalSession.swift), [StateMachine.swift](../ios/LongVoice/Conversation/StateMachine.swift), [ResponseRun.swift](../ios/LongVoice/Conversation/ResponseRun.swift) |
| Sentences, intents, prompts | [Segmenter.swift](../ios/LongVoice/Conversation/Segmenter.swift), [Intents.swift](../ios/LongVoice/Conversation/Intents.swift), [Prompts.swift](../ios/LongVoice/Conversation/Prompts.swift) |
| Provider adapters | [Providers/](../ios/LongVoice/Providers) |
| App state and glue | [AppModel.swift](../ios/LongVoice/Model/AppModel.swift), [LocalConfig.swift](../ios/LongVoice/Model/LocalConfig.swift) |
| Audio engine, mic, player, simulator fake mic | [Audio/](../ios/LongVoice/Audio) |
| UI | [Views/](../ios/LongVoice/Views) |
