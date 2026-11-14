// Критические алерты владельцу (порог + cooldown в critical_event_alerts /
// critical_alert_cooldowns). Вынесено из index.js на фазе 3 миграции: боту
// нужны те же алерты, а импорт index.js из бота создал бы цикл (index → bots).
import { randomUUID } from "node:crypto";

export const CRITICAL_ALERTS = Object.freeze({
  generation_failure: { threshold: 3, windowSeconds: 5 * 60, cooldownSeconds: 15 * 60, label: "сбоя генерации" },
  webhook_failure: { threshold: 5, windowSeconds: 30 * 60, cooldownSeconds: 120 * 60, label: "сбое webhook" },
  generation_abuse: { threshold: 3, windowSeconds: 5 * 60, cooldownSeconds: 60 * 60, label: "блокировок генераций по лимиту" },
  // Фаза 3.5: notify_owner_of_technical_failure("ai_markup") из bot.py.
  ai_markup_failure: { threshold: 3, windowSeconds: 5 * 60, cooldownSeconds: 15 * 60, label: "сбоя AI-разметки загрузки" },
  // Уведомление модератору умерло после max_attempts повторов (notification_outbox).
  // Один dead-уведомление на заявку — не поток, поэтому threshold 1 и большое окно.
  notification_outbox_dead: { threshold: 1, windowSeconds: 24 * 3600, cooldownSeconds: 60 * 60, label: "неудачной доставки уведомления модератору" },
});

export async function reportCriticalEvent(db, env, kind, details = {}) {
  const policy = CRITICAL_ALERTS[kind];
  if (!policy) throw new Error("Unknown critical event");
  const now = new Date();
  const cutoff = new Date(now.getTime() - policy.windowSeconds * 1000).toISOString().replace("T", " ").replace("Z", "");
  await db.prepare("INSERT INTO critical_event_alerts (id,event_type,details_json) VALUES (?,?,?)")
    .bind(randomUUID(), kind, JSON.stringify(details)).run();
  const recent = await db.prepare("SELECT COUNT(*) AS count FROM critical_event_alerts WHERE event_type=? AND created_at>=?")
    .bind(kind, cutoff).first();
  if ((recent?.count || 0) < policy.threshold) return false;

  const cooldown = await db.prepare("SELECT id FROM critical_alert_cooldowns WHERE event_type=? AND alerted_at>=?")
    .bind(kind, new Date(now.getTime() - policy.cooldownSeconds * 1000).toISOString().replace("T", " ").replace("Z", "")).first();
  if (cooldown) return false;

  const ownerId = String(env.ADMIN_TELEGRAM_USER_ID || "");
  const botToken = String(env.OWNER_ALERT_BOT_TOKEN || env.RECEIPT_BOT_TOKEN || "").trim();
  if (!/^\d+$/.test(ownerId) || !botToken) {
    console.error("critical owner alert is not configured", kind);
    return false;
  }
  const provider = details.provider ? ` ${details.provider}` : "";
  const text = `⚠️ NailMood: ${policy.threshold} ${policy.label}${provider} за ${Math.round(policy.windowSeconds / 60)} мин. Проверьте Worker и платежи.`;
  const response = await (env.FETCH || fetch)(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: ownerId, text }),
  });
  if (!response.ok) throw new Error(`Owner alert delivery failed: ${response.status}`);
  await db.prepare("INSERT INTO critical_alert_cooldowns (id,event_type,alerted_at) VALUES (?,?,?) ON CONFLICT(event_type) DO UPDATE SET id=excluded.id,alerted_at=excluded.alerted_at")
    .bind(randomUUID(), kind, now.toISOString().replace("T", " ").replace("Z", "")).run();
  return true;
}
