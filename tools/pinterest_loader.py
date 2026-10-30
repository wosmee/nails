"""Консольная утилита «Загрузка фото из Pinterest в каталог NailMood».

Спрашивает по шагам: ссылку, лимит, модель Tokify (список из /v1/models).
Затем: скачивание (с журналом увиденного) → AI-разметка → публикация каталога.

Запуск: python -m tools.pinterest_loader
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

INBOX = ROOT / "inbox"
DB = ROOT / "data" / "nails.db"
TOKIFY_KEY_FILE = Path.home() / ".config" / "opencode" / "tokify-funpay.key"
TOKIFY_BASE_URL = "https://tokify.sale/v1"


def _input(prompt: str, default: str = "") -> str:
    suffix = f" [{default}]" if default else ""
    value = input(f"{prompt}{suffix}: ").strip()
    return value or default


def _load_tokify_key() -> str:
    try:
        return TOKIFY_KEY_FILE.read_text(encoding="utf-8").strip()
    except OSError as error:
        raise RuntimeError(
            f"Не найден ключ Tokify ({TOKIFY_KEY_FILE}). Положи файл или укажи путь."
        ) from error


def list_models(key: str) -> list[dict]:
    """Модели Tokify: только поддерживающие vision (для анализа фото)."""
    import httpx

    response = httpx.get(
        f"{TOKIFY_BASE_URL}/models",
        headers={"authorization": f"Bearer {key}", "accept": "application/json"},
        timeout=30,
        trust_env=False,
    )
    response.raise_for_status()
    payload = response.json()
    models = []
    for element in payload.get("data", []):
        if not element.get("id"):
            continue
        if str(element.get("supports_vision", "")).casefold() != "true":
            continue
        models.append(element)
    return models


class TokifyVisionAnalyzer:
    """VisionAnalyzer с фиксированной моделью Tokify; промпты те же, что у бота.

    Промпты и вся логика разметки — из app.importer.VisionAnalyzer; подменяем
    только model/base_url/api_key (параметры провайдера), не логику.
    """

    def __init__(self, model: str, base_url: str, api_key: str):
        self._model = model
        self._base_url = base_url
        self._api_key = api_key

    def analyze(self, image_path: Path, shape_hint: str, length_hint: str) -> dict:
        from app.importer import VisionAnalyzer

        analyzer = VisionAnalyzer.__new__(VisionAnalyzer)
        analyzer.model = self._model
        analyzer.client = _openai_client(self._api_key, self._base_url)
        return analyzer.analyze(image_path, shape_hint, length_hint)


def _openai_client(api_key: str, base_url: str):
    from openai import OpenAI

    return OpenAI(api_key=api_key, base_url=base_url)


def choose_model(key: str) -> str:
    models = []
    try:
        models = list_models(key)
    except Exception as error:
        print(f"(!) Не удалось получить список моделей: {error}")
    if not models:
        return _input("Модель (введи id вручную)", "gpt-5.6-sol")
    print("\nМодели Tokify (поддерживают анализ фото):")
    for index, model in enumerate(models, start=1):
        print(f"  {index}) {model['id']}")
    choice = _input("Выбери модель", "1")
    if choice.isdigit() and 1 <= int(choice) <= len(models):
        return models[int(choice) - 1]["id"]
    return choice  # свой id, введённый вручную


def _confirm_publish() -> bool:
    answer = _input("Опубликовать каталог на сайт сейчас? (да/нет)", "да")
    return answer.casefold() in ("да", "y", "yes", "д")


def main() -> int:
    from app.catalog import Catalog
    from app.importer import AIQuotaError, import_photos
    from tools.pinterest_fetch import fetch

    print("=" * 64)
    print("⚠⚠⚠  ЭТОТ КОНТУР ЗАМОРОЖЕН (T1-A, аудит 30.10)  ⚠⚠⚠")
    print("Pinterest-импорт теперь живёт на прод-воркере, разметка не разъезжается.")
    print("Запускай: python -m tools.pinterest_worker_client")
    print("Ниже — легас-режим в локальную SQLite: карточки НЕ попадают на витрину,")
    print("разметка расходится с прод-канонами. Только для истории/экспериментов.")
    print("=" * 64)

    url = _input("\nСсылка на Pinterest (поиск или доска)")
    if not url:
        print("Ссылка не указана — выход.")
        return 1
    limit = _input("Сколько фото взять", "25")
    try:
        limit = max(1, int(limit))
    except ValueError:
        print(f"Не понял число «{limit}» — выход.")
        return 1

    key = _load_tokify_key()
    model = choose_model(key)
    print(f"\nМодель разметки: {model}")

    catalog = Catalog(DB)
    seen = catalog.seen_source_ids(kind="pinterest")

    print("\n⏳ Скачиваю фото с Pinterest…")
    try:
        result = fetch(url, INBOX, "pinterest", seen, limit=limit)
    except Exception as error:
        print(f"❌ Не получилось скачать: {error}")
        return 1
    print(
        f"   Нашёл {result.found}, скачал {result.downloaded}, "
        f"повторов отсеяно {result.skipped_seen}, ошибок {result.failed}"
    )
    if result.downloaded == 0:
        print("Новых фото нет — всё уже в каталоге. Готово.")
        for item in result.items:
            catalog.mark_seen(f"pin:{item.pin_id}", kind="pinterest")
            catalog.mark_seen(f"img:{item.image_key}", kind="pinterest")
        return 0

    for item in result.items:
        catalog.mark_seen(f"pin:{item.pin_id}", kind="pinterest")
        catalog.mark_seen(f"img:{item.image_key}", kind="pinterest")

    print(f"\n⏳ Размечаю AI ({model})…")
    analyzer = TokifyVisionAnalyzer(model, TOKIFY_BASE_URL, key)
    try:
        import_result = import_photos(catalog, INBOX / "pinterest", analyzer=analyzer)
    except AIQuotaError:
        print("❌ Закончился лимит/баланс Tokify. Скачанные фото сохранены в inbox/pinterest — "
              "разметку можно продолжить этим же запуском после пополнения.")
        return 1
    print(
        f"   Добавлено карточек: {import_result.imported}, AI-размечено: {import_result.analyzed}, "
        f"дублей отсеяно: {import_result.duplicates}, отклонено AI (не маникюр): {import_result.rejected}, "
        f"сбоев разметки: {import_result.failed}"
    )
    if import_result.failed_paths:
        print("   Не удалось размечать (файлы сохранены, повтори запуск позже):")
        for path in import_result.failed_paths:
            print(f"     • {path}")
    if import_result.duplicates_like:
        print("   Визуальные дубли (похожи на существующие карточки):")
        for entry in import_result.duplicates_like:
            print(f"     • {entry['path']} похожа на карточку №{entry['duplicate_of']}")

    if not import_result.imported:
        print("\nНовых карточек нет. Готово.")
        return 0

    if _confirm_publish():
        print("\n⏳ Собираю и публикую каталог…")
        from app.catalog_site import publish_catalog

        try:
            publish_catalog()
            print("✅ Каталог опубликован.")
        except Exception as error:
            print(f"❌ Не удалось опубликовать: {error}")
            print("   (карточки уже в базе; повтори публикацию командой деплоя)")
            return 1
    else:
        print("Публикация отложена — карточки в базе, сайт не обновлялся.")

    print("\n✅ Готово.")
    return 0


if __name__ == "__main__":
    sys.exit(main())