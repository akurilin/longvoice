# Long Voice

**Ask a question out loud. Get a real, multi-minute spoken answer. Interrupt whenever you want.**

Voice assistants keep it to two sentences. Chatbots give great long answers, but you have to sit and read them. Long Voice gives you the deep answer, out loud, made for listening on a walk, a drive, or while doing the dishes.

## What it does

- 🎧 **Long answers, spoken.** 2–5 minutes by default, or as long as the topic deserves.
- ✋ **Talk over it.** Say "pause", "continue", or just ask a follow-up. Your original answer waits for you.
- 👆 **Tap any sentence** to hear it again from there.
- 🔎 **Knows what's recent.** Searches the web when it needs to and shows its sources.
- 🗣️ **Your voice, your speed.** Pick from dozens of voices and listen at up to 3×.

## Is it for you?

**Good fit if** you learn by listening, you like going deep on a topic, and you're happy to run it yourself with your own API keys.

**Not a fit (yet) if** you want:
- a phone app that keeps working with the screen locked
- logins or multiple users
- something free: you pay OpenAI, AssemblyAI and ElevenLabs for what you use

## Try it in a minute

You need Node.js 20+ and Python 3.

```bash
git clone https://github.com/akurilin/longvoice
```

```bash
cd longvoice && ./project.py web --mock
```

Open http://localhost:5173. Mock mode uses fake answers, so no keys or costs. Type a question to see how it feels.

## Use it for real

1. Get API keys from [OpenAI](https://platform.openai.com/api-keys), [AssemblyAI](https://www.assemblyai.com/dashboard) and [ElevenLabs](https://elevenlabs.io/app/settings/api-keys).
2. Copy the settings file and paste your keys in:
   ```bash
   cp .env.example .env
   ```
3. Start it:
   ```bash
   ./project.py web
   ```

Headphones work best, so it doesn't hear itself talking.

## Good to know

- 🔒 **Privacy:** your voice goes to AssemblyAI, the conversation to OpenAI, and the answers to ElevenLabs. Nothing is saved to disk.
- 🚪 **No login:** anyone who can reach the app can spend your credits. Keep it on your own machine or behind access control.
- 🧪 **Early days:** tested on desktop Chrome. Phones and Safari aren't tested yet.

## Want the details?

How it works, in pictures: [architecture](docs/ARCHITECTURE.md). How it's configured, tested and deployed: [developer guide](docs/DEVELOPER_GUIDE.md). Known rough edges: [limitations](docs/KNOWN_LIMITATIONS.md).
