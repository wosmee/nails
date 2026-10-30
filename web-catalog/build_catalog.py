#!/usr/bin/env python
"""Build a static, deployable catalog from the live Nails SQLite database."""
from __future__ import annotations

import argparse
import json
import shutil
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUT = Path(__file__).resolve().parent / "dist"
DB = ROOT / "data" / "nails.db"

sys.path.insert(0, str(ROOT))
from app.catalog import Catalog
from PIL import Image, ImageOps


def as_list(value: str) -> list[str]:
    try:
        parsed = json.loads(value or "[]")
        return [str(item) for item in parsed if str(item).strip()]
    except json.JSONDecodeError:
        return []


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=DEFAULT_OUT)
    args = parser.parse_args()
    out = args.output.resolve()
    if not DB.exists():
        raise SystemExit(f"Не найдена рабочая база: {DB}")
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)

    for name in ("index.html", "styles.css", "app.js", "_headers", "offer.html", "terms.html", "privacy.html"):
        shutil.copy2(Path(__file__).with_name(name), out / name)

    Catalog(DB)
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        """SELECT id, title, description, shape, length, colors, style, decor, materials,
                  technique, design_types, image_path, source_type, created_at, catalog_kind
           FROM designs
           WHERE status = 'опубликован' AND catalog_kind IN ('общий', 'мастера')
           ORDER BY id DESC"""
    ).fetchall()

    catalogs = {"общий": [], "мастера": []}
    missing_images = []
    for row in rows:
        original = ROOT / row["image_path"]
        image_url = ""
        thumbnail_url = ""
        thumbnail_srcset = ""
        if original.is_file():
            images_dir = out / "images"
            images_dir.mkdir(exist_ok=True)
            target = images_dir / f"{row['id']}.webp"
            thumbnail_320 = images_dir / f"{row['id']}-320.webp"
            thumbnail_480 = images_dir / f"{row['id']}-480.webp"
            with Image.open(original) as image:
                image = ImageOps.exif_transpose(image).convert("RGB")
                image.save(target, "WEBP", quality=82, method=6)
                for thumbnail, width in ((thumbnail_320, 320), (thumbnail_480, 480)):
                    preview = image.copy()
                    preview.thumbnail((width, width))
                    preview.save(thumbnail, "WEBP", quality=76, method=6)
            image_url = target.relative_to(out).as_posix()
            thumbnail_url = thumbnail_480.relative_to(out).as_posix()
            thumbnail_srcset = ", ".join((
                f"{thumbnail_320.relative_to(out).as_posix()} 320w",
                f"{thumbnail_url} 480w",
            ))
        else:
            # F2-010: карточка без файла ушла бы на витрину с image:"" молча.
            missing_images.append(row["id"])
        catalogs[row["catalog_kind"]].append({
            "id": row["id"], "title": row["title"], "description": row["description"],
            "shape": row["shape"], "length": row["length"], "colors": as_list(row["colors"]),
            "style": row["style"], "decor": as_list(row["decor"]), "materials": as_list(row["materials"]),
            "technique": as_list(row["technique"]), "designTypes": as_list(row["design_types"]),
            "image": image_url, "thumbnail": thumbnail_url, "thumbnailSrcset": thumbnail_srcset,
            "sourceType": row["source_type"], "createdAt": row["created_at"],
            "catalogKind": row["catalog_kind"],
        })
    conn.close()
    for kind, filename in (("общий", "catalog.json"), ("мастера", "masters.json")):
        if kind == "общий":
            # catalog.json больше не читается рантаймом (витрина берёт каталог из API/D1)
            # и не должен попадать в git: F2-024 — мёртвый груз 230 КБ. masters.json
            # остаётся (используется витриной как статический список мастеров).
            continue
        (out / filename).write_text(json.dumps(catalogs[kind], ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    if missing_images:
        # F2-010: fail loudly — карточки без картинки попадают в выдачу с image:"".
        raise SystemExit(
            f"❌ {len(missing_images)} карточек без файла картинки: {missing_images}. "
            "Публикация остановлена — карточки уйдут на витрину с пустыми картинками."
        )
    print(f"Готово: {len(catalogs['общий'])} идей и {len(catalogs['мастера'])} работ мастеров → {out}".encode("utf-8", errors="replace").decode(sys.stdout.encoding or "utf-8", errors="replace"))


if __name__ == "__main__":
    main()
