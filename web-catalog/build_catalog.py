#!/usr/bin/env python
"""Собрать деплоящуюся витрину web-catalog/dist.

С фазы 7 миграции на Cloudflare (06.11.2026) сборка НЕ читает локальный SQLite и не
рендерит webp: картинки каталога (`dist/images/*.webp`, 735 файлов) лежат в git и
являются источником правды, а данные карточек витрина берёт из D1 через API-воркер
(`GET /catalog`). Этот скрипт копирует статику и проверяет, что картинки на месте —
без них 245 карточек уйдут на прод с битыми изображениями (F2-010: fail loudly).

Раньше здесь был `from app.catalog import Catalog` + PIL: шаг рендеринга webp жил на
Python-контуре, который удаляется вместе с ботами (фаза 7).
"""
from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUT = Path(__file__).resolve().parent / "dist"
SOURCE = Path(__file__).resolve().parent

# Статика витрины, копируемая как есть.
STATIC_FILES = (
    "index.html",
    "styles.css",
    "app.js",
    "_headers",
    "offer.html",
    "terms.html",
    "privacy.html",
)

# Данные витрины приходят из D1; статический список мастеров больше не собирается.
# Картинки — уже готовые webp в images/.
REQUIRED_IMAGES = True


def missing_image_report(images_dir: Path, minimum: int = 1) -> list[str]:
    """Вернуть проблемы с каталогом картинок (пустой список — всё на месте).

    Проверяем не только наличие каталога, но и что в нём есть webp: пустой каталог
    дал бы ровно тот же результат, что и отсутствующий — карточки с image:"".
    """
    if not images_dir.is_dir():
        return [f"<no such directory: {images_dir}>"]
    webp = list(images_dir.glob("*.webp"))
    if len(webp) < minimum:
        return [f"<{images_dir} has {len(webp)} webp, need at least {minimum}>"]
    return []


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=DEFAULT_OUT)
    parser.add_argument(
        "--images",
        type=Path,
        default=SOURCE / "dist" / "images",
        help="каталог готовых webp-картинок каталога (в git, с фазы 7)",
    )
    args = parser.parse_args()
    out = args.output.resolve()
    images = args.images.resolve()

    # F2-010: карточка без картинки уходит на витрину с image:"" молча — публикацию
    # останавливаем до сборки, а не после.
    if REQUIRED_IMAGES:
        problems = missing_image_report(images)
        if problems:
            # Всё сообщение — ASCII: stderr на Windows уходит в cp1251, и кириллица
            # роняет печать (UnicodeEncodeError) ещё до выхода. Падение выглядело бы
            # как «пустой вывод при ненулевом коде» и маскировало причину.
            raise SystemExit(
                f"ERROR: catalog images not found: {images} ({'; '.join(problems)}). "
                "Publication stopped: cards would reach the site with empty images."
            )

    # Чистим ТОЛЬКО пересобираемую статику: images/ в dist — источник правды (в git,
    # решение фазы 7), и rmtree всего dist удалил бы картинки каталога, которые
    # больше неоткуда взять (рендер из SQLite удалён вместе с Python-контуром).
    out.mkdir(parents=True, exist_ok=True)

    for name in STATIC_FILES:
        source = SOURCE / name
        if not source.is_file():
            raise SystemExit(f"ERROR: missing site file: {source}")
        target = out / name
        if target.exists():
            target.unlink()
        shutil.copy2(source, target)

    # Картинки копируются, только если каталог назначения отличается от источника
    # (дефолт: сборка идёт поверх dist/images, копировать некуда и не нужно).
    if images != (out / "images").resolve():
        shutil.copytree(images, out / "images", dirs_exist_ok=True)

    webp_count = len(list((out / "images").glob("*.webp")))
    # stdout на Windows — cp1251, и `→`/кириллица роняют print (UnicodeEncodeError).
    # Тот же приём, что был в старой сборке: прогон строки через её же кодировку.
    message = f"Готово: статика витрины и {webp_count} webp-картинок → {out}"
    print(message.encode("utf-8", errors="replace").decode(sys.stdout.encoding or "utf-8", errors="replace"))


if __name__ == "__main__":
    main()
