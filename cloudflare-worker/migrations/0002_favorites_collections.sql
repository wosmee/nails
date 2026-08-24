CREATE TABLE IF NOT EXISTS favorites (
  user_id TEXT NOT NULL REFERENCES users(id),
  design_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, design_id)
);

CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS collection_designs (
  collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  design_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (collection_id, design_id)
);

CREATE INDEX IF NOT EXISTS idx_collections_user ON collections(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_collection_designs_collection ON collection_designs(collection_id, design_id);
