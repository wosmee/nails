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
import hashlib
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUT = Path(__file__).resolve().parent / "dist"
SOURCE = Path(__file__).resolve().parent

# Статика витрины, копируемая в dist (HTML переписывается: см. ниже).
STATIC_FILES = (
    "index.html",
    "styles.css",
    "app.js",
    "_headers",
    "offer.html",
    "terms.html",
    "privacy.html",
)
HTML_FILES = ("index.html", "offer.html", "terms.html", "privacy.html")
HASHED_ASSETS = {
    "app.js": 'src="app.js"',
    "styles.css": 'href="styles.css"',
}
HASH_LENGTH = 12

# Данные витрины приходят из D1; статический список мастеров больше не собирается.
# Картинки — уже готовые webp в images/.
REQUIRED_IMAGES = True


def content_hash(path: Path) -> str:
    # Репозиторное содержимое (LF) — имена ассетов обязаны совпадать на Windows
    # (core.autocrlf) и в CI/Linux. Не git — байты рабочей копии.
    indexed = _git_blob_bytes(path)
    return hashlib.sha256(indexed if indexed is not None else path.read_bytes()).hexdigest()[:HASH_LENGTH]


def hashed_name(name: str, digest: str) -> str:
    stem, extension = name.rsplit(".", 1)
    return f"{stem}.{digest}.{extension}"


def build_stamp(source: Path = SOURCE, files: tuple[str, ...] = STATIC_FILES) -> str:
    """Штамп сборки для `?v=` в WEB_CATALOG_URL (cloudflare-worker/src/bot-ui.js).

    Telegram кэширует Mini App по URL кнопки: пока `?v=` тот же, свежий HTML с
    телефона может не запрашиваться вовсе. Штамп обязан меняться при ЛЮБОЙ правке
    исходной статики — контракт проверяется unittest и vitest.
    """
    digest = hashlib.sha256()
    for name in files:
        indexed = _git_blob_bytes(source / name)
        if indexed is not None:
            # Репозиторное содержимое (LF): CI и Windows-чекпоут с core.autocrlf
            # обязаны считать ОДИН и тот же штамп (20.12.2026: v2.0, расхождение).
            digest.update(name.encode("utf-8"))
            digest.update(b"\0")
            digest.update(indexed)
            digest.update(b"\0")
            continue
        digest.update(name.encode("utf-8"))
        digest.update(b"\0")
        digest.update((source / name).read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()[:HASH_LENGTH]


def _git_blob_bytes(path: Path) -> bytes | None:
    """Байты файла из git-индекса (stage 0, LF как в репозитории) или None."""
    import subprocess

    try:
        relative = path.relative_to(ROOT).as_posix()
        return subprocess.run(
            ["git", "show", f":{relative}"],
            cwd=ROOT, capture_output=True, check=True,
        ).stdout
    except Exception:
        return None


def rewrite_html(out: Path, hashes: dict[str, str]) -> None:
    """Ссылки на ассеты в dist/HTML — только на версионированные имена."""
    replacements = {
        marker: marker.replace(name, hashed_name(name, hashes[name]))
        for name, marker in HASHED_ASSETS.items()
    }
    for page_name in HTML_FILES:
        page = out / page_name
        html = page.read_text(encoding="utf-8")
        for marker, replacement in replacements.items():
            # Юридические страницы подключают только CSS; index.html — JS и CSS.
            if page_name == "index.html" and marker not in html:
                raise SystemExit(f"ERROR: {page_name} lost asset reference {marker}")
            html = html.replace(marker, replacement)
        if 'src="app.js"' in html or 'href="styles.css"' in html:
            raise SystemExit(f"ERROR: {page_name} still references an unversioned asset")
        page.write_text(html, encoding="utf-8")


def write_hashed_assets(out: Path, hashes: dict[str, str]) -> None:
    for name, digest in hashes.items():
        (out / hashed_name(name, digest)).write_bytes((SOURCE / name).read_bytes())
    # dist в git: старые хешированные копии иначе копились бы в репозитории.
    for name in HASHED_ASSETS:
        stem, extension = name.rsplit(".", 1)
        current = hashed_name(name, hashes[name])
        for stale in out.glob(f"{stem}.*.{extension}"):
            if stale.name != current:
                stale.unlink()


def append_asset_headers(out: Path, hashes: dict[str, str]) -> None:
    """Под контентный хеш в имени можно отдавать годовой immutable-кэш."""
    headers = out / "_headers"
    text = headers.read_text(encoding="utf-8").rstrip() + "\n\n"
    text += (
        "# Сгенерировано build_catalog.py: имя ассета содержит хеш содержимого,\n"
        "# поэтому новый контент = новый URL (Telegram WebView не отдаст старое).\n"
    )
    for name, digest in hashes.items():
        text += f"\n/{hashed_name(name, digest)}\n  Cache-Control: public, max-age=31536000, immutable\n"
    headers.write_text(text, encoding="utf-8")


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

    # Кэш-бастинг (11.12.2026): `?v=` на URL кнопки бил только кэш HTML, а
    # `app.js`/`styles.css` подключались без версии и жили в WebView по часу
    # (и дольше — в кэше Telegram Mini App). Ассеты получают контентный хеш в
    # имени, HTML ссылается только на них, штамп сборки уходит в `?v=`.
    hashes = {name: content_hash(SOURCE / name) for name in HASHED_ASSETS}
    write_hashed_assets(out, hashes)
    rewrite_html(out, hashes)
    append_asset_headers(out, hashes)
    stamp = build_stamp()

    # Картинки копируются, только если каталог назначения отличается от источника
    # (дефолт: сборка идёт поверх dist/images, копировать некуда и не нужно).
    if images != (out / "images").resolve():
        shutil.copytree(images, out / "images", dirs_exist_ok=True)

    webp_count = len(list((out / "images").glob("*.webp")))
    # stdout на Windows — cp1251, и `→`/кириллица роняют print (UnicodeEncodeError).
    # Тот же приём, что был в старой сборке: прогон строки через её же кодировку.
    message = f"Готово: статика витрины и {webp_count} webp-картинок → {out}; asset-version={stamp}"
    print(message.encode("utf-8", errors="replace").decode(sys.stdout.encoding or "utf-8", errors="replace"))


if __name__ == "__main__":
    main()
