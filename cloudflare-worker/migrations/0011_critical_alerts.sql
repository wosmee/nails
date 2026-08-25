CREATE TABLE IF NOT EXISTS critical_event_alerts (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL CHECK (event_type IN ('generation_failure', 'webhook_failure')),
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_critical_event_alerts_type_created
  ON critical_event_alerts(event_type, created_at);

CREATE TABLE IF NOT EXISTS critical_alert_cooldowns (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL UNIQUE CHECK (event_type IN ('generation_failure', 'webhook_failure')),
  alerted_at TEXT NOT NULL DEFAULT (datetime('now'))
);
