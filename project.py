#!/usr/bin/env python3
"""Single entry point for Long Voice.

    ./project.py web            # real providers (keys from .env)
    ./project.py web --mock     # fake STT/LLM/TTS, no keys needed
    ./project.py stop           # stop all running web instances of this project
    ./project.py test           # mocked unit + integration tests
    ./project.py test-live      # paid end-to-end smoke test against real providers
    ./project.py ios-sim        # build the iPhone app and run it in a simulator
    ./project.py ios-sim --fake-mic           # ...with a scriptable fake microphone
    ./project.py ios-sim-say "Hello there"    # speak a line into the fake microphone
    ./project.py ios-device     # build, sign, install and launch it on a connected iPhone

`web` runs the backend and the Vite dev server together. The backend takes the
first free port from 8787 up, so it never collides with another local app; Vite
proxies to it and serves the UI at http://localhost:5173.
"""

from __future__ import annotations  # allow `dict[str, str] | None` on older Python 3

import argparse
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DEFAULT_BACKEND_PORT = 8787
PORT_SEARCH_RANGE = 50
UI_URL = "http://localhost:5173"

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

WEB_CMD_PATTERNS = (
    re.compile(r"(?:^|[ /])npm(?:\.cmd)?\s+(?:run\s+(?:dev(?::server|:web|:client)?|start)|start)(?:\s|$)"),
    re.compile(r"(?:^|[ /])concurrently\b.*\bdev:(?:server|web|client)\b"),
    re.compile(r"\bserver/index\.ts\b"),
    re.compile(r"(?:^|[ /])vite(?:\.js)?(?:\s|$)"),
    re.compile(r"(?:^|[ /])esbuild(?:\s|$)"),
    re.compile(r"\bproject\.py\s+web(?:\s|$)"),
)


def port_in_use(port: int) -> bool:
    """True if something already accepts connections on localhost:port."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.2)
        return s.connect_ex(("127.0.0.1", port)) == 0


def free_port(start: int) -> int:
    for port in range(start, start + PORT_SEARCH_RANGE):
        if not port_in_use(port):
            return port
    sys.exit(f"No free backend port between {start} and {start + PORT_SEARCH_RANGE - 1}.")


def ensure_dependencies() -> None:
    if not (ROOT / "node_modules").is_dir():
        print("Installing npm dependencies…", flush=True)
        subprocess.run(["npm", "install"], cwd=ROOT, check=True)


def run_npm(script: str, extra_env: dict[str, str] | None = None) -> None:
    """Replace this process with `npm run <script>` so Ctrl-C goes straight to npm."""
    os.chdir(ROOT)
    os.execvpe("npm", ["npm", "run", script], {**os.environ, **(extra_env or {})})


def cmd_web(args: argparse.Namespace) -> None:
    ensure_dependencies()
    if not args.mock and not (ROOT / ".env").exists():
        sys.exit("No .env found. Run `cp .env.example .env` and add your API keys, or use `./project.py web --mock`.")
    port = args.port or free_port(DEFAULT_BACKEND_PORT)
    if args.port and port_in_use(port):
        sys.exit(f"Port {port} is already in use.")
    mode = "mock providers" if args.mock else "real providers"
    print(f"Long Voice ({mode}): open {UI_URL}  (backend on port {port})", flush=True)
    # Both the server and Vite's proxy read PORT, so they agree on the backend port.
    env = {"PORT": str(port)}
    if args.mock:
        env["MOCK_PROVIDERS"] = "true"
    run_npm("dev", env)


def list_processes() -> dict[int, tuple[int, str]]:
    """Return {pid: (ppid, command)} for all visible processes."""
    res = subprocess.run(
        ["ps", "-axo", "pid=,ppid=,command="],
        capture_output=True,
        text=True,
        check=True,
    )
    procs: dict[int, tuple[int, str]] = {}
    for line in res.stdout.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 3:
            continue
        try:
            pid, ppid = int(parts[0]), int(parts[1])
        except ValueError:
            continue
        procs[pid] = (ppid, parts[2])
    return procs


def process_cwds(pids: list[int]) -> dict[int, Path]:
    """Best-effort working directory lookup for a small set of PIDs."""
    cwds: dict[int, Path] = {}
    if not pids:
        return cwds
    if Path("/proc").is_dir():
        for pid in pids:
            try:
                cwds[pid] = Path(f"/proc/{pid}/cwd").resolve()
            except OSError:
                pass
        return cwds
    res = subprocess.run(
        ["lsof", "-a", "-p", ",".join(str(p) for p in pids), "-d", "cwd", "-Fn"],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    current_pid: int | None = None
    for line in res.stdout.splitlines():
        if line.startswith("p"):
            try:
                current_pid = int(line[1:])
            except ValueError:
                current_pid = None
        elif line.startswith("n") and current_pid is not None:
            try:
                cwds[current_pid] = Path(line[1:]).resolve()
            except OSError:
                pass
    return cwds


def path_in_cmd(root: Path, cmd: str) -> bool:
    """True if `root` appears as a full path segment in `cmd` (not a prefix of a sibling dir)."""
    s = str(root)
    idx = cmd.find(s)
    while idx != -1:
        end = idx + len(s)
        if end == len(cmd) or cmd[end] in ("/", " ", "\t", '"', "'", ":"):
            return True
        idx = cmd.find(s, idx + 1)
    return False


def is_web_command(cmd: str) -> bool:
    return any(p.search(cmd) for p in WEB_CMD_PATTERNS)


def find_web_pids() -> list[int]:
    """Find all running web/dev server processes belonging to this project."""
    procs = list_processes()

    # Never touch this script or any of its ancestor processes (e.g. the user's shell).
    protected: set[int] = set()
    cur = os.getpid()
    while cur > 1 and cur not in protected:
        protected.add(cur)
        parent = procs.get(cur)
        cur = parent[0] if parent else 0

    candidates = [pid for pid, (_, cmd) in procs.items() if pid not in protected and is_web_command(cmd)]
    if not candidates:
        return []

    need_cwd = [pid for pid in candidates if not path_in_cmd(ROOT, procs[pid][1])]
    cwds = process_cwds(need_cwd)

    matched: set[int] = set()
    for pid in candidates:
        if path_in_cmd(ROOT, procs[pid][1]):
            matched.add(pid)
            continue
        cwd = cwds.get(pid)
        if cwd is not None and (cwd == ROOT or ROOT in cwd.parents):
            matched.add(pid)

    if not matched:
        return []

    # Include any child processes spawned by matched web processes.
    children: dict[int, list[int]] = defaultdict(list)
    for pid, (ppid, _) in procs.items():
        children[ppid].append(pid)

    stack = list(matched)
    while stack:
        pid = stack.pop()
        for child in children.get(pid, ()):
            if child not in matched and child not in protected:
                matched.add(child)
                stack.append(child)

    return sorted(matched)


def pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def cmd_stop(_: argparse.Namespace) -> None:
    pids = find_web_pids()
    if not pids:
        print("No running Long Voice web instances found.")
        return

    signaled: list[int] = []
    denied: list[int] = []
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
            signaled.append(pid)
        except ProcessLookupError:
            pass
        except PermissionError:
            denied.append(pid)

    deadline = time.monotonic() + 3.0
    alive = [pid for pid in signaled if pid_alive(pid)]
    while alive and time.monotonic() < deadline:
        time.sleep(0.1)
        alive = [pid for pid in alive if pid_alive(pid)]

    force_killed = 0
    for pid in alive:
        try:
            os.kill(pid, signal.SIGKILL)
            force_killed += 1
        except ProcessLookupError:
            pass
        except PermissionError:
            denied.append(pid)

    if force_killed:
        time.sleep(0.1)

    stopped = len(signaled) - len([p for p in signaled if pid_alive(p)])
    noun = "process" if stopped == 1 else "processes"
    extra = f" ({force_killed} force-killed)" if force_killed else ""
    print(f"Stopped {stopped} Long Voice {noun}{extra}.")
    if denied:
        sys.exit(f"Could not stop PID(s) due to permissions: {', '.join(str(p) for p in sorted(set(denied)))}")


def cmd_test(_: argparse.Namespace) -> None:
    ensure_dependencies()
    run_npm("test")


def cmd_test_live(_: argparse.Namespace) -> None:
    ensure_dependencies()
    run_npm("test:live")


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
    print(f"Running standalone Long Voice in {sim}{mic} (no server required).")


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
    print("Installed and launched standalone Long Voice on your iPhone (no server required).")


def main() -> None:
    parser = argparse.ArgumentParser(prog="project.py", description="Long Voice tasks")
    sub = parser.add_subparsers(dest="command", required=True)

    web = sub.add_parser("web", help="start the web app (backend + UI dev server)")
    web.add_argument("--mock", action="store_true", help="use fake providers; no API keys needed")
    web.add_argument("--port", type=int, help=f"backend port (default: first free from {DEFAULT_BACKEND_PORT})")
    web.set_defaults(func=cmd_web)

    sub.add_parser("stop", help="stop all running web instances of this project").set_defaults(func=cmd_stop)
    sub.add_parser("test", help="run the mocked test suite").set_defaults(func=cmd_test)
    sub.add_parser("test-live", help="run the paid end-to-end smoke test").set_defaults(func=cmd_test_live)

    sim = sub.add_parser("ios-sim", help="build the iPhone app and run it in a simulator")
    sim.add_argument("--simulator", default=IOS_DEFAULT_SIMULATOR, help=f"simulator name (default: {IOS_DEFAULT_SIMULATOR})")
    sim.add_argument("--fake-mic", action="store_true", help="replace the mic with one fed by ios-sim-say")
    sim.add_argument("--echo", type=float, default=0, help="with --fake-mic: mix playback into the mic at this gain, e.g. 0.3")
    sim.add_argument("--echo-ms", type=int, default=0, help="with --echo: leak only this long after playback starts (default: always)")
    sim.set_defaults(func=cmd_ios_sim)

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
