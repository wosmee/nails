"""Перцептивный отпечаток изображения (dHash) для дедупликации каталога.

dHash (difference hash) 8x8 -> 64 бита: изображение сводится к градациям серого,
уменьшается до 9x8, бит = 1, если пиксель ярче правого соседа. Итог — hex-строка
из 16 символов. Одно и то же фото в другом размере/пережатое даёт близкие
отпечатки: расстояние Хэмминга обычно <= 4. Разные дизайны — обычно > 20.

Считается на одном Pillow, новых зависимостей не требует.
"""

from __future__ import annotations

import io

from PIL import Image, ImageOps


def dhash_bytes(data: bytes, hash_size: int = 8) -> str:
    """Отпечаток изображения из байтов (PNG/JPEG/WebP)."""
    with Image.open(io.BytesIO(data)) as image:
        return dhash_image(image, hash_size=hash_size)


def dhash_path(path: str | bytes) -> str | None:
    """Отпечаток файла; None, если файл не прочитался как изображение."""
    try:
        with Image.open(path) as image:
            return dhash_image(image)
    except Exception:
        return None


def dhash_image(image: Image.Image, hash_size: int = 8) -> str:
    """Отпечаток из открытого изображения (не закрывает его)."""
    gray = ImageOps.exif_transpose(image).convert("L").resize(
        (hash_size + 1, hash_size), Image.Resampling.LANCZOS
    )
    pixels = gray.load()
    bits: list[int] = []
    for y in range(hash_size):
        for x in range(hash_size):
            bits.append(1 if pixels[x, y] > pixels[x + 1, y] else 0)
    # 64 бита -> 16 шестнадцатеричных символов
    value = 0
    for bit in bits:
        value = (value << 1) | bit
    return f"{value:016x}"


def hamming_distance(left: str, right: str) -> int:
    """Расстояние Хэмминга между двумя hex-отпечатками."""
    return bin(int(left, 16) ^ int(right, 16)).count("1")


def find_similar(
    fingerprint: str,
    candidates: dict[str, str],
    threshold: int,
) -> str | None:
    """Первый ключ из candidates, чей отпечаток ближе порога, или None.

    candidates: {идентификатор: hex-отпечаток}. Сравнение попарное по Хэммингу —
    для каталога в сотни карточек это дёшево.
    """
    for key, candidate in candidates.items():
        if candidate and hamming_distance(fingerprint, candidate) <= threshold:
            return key
    return None