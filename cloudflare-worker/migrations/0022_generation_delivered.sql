-- Фоновая веб-генерация (04.11.2026): POST /me/generations больше не держит
-- HTTP-ответ до 5 минут — воркер сразу отвечает 202, картинку генерит в
-- waitUntil и доставляет в Telegram основным ботом. Пользователь может закрыть
-- мини-апп сразу после запуска.
--
-- delivered: 0 — доставка ботом ещё не завершена, 1 — фото отправлены
-- (или ошибка доставки доложена в чат). Кроны использует флаг, чтобы
-- ретраить доставку, если waitUntil умер раньше ответа Telegram.
CREATE TABLE generations_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  entitlement_id TEXT REFERENCES entitlements(id),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'expired')),
  output_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  refunded INTEGER NOT NULL DEFAULT 0,
  delivered INTEGER NOT NULL DEFAULT 0
);

INSERT INTO generations_new (id, user_id, entitlement_id, status, output_json, created_at, completed_at, refunded)
SELECT id, user_id, entitlement_id, status, output_json, created_at, completed_at, refunded FROM generations;

DROP TABLE generations;
ALTER TABLE generations_new RENAME TO generations;
CREATE INDEX idx_generations_user ON generations(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_generations_delivery ON generations(status, delivered, completed_at);
