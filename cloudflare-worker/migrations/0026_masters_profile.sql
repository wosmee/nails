CREATE TABLE IF NOT EXISTS masters_profile (
  user_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  avatar_file_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ожидает',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
