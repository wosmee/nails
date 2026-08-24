CREATE TABLE IF NOT EXISTS public_catalog (
  id INTEGER PRIMARY KEY,
  catalog_kind TEXT NOT NULL CHECK(catalog_kind IN ('общий', 'мастера')),
  payload_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_public_catalog_kind ON public_catalog(catalog_kind, id DESC);
