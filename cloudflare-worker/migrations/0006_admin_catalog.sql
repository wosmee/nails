CREATE TABLE IF NOT EXISTS admin_catalog (
  id INTEGER PRIMARY KEY,
  payload_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS admin_catalog_operations (
  id TEXT PRIMARY KEY,
  design_id INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('update','delete')),
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','applied','failed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  applied_at TEXT,
  error TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_admin_catalog_operations_pending ON admin_catalog_operations(status, created_at);
