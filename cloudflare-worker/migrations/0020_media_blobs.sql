-- Фаза 3.5 миграции ботов на CF (решение §6.6): хранилище НОВЫХ загрузок
-- (/upload бота, mastercard:*) — D1 BLOB вместо R2 (активация R2 требует карту,
-- код 10042). Живая проба 21.10.2026: реальное фото Telegram 395 КБ —
-- INSERT/SELECT length совпали; прошли даже 1.9 МБ, 2 МБ и 2.5 МБ через
-- bind-параметр (лимит ≤2 МБ из плана подтверждён с запасом — фото обычно
-- ≤400 КБ).
--
-- Контракт с designs: image_path новой карточки = "blob:<media_blobs.id>".
-- Значение вписывается в UNIQUE-индекс idx_designs_image_path (0018), раздача —
-- роут GET /img/:id на воркере (байты Telegram как есть, рендер webp новых
-- загрузок на старте НЕ делаем — решение §6.6). Колонка webp_blob добавляется
-- позже без смены хранилища, если появится рендер (GitHub Actions + sharp).
CREATE TABLE IF NOT EXISTS media_blobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
  data BLOB NOT NULL,
  size_bytes INTEGER NOT NULL,
  file_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
