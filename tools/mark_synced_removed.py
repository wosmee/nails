# Разовый фикс волны 2: карточки 249–253 синхронизированы в D1 через
# воркер-роут /internal/catalog/pinterest/sync — их image_path в SQLite больше
# не участвует в сборке витрины (локальный webp для них не рендерится: рантайм
# витрины читает каталог из D1, картинки — /img/:id из media_blobs).
# Поэтому в локальной SQLite они помечаются удалёнными: build_catalog перестаёт
# пытаться рендерить webp для карточек, которых в файловой системе нет
# (F2-010 fail loudly сделал эту молчаливую дыру явной).
import sqlite3
import sys
from pathlib import Path

DB = Path(__file__).resolve().parents[1] / "data" / "nails.db"

ids = [249, 250, 251, 252, 253]
conn = sqlite3.connect(DB)
rows = conn.execute(
    f"SELECT id, status FROM designs WHERE id IN ({','.join('?' * len(ids))})", ids
).fetchall()
print("до:", rows)
conn.execute(
    f"UPDATE designs SET status='удалён' WHERE id IN ({','.join('?' * len(ids))})", ids
)
conn.commit()
after = conn.execute(
    f"SELECT id, status FROM designs WHERE id IN ({','.join('?' * len(ids))})", ids
).fetchall()
conn.close()
print("после:", after)
