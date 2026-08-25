CREATE TABLE IF NOT EXISTS website_support_requests (
  id TEXT PRIMARY KEY,
  telegram_id INTEGER NOT NULL,
  category TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  applied_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_website_support_pending ON website_support_requests (status, created_at);
