-- Фаза T1-A (аудит 30.10, вариант A — «один контур каталога»): журнал
-- увиденного Pinterest-источников переносится в D1. Раньше он жил только в
-- локальной SQLite (catalog_ingest_log), из-за чего дедуп слоя 0 (id пина /
-- CDN-id картинки) не работал для воркер-контура.
--
-- Схема повторяет локальную (app/catalog.py: mark_seen/seen_source_ids):
-- INSERT OR IGNORE по уникальности source_id.
CREATE TABLE IF NOT EXISTS catalog_ingest_log (
  source_id TEXT NOT NULL PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'pinterest',
  design_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_catalog_ingest_kind ON catalog_ingest_log(kind);
