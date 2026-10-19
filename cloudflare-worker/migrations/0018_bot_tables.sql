-- Фаза 1 миграции ботов на CF (docs/MIGRATION-PLAN-CF.md): таблицы, которые
-- раньше жили в локальном SQLite data/nails.db. Значения ролей нормализованы
-- решением M-02 (владелец/администратор/мастер/пользователь); подписочные
-- роли НЕ хранятся здесь — подписка живёт в entitlements.
CREATE TABLE IF NOT EXISTS designs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  shape TEXT NOT NULL DEFAULT '',
  length TEXT NOT NULL DEFAULT '',
  colors TEXT NOT NULL DEFAULT '[]',
  style TEXT NOT NULL DEFAULT '',
  decor TEXT NOT NULL DEFAULT '[]',
  technique TEXT NOT NULL DEFAULT '[]',
  design_types TEXT NOT NULL DEFAULT '[]',
  image_path TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL DEFAULT 'собственное фото',
  status TEXT NOT NULL DEFAULT 'черновик',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  ai_image_hash TEXT NOT NULL DEFAULT '',
  ai_analyzed_at TEXT NOT NULL DEFAULT '',
  creator_id INTEGER,
  creator_username TEXT NOT NULL DEFAULT '',
  catalog_kind TEXT NOT NULL DEFAULT 'общий',
  ai_confidence TEXT NOT NULL DEFAULT '{}',
  ai_review_status TEXT NOT NULL DEFAULT '',
  materials TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_designs_kind_status ON designs(catalog_kind, status, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_designs_image_path ON designs(image_path) WHERE image_path != '';

CREATE TABLE IF NOT EXISTS master_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  video_file_id TEXT NOT NULL DEFAULT '',
  gesture TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ожидает',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at TEXT,
  reviewed_by INTEGER,
  video_path TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_master_requests_status ON master_requests(status, created_at, id);

-- Локальная support_requests переименована: в D1 уже есть website_support_requests
-- (0007), две «поддержки» в одной базе должны различаться по имени.
CREATE TABLE IF NOT EXISTS bot_support_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ожидает',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at TEXT,
  reviewed_by INTEGER,
  reply_text TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'other',
  taken_at TEXT,
  taken_by INTEGER,
  attachment_path TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_bot_support_requests_status ON bot_support_requests(status, created_at, id);

CREATE TABLE IF NOT EXISTS user_roles (
  telegram_id INTEGER PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('владелец', 'администратор', 'мастер', 'пользователь')),
  assigned_at TEXT NOT NULL DEFAULT (datetime('now')),
  assigned_by INTEGER
);

CREATE TABLE IF NOT EXISTS user_starts (
  user_id INTEGER PRIMARY KEY,
  username TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS news_deliveries (
  user_id INTEGER PRIMARY KEY,
  delivered_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Состояния пошаговых диалогов ботов (урок ViTuCoin §35: НЕ KV — eventual
-- consistency ломает read-after-write визардов). Запись состояния ДО отправки
-- кнопок следующего шага.
CREATE TABLE IF NOT EXISTS bot_states (
  bot TEXT NOT NULL CHECK (bot IN ('main', 'master', 'support', 'receipt')),
  user_id INTEGER NOT NULL,
  state_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (bot, user_id)
);

-- Последнее сообщение меню пользователя (локальная user_menu_messages): бот
-- редактирует его вместо спама новыми сообщениями.
CREATE TABLE IF NOT EXISTS bot_menu_messages (
  user_id INTEGER PRIMARY KEY,
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
