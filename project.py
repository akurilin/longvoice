#!/usr/bin/env python3
"""Single entry point for Long Voice (the iPhone app).

    ./project.py ios-sim        # build the iPhone app and run it in a simulator
    ./project.py ios-sim --fake-mic           # ...with a scriptable fake microphone
    ./project.py ios-sim-say "Hello there"    # speak a line into the fake microphone
    ./project.py ios-device     # build, sign, install and launch it on a connected iPhone
    ./project.py test           # conversation tests with fake providers (no keys, no cost)

Both build commands pack API keys and settings from .env into the app's
LocalConfig.json; the app then talks to the providers directly.
"""

from __future__ import annotations  # allow `dict[str, str] | None` on older Python 3

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent

IOS_DIR = ROOT / "ios"
IOS_BUNDLE_ID = "dev.longvoice.LongVoice"
IOS_DEFAULT_SIMULATOR = "iPhone 17"
FAKE_MIC_INBOX = "fake-mic"  # Documents/<this> in the app container (FakeMic.inboxFolder)
FAKE_MIC_SAMPLE_RATE = 16_000
XCODEBUILD = [
    "xcodebuild",
    "-project", str(IOS_DIR / "LongVoice.xcodeproj"),
    "-scheme", "LongVoice",
    "-derivedDataPath", str(IOS_DIR / "build"),
]


def env_value(name: str) -> str | None:
    """Read NAME from the environment, else from .env (simple KEY=value lines)."""
    if os.environ.get(name):
        return os.environ[name]
    env_file = ROOT / ".env"
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            key, sep, value = line.partition("=")
            if sep and key.strip() == name:
                return value.strip().strip('"').strip("'") or None
    return None


def run(cmd: list[str]) -> None:
    print("+ " + " ".join(cmd), flush=True)
    subprocess.run(cmd, check=True)


def env_int(name: str, fallback: int) -> int:
    raw = env_value(name)
    if raw is None:
        return fallback
    try:
        return int(raw)
    except ValueError:
        return fallback


def env_bool(name: str, fallback: bool) -> bool:
    raw = env_value(name)
    if raw is None:
        return fallback
    return raw.lower() in ("1", "true", "yes")


def env_list(name: str, fallback: list[str]) -> list[str]:
    raw = env_value(name)
    if not raw:
        return fallback
    return [item.strip() for item in raw.split(",") if item.strip()]


def write_ios_local_config() -> Path:
    """Pack provider API keys and settings from .env into ios/LongVoice/LocalConfig.json (gitignored)."""
    llm_models = env_list("LLM_MODELS", ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini"])
    voice_ids = env_list("ELEVENLABS_VOICE_IDS", [])
    default_voice_id = env_value("ELEVENLABS_VOICE_ID") or (voice_ids[0] if voice_ids else "JBFqnCBsd6RMkjVDRZzb")
    audio_buffer_ms = min(30_000, max(2_000, env_int("AUDIO_BUFFER_AHEAD_MS", 10_000)))

    cfg = {
        "openaiApiKey": env_value("OPENAI_API_KEY") or "",
        "openaiBaseUrl": env_value("OPENAI_BASE_URL") or "https://api.openai.com/v1",
        "llmModels": llm_models,
        "classifierModel": env_value("CLASSIFIER_MODEL") or "gpt-5.4-mini",
        "llmMaxOutputTokens": env_int("LLM_MAX_OUTPUT_TOKENS", 16_000),
        "llmIdleTimeoutMs": env_int("LLM_IDLE_TIMEOUT_MS", 600_000),
        "llmWebSearchContextSize": env_value("LLM_WEB_SEARCH_CONTEXT_SIZE") or "medium",
        "assemblyaiApiKey": env_value("ASSEMBLYAI_API_KEY") or "",
        "assemblyaiSpeechModel": env_value("ASSEMBLYAI_SPEECH_MODEL") or "assemblyai-stt-3-7-realtime-agent",
        "sttTurnMode": env_value("STT_TURN_MODE") or "balanced",
        "sttMinTurnSilenceMs": env_int("STT_MIN_TURN_SILENCE_MS", 1_500),
        "sttMaxTurnSilenceMs": env_int("STT_MAX_TURN_SILENCE_MS", 3_000),
        "elevenlabsApiKey": env_value("ELEVENLABS_API_KEY") or "",
        "elevenlabsModelId": env_value("ELEVENLABS_MODEL_ID") or "eleven_multilingual_v2",
        "elevenlabsOutputFormat": env_value("ELEVENLABS_OUTPUT_FORMAT") or "mp3_44100_128",
        "elevenlabsVoiceIds": voice_ids,
        "defaultVoiceId": default_voice_id,
        "audioBufferAheadMs": audio_buffer_ms,
        "interruptionTimeoutMs": env_int("INTERRUPTION_TIMEOUT_MS", 8_000),
        "defaultModel": env_value("LLM_DEFAULT_MODEL") or llm_models[0],
        "defaultReasoningEffort": env_value("LLM_DEFAULT_REASONING_EFFORT") or "default",
        "defaultDepth": env_value("DEFAULT_DEPTH") or "deep",
        "defaultWebSearch": env_bool("LLM_WEB_SEARCH", True),
    }

    missing = [
        label
        for label, key in (
            ("OPENAI_API_KEY", "openaiApiKey"),
            ("ASSEMBLYAI_API_KEY", "assemblyaiApiKey"),
            ("ELEVENLABS_API_KEY", "elevenlabsApiKey"),
        )
        if not cfg[key]
    ]
    if missing:
        print(f"Warning: missing in .env: {', '.join(missing)} (you can still enter them in Settings inside the app).", flush=True)

    out_path = IOS_DIR / "LongVoice" / "LocalConfig.json"
    out_path.write_text(json.dumps(cfg, indent=2) + "\n")
    return out_path


def cmd_ios_sim(args: argparse.Namespace) -> None:
    write_ios_local_config()
    sim = args.simulator
    run([*XCODEBUILD, "-destination", f"platform=iOS Simulator,name={sim}", "build"])
    # `bootstatus -b` boots the simulator if needed and waits until it's ready.
    run(["xcrun", "simctl", "bootstatus", sim, "-b"])
    subprocess.run(["open", "-a", "Simulator"], check=False)
    run(["xcrun", "simctl", "install", sim, str(IOS_DIR / "build/Build/Products/Debug-iphonesimulator/LongVoice.app")])
    # simctl passes SIMCTL_CHILD_* variables to the app with the prefix stripped (see FakeMic.swift).
    env = dict(os.environ)
    if args.fake_mic:
        env["SIMCTL_CHILD_LONGVOICE_FAKE_MIC"] = "1"
        env["SIMCTL_CHILD_LONGVOICE_FAKE_MIC_ECHO"] = str(args.echo)
        env["SIMCTL_CHILD_LONGVOICE_FAKE_MIC_ECHO_MS"] = str(args.echo_ms)
    print("+ xcrun simctl launch --terminate-running-process", sim, IOS_BUNDLE_ID)
    subprocess.run(["xcrun", "simctl", "launch", "--terminate-running-process", sim, IOS_BUNDLE_ID], check=True, env=env)
    mic = " with the fake mic (speak with ios-sim-say)" if args.fake_mic else ""
    print(f"Running Long Voice in {sim}{mic}.")


def cmd_test(args: argparse.Namespace) -> None:
    run([*XCODEBUILD, "-destination", f"platform=iOS Simulator,name={args.simulator}", "test"])


def cmd_ios_sim_say(args: argparse.Namespace) -> None:
    """Render text with macOS `say` and drop it in the app's fake-mic inbox, which "speaks" it."""
    sim = args.simulator
    container = subprocess.run(["xcrun", "simctl", "get_app_container", sim, IOS_BUNDLE_ID, "data"],
                               check=True, capture_output=True, text=True).stdout.strip()
    inbox = Path(container) / "Documents" / FAKE_MIC_INBOX
    if not inbox.is_dir():
        sys.exit(f"No fake-mic inbox at {inbox}.\nLaunch with `./project.py ios-sim --fake-mic` and tap Go live first.")
    with tempfile.TemporaryDirectory() as tmp:
        aiff = Path(tmp) / "line.aiff"
        wav = Path(tmp) / "line.wav"
        say = ["say", "-o", str(aiff)]
        if args.voice:
            say += ["-v", args.voice]
        subprocess.run([*say, args.text], check=True)
        subprocess.run(["afconvert", "-f", "WAVE", "-d", f"LEI16@{FAKE_MIC_SAMPLE_RATE}", "-c", "1", str(aiff), str(wav)], check=True)
        # Timestamped so lines play in order; written under a temp name, then renamed, so the
        # app never reads a half-copied file.
        name = f"{time.time_ns()}.wav"
        shutil.copy(wav, inbox / f".{name}.part")
        os.replace(inbox / f".{name}.part", inbox / name)
    print(f"Queued for the fake mic: {args.text!r}")


def cmd_ios_device(args: argparse.Namespace) -> None:
    # Phone and Apple team differ per developer, so defaults live in .env, not Git.
    device = args.device_id or env_value("LONGVOICE_DEVICE_ID")
    team = args.team_id or env_value("LONGVOICE_TEAM_ID")
    if not device or not team:
        sys.exit(
            "Set LONGVOICE_DEVICE_ID and LONGVOICE_TEAM_ID in .env, or pass them.\n"
            "  Device ID: the physical iPhone's row in `xcrun devicectl list devices`.\n"
            "  Team ID: Xcode > Settings > Accounts, or the OU field of your Apple Development certificate."
        )
    write_ios_local_config()
    # Xcode manages (free) provisioning once the account is signed in and the phone is paired.
    run([*XCODEBUILD, "-configuration", "Release", "-destination", f"id={device}",
         "-allowProvisioningUpdates", "-allowProvisioningDeviceRegistration",
         f"DEVELOPMENT_TEAM={team}", "build"])
    run(["xcrun", "devicectl", "device", "install", "app", "--device", device,
         str(IOS_DIR / "build/Build/Products/Release-iphoneos/LongVoice.app")])
    run(["xcrun", "devicectl", "device", "process", "launch", "--device", device, IOS_BUNDLE_ID])
    print("Installed and launched Long Voice on your iPhone.")


def main() -> None:
    parser = argparse.ArgumentParser(prog="project.py", description="Long Voice tasks")
    sub = parser.add_subparsers(dest="command", required=True)

    sim = sub.add_parser("ios-sim", help="build the iPhone app and run it in a simulator")
    sim.add_argument("--simulator", default=IOS_DEFAULT_SIMULATOR, help=f"simulator name (default: {IOS_DEFAULT_SIMULATOR})")
    sim.add_argument("--fake-mic", action="store_true", help="replace the mic with one fed by ios-sim-say")
    sim.add_argument("--echo", type=float, default=0, help="with --fake-mic: mix playback into the mic at this gain, e.g. 0.3")
    sim.add_argument("--echo-ms", type=int, default=0, help="with --echo: leak only this long after playback starts (default: always)")
    sim.set_defaults(func=cmd_ios_sim)

    test = sub.add_parser("test", help="run the conversation tests in a simulator (fake providers)")
    test.add_argument("--simulator", default=IOS_DEFAULT_SIMULATOR, help=f"simulator name (default: {IOS_DEFAULT_SIMULATOR})")
    test.set_defaults(func=cmd_test)

    say = sub.add_parser("ios-sim-say", help="speak a line into the simulator's fake mic")
    say.add_argument("text", help="what to say")
    say.add_argument("--voice", help="macOS voice name (see `say -v ?`)")
    say.add_argument("--simulator", default=IOS_DEFAULT_SIMULATOR, help=f"simulator name (default: {IOS_DEFAULT_SIMULATOR})")
    say.set_defaults(func=cmd_ios_sim_say)

    dev = sub.add_parser("ios-device", help="build, sign, install and launch the app on a connected iPhone")
    dev.add_argument("device_id", nargs="?", help="default: LONGVOICE_DEVICE_ID from .env")
    dev.add_argument("team_id", nargs="?", help="default: LONGVOICE_TEAM_ID from .env")
    dev.set_defaults(func=cmd_ios_device)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
