"""Тесты перцептивного отпечатка (dHash) — без сети и без AI.

Проверяем: отпечаток стабилен для одного файла, меняется при изменении картинки,
работает из байтов и из файла, Хэмминг считает верно, поиск похожих уважает порог.
"""

from __future__ import annotations

import io
import unittest

from PIL import Image

from app.fingerprint import dhash_bytes, dhash_image, dhash_path, find_similar, hamming_distance


def _make_image(size=(64, 64), color=(200, 60, 60), draw=None) -> bytes:
    image = Image.new("RGB", size, color)
    if draw:
        draw(image)
    buffer = io.BytesIO()
    image.save(buffer, "PNG")
    return buffer.getvalue()


def _big_shape(image: Image.Image) -> None:
    from PIL import ImageDraw

    ImageDraw.Draw(image).rectangle([8, 8, 40, 40], fill=(250, 250, 250))


def _different_shape(image: Image.Image) -> None:
    from PIL import ImageDraw

    ImageDraw.Draw(image).ellipse([8, 8, 40, 40], fill=(10, 10, 10))


class DHashTests(unittest.TestCase):
    def test_same_bytes_same_fingerprint(self):
        data = _make_image()
        self.assertEqual(dhash_bytes(data), dhash_bytes(data))

    def test_resize_and_reencode_keeps_fingerprint_close(self):
        original = _make_image(size=(64, 64), color=(200, 60, 60), draw=_big_shape)
        resized = Image.open(io.BytesIO(original)).resize((128, 128), Image.Resampling.LANCZOS)
        buffer = io.BytesIO()
        resized.save(buffer, "JPEG", quality=70)
        distance = hamming_distance(dhash_bytes(original), dhash_bytes(buffer.getvalue()))
        self.assertLessEqual(distance, 4)

    def test_different_image_is_far(self):
        left = dhash_bytes(_make_image(draw=_big_shape))
        right = dhash_bytes(_make_image(draw=_different_shape))
        self.assertGreater(hamming_distance(left, right), 20)

    def test_dhash_path_returns_fingerprint_or_none_for_bad_file(self):
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as directory:
            good = Path(directory) / "good.png"
            good.write_bytes(_make_image())
            self.assertEqual(len(dhash_path(str(good))), 16)
            self.assertIsNone(dhash_path(str(Path(directory) / "missing.png")))

    def test_hamming_distance_and_find_similar_threshold(self):
        close = "0000000000000000"
        far = "ffffffffffffffff"
        self.assertEqual(hamming_distance(close, close), 0)
        self.assertEqual(hamming_distance(close, far), 64)
        candidates = {"a": close, "b": far}
        self.assertEqual(find_similar(close, candidates, threshold=4), "a")
        self.assertIsNone(find_similar(close, {"x": far}, threshold=4))


if __name__ == "__main__":
    unittest.main()