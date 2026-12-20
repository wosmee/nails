import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  WEB_CATALOG_URL,
  adminWebappUrl,
  CAPTION_LIMIT,
  FILTERS,
  OPTION_KEYS,
  ROLES,
  normalizeRole,
  mdEscape,
  truncateCaption,
  formatDesign,
  welcomeText,
  menuText,
  newsText,
  menuKeyboard,
  catalogKeyboard,
  favoritesKeyboard,
  filtersKeyboard,
  optionsKeyboard,
  designKeyboard,
  generationKeyboard,
  supportCategoriesKeyboard,
  newsKeyboard,
  formatRoleList,
  formatFirstStartLog,
} from "../src/bot-ui.js";

function flat(keyboard) {
  return keyboard.inline_keyboard.flat();
}

// Штамп сборки витрины: та же функция, что в build_catalog.py (хеширует
// репозиторное содержимое через git show). Своё вычисление по байтам рабочей
// копии на Windows с core.autocrlf расходилось бы с прод-сборкой и CI.
function buildStamp() {
  const source = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "web-catalog");
  const files = ["index.html", "styles.css", "app.js", "_headers", "offer.html", "terms.html", "privacy.html"];
  const digest = crypto.createHash("sha256");
  for (const name of files) {
    const indexed = gitBlobBytes(path.join(source, name));
    if (indexed !== null) {
      digest.update(name, "utf8");
      digest.update("\0");
      digest.update(indexed);
      digest.update("\0");
      continue;
    }
    digest.update(name, "utf8");
    digest.update("\0");
    digest.update(fs.readFileSync(path.join(source, name)));
    digest.update("\0");
  }
  return digest.digest("hex").slice(0, 12);
}

// Байты из git-индекса (LF); null вне репозитория — синхронная обёртка над git show.
function gitBlobBytes(filePath) {
  try {
    const relative = path.relative(REPO_ROOT, filePath).split(path.sep).join("/");
    return execFileSync("git", ["show", `:${relative}`], { cwd: REPO_ROOT });
  } catch {
    return null;
  }
}

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("константы", () => {
  it("совпадают с контрактом", () => {
    expect(WEB_CATALOG_URL).toBe(`https://nailmood.pages.dev/?v=${buildStamp()}`);
    expect(CAPTION_LIMIT).toBe(1024);
    expect(FILTERS).toEqual([
      ["shape", "Форма"],
      ["length", "Длина"],
      ["color", "Цвет"],
      ["style", "Стиль"],
      ["decor", "Декор"],
      ["material", "Материал / основа"],
      ["technique", "Техника"],
      ["design_type", "Вид дизайна"],
    ]);
    expect(OPTION_KEYS).toEqual({ color: "colors", material: "materials", design_type: "design_types" });
    expect(ROLES).toEqual(["владелец", "администратор", "мастер", "пользователь"]);
  });
});

describe("normalizeRole", () => {
  it("возвращает роли из списка как есть", () => {
    for (const role of ROLES) expect(normalizeRole(role)).toBe(role);
  });

  it("чужие значения нормализует в пользователя", () => {
    expect(normalizeRole("подписчик")).toBe("пользователь");
    expect(normalizeRole("")).toBe("пользователь");
    expect(normalizeRole(null)).toBe("пользователь");
    expect(normalizeRole(undefined)).toBe("пользователь");
  });
});

describe("mdEscape", () => {
  it("экранирует все пять спецсимволов", () => {
    expect(mdEscape("a_b*c[d]e`f")).toBe("a\\_b\\*c\\[d\\]e\\`f");
  });

  it("не трогает обычный текст и приводит не-строки к строке", () => {
    expect(mdEscape("обычный текст")).toBe("обычный текст");
    expect(mdEscape(42)).toBe("42");
  });
});

describe("truncateCaption", () => {
  it("короткую строку возвращает без изменений", () => {
    expect(truncateCaption("коротко")).toBe("коротко");
  });

  it("обрезает длинную строку и добавляет маркер", () => {
    const text = "а".repeat(2000);
    const result = truncateCaption(text, 100);
    expect(result.length).toBe(97); // limit - 1 - 3 + маркер
    expect(result.endsWith("…")).toBe(true);
  });

  it("балансирует нечётное число markdown-маркеров", () => {
    // 5 неэкранированных «*» (нечётное) → один дополняется; «_» — 2 (чётное), не дополняется
    const text = "*bold* *italic *x* _подчёркивание_ " + "z".repeat(2000);
    const result = truncateCaption(text, 50);
    const stars = result.match(/(?<!\\)\*/g) || [];
    const underscores = result.match(/(?<!\\)_/g) || [];
    expect(stars.length % 2).toBe(0);
    expect(underscores.length % 2).toBe(0);
    expect(result.endsWith("…")).toBe(true);
  });

  it("не дополняет уже экранированные маркеры", () => {
    const text = "\\*".repeat(5) + "y".repeat(2000);
    const result = truncateCaption(text, 30);
    const unescaped = result.match(/(?<!\\)\*/g) || [];
    expect(unescaped.length).toBe(0);
  });

  it("по умолчанию лимит 1024", () => {
    const result = truncateCaption("б".repeat(3000));
    expect(result.length).toBe(CAPTION_LIMIT - 3);
  });
});

describe("formatDesign", () => {
  const item = {
    id: 7,
    title: "Нежный _френч_",
    description: "Описание с *акцентом*",
    shape: "острый квадрат",
    length: "длинные",
    colors: '["молочный", "золотой"]',
    style: "минимализм",
    decor: '["стразы"]',
    technique: '["градиент"]',
    design_types: '["френч"]',
    ai_review_status: "нужна проверка", // статус в БД остаётся, но в подписи не показывается
    catalog_kind: "мастера",
    creator_username: "master_best",
  };

  it("собирает полный markdown как в Python-источнике", () => {
    const expected = [
      "🆔 *Карточка №7*",
      "💅 *Нежный \\_френч\\_*",
      "✦ *Острый Квадрат · Длинные* ✦",
      "",
      "Описание с \\*акцентом\\*",
      "",
      "🎨 _Цвета: молочный, золотой_",
      "🌷 _Стиль: минимализм_",
      "✨ _Техника: градиент_",
      "🎀 _Декор: стразы_",
      "🪄 _Вид: френч_",
      "_Работа мастера: master\\_best_",
    ].join("\n");
    expect(formatDesign(item)).toBe(expected);
  });

  it("без id, без декора/вида, общий каталог — компактный вариант", () => {
    const result = formatDesign({
      title: "Простой",
      description: "Описание",
      shape: "миндаль",
      length: "короткие",
      colors: "[]",
      style: "",
      decor: "[]",
      technique: "[]",
      design_types: "[]",
      catalog_kind: "общий",
    });
    expect(result).toContain("💅 *Простой*");
    expect(result).not.toContain("Карточка №");
    expect(result).toContain("🎨 _Цвета: —_");
    expect(result).toContain("🌷 _Стиль: —_");
    expect(result).not.toContain("🎀 _Декор");
    expect(result).not.toContain("🪄 _Вид");
    // 20.12.2026: подпись «нужна ручная проверка» убрана по просьбе владельца —
    // статус остаётся в БД, пользователю не показывается.
    expect(result).not.toContain("⚠️");
    expect(result).not.toContain("Работа мастера");
  });

  it("titleCase для shape/length как str.title()", () => {
    const result = formatDesign({
      id: 1, title: "t", description: "d", shape: "мягкий квадрат", length: "средние",
      colors: "[]", style: "s", decor: "[]", technique: "[]", design_types: "[]",
    });
    expect(result).toContain("✦ *Мягкий Квадрат · Средние* ✦");
  });

  it("мастер без username — подстановка по умолчанию", () => {
    const result = formatDesign({
      id: 1, title: "t", description: "d", shape: "s", length: "l",
      colors: "[]", style: "s", decor: "[]", technique: "[]", design_types: "[]",
      catalog_kind: "мастера", creator_username: null,
    });
    expect(result).toContain("_Работа мастера: мастер без username_");
  });
});

describe("тексты", () => {
  it("welcomeText дословно из источника", () => {
    expect(welcomeText()).toBe(
      "✨ *Добро пожаловать в NailMood* ✨\n\n" +
      "💅 Идеи, которые хочется сохранить\n" +
      "🎨 Палитры, формы и настроение — всё в одном месте\n\n" +
      "Выбирай раздел ниже и собирай свой идеальный мудборд 🌸",
    );
  });

  it("menuText дословно из источника", () => {
    expect(menuText()).toBe(
      "🌸 *Твоё пространство идей* 🌸\n\n" +
      "Выбери, чем займёмся сегодня 💫",
    );
  });

  it("newsText дословно из источника", () => {
    expect(newsText()).toBe(
      "📰 Новости NailMood\n\nПодписывайся, чтобы узнавать о новых идеях, обновлениях и возможностях NailMood.",
    );
  });
});

describe("menuKeyboard", () => {
  // Адрес админки — секрет воркера (ADMIN_WEBAPP_URL); workers.dev-поддомен
  // не хардкодится ни в коде, ни в тестах.
  const env = { ADMIN_WEBAPP_URL: "https://admin.example/?v=20261019-audit-wave2" };
  const ADMIN_WEBAPP_URL = adminWebappUrl(env);

  it("пользователь: есть master:apply, нет roles и админки", () => {
    const kb = menuKeyboard("пользователь", env);
    const buttons = flat(kb);
    expect(buttons).toContainEqual({ text: "🧑‍🎨 Стать мастером", callback_data: "master:apply" });
    expect(buttons.find((b) => b.callback_data === "roles")).toBeUndefined();
    expect(buttons.find((b) => b.web_app?.url === ADMIN_WEBAPP_URL)).toBeUndefined();
  });

  it("владелец: админка есть, roles больше нет (роли в админке, 20.12.2026), нет master:apply", () => {
    const kb = menuKeyboard("владелец", env);
    const buttons = flat(kb);
    expect(buttons.find((b) => b.callback_data === "roles")).toBeUndefined();
    expect(buttons.find((b) => b.text === "👥 Управление ролями")).toBeUndefined();
    expect(buttons).toContainEqual({ text: "🛡 Управление", web_app: { url: ADMIN_WEBAPP_URL } });
    expect(buttons.find((b) => b.callback_data === "master:apply")).toBeUndefined();
  });

  it("администратор: админка есть, roles нет", () => {
    const buttons = flat(menuKeyboard("администратор", env));
    expect(buttons).toContainEqual({ text: "🛡 Управление", web_app: { url: ADMIN_WEBAPP_URL } });
    expect(buttons.find((b) => b.callback_data === "roles")).toBeUndefined();
  });

  it("мастер: ни master:apply, ни админки, ни roles", () => {
    const buttons = flat(menuKeyboard("мастер", env));
    expect(buttons.find((b) => b.callback_data === "master:apply")).toBeUndefined();
    expect(buttons.find((b) => b.web_app?.url === ADMIN_WEBAPP_URL)).toBeUndefined();
    expect(buttons.find((b) => b.callback_data === "roles")).toBeUndefined();
  });

  it("без ADMIN_WEBAPP_URL в env кнопки админки нет (fail-safe против web_app с пустым url)", () => {
    const buttons = flat(menuKeyboard("владелец", {}));
    expect(buttons.find((b) => b.text === "🛡 Управление")).toBeUndefined();
    expect(adminWebappUrl({})).toBe("");
  });

  it("порядок строк для владельца и базовые кнопки", () => {
    const kb = menuKeyboard("владелец", env);
    expect(kb.inline_keyboard[0]).toEqual([{ text: "🌐 Открыть сайт", web_app: { url: WEB_CATALOG_URL } }]);
    expect(kb.inline_keyboard[1]).toEqual([{ text: "📚 Открыть каталог", callback_data: "catalog:0" }]);
    expect(kb.inline_keyboard[2]).toEqual([{ text: "🧑‍🎨 Каталог мастеров", callback_data: "masters:0" }]);
    const tail = kb.inline_keyboard.slice(-3);
    expect(tail).toEqual([
      [{ text: "✨ Сгенерировать идеи", callback_data: "generate:start" }],
      [{ text: "⭐ Избранное", callback_data: "favorites" }],
      [{ text: "🆘 Поддержка / сообщить об ошибке", callback_data: "support:start" }],
    ]);
    // фаза 3.5: у владельца есть «Добавить фото», поиск карточек — только в админке
    expect(flat(kb)).toContainEqual({ text: "📥 Добавить фото", callback_data: "upload:start:общий" });
    expect(flat(kb).find((b) => b.callback_data === "card:search")).toBeUndefined();
  });

  it("неизвестная роль нормализуется в пользователя", () => {
    expect(menuKeyboard("подписчик")).toEqual(menuKeyboard("пользователь"));
  });
});

describe("catalogKeyboard", () => {
  it("первая страница: только «Вперёд»", () => {
    const kb = catalogKeyboard({ page: 0, total: 3, hasFilters: false, designId: 11, favorite: false, catalogKind: "общий", role: "пользователь" });
    expect(kb.inline_keyboard[0]).toEqual([{ text: "Вперёд ▶️", callback_data: "catalog:1" }]);
    expect(flat(kb).find((b) => b.callback_data === "catalog:-1")).toBeUndefined();
  });

  it("средняя страница: обе кнопки навигации в одной строке", () => {
    const kb = catalogKeyboard({ page: 1, total: 3, hasFilters: false, designId: 11, favorite: false });
    expect(kb.inline_keyboard[0]).toEqual([
      { text: "◀️ Назад", callback_data: "catalog:0" },
      { text: "Вперёд ▶️", callback_data: "catalog:2" },
    ]);
  });

  it("последняя страница: только «Назад»", () => {
    const kb = catalogKeyboard({ page: 2, total: 3, hasFilters: false, designId: 11, favorite: true });
    expect(kb.inline_keyboard[0]).toEqual([{ text: "◀️ Назад", callback_data: "catalog:1" }]);
    expect(kb.inline_keyboard[1]).toEqual([{ text: "💔 Убрать из избранного", callback_data: "favorite:11:2" }]);
  });

  it("префикс masters для каталога мастеров", () => {
    const kb = catalogKeyboard({ page: 0, total: 2, hasFilters: false, designId: 5, favorite: false, catalogKind: "мастера" });
    expect(kb.inline_keyboard[0]).toEqual([{ text: "Вперёд ▶️", callback_data: "masters:1" }]);
  });

  it("маркер фильтров и кнопка переанализа у владельца", () => {
    const kb = catalogKeyboard({ page: 0, total: 1, hasFilters: true, designId: 9, favorite: false, role: "владелец" });
    const buttons = flat(kb);
    expect(buttons).toContainEqual({ text: "🔎 Фильтры •", callback_data: "filters" });
    expect(buttons).toContainEqual({ text: "🔄 Переанализировать", callback_data: "reanalyze:9:0" });
    expect(buttons).toContainEqual({ text: "🏠 Меню", callback_data: "menu" });
  });

  it("у не-владельца нет кнопки переанализа, фильтры без маркера", () => {
    const kb = catalogKeyboard({ page: 0, total: 1, hasFilters: false, designId: 9, favorite: false, role: "мастер" });
    const buttons = flat(kb);
    expect(buttons.find((b) => b.callback_data === "reanalyze:9:0")).toBeUndefined();
    expect(buttons).toContainEqual({ text: "🔎 Фильтры", callback_data: "filters" });
  });
});

describe("favoritesKeyboard", () => {
  it("навигация и фиксированные строки", () => {
    const kb = favoritesKeyboard({ page: 1, total: 3, designId: 4 });
    expect(kb.inline_keyboard[0]).toEqual([
      { text: "◀️ Назад", callback_data: "favorites:0" },
      { text: "Вперёд ▶️", callback_data: "favorites:2" },
    ]);
    expect(kb.inline_keyboard[1]).toEqual([{ text: "💔 Убрать из избранного", callback_data: "favorite:4:1" }]);
    expect(kb.inline_keyboard[2]).toEqual([{ text: "🏠 Выйти из избранного", callback_data: "menu" }]);
  });

  it("крайние страницы без лишней навигации", () => {
    expect(favoritesKeyboard({ page: 0, total: 1, designId: 1 }).inline_keyboard[0])
      .toEqual([{ text: "💔 Убрать из избранного", callback_data: "favorite:1:0" }]);
  });
});

describe("filtersKeyboard", () => {
  it("пустые фильтры: 8 строк + «← К каталогу», без сброса", () => {
    const kb = filtersKeyboard({});
    expect(kb.inline_keyboard).toHaveLength(FILTERS.length + 1);
    expect(kb.inline_keyboard[0]).toEqual([{ text: "Форма", callback_data: "filtermenu:shape" }]);
    expect(kb.inline_keyboard[5]).toEqual([{ text: "Материал / основа", callback_data: "filtermenu:material" }]);
    expect(kb.inline_keyboard.at(-1)).toEqual([{ text: "← К каталогу", callback_data: "catalog:0" }]);
    expect(flat(kb).find((b) => b.callback_data === "filterclear")).toBeUndefined();
  });

  it("выбранные значения попадают в текст и появляется сброс", () => {
    const kb = filtersKeyboard({ color: ["красный", "золотой"], shape: "миндаль" });
    expect(kb.inline_keyboard[2]).toEqual([{ text: "Цвет: красный, золотой", callback_data: "filtermenu:color" }]);
    expect(kb.inline_keyboard[0]).toEqual([{ text: "Форма: миндаль", callback_data: "filtermenu:shape" }]);
    expect(flat(kb)).toContainEqual({ text: "Сбросить фильтры", callback_data: "filterclear" });
  });
});

describe("optionsKeyboard", () => {
  const values = ["а", "б", "в", "г", "д", "е", "ж", "з", "и", "к"];

  it("первая страница: 8 значений, только ▶️, ✅ у выбранных", () => {
    const kb = optionsKeyboard({ field: "color", values, selected: ["б"], page: 0 });
    const optionRows = kb.inline_keyboard.slice(0, 8);
    expect(optionRows).toHaveLength(8);
    expect(optionRows[0]).toEqual([{ text: "а", callback_data: "filterset:color:0" }]);
    expect(optionRows[1]).toEqual([{ text: "✅ б", callback_data: "filterset:color:1" }]);
    expect(optionRows[7]).toEqual([{ text: "з", callback_data: "filterset:color:7" }]);
    expect(kb.inline_keyboard[8]).toEqual([{ text: "▶️", callback_data: "filtermenu:color:1" }]);
    expect(kb.inline_keyboard[9]).toEqual([{ text: "← К фильтрам", callback_data: "filters" }]);
  });

  it("вторая страница: остаток значений, ◀️ без ▶️, абсолютные индексы", () => {
    const kb = optionsKeyboard({ field: "color", values, selected: ["и"], page: 1 });
    expect(kb.inline_keyboard[0]).toEqual([{ text: "✅ и", callback_data: "filterset:color:8" }]);
    expect(kb.inline_keyboard[1]).toEqual([{ text: "к", callback_data: "filterset:color:9" }]);
    expect(kb.inline_keyboard[2]).toEqual([
      { text: "◀️", callback_data: "filtermenu:color:0" },
    ]);
    expect(kb.inline_keyboard[3]).toEqual([{ text: "← К фильтрам", callback_data: "filters" }]);
  });

  it("ровно 8 значений: навигации нет", () => {
    const kb = optionsKeyboard({ field: "shape", values: values.slice(0, 8), page: 0 });
    expect(kb.inline_keyboard).toHaveLength(9);
    expect(kb.inline_keyboard[8]).toEqual([{ text: "← К фильтрам", callback_data: "filters" }]);
  });
});

describe("designKeyboard", () => {
  it("избранное и возврат на страницу каталога", () => {
    expect(designKeyboard(3, false, 2).inline_keyboard).toEqual([
      [{ text: "⭐ В избранное", callback_data: "favorite:3:2" }],
      [{ text: "← К каталогу", callback_data: "catalog:2" }],
    ]);
    expect(designKeyboard(3, true, 0).inline_keyboard[0])
      .toEqual([{ text: "💔 Убрать из избранного", callback_data: "favorite:3:0" }]);
  });
});

describe("generationKeyboard", () => {
  it("без права генерации — две строки", () => {
    expect(generationKeyboard().inline_keyboard).toEqual([
      [{ text: "🧹 Очистить мудборд", callback_data: "generate:clear" }],
      [{ text: "🏠 Меню", callback_data: "menu" }],
    ]);
  });

  it("с правом генерации — три строки", () => {
    expect(generationKeyboard(true).inline_keyboard[0])
      .toEqual([{ text: "✨ Создать 3 AI-идеи", callback_data: "generate:run" }]);
  });
});

describe("supportCategoriesKeyboard", () => {
  it("пять строк в порядке источника", () => {
    expect(supportCategoriesKeyboard().inline_keyboard).toEqual([
      [{ text: "✨ Генерация", callback_data: "support:category:generation" }],
      [{ text: "📚 Каталог", callback_data: "support:category:catalog" }],
      [{ text: "💳 Оплата", callback_data: "support:category:payment" }],
      [{ text: "💬 Другое", callback_data: "support:category:other" }],
      [{ text: "🏠 Меню", callback_data: "menu" }],
    ]);
  });
});

describe("newsKeyboard", () => {
  it("одна ссылка на новостной канал", () => {
    expect(newsKeyboard().inline_keyboard).toEqual([
      [{ text: "📰 Подписаться на новости", url: "https://t.me/nailbotnews" }],
    ]);
  });
});

describe("formatRoleList", () => {
  it("пустой список", () => {
    expect(formatRoleList([])).toBe("👥 Текущие роли\n\nПользователи пока не зарегистрированы.");
  });

  it("группировка по ROLES с тремя видами label", () => {
    const result = formatRoleList([
      { user_id: 1, username: "", display_name: "Аноним", role: "пользователь" },
      { user_id: 2, username: "owner", display_name: "", role: "владелец" },
      { user_id: 3, username: "admin", display_name: "Админ Иван", role: "администратор" },
      { user_id: 4, username: "", display_name: "", role: "мастер" },
      { user_id: 5, username: "m2", display_name: "Маша", role: "мастер" },
    ]);
    expect(result).toBe([
      "👥 Текущие роли",
      "",
      "владелец:",
      "• @owner, ID 2",
      "",
      "администратор:",
      "• Админ Иван (@admin, ID 3)",
      "",
      "мастер:",
      "• ID 4",
      "• Маша (@m2, ID 5)",
      "",
      "пользователь:",
      "• Аноним, ID 1",
    ].join("\n"));
  });

  it("пустые секции не печатаются", () => {
    const result = formatRoleList([{ user_id: 9, username: "u", display_name: "U", role: "пользователь" }]);
    expect(result).not.toContain("владелец:");
    expect(result).not.toContain("мастер:");
    expect(result).toContain("пользователь:\n• U (@u, ID 9)");
  });
});

describe("formatFirstStartLog", () => {
  it("пустой журнал", () => {
    expect(formatFirstStartLog([])).toBe("Журнал первых запусков пока пуст.");
  });

  it("конвертация UTC → Европа/Москва (+3, без DST)", () => {
    const result = formatFirstStartLog([
      { user_id: 1, username: "ilya", display_name: "Илья", started_at: "2026-10-19 21:30:00" },
      { user_id: 2, username: "", display_name: "", started_at: "2026-01-01 10:00:00" },
    ]);
    expect(result).toBe([
      "👤 Первые запуски бота",
      "2026-10-20 00:30:00 · Илья (@ilya, ID 1)",
      "2026-01-01 13:00:00 · без имени (без username, ID 2)",
    ].join("\n"));
  });

  it("переход через конец года", () => {
    const result = formatFirstStartLog([
      { user_id: 3, username: "x", display_name: "X", started_at: "2025-12-31 22:00:00" },
    ]);
    expect(result).toContain("2026-01-01 01:00:00 · X (@x, ID 3)");
  });
});
