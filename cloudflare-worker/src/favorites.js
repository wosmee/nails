// Избранное: общие функции для сайта (/me/favorites) и клиентского бота (фаза 3
// миграции — бот пишет напрямую в favorites, remote_favorites.py исчезает).
// user_id здесь — TEXT-uuid из users.id, НЕ telegram_id.

export async function toggleFavorite(db, userId, designId) {
  const existing = await db.prepare("SELECT 1 FROM favorites WHERE user_id=? AND design_id=?").bind(userId, designId).first();
  if (existing) {
    await db.prepare("DELETE FROM favorites WHERE user_id=? AND design_id=?").bind(userId, designId).run();
    return { designId, favorite: false };
  }
  await db.prepare("INSERT INTO favorites (user_id,design_id) VALUES (?,?)").bind(userId, designId).run();
  return { designId, favorite: true };
}

// Идемпотентная установка состояния (10.12.2026). Сайт шлёт явное желаемое
// значение: toggle при расхождении локального/серверного множеств инвертировал
// бы изменение, сделанное ботом или другим устройством.
export async function setFavorite(db, userId, designId, active) {
  const result = active
    ? await db.prepare("INSERT OR IGNORE INTO favorites (user_id,design_id) VALUES (?,?)").bind(userId, designId).run()
    : await db.prepare("DELETE FROM favorites WHERE user_id=? AND design_id=?").bind(userId, designId).run();
  return { designId, favorite: Boolean(active), changed: Number(result?.meta?.changes || 0) > 0 };
}

export async function favoriteDesignIds(db, userId) {
  const rows = await db.prepare("SELECT design_id FROM favorites WHERE user_id=? ORDER BY created_at DESC").bind(userId).all();
  return (rows.results || []).map(row => row.design_id);
}

export async function isFavorite(db, userId, designId) {
  const row = await db.prepare("SELECT 1 FROM favorites WHERE user_id=? AND design_id=?").bind(userId, designId).first();
  return Boolean(row);
}
