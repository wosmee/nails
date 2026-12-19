// Фаза 2 миграции ботов на CF (docs/MIGRATION-PLAN-CF.md): grammY-скелет
// вебхуков четырёх ботов. Маршруты /tg/<kind> принимают апдейты Telegram,
// /tg/bootstrap (под админ-ключом) ставит вебхуки и diagnostирует их,
// /tg/refresh-menu переотправляет меню с актуальным URL витрины.
// Прод-боты не трогаются: при TG_TEST_MODE="true" используются тестовые токены,
// а webhook ставится только тем ботам, чей токен задан.
//
// Уроки, зашитые в код:
// - ViTuCoin §37: bot.botInfo недоступен до init() — кэшируем botInfo после
//   первого init и передаём в конструктор (паттерн docs grammY для CF Workers).
// - ViTuCoin F-014: fail-closed — пустой/незаданный секрет не принимается.
// - Аудит NailMood: идемпотентность вебхуков через webhook_events
//   (UNIQUE(provider,id)), повторный апдейт не обрабатывается дважды.
// - §41: ошибка обработчика не должна ронять ответ в 500 — Telegram бесконечно
//   ретраил бы битый апдейт; пишем console.error и отвечаем 200.
import { Bot, webhookCallback } from "grammy";
import { registerMainHandlers, refreshUserMenu } from "./bot-main.js";
import { WEB_CATALOG_URL } from "./bot-ui.js";
import { registerMasterHandlers, registerSupportHandlers } from "./bot-review.js";
import { registerReceiptHandlers } from "./bot-receipt.js";

export const BOT_KINDS = ["main", "master", "support", "receipt"];

const TOKEN_ENV = {
  main: { test: "TEST_MAIN_BOT_TOKEN", prod: "TELEGRAM_BOT_TOKEN" },
  master: { test: "TEST_MASTER_BOT_TOKEN", prod: "MASTER_REVIEW_BOT_TOKEN" },
  support: { test: "TEST_SUPPORT_BOT_TOKEN", prod: "SUPPORT_REVIEW_BOT_TOKEN" },
  receipt: { test: "TEST_RECEIPT_BOT_TOKEN", prod: "RECEIPT_BOT_TOKEN" },
};

const BOT_LABELS = {
  main: "клиентский",
  master: "мастер-ревью",
  support: "сапорт-ревью",
  receipt: "чеки",
};

// Меню команд Telegram (кнопка «Меню» у поля ввода) для ботов: актуальные
// команды выдачи — /pkg и /sub (10.12.2026, длинные /grant_* остаются алиасами,
// но в меню не показываются как устаревшие). Клиентскому боту — только то, чем
// он реально пользуется (owner-команды /roles /news /starts не в меню: они для
// владельца и описаны в /roles). Инлайн-меню в чате остаётся.
export const BOT_COMMANDS = {
  main: [
    { command: "start", description: "Открыть меню NailMood" },
    { command: "menu", description: "Главное меню" },
    { command: "catalog", description: "Каталог дизайнов" },
    { command: "favorites", description: "Избранное" },
    { command: "ideas", description: "AI-генерация идей" },
    { command: "support", description: "Поддержка" },
  ],
  master: [
    { command: "start", description: "Заявки мастеров" },
    { command: "requests", description: "Список заявок" },
  ],
  support: [
    { command: "start", description: "Открытые обращения" },
    { command: "requests", description: "Список открытых обращений" },
    { command: "my", description: "Взятые мной в работу" },
    { command: "closed", description: "Закрытые мной" },
    { command: "cancel", description: "Отменить начатый ответ" },
    { command: "help", description: "Справка и порядок ответа" },
  ],
  receipt: [
    { command: "start", description: "Как отправить чек" },
    { command: "cancel", description: "Отменить отправку чека" },
  ],
};

// Кэш botInfo уровня isolate: getMe зовётся один раз на инстанс, а не на апдейт.
const botInfoCache = new Map();

// Кэш собранных ботов уровня isolate (перк 26.10): registerMainHandlers на
// каждый апдейт — это перевешивание ~20 обработчиков в свежие Map'ы grammY;
// на горячем пути (листание каталога) это лишние миллисекунды + мусор.
// deps меняются только между деплоями, внутри isolate они стабильны
// (env/executionCtx прокинуты через ctx.middleware — см. makeBot).
const botInstanceCache = new Map();

export function resetBotInfoCache() {
  botInfoCache.clear();
  botInstanceCache.clear();
}

const isTestMode = env => String(env?.TG_TEST_MODE || "") === "true";

function tokenFor(kind, env) {
  const names = TOKEN_ENV[kind];
  if (!names) return "";
  const name = isTestMode(env) ? names.test : names.prod;
  return String(env?.[name] || "").trim();
}

function webhookSecrets(env) {
  try {
    const parsed = JSON.parse(String(env?.TG_WEBHOOK_SECRETS || "null"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

const textResponse = (body, status) => new Response(body, { status });
const jsonResponse = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json" },
});

// Скелетное поведение (фаза 2) для ботов, которые ещё не портированы:
// подтверждение жизни и эхо. Все четыре бота портированы (main — фаза 3,
// master/support — фаза 4, receipt — фаза 3.5/порт 21.10); скелет сохранён
// как fallback на случай нового вида бота.
function registerSkeletonHandlers(bot, kind) {
  bot.command("start", ctx => ctx.reply(
    `NailMood (${BOT_LABELS[kind]}): бот работает на Cloudflare — скелет фазы 2 миграции. Полноценные команды появятся позже.`
  ));
  bot.command("ping", ctx => ctx.reply("pong"));
  bot.on("message:text", ctx => ctx.reply(`эхо: ${String(ctx.message.text).slice(0, 3500)}`));
}

function botInfoCacheKey(kind, token, env) {
  return `${kind}|${token}|${String(env?.TG_API_ROOT || "")}`;
}

export function makeBot(kind, env, executionCtx = null) {
  const token = tokenFor(kind, env);
  const apiRoot = String(env?.TG_API_ROOT || "");
  // Ключ кэшей: kind+token+apiRoot (F2-014) — при смене токена того же kind
  // в одном isolate (тесты гоняют test/prod режимы) подставился бы чужой
  // botInfo/инстанс, если ключировать только kind.
  const cacheKey = botInfoCacheKey(kind, token, env);
  const cached = botInstanceCache.get(cacheKey);
  if (cached && !executionCtx) return cached;
  if (cached && cached.executionCtx === executionCtx) return cached;
  if (cached) {
    // Смена executionCtx (новый запрос) — переустанавливаем middleware-контекст,
    // не пересобирая обработчиков.
    cached.executionCtx = executionCtx;
    return cached;
  }
  const botInfo = botInfoCache.get(cacheKey);
  const options = {};
  if (botInfo) options.botInfo = botInfo;
  // TG_API_ROOT: точка перенаправления Bot API (тесты / нестандартный прокси).
  if (apiRoot) options.client = { apiRoot };
  const bot = new Bot(token, Object.keys(options).length ? options : undefined);
  bot.executionCtx = executionCtx;
  bot.catch(err => {
    const message = err?.error instanceof Error ? err.error.message : String(err);
    console.error(`tg ${kind} handler error:`, message.slice(0, 300));
  });
  // executionCtx даёт обработчикам waitUntil для длинных операций (AI-генерация):
  // вебхук отвечает Telegram сразу, задача доживает после ответа.
  bot.use((ctx, next) => {
    ctx.executionCtx = bot.executionCtx;
    ctx.botEnv = env;
    return next();
  });
  const deps = { db: env?.DB, env, tokenFor };
  if (kind === "main") registerMainHandlers(bot, deps);
  else if (kind === "master") registerMasterHandlers(bot, deps);
  else if (kind === "support") registerSupportHandlers(bot, deps);
  else if (kind === "receipt") registerReceiptHandlers(bot, deps);
  else registerSkeletonHandlers(bot, kind);
  botInstanceCache.set(cacheKey, bot);
  return bot;
}

async function claimUpdate(db, kind, updateId) {
  // webhook_events UNIQUE(provider,id): INSERT OR IGNORE + changes==0 = дубль.
  // id включает kind: update_id у разных ботов независимы и могут совпадать.
  const result = await db.prepare(
    "INSERT OR IGNORE INTO webhook_events (id,provider,event_type,payload_json) VALUES (?,?,?,'{}')"
  ).bind(`tg:${kind}:${updateId}`, `tg:${kind}`, "update").run();
  return Number(result?.meta?.changes || 0) > 0;
}

async function bootstrap(request, env, url) {
  const adminKey = request.headers.get("X-Admin-Key");
  // F-014 fail-closed: пустой ключ или незаданная переменная — 403.
  if (!env?.TG_ADMIN_KEY || adminKey !== String(env.TG_ADMIN_KEY)) return textResponse("forbidden", 403);
  const secrets = webhookSecrets(env);
  if (!secrets) return jsonResponse({ error: "TG_WEBHOOK_SECRETS не задан или не JSON" }, 503);
  const results = {};
  for (const kind of BOT_KINDS) {
    const token = tokenFor(kind, env);
    if (!token) { results[kind] = { skipped: "нет токена" }; continue; }
    const secret = String(secrets[kind] || "");
    if (!secret) { results[kind] = { error: "нет секрета вебхука" }; continue; }
    try {
      const bot = makeBot(kind, env);
      await bot.init();
      botInfoCache.set(botInfoCacheKey(kind, token, env), bot.botInfo);
      const webhookUrl = `https://${url.hostname}/tg/${kind}`;
      await bot.api.setWebhook(webhookUrl, { secret_token: secret, drop_pending_updates: false });
      const info = await bot.api.getWebhookInfo();
      results[kind] = {
        username: bot.botInfo.username,
        webhook_url: webhookUrl,
        pending_update_count: info.pending_update_count,
        last_error_message: info.last_error_message || "",
        commands: [],
      };
      const commands = BOT_COMMANDS[kind];
      if (commands) {
        // Список команд — не критичная часть bootstrap: неудача не должна
        // помечать вебхук как ошибочный (setWebhook уже выполнен).
        try {
          await bot.api.setMyCommands(commands);
          results[kind].commands = commands.map(item => `/${item.command}`);
        } catch (error) {
          results[kind].commands_error = (error instanceof Error ? error.message : String(error)).slice(0, 200);
        }
      }
    } catch (error) {
      results[kind] = { error: (error instanceof Error ? error.message : String(error)).slice(0, 200) };
    }
  }
  return jsonResponse({ ok: true, mode: isTestMode(env) ? "test" : "prod", bots: results });
}

// Фаза 6 (cutover): снятие вебхуков. Перед переключением TG_TEST_MODE нужно
// убрать вебхуки тестовых ботов: апдейт тест-бота, обработанный прод-токеном,
// не только отвечает не от того бота, но и делит с продом ключ идемпотентности
// tg:<kind>:<update_id> — коллизия update_id проглотила бы легитимный апдейт.
// Тот же роут — механизм отката (mode:"prod" + deleteWebhook прод-ботов).
// Свежая кнопка меню после деплоя витрины (золотое правило, п.3): уже отправленные
// сообщения Telegram хранят старый WebAppInfo URL, поэтому одного деплоя Pages
// мало — владельцу надо переотправить меню с новым `?v=`. Роут под админ-ключом
// вызывает ту же refreshUserMenu, что и смена роли: гасит кнопки старого меню,
// шлёт новое и обновляет bot_menu_messages.
async function refreshMenu(request, env) {
  const adminKey = request.headers.get("X-Admin-Key");
  if (!env?.TG_ADMIN_KEY || adminKey !== String(env.TG_ADMIN_KEY)) return textResponse("forbidden", 403);
  let requested = null;
  try { requested = (await request.clone().json())?.user_id ?? null; } catch { /* пустое тело = владелец */ }
  const userId = Number(requested ?? env.ADMIN_TELEGRAM_USER_ID ?? 0);
  if (!Number.isSafeInteger(userId) || userId <= 0) return jsonResponse({ error: "user_id не задан" }, 400);
  const bot = makeBot("main", env);
  try {
    await refreshUserMenu(bot, env.DB, env, userId);
    return jsonResponse({ ok: true, user_id: userId, url: WEB_CATALOG_URL });
  } catch (error) {
    return jsonResponse({ error: (error instanceof Error ? error.message : String(error)).slice(0, 200) }, 502);
  }
}

async function teardown(request, env) {
  const adminKey = request.headers.get("X-Admin-Key");
  if (!env?.TG_ADMIN_KEY || adminKey !== String(env.TG_ADMIN_KEY)) return textResponse("forbidden", 403);
  let mode = "test";
  try { mode = (await request.clone().json())?.mode || "test"; } catch { /* пустое тело = test */ }
  if (mode !== "test" && mode !== "prod") return jsonResponse({ error: "mode должен быть test или prod" }, 400);
  const modeEnv = { ...env, TG_TEST_MODE: mode === "test" ? "true" : "false" };
  const results = {};
  for (const kind of BOT_KINDS) {
    const token = tokenFor(kind, modeEnv);
    if (!token) { results[kind] = { skipped: "нет токена" }; continue; }
    try {
      // Чистый Bot без обработчиков: deleteWebhook не требует getMe/botInfo.
      const bot = new Bot(token, env?.TG_API_ROOT ? { client: { apiRoot: String(env.TG_API_ROOT) } } : undefined);
      await bot.api.deleteWebhook({ drop_pending_updates: false });
      const info = await bot.api.getWebhookInfo();
      results[kind] = { deleted: true, webhook_url_after: info.url || "", pending_after: info.pending_update_count };
    } catch (error) {
      results[kind] = { error: (error instanceof Error ? error.message : String(error)).slice(0, 200) };
    }
  }
  return jsonResponse({ ok: true, mode, bots: results });
}

export async function handleBotRoute(request, env, url, executionCtx = null) {
  if (request.method !== "POST") return textResponse("method not allowed", 405);
  if (url.pathname === "/tg/bootstrap") return bootstrap(request, env, url);
  if (url.pathname === "/tg/refresh-menu") return refreshMenu(request, env);
  if (url.pathname === "/tg/teardown") return teardown(request, env);

  const kind = url.pathname.slice("/tg/".length);
  if (!BOT_KINDS.includes(kind)) return jsonResponse({ error: "not found" }, 404);

  const secrets = webhookSecrets(env);
  const expected = secrets ? String(secrets[kind] || "") : "";
  const presented = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!expected || presented !== expected) return textResponse("unauthorized", 401);

  if (!tokenFor(kind, env)) return textResponse("bot not configured", 503);

  let updateId = 0;
  try {
    updateId = Number((await request.clone().json())?.update_id || 0);
  } catch {
    return textResponse("bad update", 400);
  }
  if (updateId && !(await claimUpdate(env.DB, kind, updateId))) {
    return jsonResponse({ ok: true, skipped: true });
  }

  const bot = makeBot(kind, env, executionCtx);
  try {
    return await webhookCallback(bot, "cloudflare-mod")(request);
  } catch (error) {
    // 200, а не 500: иначе Telegram ретраит апдейт, который стабильно падает.
    console.error(`tg ${kind} webhook error:`, (error instanceof Error ? error.message : String(error)).slice(0, 300));
    return jsonResponse({ ok: true, handled: false });
  }
}

export const _internals = { tokenFor, webhookSecrets, BOT_LABELS };
