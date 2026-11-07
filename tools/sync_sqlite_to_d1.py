"""Разовый синк карточек 249–253 (Pinterest-загрузка 28.10, жившая только в
локальной SQLite) в прод-D1 через воркер-роут /internal/catalog/pinterest/import
(T1-A). Читает локальную базу (только опубликованные карточки общего каталога,
которых нет в D1), шлёт их через воркер — разметка перегенерируется прод-канонами.

Запуск: python -m tools.sync_sqlite_to_d1
"""

from __future__ import annotations

import base64
import json
import os
import sqlite3
import sys
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]
API = os.environ.get("NAILMOOD_API_URL", "")
if not API:
    print("❌ Не задан NAILMOOD_API_URL (адрес API-воркера): set NAILMOOD_API_URL")
    sys.exit(1)
DB = ROOT / "data" / "nails.db"
BATCH = 5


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


def _signed_token(secret: str, telegram_id: int, ttl_seconds: int = 3600) -> str:
    import hashlib
    import hmac
    import time

    payload = json.dumps({"telegram_id": telegram_id, "exp": int(time.time()) + ttl_seconds})
    encoded = base64.urlsafe_b64encode(payload.encode("utf-8")).decode("ascii").rstrip("=")
    signature = hmac.new(secret.encode("utf-8"), encoded.encode("ascii"), hashlib.sha256).digest()
    sig = base64.urlsafe_b64encode(signature).decode("ascii").rstrip("=")
    return f"{encoded}.{sig}"


def main() -> int:
    env = _load_env()
    secret = env.get("BOT_AUTH_SECRET", "")
    owner_id = env.get("ADMIN_TELEGRAM_USER_ID", "")
    if not secret or not owner_id or not owner_id.isdigit():
        print("❌ В .env нужны BOT_AUTH_SECRET и ADMIN_TELEGRAM_USER_ID.")
        return 1
    headers = {"Authorization": f"Bearer {_signed_token(secret, int(owner_id))}", "content-type": "application/json"}

    if not DB.is_file():
        print(f"❌ Нет локальной базы: {DB}")
        return 1

    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    # Только карточки с файлом на диске (без файла импортировать нечего —
    # воркер качает bytes из запроса; тут файлы читаем сами).
    rows = conn.execute(
        """SELECT id, image_path FROM designs
           WHERE status='опубликован' AND catalog_kind='общий' ORDER BY id"""
    ).fetchall()
    conn.close()

    pins = []
    for row in rows:
        # image_path в SQLite хранится относительно inbox/ (importer.py):
        # "pinterest/<key>.jpg".
        image_path = ROOT / "inbox" / row["image_path"]
        if not image_path.is_file():
            image_path = ROOT / row["image_path"]
        if not image_path.is_file():
            continue
        pins.append({"id": row["id"], "path": str(image_path), "name": image_path.name})
    print(f"Локальных карточек с файлами: {len(pins)}")

    # Сверка с прод-D1: у всех карточек с webp (images/<id>.webp на Pages) хэш
    # уже есть в D1 — синк нужен только карточкам БЕЗ локального webp (249-253,
    # загруженные после последнего экспорта 19.10). Их в D1 нет по построению
    # (F2-001), поэтому фильтр простой: без файла webp в web-catalog/dist/images.
    webp_dir = ROOT / "web-catalog" / "dist" / "images"
    to_sync = [pin for pin in pins if not (webp_dir / f"{pin['id']}.webp").is_file()]
    print(f"Карточек без webp (нет на проде): {len(to_sync)}")
    if not to_sync:
        print("Синк не нужен — всё уже в D1.")
        return 0
    pins = to_sync

    imported = 0
    failures = []
    with httpx.Client(timeout=600, trust_env=False) as client:
        for offset in range(0, len(pins), BATCH):
            batch = pins[offset:offset + BATCH]
            payload = {"cards": []}
            for pin in batch:
                data = Path(pin["path"]).read_bytes()
                payload["cards"].append({
                    "design_id": pin["id"],
                    "image_key": Path(pin["name"]).stem,
                    "mime_type": "image/jpeg",
                    "data_base64": base64.b64encode(data).decode("ascii"),
                })
            print(f"⏳ Отправляю {offset + 1}..{offset + len(batch)}…")
            for attempt in range(1, 4):
                try:
                    response = client.post(f"{API}/internal/catalog/pinterest/sync", headers=headers, content=json.dumps(payload))
                    response.raise_for_status()
                    break
                except httpx.HTTPError as error:
                    if isinstance(error, httpx.ConnectError) and attempt < 3:
                        import time
                        time.sleep(2)
                        continue
                    if isinstance(error, httpx.ConnectError) and attempt == 3:
                        failures.append(f"batch@{offset}: connect error (3 попытки)")
                        response = None
                        break
                    detail = ""
                    response = getattr(error, "response", None)
                    if response is not None:
                        detail = f" {response.status_code}: {response.text[:200]}"
                    failures.append(f"batch@{offset}:{detail or error}")
                    response = None
                    break
            if response is None:
                continue
            try:
                body = response.json()
            except ValueError:
                failures.append(f"batch@{offset}: не-JSON ответ")
                continue
            imported += int(body.get("summary", {}).get("imported", 0))
            for item in body.get("results", []):
                if item.get("status") not in ("imported", "duplicate"):
                    failures.append(f"{item.get('design_id')}: {item.get('status')} {item.get('reason', '')}")

    print(f"\nИтог: импортировано {imported}, сбоев {len(failures)}")
    for failure in failures:
        print(f"  ⚠ {failure}")
    return 1 if failures else 0


if __name__ == "__main__":
    import os
    import io
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
    sys.exit(main())
