// Рейт-лимиты запросов (общий модуль): сайт и клиентский бот (фаза 3 миграции)
// пользуют один механизм request_rate_limits. Вынесено из index.js, чтобы бот
// не импортировал index.js (там возникает цикл через bots.js).
import { randomUUID } from "node:crypto";

export async function enforceRateLimit(db, scope, subject, limit, windowSeconds) {
  // Atomic: the conditional INSERT is rejected once the window already holds
  // `limit` rows, so concurrent requests cannot race past the cap.
  const result = await db.batch([
    db.prepare(`INSERT INTO request_rate_limits (id,scope,subject)
      SELECT ?,?,?
      WHERE (SELECT COUNT(*) FROM request_rate_limits WHERE scope=? AND subject=? AND created_at>=datetime('now',?)) < ?`)
      .bind(randomUUID(), scope, subject, scope, subject, `-${windowSeconds} seconds`, limit),
  ]);
  return Boolean(result?.[0]?.meta?.changes);
}

export const INTERNAL_GENERATION_LIMITS = Object.freeze({
  perUser: { limit: 1, windowSeconds: 60 },
  global: { limit: 60, windowSeconds: 3600 },
});

export function internalGenerationGlobalLimit(env) {
  const configured = Number(env?.INTERNAL_GENERATION_GLOBAL_LIMIT);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : INTERNAL_GENERATION_LIMITS.global.limit;
}
