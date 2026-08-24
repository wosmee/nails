"""Download photo posts from a public Telegram channel into the catalog."""
from __future__ import annotations
import asyncio
import os
import uuid
from pathlib import Path
from dotenv import load_dotenv
from telethon import TelegramClient
from app.catalog import Catalog
from app.importer import AIQuotaError, VisionAnalyzer, import_photo

ROOT = Path(__file__).resolve().parents[1]

async def run() -> None:
    load_dotenv(ROOT / ".env")
    api_id, api_hash, phone = os.environ.get("TG_API_ID"), os.environ.get("TG_API_HASH"), os.environ.get("TG_PHONE")
    if not api_id or not api_hash or not phone:
        raise RuntimeError("Нужны TG_API_ID, TG_API_HASH и TG_PHONE в E:/nails/.env")
    channel = os.environ.get("SOURCE_CHANNEL", "nails_manik_nogotki")
    cap = int(os.environ.get("CATALOG_PHOTO_CAP", "500"))
    catalog = Catalog(ROOT / "data" / "nails.db")
    current = len(catalog.list_designs(status="опубликован", catalog_kind="общий"))
    if current >= cap:
        print(f"Лимит уже достигнут: {current}/{cap}. Скачивание остановлено.")
        return
    photos_root = ROOT / "photos" / "channel" / "неизвестно"
    photos_root.mkdir(parents=True, exist_ok=True)
    analyzer = VisionAnalyzer()
    imported = rejected = skipped = 0
    client = TelegramClient(str(ROOT / "telegram_channel"), int(api_id), api_hash)
    async with client:
        await client.start(phone=phone)
        try:
            async for message in client.iter_messages(channel, limit=None):
                if current + imported >= cap:
                    break
                if not message.photo:  # videos, ads/documents do not enter the pipeline
                    continue
                destination = photos_root / f"telegram_{message.id}_{uuid.uuid4().hex}.jpg"
                await message.download_media(file=str(destination))
                try:
                    result = import_photo(catalog, ROOT / "photos", destination, analyzer=analyzer)
                    imported += result.imported; rejected += result.rejected; skipped += result.skipped
                    if result.imported == 0:
                        destination.unlink(missing_ok=True)
                except Exception:
                    destination.unlink(missing_ok=True)
                    raise
        except AIQuotaError as error:
            alert = ROOT / "data" / "ai_alert.txt"
            alert.write_text(str(error), encoding="utf-8")
            print(f"ОСТАНОВЛЕНО: {error}")
            return
    print(f"Импорт завершён: добавлено {imported}, отброшено AI {rejected}, пропущено {skipped}; каталог {current + imported}/{cap}.")

if __name__ == "__main__":
    asyncio.run(run())