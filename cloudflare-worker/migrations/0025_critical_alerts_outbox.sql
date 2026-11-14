-- Уведомление модератору умерло после max_attempts повторов: новый тип
-- критического алерта notification_outbox_dead (см. 0024_notification_outbox).
-- CHECK в 0011/0017 не знает этот тип → INSERT падает и алерт теряется
-- (тот же механизм, что F-001). SQLite CHECK не редактируется — rebuild по
-- образцу 0017 (backup → drop → recreate → copy back, defer_foreign_keys).
PRAGMA defer_foreign_keys = ON;

CREATE TABLE critical_event_alerts_backup AS SELECT * FROM critical_event_alerts;
CREATE TABLE critical_alert_cooldowns_backup AS SELECT * FROM critical_alert_cooldowns;

DROP TABLE critical_event_alerts;
DROP TABLE critical_alert_cooldowns;

CREATE TABLE critical_event_alerts (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL CHECK (event_type IN ('generation_failure', 'webhook_failure', 'generation_abuse', 'ai_markup_failure', 'notification_outbox_dead')),
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE critical_alert_cooldowns (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL UNIQUE CHECK (event_type IN ('generation_failure', 'webhook_failure', 'generation_abuse', 'ai_markup_failure', 'notification_outbox_dead')),
  alerted_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO critical_event_alerts SELECT * FROM critical_event_alerts_backup;
INSERT INTO critical_alert_cooldowns SELECT * FROM critical_alert_cooldowns_backup;

DROP TABLE critical_event_alerts_backup;
DROP TABLE critical_alert_cooldowns_backup;

CREATE INDEX IF NOT EXISTS idx_critical_event_alerts_type_created
  ON critical_event_alerts(event_type, created_at);
