PRAGMA defer_foreign_keys = ON;

CREATE TABLE generations_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  entitlement_id TEXT REFERENCES entitlements(id),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  output_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);

INSERT INTO generations_new (id, user_id, entitlement_id, status, output_json, created_at, completed_at)
SELECT id, user_id, entitlement_id, status, output_json, created_at, completed_at
FROM generations;

DROP TABLE generations;
ALTER TABLE generations_new RENAME TO generations;
CREATE INDEX idx_generations_user ON generations(user_id, created_at);
