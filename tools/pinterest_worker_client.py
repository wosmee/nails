"""Консольный клиент Pinterest-контура на воркере NailMood (T1-A, аудит 30.10).

Локальная логика разметки/каталога заморожена: весь контур (скан, скачивание,
AI-разметка, запись в D1) выполняет прод-воркер nailmood-api. Этот клиент —
только обёртка: спросить ссылку и лимит, показать свежие пины, подтвердить
импорт, напечатать итог.

Запуск: python -m tools.pinterest_worker_client
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from urllib.parse import quote

import httpx

ROOT = Path(__file__).resolve().parents[1]
API = os.environ.get("NAILMOOD_API_URL", "")
if not API:
    print("❌ Не задан NAILMOOD_API_URL (адрес API-воркера): set NAILMOOD_API_URL")
    sys.exit(1)


def _load_env() -> dict[str, str]:
    env = {}
    env_file = ROOT / ".env"
    if env_file.is_file():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            env[key.strip()] = value.strip()
    return env


def _signed_token(secret: str, telegram_id: int, ttl_seconds: int = 300) -> str:
    import base64
    import hashlib
    import hmac
    import time

    payload = json.dumps({"telegram_id": telegram_id, "exp": int(time.time()) + ttl_seconds})
    encoded = base64.urlsafe_b64encode(payload.encode("utf-8")).decode("ascii").rstrip("=")
    signature = hmac.new(secret.encode("utf-8"), encoded.encode("ascii"), hashlib.sha256).digest()
    sig = base64.urlsafe_b64encode(signature).decode("ascii").rstrip("=")
    return f"{encoded}.{sig}"


def _input(prompt: str, default: str = "") -> str:
    suffix = f" [{default}]" if default else ""
    value = input(f"{prompt}{suffix}: ").strip()
    return value or default


def _limit_pins(fresh: list[dict]) -> list[dict]:
    print(f"\nСвежих пинов: {len(fresh)}. Импортируем пачками до 30.")
    answer = _input("Сколько импортировать сейчас", str(min(30, len(fresh))))
    try:
        count = max(1, min(30, int(answer), len(fresh)))
    except ValueError:
        count = min(30, len(fresh))
    return fresh[:count]


def main() -> int:
    env = _load_env()
    secret = env.get("BOT_AUTH_SECRET", "")
    owner_id = env.get("ADMIN_TELEGRAM_USER_ID", "")
    if not secret or not owner_id or not owner_id.isdigit():
        print("❌ В .env нужны BOT_AUTH_SECRET и ADMIN_TELEGRAM_USER_ID.")
        return 1
    token = _signed_token(secret, int(owner_id))
    headers = {"Authorization": f"Bearer {token}"}

    print("=" * 64)
    print("Pinterest → каталог NailMood (контур воркера)")
    print("=" * 64)

    url = _input("\nСсылка на Pinterest (поиск или доска)")
    if not url:
        print("Ссылка не указана — выход.")
        return 1
    limit = _input("Сколько фото сканировать", "25")

    print("\n⏳ Сканирую через воркер…")
    with httpx.Client(timeout=60, trust_env=False) as client:
        try:
            scan = client.get(
                f"{API}/internal/catalog/pinterest/scan",
                params={"url": url, "limit": limit},
                headers=headers,
            )
            scan.raise_for_status()
            payload = scan.json()
        except httpx.HTTPError as error:
            detail = ""
            if error.response is not None:
                detail = f" {error.response.status_code}: {error.response.text[:300]}"
            print(f"❌ Скан не удался:{detail or error}")
            return 1

    fresh = payload.get("fresh", [])
    print(f"   Найдено {payload.get('found')}, новых {len(fresh)}, уже виденных {payload.get('skippedSeen')}")
    if not fresh:
        print("Новых фото нет — всё уже в каталоге. Готово.")
        return 0
    for item in fresh[:30]:
        print(f"  • {item.get('image_key')} — {item.get('title') or 'без названия'} (@{item.get('author') or '—'})")

    pins = _limit_pins(fresh)
    answer = _input(f"Импортировать {len(pins)} фото сейчас (AI-разметка на воркере)? (да/нет)", "да")
    if answer.casefold() not in ("да", "y", "yes", "д"):
        print("Импорт отложен. Пины останутся свежими при следующем скане.")
        return 0

    print("\n⏳ Импортирую (скачивание + AI-разметка, может занять пару минут)…")
    with httpx.Client(timeout=600, trust_env=False) as client:
        try:
            result = client.post(
                f"{API}/internal/catalog/pinterest/import",
                headers={**headers, "content-type": "application/json"},
                content=json.dumps({"pins": pins}, ensure_ascii=False),
            )
            result.raise_for_status()
            body = result.json()
        except httpx.HTTPError as error:
            detail = ""
            if error.response is not None:
                detail = f" {error.response.status_code}: {error.response.text[:300]}"
            print(f"❌ Импорт не удался:{detail or error}")
            return 1

    summary = body.get("summary", {})
    print(f"\n✅ Готово: импортировано {summary.get('imported', 0)}, "
          f"дублей {summary.get('duplicate', 0)}, не маникюр {summary.get('not_manicure', 0)}, "
          f"сбоев {summary.get('failed', 0)}")
    for item in body.get("results", []):
        if item.get("status") == "failed":
            print(f"  ⚠ {item.get('image_key')}: {item.get('reason')}")
    if summary.get("imported"):
        print("Карточки сразу видны на витрине и в боте — публикация отдельным шагом не нужна.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
