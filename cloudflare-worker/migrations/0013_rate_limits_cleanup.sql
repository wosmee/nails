-- Rate-limit housekeeping and stuck-generation expiry support.
CREATE INDEX IF NOT EXISTS idx_request_rate_limits_scope_subject_created ON request_rate_limits(scope, subject, created_at);

-- generations.status CHECK only allowed ('queued','running','succeeded','failed'),
-- so 'expired' requires a table rebuild alongside the refunded flag.
CREATE TABLE generations_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  entitlement_id TEXT REFERENCES entitlements(id),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'expired')),
  output_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  refunded INTEGER NOT NULL DEFAULT 0
);

INSERT INTO generations_new (id, user_id, entitlement_id, status, output_json, created_at, completed_at)
SELECT id, user_id, entitlement_id, status, output_json, created_at, completed_at FROM generations;

DROP TABLE generations;
ALTER TABLE generations_new RENAME TO generations;
CREATE INDEX idx_generations_user ON generations(user_id, created_at);
