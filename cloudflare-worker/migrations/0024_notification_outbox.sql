-- Очередь доставки уведомлений модераторам (master/support review-боты).
-- Сейчас провал notifyReviewBot теряется: notifySupport/notifyMasterRequest
-- глотают ошибку и строка заявки остаётся «недоставленной» без повторов.
-- Outbox решает это: при провале Telegram-вызова пишем строку, минутный cron
-- повторяет отправку до успеха или max_attempts (мертвые после 10 попыток).
CREATE TABLE IF NOT EXISTS notification_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('master','support')),
  request_id INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','dead')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 10,
  next_attempt_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_notification_outbox_due
  ON notification_outbox (status, next_attempt_at);

-- Одна активная запись на (kind, request_id): повторная постановка той же
-- заявки не плодит дубликаты уведомлений.
CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_outbox_unique_pending
  ON notification_outbox (kind, request_id) WHERE status='pending';
