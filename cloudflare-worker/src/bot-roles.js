// Роли клиентского бота (фаза 3 миграции), модель M-02 решения владельца:
// владелец / администратор / мастер / пользователь. Подписка — НЕ роль:
// entitlements живут в D1 отдельно (решение §6.1 плана миграции).
// Владелец задаётся переменной ADMIN_TELEGRAM_USER_ID (как в access.py:
// «роль владельца задаётся только настройкой бота»), остальные — таблица
// user_roles. Права (PERMISSIONS access.py) — функциями hasPermission.
import { ROLES, normalizeRole } from "./bot-ui.js";

export const ROLE_OWNER = "владелец";
export const ROLE_ADMIN = "администратор";
export const ROLE_MASTER = "мастер";
export const ROLE_USER = "пользователь";

// PERMISSIONS из app/access.py: роли «пользователь с подпиской»/«без подписки»
// нормализованы в «пользователь» (M-02), manage_roles остаётся только у владельца.
const PERMISSIONS = {
  [ROLE_OWNER]: new Set(["manage_roles", "catalog_upload", "catalog_manage", "moderate_master_requests", "moderate_support"]),
  [ROLE_ADMIN]: new Set(["catalog_upload", "catalog_manage", "moderate_master_requests", "moderate_support"]),
  [ROLE_MASTER]: new Set(["catalog_upload"]),
  [ROLE_USER]: new Set(),
};

export function permissionsFor(role) {
  return PERMISSIONS[normalizeRole(role)] || new Set();
}

export function hasPermission(role, permission) {
  return permissionsFor(role).has(permission);
}

export function ownerIdFromEnv(env) {
  const configured = String(env?.ADMIN_TELEGRAM_USER_ID || "").trim();
  return /^\d+$/.test(configured) ? Number(configured) : null;
}

// role_for из access.py + bootstrap владельца: telegram_id == ADMIN_TELEGRAM_USER_ID
// всегда владелец, независимо от таблицы (в Python — AccessControl(owner_id=...)).
export async function userRole(db, env, telegramId) {
  const owner = ownerIdFromEnv(env);
  if (owner !== null && Number(telegramId) === owner) return ROLE_OWNER;
  const row = await db.prepare("SELECT role FROM user_roles WHERE telegram_id=?").bind(Number(telegramId)).first();
  return row ? normalizeRole(row.role) : ROLE_USER;
}

// assign_role из access.py: владелец не назначается и не снимается, роли
// выдаёт только владелец (manage_roles). Легас-имена подписочных ролей
// старой локальной схемы принимаются и нормализуются в «пользователь» (M-02);
// неизвестная роль — ошибка (normalizeRole здесь НЕ применяется: он бы
// проглотил мусор).
const LEGACY_ROLE_ALIASES = {
  "пользователь с подпиской": ROLE_USER,
  "пользователь без подписки": ROLE_USER,
};

export async function assignRole(db, targetTelegramId, role, assignedByTelegramId, env) {
  const raw = String(role || "").trim().toLowerCase();
  const requested = LEGACY_ROLE_ALIASES[raw] || raw;
  if (!ROLES.includes(requested)) throw new Error("Неизвестная роль");
  if (requested === ROLE_OWNER) throw new Error("Роль владельца задаётся только настройкой бота");
  const actorRole = await userRole(db, env, assignedByTelegramId);
  if (!hasPermission(actorRole, "manage_roles")) throw new Error("Управлять ролями может только владелец");
  const currentRole = await userRole(db, env, targetTelegramId);
  if (currentRole === ROLE_OWNER) throw new Error("Роль владельца нельзя изменить");
  await db.prepare(
    "INSERT INTO user_roles (telegram_id,role,assigned_by) VALUES (?,?,?) " +
    "ON CONFLICT(telegram_id) DO UPDATE SET role=excluded.role, assigned_at=datetime('now'), assigned_by=excluded.assigned_by"
  ).bind(Number(targetTelegramId), requested, Number(assignedByTelegramId)).run();
  return requested;
}

// Список известных пользователей с ролями (list_users_with_roles из access.py),
// упрощённый до таблиц D1: user_starts ∪ user_roles. Username/display_name —
// из user_starts (в D1 нет support/master-таблиц с именами до фазы 1 экспорта —
// они есть, но имена там дубли user_starts; берём первоисточник).
export async function listUsersWithRoles(db, env) {
  const rows = await db.prepare(`
    SELECT known.telegram_id AS user_id,
           COALESCE(ur.role, ?) AS role,
           COALESCE(us.username, '') AS username,
           COALESCE(us.display_name, '') AS display_name
    FROM (SELECT telegram_id FROM user_roles UNION SELECT user_id FROM user_starts) known
    LEFT JOIN user_roles ur ON ur.telegram_id = known.telegram_id
    LEFT JOIN user_starts us ON us.user_id = known.telegram_id
    ORDER BY CASE COALESCE(ur.role, ?)
               WHEN 'владелец' THEN 0 WHEN 'администратор' THEN 1
               WHEN 'мастер' THEN 2 ELSE 3 END,
             known.telegram_id
  `).bind(ROLE_USER, ROLE_USER).all();
  const owner = ownerIdFromEnv(env);
  return (rows.results || []).map(row => ({
    user_id: Number(row.user_id),
    // Владелец из env может отсутствовать в user_roles — отражаем фактическую роль.
    role: owner !== null && Number(row.user_id) === owner ? ROLE_OWNER : normalizeRole(row.role),
    username: row.username,
    display_name: row.display_name,
  }));
}
