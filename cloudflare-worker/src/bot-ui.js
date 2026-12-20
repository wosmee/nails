// Чистые UI-функции бота, портированные с app/bot.py (фаза 3 миграции на CF).
// Без I/O: только строки и plain-объекты клавиатур grammY.

// Штамп `?v=` — build_stamp() из web-catalog/build_catalog.py (хеш исходной статики).
// Telegram кэширует Mini App по URL кнопки: без смены штампа свежий HTML на телефон
// не доезжает, даже когда Pages отдаёт новый бандл. Контракт «штамп == сборка»
// проверяют tests/test_web_catalog.py и cloudflare-worker/test/bot-ui.test.js.
export const WEB_CATALOG_URL = "https://nailmood.pages.dev/?v=9e4b2b003448";
// Адреса админки и API — секреты/var воркера (ADMIN_WEBAPP_URL, PUBLIC_ORIGIN):
// workers.dev-поддомен аккаунта не светится ни в репозитории, ни в браузере.
export function adminWebappUrl(env) {
  return String(env?.ADMIN_WEBAPP_URL || "");
}
// API-воркер: с фазы 3.5 раздаёт байты новых загрузок (/img/:id из media_blobs).
// Публично картинки отдаются через origin витрины (PUBLIC_ORIGIN, pages.dev) —
// прокси Pages Functions доводит запрос до воркера.
export function workerApiUrl(env) {
  return String(env?.PUBLIC_ORIGIN || "");
}
export const CAPTION_LIMIT = 1024;

export const FILTERS = [
  ["shape", "Форма"],
  ["length", "Длина"],
  ["color", "Цвет"],
  ["style", "Стиль"],
  ["decor", "Декор"],
  ["material", "Материал / основа"],
  ["technique", "Техника"],
  ["design_type", "Вид дизайна"],
];

export const OPTION_KEYS = { color: "colors", material: "materials", design_type: "design_types" };

export const ROLES = ["владелец", "администратор", "мастер", "пользователь"];

export function normalizeRole(role) {
  return ROLES.includes(role) ? role : "пользователь";
}

export function mdEscape(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[_*[\]`]/g, "\\$&");
}

// Аналог Python str.title(): регистр по границе «предыдущий символ cased или нет».
function pyTitle(value) {
  const text = value === null || value === undefined ? "" : String(value);
  let result = "";
  let prevCased = false;
  for (const ch of text) {
    const cased = /[\p{Lu}\p{Ll}\p{Lt}]/u.test(ch);
    if (cased) {
      result += prevCased ? ch.toLowerCase() : ch.toUpperCase();
      prevCased = true;
    } else {
      result += ch;
      prevCased = false;
    }
  }
  return result;
}

export function truncateCaption(text, limit = CAPTION_LIMIT) {
  const chars = [...String(text ?? "")]; // считаем кодпоинты, как len() в Python
  if (chars.length <= limit) return chars.join("");
  let cut = chars.slice(0, limit - 1 - 3).join(""); // 1 — маркер «…»
  for (const char of ["*", "_", "`"]) {
    const unescaped = cut.match(new RegExp(`(?<!\\\\)\\${char}`, "g"));
    if (unescaped && unescaped.length % 2) cut += char;
  }
  return cut + "…";
}

export function formatDesign(item) {
  const values = (field) => {
    const value = item[field];
    const text = typeof value === "string" && value.startsWith("[") ? JSON.parse(value).join(", ") : value;
    return mdEscape(text);
  };
  const title = mdEscape(item.title);
  const shapeLength = `${mdEscape(pyTitle(item.shape))} · ${mdEscape(pyTitle(item.length))}`;
  const cardNumber = item.id ?? null;
  const numberLine = cardNumber !== null ? `🆔 *Карточка №${cardNumber}*\n` : "";
  const primary = `${numberLine}💅 *${title}*\n✦ *${shapeLength}* ✦\n\n${mdEscape(item.description)}`;
  const secondary = [
    `🎨 _Цвета: ${values("colors") || "—"}_`,
    `🌷 _Стиль: ${mdEscape(item.style) || "—"}_`,
    `✨ _Техника: ${values("technique") || "—"}_`,
  ];
  if (values("decor")) secondary.push(`🎀 _Декор: ${values("decor")}_`);
  if (values("design_types")) secondary.push(`🪄 _Вид: ${values("design_types")}_`);
  if (item.ai_review_status === "нужна проверка") secondary.push("⚠️ _AI-разметке нужна ручная проверка_");
  if (item.catalog_kind === "мастера") {
    secondary.push(`_Работа мастера: ${mdEscape(item.creator_username || "мастер без username")}_`);
  }
  return primary + "\n\n" + secondary.join("\n");
}

export function welcomeText() {
  return (
    "✨ *Добро пожаловать в NailMood* ✨\n\n" +
    "💅 Идеи, которые хочется сохранить\n" +
    "🎨 Палитры, формы и настроение — всё в одном месте\n\n" +
    "Выбирай раздел ниже и собирай свой идеальный мудборд 🌸"
  );
}

export function menuText() {
  return (
    "🌸 *Твоё пространство идей* 🌸\n\n" +
    "Выбери, чем займёмся сегодня 💫"
  );
}

export function newsText() {
  return "📰 Новости NailMood\n\nПодписывайся, чтобы узнавать о новых идеях, обновлениях и возможностях NailMood.";
}

// Кнопки загрузки фото (фаза 3.5); управление карточками (card:*) остаётся в
// админке — в боте не появляется.
export function menuKeyboard(role, env) {
  const normalized = normalizeRole(role);
  const rows = [
    [{ text: "🌐 Открыть сайт", web_app: { url: WEB_CATALOG_URL } }],
    [{ text: "📚 Открыть каталог", callback_data: "catalog:0" }],
    [{ text: "🧑‍🎨 Каталог мастеров", callback_data: "masters:0" }],
  ];
  if (normalized === "пользователь") {
    rows.push([{ text: "🧑‍🎨 Стать мастером", callback_data: "master:apply" }]);
  }
  if (normalized === "мастер") {
    rows.push([{ text: "📋 Профиль мастера", callback_data: "master:profile" }]);
  }
  // catalog_upload есть у владельца, администратора и мастера (PERMISSIONS).
  if (normalized === "владелец" || normalized === "администратор" || normalized === "мастер") {
    rows.push([{ text: "📥 Добавить фото", callback_data: "upload:start:общий" }]);
  }
  if (normalized === "мастер") {
    rows.push([{ text: "🧑‍🎨 Добавить работу в каталог мастеров", callback_data: "upload:start:мастера" }]);
  }
  const adminUrl = adminWebappUrl(env);
  if ((normalized === "владелец" || normalized === "администратор") && adminUrl) {
    rows.push([{ text: "🛡 Управление", web_app: { url: adminUrl } }]);
  }
  if (normalized === "владелец") {
    rows.push([{ text: "👥 Управление ролями", callback_data: "roles" }]);
  }
  rows.push(
    [{ text: "✨ Сгенерировать идеи", callback_data: "generate:start" }],
    [{ text: "⭐ Избранное", callback_data: "favorites" }],
    [{ text: "🆘 Поддержка / сообщить об ошибке", callback_data: "support:start" }],
  );
  return { inline_keyboard: rows };
}

export function catalogKeyboard({ page, total, hasFilters, designId, favorite, catalogKind = "общий", role = "пользователь" }) {
  const rows = [];
  const navigation = [];
  const prefix = catalogKind === "мастера" ? "masters" : "catalog";
  if (page > 0) navigation.push({ text: "◀️ Назад", callback_data: `${prefix}:${page - 1}` });
  if (page + 1 < total) navigation.push({ text: "Вперёд ▶️", callback_data: `${prefix}:${page + 1}` });
  if (navigation.length) rows.push(navigation);
  rows.push([{
    text: favorite ? "💔 Убрать из избранного" : "⭐ В избранное",
    callback_data: `favorite:${designId}:${page}`,
  }]);
  if (role === "владелец") {
    rows.push([{ text: "🔄 Переанализировать", callback_data: `reanalyze:${designId}:${page}` }]);
  }
  rows.push([{ text: "🔎 Фильтры" + (hasFilters ? " •" : ""), callback_data: "filters" }]);
  rows.push([{ text: "🏠 Меню", callback_data: "menu" }]);
  return { inline_keyboard: rows };
}

export function favoritesKeyboard({ page, total, designId }) {
  const rows = [];
  const navigation = [];
  if (page > 0) navigation.push({ text: "◀️ Назад", callback_data: `favorites:${page - 1}` });
  if (page + 1 < total) navigation.push({ text: "Вперёд ▶️", callback_data: `favorites:${page + 1}` });
  if (navigation.length) rows.push(navigation);
  rows.push([{ text: "💔 Убрать из избранного", callback_data: `favorite:${designId}:${page}` }]);
  rows.push([{ text: "🏠 Выйти из избранного", callback_data: "menu" }]);
  return { inline_keyboard: rows };
}

export function filtersKeyboard(filters) {
  const rows = [];
  for (const [key, label] of FILTERS) {
    let selected = filters?.[key] ?? [];
    if (!Array.isArray(selected)) selected = [selected];
    const suffix = selected.length ? `: ${selected.join(", ")}` : "";
    rows.push([{ text: label + suffix, callback_data: `filtermenu:${key}` }]);
  }
  if (filters && Object.keys(filters).length) {
    rows.push([{ text: "Сбросить фильтры", callback_data: "filterclear" }]);
  }
  rows.push([{ text: "← К каталогу", callback_data: "catalog:0" }]);
  return { inline_keyboard: rows };
}

export function optionsKeyboard({ field, values, selected = [], page = 0 }) {
  const pageSize = 8;
  const selectedSet = new Set(selected || []);
  const shown = values.slice(page * pageSize, (page + 1) * pageSize);
  const rows = shown.map((value, index) => [{
    text: `${selectedSet.has(value) ? "✅ " : ""}${value}`,
    callback_data: `filterset:${field}:${page * pageSize + index}`,
  }]);
  const nav = [];
  if (page) nav.push({ text: "◀️", callback_data: `filtermenu:${field}:${page - 1}` });
  if ((page + 1) * pageSize < values.length) nav.push({ text: "▶️", callback_data: `filtermenu:${field}:${page + 1}` });
  if (nav.length) rows.push(nav);
  rows.push([{ text: "← К фильтрам", callback_data: "filters" }]);
  return { inline_keyboard: rows };
}

export function designKeyboard(designId, favorite, page) {
  return {
    inline_keyboard: [
      [{
        text: favorite ? "💔 Убрать из избранного" : "⭐ В избранное",
        callback_data: `favorite:${designId}:${page}`,
      }],
      [{ text: "← К каталогу", callback_data: `catalog:${page}` }],
    ],
  };
}

export function generationKeyboard(canGenerate = false) {
  const rows = [];
  if (canGenerate) rows.push([{ text: "✨ Создать 3 AI-идеи", callback_data: "generate:run" }]);
  rows.push(
    [{ text: "🧹 Очистить мудборд", callback_data: "generate:clear" }],
    [{ text: "🏠 Меню", callback_data: "menu" }],
  );
  return { inline_keyboard: rows };
}

// upload_keyboard из bot.py (фаза 3.5).
export function uploadKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "✅ Завершить загрузку", callback_data: "upload:finish" }],
      [{ text: "🗑 Отменить загрузку", callback_data: "upload:cancel" }],
      [{ text: "🏠 Меню", callback_data: "menu" }],
    ],
  };
}

// master_draft_keyboard из bot.py (фаза 3.5).
export function masterDraftKeyboard(designId) {
  return {
    inline_keyboard: [
      [{ text: "✅ Опубликовать", callback_data: `mastercard:publish:${designId}` }],
      [{ text: "✏️ Изменить описание", callback_data: `mastercard:edit:${designId}` }],
      [{ text: "🗑 Не публиковать", callback_data: `mastercard:discard:${designId}` }],
    ],
  };
}

// Онбординг мастера (v2.0): имя → город → аватар. Кнопка «Отмена» гасит
// состояние диалога и возвращает в меню.
export function onboardingCancelKeyboard() {
  return {
    inline_keyboard: [[{ text: "🚫 Отмена", callback_data: "master:onboard:cancel" }]],
  };
}

export function supportCategoriesKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "✨ Генерация", callback_data: "support:category:generation" }],
      [{ text: "📚 Каталог", callback_data: "support:category:catalog" }],
      [{ text: "💳 Оплата", callback_data: "support:category:payment" }],
      [{ text: "💬 Другое", callback_data: "support:category:other" }],
      [{ text: "🏠 Меню", callback_data: "menu" }],
    ],
  };
}

// Меню сапорт-бота (модераторские команды): подвал каждой страницы списков,
// чтобы команды не нужно было помнить (задача Todoist «Ногти», 01.11.2026).
// Отдельной строкой /cancel — она не «страница», а действие с состоянием.
export function supportMenuKeyboard() {
  return [
    [
      { text: "🆘 Открытые", callback_data: "support:menu:open" },
      { text: "📝 Мои в работе", callback_data: "support:menu:my" },
    ],
    [
      { text: "📁 Мои закрытые", callback_data: "support:menu:closed" },
      { text: "❓ Справка", callback_data: "support:menu:help" },
    ],
    // /cancel — действие с состоянием, а не страница: вынесено отдельной строкой
    // (10.12.2026, чтобы админам не нужно было помнить команды).
    [{ text: "🛑 Отменить начатый ответ (/cancel)", callback_data: "support:cancel" }],
  ];
}

export function supportHelpText() {
  return [
    "🛠 Бот ответов на обращения поддержки",
    "",
    "Кнопки ниже покрывают всю работу — команды вспоминать не нужно:",
    "",
    "/requests, /start — открытые обращения (ожидают ответа)",
    "/my — взятые тобой в работу",
    "/closed — закрытые тобой",
    "/cancel — отменить начатый ответ (обращение остаётся в работе)",
    "/help — эта справка",
    "",
    "Как отвечать:",
    "1. «🟡 Взять» на обращении → оно закрепляется за тобой",
    "2. «✍️ Ответить» → отправь текст одним сообщением",
    "3. Ответ уходит пользователю, обращение закрывается",
    "",
    "Отвечать может только взявший в работу. Права: владелец и администратор.",
  ].join("\n");
}

export function newsKeyboard() {
  return {
    inline_keyboard: [[{ text: "📰 Подписаться на новости", url: "https://t.me/nailbotnews" }]],
  };
}

export function formatRoleList(entries) {
  if (!entries || !entries.length) {
    return "👥 Текущие роли\n\nПользователи пока не зарегистрированы.";
  }
  const grouped = {};
  for (const role of ROLES) grouped[role] = [];
  for (const entry of entries) {
    const username = entry.username ? `@${entry.username}` : "";
    let label;
    if (entry.display_name && username) {
      label = `${entry.display_name} (${username}, ID ${entry.user_id})`;
    } else if (entry.display_name || username) {
      label = `${entry.display_name || username}, ID ${entry.user_id}`;
    } else {
      label = `ID ${entry.user_id}`;
    }
    grouped[normalizeRole(entry.role)].push(`• ${label}`);
  }
  const sections = ROLES
    .filter((role) => grouped[role].length)
    .map((role) => `${role}:\n${grouped[role].join("\n")}`);
  return "👥 Текущие роли\n\n" + sections.join("\n\n");
}

// Москва без DST: UTC+3 фиксированным сдвигом.
function toMoscow(startedAt) {
  const date = new Date(String(startedAt).replace(" ", "T") + "Z");
  const msk = new Date(date.getTime() + 3 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${msk.getUTCFullYear()}-${pad(msk.getUTCMonth() + 1)}-${pad(msk.getUTCDate())} ` +
    `${pad(msk.getUTCHours())}:${pad(msk.getUTCMinutes())}:${pad(msk.getUTCSeconds())}`
  );
}

export function formatFirstStartLog(entries) {
  if (!entries || !entries.length) return "Журнал первых запусков пока пуст.";
  const lines = ["👤 Первые запуски бота"];
  for (const entry of entries) {
    const username = entry.username ? `@${entry.username}` : "без username";
    const displayName = entry.display_name || "без имени";
    lines.push(`${toMoscow(entry.started_at)} · ${displayName} (${username}, ID ${entry.user_id})`);
  }
  return lines.join("\n");
}
