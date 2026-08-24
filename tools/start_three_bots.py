"""Единый супервизор для четырёх Telegram-ботов NailMood на Windows.

Запуск: E:\\nails\\.venv311\\Scripts\\python.exe E:\\nails\\tools\\start_three_bots.py
Логи:   E:\\nails\\data\\bot_logs\\<имя_бота>.log
Остановка: Ctrl+C в окне супервизора.
"""
from __future__ import annotations

import ctypes
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PYTHON = ROOT / ".venv311" / "Scripts" / "python.exe"
LOG_DIR = ROOT / "data" / "bot_logs"
BOT_MODULES = ("app.bot", "app.master_review_bot", "app.support_review_bot", "app.receipt_bot")
RESTART_DELAY_SECONDS = 5
POLL_INTERVAL_SECONDS = 1

if not hasattr(subprocess, "CREATE_NEW_PROCESS_GROUP"):
    subprocess.CREATE_NEW_PROCESS_GROUP = 0


def require_configuration() -> None:
    """Fail clearly before starting any child if a token is missing."""
    env_path = ROOT / ".env"
    if not PYTHON.is_file():
        raise SystemExit(f"Не найден Python окружения: {PYTHON}")
    if not env_path.is_file():
        raise SystemExit(f"Не найден файл настроек: {env_path}")

    values: dict[str, str] = {}
    for line in env_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            values[key.strip()] = value.strip()
    missing = [key for key in ("TELEGRAM_BOT_TOKEN", "MASTER_REVIEW_BOT_TOKEN", "SUPPORT_REVIEW_BOT_TOKEN", "RECEIPT_BOT_TOKEN") if not values.get(key)]
    if missing:
        raise SystemExit("В .env не заданы токены: " + ", ".join(missing))


def start_bot(module: str) -> tuple[subprocess.Popen[bytes], object]:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    name = module.rsplit(".", 1)[-1]
    log = (LOG_DIR / f"{name}.log").open("a", encoding="utf-8", buffering=1)
    log.write(f"\n--- start {time.strftime('%Y-%m-%d %H:%M:%S')} ---\n")
    process = subprocess.Popen(
        [str(PYTHON), "-m", module],
        cwd=ROOT,
        env=os.environ.copy(),
        stdin=subprocess.DEVNULL,
        stdout=log,
        stderr=subprocess.STDOUT,
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
    )
    print(f"Запущен {module} (PID {process.pid})")
    return process, log


def terminate(process: subprocess.Popen[bytes]) -> None:
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()


def main() -> int:
    require_configuration()
    kernel32 = ctypes.windll.kernel32 if os.name == "nt" else None
    mutex = kernel32.CreateMutexW(None, False, "Global\\NailMoodThreeBots") if kernel32 else None
    if kernel32 and kernel32.GetLastError() == 183:
        raise SystemExit("Три бота уже запущены этим единым скриптом.")

    children: dict[str, tuple[subprocess.Popen[bytes], object]] = {}
    stopping = False

    def stop_all(*_args: object) -> None:
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGINT, stop_all)
    signal.signal(signal.SIGTERM, stop_all)

    try:
        print("Запускаю 4 бота. Для остановки нажми Ctrl+C.")
        for module in BOT_MODULES:
            children[module] = start_bot(module)

        while not stopping:
            for module, (process, log) in list(children.items()):
                code = process.poll()
                if code is None:
                    continue
                log.write(f"--- exited with code {code}; restart after {RESTART_DELAY_SECONDS}s ---\n")
                log.close()
                print(f"{module} завершился ({code}); перезапуск через {RESTART_DELAY_SECONDS} с.", file=sys.stderr)
                time.sleep(RESTART_DELAY_SECONDS)
                if not stopping:
                    children[module] = start_bot(module)
            time.sleep(POLL_INTERVAL_SECONDS)
    finally:
        print("Останавливаю ботов...")
        for process, _log in children.values():
            terminate(process)
        for _process, log in children.values():
            log.close()
        if kernel32 and mutex:
            kernel32.ReleaseMutex(mutex)
            kernel32.CloseHandle(mutex)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
