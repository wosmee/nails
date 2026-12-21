-- Очередь AI-разметки загрузок каталога (21.12.2026).
--
-- Раньше каждое фото альбома сразу ставило фоновую разметку (waitUntil):
-- альбом 30 фото = до 60 одновременных запросов к провайдеру → 429
-- rate_limit (прод-лимит ключа tooken ~16 одновременных, дым-тест 21.12)
-- → «Не удалось обработать фото», карточка терялась.
--
-- Теперь фото при отправке ТОЛЬКО сохраняется (media_blobs) и становится в
-- очередь (status='queued'). Саму разметку запускает кнопка «Завершить
-- загрузку» через минутный крон с ограничением одновременности
-- (env.AI_MARKUP_CONCURRENCY, дефолт 8 фото в работе — безопасно ниже порога
-- провайдера 16 одновременных запросов).
--
-- bytes НЕ дублируем: blob уже в media_blobs, очередь ссылается по id.
CREATE TABLE IF NOT EXISTS markup_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- blob_id обнуляется FK'ом при удалении blob (карточка не создана / отмена /
  -- дубликат): строка остаётся как история попыток, JOIN media_blobs её
  -- больше не подхватывает. NULL после INSERT невозможен — ставится вместе с blob.
  blob_id INTEGER REFERENCES media_blobs(id) ON DELETE SET NULL,
  catalog_kind TEXT NOT NULL DEFAULT 'общий',
  user_id INTEGER NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  position INTEGER NOT NULL DEFAULT 1,
  -- Хэш содержимого: дедуп ДО AI-вызова (копия в пакете/уже в каталоге).
  image_hash TEXT NOT NULL DEFAULT '',
  -- released=0 — фото ждёт кнопку «Завершить загрузку»; =1 — можно размечать.
  -- Это и есть «разметка стартует по кнопке», а не на каждое фото.
  released INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed','skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  last_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_markup_queue_status ON markup_queue(status, released, created_at);
CREATE INDEX IF NOT EXISTS idx_markup_queue_user ON markup_queue(user_id, status);
