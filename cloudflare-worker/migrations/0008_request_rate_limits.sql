CREATE TABLE IF NOT EXISTS request_rate_limits (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  subject TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_request_rate_limits_scope_subject_created
  ON request_rate_limits(scope, subject, created_at);
