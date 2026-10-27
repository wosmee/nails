"""Тесты перцептивного дедупа в импортёре: визуальные дубликаты отсеиваются.

Карточка с тем же фото в другой «перекодировке» (другие байты -> другой SHA-256)
не должна создаваться. Файл-дубликат удаляется. Разные фото проходят.
"""

from __future__ import annotations

import io
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image, ImageDraw

from app.catalog import Catalog
from app.importer import import_photos


def _photo_bytes(base_color, big_shape) -> bytes:
    image = Image.new("RGB", (64, 64), base_color)
    ImageDraw.Draw(image).rectangle(big_shape, fill=(250, 250, 250))
    buffer = io.BytesIO()
    image.save(buffer, "PNG")
    return buffer.getvalue()


def _same_photo_other_size_png() -> bytes:
    """То же изображение, но сохранённое с другим размером -> другие байты, близкий отпечаток."""
    image = Image.new("RGB", (64, 64), (200, 60, 60))
    ImageDraw.Draw(image).rectangle([8, 8, 40, 40], fill=(250, 250, 250))
    resized = image.resize((128, 128), Image.Resampling.LANCZOS)
    buffer = io.BytesIO()
    resized.save(buffer, "PNG")
    return buffer.getvalue()


class FingerprintDedupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.photos = self.root / "photos"
        self.catalog = Catalog(self.root / "nails.db")

    def tearDown(self):
        self.tmp.cleanup()

    def write_photo(self, name, data: bytes) -> Path:
        path = self.photos / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def test_visual_duplicate_of_existing_card_is_rejected(self):
        original = self.write_photo("a.jpg", _photo_bytes((200, 60, 60), [8, 8, 40, 40]))
        import_photos(self.catalog, self.photos)
        self.assertEqual(len(self.catalog.list_designs()), 1)

        duplicate = self.write_photo(
            "b.png",  # другие байты: другой формат + другой размер -> SHA-256 отличается
            _same_photo_other_size_png(),
        )
        result = import_photos(self.catalog, self.photos)
        self.assertEqual(result.imported, 0)
        self.assertEqual(result.duplicates, 1)
        self.assertEqual(result.duplicates_like, [{"path": "photos/b.png", "duplicate_of": 1}])
        self.assertFalse(duplicate.exists())
        self.assertEqual(len(self.catalog.list_designs()), 1)

    def test_visual_duplicate_within_one_batch_is_rejected(self):
        # Два визуально одинаковых фото в одной пачке: разные байты (разный размер PNG),
        # но близкие отпечатки. Второй должен отсеяться как дубль первого.
        self.write_photo("a.jpg", _photo_bytes((200, 60, 60), [8, 8, 40, 40]))
        second = self.write_photo("b.png", _same_photo_other_size_png())
        result = import_photos(self.catalog, self.photos)
        self.assertEqual(result.imported, 1)
        self.assertEqual(result.duplicates, 1)
        self.assertFalse(second.exists())
        self.assertEqual(len(self.catalog.list_designs()), 1)

    def test_different_photo_is_imported(self):
        self.write_photo("a.jpg", _photo_bytes((200, 60, 60), [8, 8, 40, 40]))
        self.write_photo("c.jpg", _photo_bytes((60, 60, 200), [20, 20, 50, 50]))
        result = import_photos(self.catalog, self.photos)
        self.assertEqual(result.imported, 2)
        self.assertEqual(result.duplicates, 0)
        self.assertEqual(len(self.catalog.list_designs()), 2)


if __name__ == "__main__":
    unittest.main()