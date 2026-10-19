// Состояния пошаговых диалогов клиентского бота (фаза 3 миграции).
// Хранилище — таблица bot_states в D1, НЕ KV: урок ViTuCoin §35 — eventual
// consistency KV ломает read-after-write визардов (клик по кнопке следующего
// шага читал устаревший step). Запись состояния выполняется ДО отправки
// кнопок следующего шага.
// state_json — плоский объект состояния пользователя (аналог context.user_data):
// фильтры каталога, сиды случайного порядка, активные мастера диалогов
// (support, generation, master application), ссылки на референсы генерации.

export async function loadState(db, bot, userId) {
  const row = await db.prepare("SELECT state_json FROM bot_states WHERE bot=? AND user_id=?")
    .bind(bot, userId).first();
  if (!row) return {};
  try {
    const parsed = JSON.parse(row.state_json);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    // Битый JSON состояния не должен ронять апдейт — начинаем с чистого листа.
    return {};
  }
}

export async function saveState(db, bot, userId, state) {
  await db.prepare(
    "INSERT INTO bot_states (bot,user_id,state_json,updated_at) VALUES (?,?,?,datetime('now')) " +
    "ON CONFLICT(bot,user_id) DO UPDATE SET state_json=excluded.state_json, updated_at=excluded.updated_at"
  ).bind(bot, userId, JSON.stringify(state ?? {})).run();
}

export async function clearState(db, bot, userId) {
  await db.prepare("DELETE FROM bot_states WHERE bot=? AND user_id=?").bind(bot, userId).run();
}
