# Long Voice

**Ask a question out loud. Get a real, multi-minute spoken answer. Interrupt whenever you want.**

Voice assistants keep it to two sentences. Chatbots give great long answers, but you have to sit and read them. Long Voice gives you the deep answer, out loud, made for listening on a walk, a drive, or while doing the dishes.

<table>
  <tr>
    <td align="center"><img src="docs/images/01-start.png" width="200" alt="Start screen with the Go live button"></td>
    <td align="center"><img src="docs/images/02-answer.png" width="200" alt="An answer being read aloud, with the spoken part highlighted"></td>
    <td align="center"><img src="docs/images/03-followup.png" width="200" alt="A spoken follow-up question answered mid-conversation"></td>
    <td align="center"><img src="docs/images/04-settings.png" width="200" alt="Settings for answer depth, speed, voice and model"></td>
  </tr>
  <tr>
    <td align="center">Go live and just ask</td>
    <td align="center">The answer is read aloud as you follow along</td>
    <td align="center">Interrupt with a follow-up any time</td>
    <td align="center">Choose depth, speed, voice and model</td>
  </tr>
</table>

## What it does

- 🎧 **Long answers, spoken.** 2–5 minutes by default, or as long as the topic deserves.
- ✋ **Talk over it.** Say "pause", "continue", or just ask a follow-up. Your original answer waits for you.
- 👆 **Tap any sentence** to hear it again from there.
- 🔎 **Knows what's recent.** Searches the web when it needs to and shows its sources.
- 🗣️ **Your voice, your speed.** Pick from dozens of voices and listen at up to 3×.

## Is it for you?

**Good fit if** you learn by listening, you like going deep on a topic, and you're happy to run it yourself with your own API keys.

**Not a fit (yet) if** you want:
- an App Store app: the iPhone app is built from source with Xcode
- logins or multiple users
- something free: you pay OpenAI, AssemblyAI and ElevenLabs for what you use

## Set it up

You need a Mac with Xcode and Python 3.

1. Get API keys from [OpenAI](https://platform.openai.com/api-keys), [AssemblyAI](https://www.assemblyai.com/dashboard) and [ElevenLabs](https://elevenlabs.io/app/settings/api-keys).
2. Copy the settings file and paste your keys in (you can also enter them in Settings inside the app):
   ```bash
   cp .env.example .env
   ```
3. Try it in the Simulator:
   ```bash
   ./project.py ios-sim
   ```

The build packs your keys from `.env` into the app, which then talks to the providers directly. There's no server.

## On your iPhone

1. Sign in under **Xcode > Settings > Accounts**, connect the iPhone, tap **Trust**, and turn on **Settings > Privacy & Security > Developer Mode**.
2. Add your phone and team IDs to `.env` (see `.env.example`).
3. Build, install and launch it:
   ```bash
   ./project.py ios-device
   ```

It keeps playing and listening with the screen locked, and works with the lock-screen and headphone controls.

## Developing

The conversation tests run in a few seconds with fake providers, so they need no keys and cost nothing:

```bash
./project.py test
```

In the Simulator, a scriptable fake mic stands in for your voice:

```bash
./project.py ios-sim --fake-mic
```

```bash
./project.py ios-sim-say "Why did the Roman Republic collapse?"
```

## Good to know

- 🔒 **Privacy:** your voice goes to AssemblyAI (or stays on the phone with Apple's on-device recognition), the conversation to OpenAI, and the answers to ElevenLabs. Nothing is saved to disk.
- 🔑 **Your keys are in the build.** Install it only on your own phone and don't share it.
- 🧪 **Early days:** mostly tested in the Simulator and on one iPhone.

## Want the details?

How it works, in pictures: [architecture](docs/ARCHITECTURE.md). Known rough edges: [limitations](docs/KNOWN_LIMITATIONS.md).
