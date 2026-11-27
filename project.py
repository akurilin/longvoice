#!/usr/bin/env python3
"""Single entry point for Long Voice.

    ./project.py web            # real providers (keys from .env)
    ./project.py web --mock     # fake STT/LLM/TTS, no keys needed
    ./project.py stop           # stop all running web instances of this project
    ./project.py test           # mocked unit + integration tests
    ./project.py test-live      # paid end-to-end smoke test against real providers

`web` runs the backend and the Vite dev server together. The backend takes the
first free port from 8787 up, so it never collides with another local app; Vite
proxies to it and serves the UI at http://localhost:5173.
"""

from __future__ import annotations  # allow `dict[str, str] | None` on older Python 3

import argparse
import os
import re
import signal
import socket
import subprocess
import sys
import time
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DEFAULT_BACKEND_PORT = 8787
PORT_SEARCH_RANGE = 50
UI_URL = "http://localhost:5173"

WEB_CMD_PATTERNS = (
    re.compile(r"(?:^|[ /])npm(?:\.cmd)?\s+(?:run\s+(?:dev(?::server|:client)?|start)|start)(?:\s|$)"),
    re.compile(r"(?:^|[ /])concurrently\b.*\bdev:(?:server|client)\b"),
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

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
