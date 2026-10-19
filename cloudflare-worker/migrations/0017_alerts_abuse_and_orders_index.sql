-- F-001: the CHECK constraints from 0011 only allow ('generation_failure',
-- 'webhook_failure'), but the worker also reports 'generation_abuse' (global
-- hourly generation cap). The INSERT failed on the CHECK, the exception was
-- swallowed, and the owner never received the abuse alert. SQLite cannot edit
-- a CHECK in place, so both tables are rebuilt.
--
-- Rebuild shape follows 0016 (backup -> drop -> recreate with the SAME name ->
-- copy back, PRAGMA defer_foreign_keys = ON). The rename pattern is NOT used:
-- it leaves deferred FK violations pending and fails at COMMIT. No table
-- references these two, but the same safe shape is kept for consistency.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE critical_event_alerts_backup AS SELECT * FROM critical_event_alerts;
CREATE TABLE critical_alert_cooldowns_backup AS SELECT * FROM critical_alert_cooldowns;

DROP TABLE critical_event_alerts;
DROP TABLE critical_alert_cooldowns;

CREATE TABLE critical_event_alerts (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL CHECK (event_type IN ('generation_failure', 'webhook_failure', 'generation_abuse')),
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE critical_alert_cooldowns (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL UNIQUE CHECK (event_type IN ('generation_failure', 'webhook_failure', 'generation_abuse')),
  alerted_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO critical_event_alerts SELECT * FROM critical_event_alerts_backup;
INSERT INTO critical_alert_cooldowns SELECT * FROM critical_alert_cooldowns_backup;

DROP TABLE critical_event_alerts_backup;
DROP TABLE critical_alert_cooldowns_backup;

-- Index recreated after the rebuild (the UNIQUE on cooldowns.event_type is an
-- inline table constraint above).
CREATE INDEX IF NOT EXISTS idx_critical_event_alerts_type_created
  ON critical_event_alerts(event_type, created_at);

-- F-013: /admin/payments and /admin/overview sort and count orders by time;
-- without this index every admin visit is a full SCAN + TEMP B-TREE.
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC);
