-- Фаза 3 миграции ботов на CF: медиа, прикреплённые пользователем в диалоге
-- (референсы генерации, фото обращений, видео-кружки заявок мастера).
-- Append-only строки вместо JSON-массива в bot_states: альбом из нескольких
-- фото приходит параллельными апдейтами, и read-modify-write одного JSON-блоба
-- терял бы ссылки (гонка). INSERT строкой атомарен.
CREATE TABLE IF NOT EXISTS bot_media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot TEXT NOT NULL CHECK (bot IN ('main', 'master', 'support', 'receipt')),
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('generation_ref', 'support_photo', 'master_video')),
  file_id TEXT NOT NULL DEFAULT '',
  caption TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_bot_media_user_kind ON bot_media(bot, user_id, kind, id);
