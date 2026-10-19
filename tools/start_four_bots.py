"""Cloud-safe foreground supervisor for NailMood's four Telegram bots.

Run locally or on Render with ``python tools/start_four_bots.py``. Required bot
credentials are read only from environment variables (Render environment or a
local ``.env`` loaded by child applications); no credential values are logged.
"""
from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Mapping, TextIO

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
BOT_MODULES = ("app.bot", "app.master_review_bot", "app.support_review_bot", "app.receipt_bot")
REQUIRED_VARIABLES = (
    "TELEGRAM_BOT_TOKEN",
    "MASTER_REVIEW_BOT_TOKEN",
    "SUPPORT_REVIEW_BOT_TOKEN",
    "RECEIPT_BOT_TOKEN",
)
RESTART_DELAY_SECONDS = 5
POLL_INTERVAL_SECONDS = 1
SHUTDOWN_TIMEOUT_SECONDS = 10
RESTART_LIMIT = 5
RESTART_LIMIT_WINDOW_SECONDS = 300
_TOKEN_PATTERN = re.compile(r"\b\d{5,}:[A-Za-z0-9_-]{10,}\b")


def _now() -> float:
    """Monotonic clock, isolated so tests can control restart-window timing."""
    return time.monotonic()


def redact(value: object) -> str:
    """Return text safe for logs, removing common Telegram token forms."""
    return _TOKEN_PATTERN.sub("[REDACTED]", str(value))


def log_event(event: str, *, level: str = "info", **fields: object) -> None:
    """Write one machine-readable, secret-safe event to stdout."""
    payload = {
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "level": level,
        "event": event,
        **{key: redact(value) for key, value in fields.items()},
    }
    print(json.dumps(payload, ensure_ascii=False, sort_keys=True), flush=True)


def require_configuration(environment: Mapping[str, str] | None = None) -> None:
    """Fail before spawning children when a required environment variable is absent."""
    if environment is None:
        load_dotenv(ROOT / ".env")
        environment = os.environ
    missing = [key for key in REQUIRED_VARIABLES if not environment.get(key)]
    if missing:
        log_event("configuration_invalid", level="error", missing=", ".join(missing))
        raise SystemExit("Missing required environment variables: " + ", ".join(missing))


def relay_child_output(module: str, lines: object) -> None:
    """Log every child output line through redact() before it reaches provider logs."""
    for line in lines:  # type: ignore[union-attr]
        text = redact(str(line).rstrip("\r\n"))
        if text.strip():
            log_event("child_output", module=module, line=text)


def _attach_output_reader(module: str, process: "subprocess.Popen[str]") -> None:
    stream = getattr(process, "stdout", None)
    if stream is None:
        return
    threading.Thread(target=relay_child_output, args=(module, stream), daemon=True).start()


def start_bot(module: str) -> "subprocess.Popen[str]":
    """Start one child capturing stdout/stderr so each line is redacted before logging."""
    process = subprocess.Popen(
        [sys.executable, "-m", module],
        cwd=ROOT,
        env=os.environ.copy(),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
    )
    log_event("child_started", module=module, pid=process.pid)
    _attach_output_reader(module, process)
    return process


def terminate(module: str, process: "subprocess.Popen[str]") -> None:
    """Gracefully stop a child, escalating only after the timeout."""
    if process.poll() is not None:
        return
    log_event("child_stopping", module=module, pid=process.pid)
    process.terminate()
    try:
        process.wait(timeout=SHUTDOWN_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        log_event("child_killing", level="warning", module=module, pid=process.pid)
        process.kill()
        process.wait()


def main() -> int:
    require_configuration()
    children: dict[str, subprocess.Popen[str]] = {}
    started_at: dict[str, float] = {}
    crash_history: dict[str, list[float]] = {module: [] for module in BOT_MODULES}
    stopping = threading.Event()

    def request_shutdown(signum: int, _frame: object) -> None:
        log_event("shutdown_requested", signal=signal.Signals(signum).name)
        stopping.set()

    signal.signal(signal.SIGINT, request_shutdown)
    signal.signal(signal.SIGTERM, request_shutdown)

    try:
        log_event("supervisor_started", child_count=len(BOT_MODULES))
        for module in BOT_MODULES:
            children[module] = start_bot(module)
            started_at[module] = _now()

        while not stopping.wait(POLL_INTERVAL_SECONDS):
            for module, process in list(children.items()):
                code = process.poll()
                if code is None:
                    continue
                now = _now()
                if now - started_at.get(module, now) > RESTART_LIMIT_WINDOW_SECONDS:
                    crash_history[module] = []
                history = [entry for entry in crash_history[module] if now - entry <= RESTART_LIMIT_WINDOW_SECONDS]
                history.append(now)
                crash_history[module] = history
                log_event("child_exited", level="error", module=module, exit_code=code)
                if len(history) >= RESTART_LIMIT:
                    log_event(
                        "child_restart_limit",
                        level="error",
                        module=module,
                        restarts=len(history),
                        window_seconds=RESTART_LIMIT_WINDOW_SECONDS,
                        detail="перезапуски остановлены, остальные боты продолжают работать",
                    )
                    del children[module]
                    continue
                if stopping.wait(RESTART_DELAY_SECONDS):
                    break
                children[module] = start_bot(module)
                started_at[module] = _now()
    finally:
        log_event("supervisor_stopping", child_count=len(children))
        for module, process in children.items():
            terminate(module, process)
        log_event("supervisor_stopped")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
