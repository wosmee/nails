// 19.12.2026 (решение владельца): одна активная подписка на пользователя.
// Хелпер вынесен в отдельный модуль: его импортируют и index.js (продажа на
// сайте + /internal/generation-entitlement), и bot-main.js (/sub владельца),
// а прямое импортирование index.js из bot-main.js дало бы цикл.
// Пакеты и триал не ограничиваются. Активная подписка = есть строка
// entitlements с product_type='subscription', generations_remaining>0 и живым
// expires_at.
export async function hasActiveSubscription(db, userId) {
  const active = await db.prepare(
    "SELECT id FROM entitlements WHERE user_id=? AND product_type='subscription' AND generations_remaining>0 AND (expires_at IS NULL OR expires_at>datetime('now')) LIMIT 1"
  ).bind(userId).first();
  return Boolean(active);
}
