#!/usr/bin/env python3
"""Single entry point for Long Voice.

    ./project.py web            # real providers (keys from .env)
    ./project.py web --mock     # fake STT/LLM/TTS, no keys needed
    ./project.py test           # mocked unit + integration tests
    ./project.py test-live      # paid end-to-end smoke test against real providers

`web` runs the backend and the Vite dev server together. The backend takes the
first free port from 8787 up, so it never collides with another local app; Vite
proxies to it and serves the UI at http://localhost:5173.
"""

from __future__ import annotations  # allow `dict[str, str] | None` on older Python 3

import argparse
import os
import socket
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DEFAULT_BACKEND_PORT = 8787
PORT_SEARCH_RANGE = 50
UI_URL = "http://localhost:5173"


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

    sub.add_parser("test", help="run the mocked test suite").set_defaults(func=cmd_test)
    sub.add_parser("test-live", help="run the paid end-to-end smoke test").set_defaults(func=cmd_test_live)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
