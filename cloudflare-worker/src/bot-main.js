// Клиентский бот NailMood на grammY (фаза 3 миграции, docs/MIGRATION-PLAN-CF.md).
// Порт app/bot.py: меню, каталог с фильтрами и пагинацией, избранное, карточка,
// поддержка, заявка мастера, owner-команды (роли, новости, гранты), AI-генерация
// через общий провайдер-слой src/ai.js (тот же, что /me/generations сайта).
//
// Не входит в фазу 3 (решения владельца 19.10): управление карточками
// (card:*, reanalyze:*) — после миграции остаются в админке. Загрузка фото
// (/upload, mastercard:*) портирована в фазе 3.5: оригиналы — D1 BLOB
// (media_blobs, миграция 0020), раздача — роут /img/:id, рендер webp новых
// загрузок не делаем (решение §6.6).
//
// Уроки, зашитые в код:
// - ViTuCoin §35: состояния диалогов в D1 (bot_states), запись состояния ДО
//   отправки кнопок следующего шага.
// - ViTuCoin §41: editMessageText сопровождается answerCallbackQuery с текстом.
// - Аудит F-N1-12: ответ на callback ровно один — не answer()ить до веток,
//   которые отвечают alert'ом.
// - Длинные операции (AI-генерация ~минуты) — через executionCtx.waitUntil:
//   вебхук отвечает Telegram сразу, тяжёлая часть доживает после ответа.
import { randomUUID } from "node:crypto";
import { GrammyError, InputFile } from "grammy";
import { loadState, saveState } from "./bot-state.js";
import {
  userRole, assignRole, listUsersWithRoles, ownerIdFromEnv, hasPermission,
  ROLE_MASTER, ROLE_USER,
} from "./bot-roles.js";
import {
  WEB_CATALOG_URL, workerApiUrl, CAPTION_LIMIT, FILTERS, OPTION_KEYS,
  formatDesign, truncateCaption, welcomeText, menuText, newsText, mdEscape,
  menuKeyboard, catalogKeyboard, favoritesKeyboard, filtersKeyboard,
  optionsKeyboard, generationKeyboard, supportCategoriesKeyboard, newsKeyboard,
  uploadKeyboard, masterDraftKeyboard, onboardingCancelKeyboard,
  formatRoleList, formatFirstStartLog,
} from "./bot-ui.js";
import { designPage, filterOptions, favoriteDesigns } from "./bot-catalog.js";
import { analyzeImage, IrrelevantImageError } from "./analyze.js";
import { toggleFavorite, isFavorite } from "./favorites.js";
import { generationRequest, generateImages, refundGeneration, todayUTC } from "./ai.js";
import { deliverGeneratedImages } from "./generation-delivery.js";
import { enforceRateLimit, internalGenerationGlobalLimit } from "./ratelimit.js";
import { reportCriticalEvent } from "./alerts.js";
import { PRODUCTS, PACKAGE_PRODUCTS, SUBSCRIPTION_PRODUCTS } from "./products.js";
import { hasActiveSubscription } from "./subscriptions.js";

const BOT = "main";
const SITE_ORIGIN = new URL(WEB_CATALOG_URL).origin;
const MASTER_GESTURES = ["👍", "✌️", "👌", "🫰", "🤘"];
const MAX_GENERATION_REFERENCES = 6;
const SUPPORT_CATEGORIES = new Set(["generation", "catalog", "payment", "other"]);
const SUPPORT_TEXT_LIMIT = 4096;
export const SUPPORT_CATEGORY_LABELS = { generation: "Генерация", catalog: "Каталог", payment: "Оплата", other: "Другое" };
const AI_PROGRESS_MESSAGE = "⏳ В процессе… AI создаёт идеи. Бот не завис — это не больше пяти минут.";

const newSeed = () => crypto.getRandomValues(new Uint32Array(1))[0];

// ---------- общие хелперы ----------

export async function ensureWebsiteUser(db, telegramId) {
  await db.prepare("INSERT OR IGNORE INTO users (id,telegram_id) VALUES (?,?)")
    .bind(randomUUID(), String(telegramId)).run();
  return db.prepare("SELECT id,telegram_id,role FROM users WHERE telegram_id=?").bind(String(telegramId)).first();
}

async function hasGenerationAccess(db, userPk) {
  const row = await db.prepare(
    "SELECT 1 FROM entitlements WHERE user_id=? AND generations_remaining>0 AND (expires_at IS NULL OR expires_at>datetime('now')) LIMIT 1"
  ).bind(userPk).first();
  return Boolean(row);
}

// Аналог _replace_with_text из bot.py: фото-карточку нельзя отредактировать в
// текст — удаляем и шлём заново; «message is not modified» гасим (F-N1-12:
// повторный клик по той же кнопке не должен падать в error-handler).
async function replaceWithText(ctx, text, keyboard, { parseMode } = {}) {
  const other = { reply_markup: keyboard };
  if (parseMode) other.parse_mode = parseMode;
  if (!ctx.callbackQuery) return ctx.reply(text, other);
  if (ctx.callbackQuery.message?.photo) {
    await ctx.deleteMessage().catch(() => {});
    return ctx.reply(text, other);
  }
  try {
    return await ctx.editMessageText(text, other);
  } catch (error) {
    if (error instanceof GrammyError && error.description?.includes("message is not modified")) return null;
    throw error;
  }
}

// Картинка карточки: webp с Pages (старый каталог) или /img/:id воркера
// (новые загрузки — D1 BLOB, image_path = "blob:<id>", фаза 3.5).
export function designImageUrl(row, env) {
  const blobMatch = /^blob:(\d+)$/.exec(String(row?.image_path || ""));
  return blobMatch ? `${workerApiUrl(env)}/img/${blobMatch[1]}` : `${SITE_ORIGIN}/images/${row.id}.webp`;
}

// Показ карточки: картинка по URL (Telegram сам скачивает),
// при ошибке загрузки фото — текстовый fallback. Из callback — предыдущее
// сообщение удаляется (фото в текст не редактируется).
async function sendCard(ctx, design, caption, text, keyboard) {
  if (ctx.callbackQuery) await ctx.deleteMessage().catch(() => {});
  try {
    await ctx.replyWithPhoto(designImageUrl(design, ctx.botEnv), {
      caption, parse_mode: "Markdown", reply_markup: keyboard,
    });
  } catch (error) {
    console.error("card photo failed, falling back to text", error?.message || error);
    await ctx.reply(text, { parse_mode: "Markdown", reply_markup: keyboard });
  }
}

async function recordMenuMessage(db, userId, chatId, messageId) {
  await db.prepare(
    "INSERT INTO bot_menu_messages (user_id,chat_id,message_id,updated_at) VALUES (?,?,?,datetime('now')) " +
    "ON CONFLICT(user_id) DO UPDATE SET chat_id=excluded.chat_id, message_id=excluded.message_id, updated_at=datetime('now')"
  ).bind(userId, chatId, messageId).run();
}

// refresh_user_menu из bot.py: гасим кнопки старого меню и присылаем новое
// (используется после смены роли другим пользователем).
export async function refreshUserMenu(bot, db, env, userId) {
  const saved = await db.prepare("SELECT chat_id,message_id FROM bot_menu_messages WHERE user_id=?").bind(userId).first();
  if (saved) {
    try { await bot.api.editMessageReplyMarkup(saved.chat_id, saved.message_id, undefined); } catch { /* меню могло быть удалено */ }
    await db.prepare("DELETE FROM bot_menu_messages WHERE user_id=?").bind(userId).run();
  }
  const role = await userRole(db, env, userId);
  const message = await bot.api.sendMessage(userId, menuText(), { parse_mode: "Markdown", reply_markup: menuKeyboard(role, env) });
  await recordMenuMessage(db, userId, message.chat.id, message.message_id);
}

// sync_website_role из bot.py: бот и сайт теперь один воркер — пишем users.role
// напрямую (remote_favorites.py исчезает как класс).
export async function syncWebsiteRole(db, telegramId, role) {
  const serverRole = role === ROLE_MASTER ? "master" : "user";
  await ensureWebsiteUser(db, telegramId);
  await db.prepare("UPDATE users SET role=? WHERE telegram_id=?").bind(serverRole, String(telegramId)).run();
}

// Уведомление модераторского бота (master/support review) через его токен:
// file_id, выданный другому боту, не работает, поэтому медиа сначала
// скачивается из Telegram основным ботом и перезаливается байтами.
// Как в review_bots.py: сначала медиа (без подписи), затем сообщение с
// текстом и кнопками — sendVideoNote caption не поддерживает.
// Отправка уведомления модераторскому боту. Медиа (file_id чужого бота не
// работает) отправляется первым, без подписи — как в review_bots.py; сам текст
// и кнопки идут отдельным sendMessage.
// tokenFor приходит через deps: bots.js уже импортирует этот модуль, поэтому
// обратный импорт tokenFor дал бы цикл.
export async function sendReviewNotification(deps, kind, { text, keyboard, file }) {
  const { env, tokenFor } = deps;
  const ownerId = ownerIdFromEnv(env);
  const token = tokenFor(kind, env);
  if (ownerId === null || !token) {
    throw new Error(`review bot ${kind} not configured`);
  }
  const apiRoot = String(env.TG_API_ROOT || "https://api.telegram.org");
  const fetcher = env.FETCH || fetch;
  if (file) {
    const form = new FormData();
    form.set("chat_id", String(ownerId));
    form.set(file.field, new Blob([file.bytes]), file.filename);
    const mediaResponse = await fetcher(`${apiRoot}/bot${token}/${file.method}`, { method: "POST", body: form });
    if (!mediaResponse.ok) throw new Error(`${file.method}(${kind}) failed: ${mediaResponse.status}`);
  }
  const response = await fetcher(`${apiRoot}/bot${token}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: ownerId, text, reply_markup: keyboard }),
  });
  if (!response.ok) throw new Error(`sendMessage(${kind}) failed: ${response.status}`);
  return response.json();
}

// Постановка уведомления в очередь повторов. Идемпотентна на уровне
// уникального индекса (kind,request_id) WHERE status='pending': повторная
// постановка той же заявки не создаёт дубль. Медиа в очередь НЕ кладём —
// байты не сериализуются в D1; повтор отправляет текст с кнопками.
export async function enqueueReviewNotification(db, kind, requestId, { text, keyboard }) {
  if (!db) return;
  const payload = JSON.stringify({ text: String(text || ""), keyboard: keyboard || null });
  await db.prepare(
    "INSERT OR IGNORE INTO notification_outbox (kind,request_id,payload_json) VALUES (?,?,?)"
  ).bind(kind, Number(requestId), payload).run();
}

async function notifyReviewBot(deps, kind, { text, keyboard, file, requestId }) {
  const { db } = deps;
  try {
    return await sendReviewNotification(deps, kind, { text, keyboard, file });
  } catch (error) {
    console.error(`review bot ${kind} notification failed, enqueued for retry`, error?.message || error);
    if (requestId) {
      try {
        await enqueueReviewNotification(db, kind, requestId, { text, keyboard });
      } catch (queueError) {
        console.error("notification outbox enqueue failed", queueError?.message || queueError);
      }
    }
    return null;
  }
}

export async function downloadTelegramFile(deps, fileId) {
  const { env, tokenFor } = deps;
  const token = tokenFor("main", env);
  const apiRoot = String(env.TG_API_ROOT || "https://api.telegram.org");
  const fetcher = env.FETCH || fetch;
  const info = await fetcher(`${apiRoot}/bot${token}/getFile`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ file_id: fileId }),
  });
  if (!info.ok) throw new Error(`getFile failed: ${info.status}`);
  const filePath = (await info.json())?.result?.file_path;
  if (!filePath) throw new Error("getFile returned no path");
  const response = await fetcher(`${apiRoot}/file/bot${token}/${filePath}`);
  if (!response.ok) throw new Error(`file download failed: ${response.status}`);
  return { bytes: new Uint8Array(await response.arrayBuffer()), filePath };
}

const MIME_BY_EXT = { png: "image/png", webp: "image/webp", jpg: "image/jpeg", jpeg: "image/jpeg" };

function bytesToDataUrl(bytes, mime) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 0x8000));
  return `data:${mime};base64,${btoa(binary)}`;
}

function displayName(user) {
  return [user.first_name, user.last_name].filter(Boolean).join(" ") || "";
}

// ---------- каталог ----------

async function showCatalog(ctx, deps, page, catalogKind, { freshSeed = false } = {}) {
  const { db, env } = deps;
  const userId = ctx.from.id;
  const state = await loadState(db, BOT, userId);
  state.catalogSeeds = state.catalogSeeds || {};
  // Сид обновляется ТОЛЬКО по явному входу в каталог (/catalog, catalog:0) —
  // как catalog_random_seed в bot.py. Иначе favorite-toggle на странице 0
  // перетасовывал колоду, и пользователь «терял» карточку (баг приёмки 20.10).
  let seedChanged = false;
  if (freshSeed || state.catalogSeeds[catalogKind] === undefined) {
    state.catalogSeeds[catalogKind] = newSeed();
    seedChanged = true;
  }
  // Запись состояния только при реальном изменении сида: листание страниц
  // больше не пишет в D1 (перк 26.10 — stateless-запросы дешевле).
  const stateWork = seedChanged ? saveState(db, BOT, userId, state) : null;

  const [pageResult, userPk, role] = await Promise.all([
    designPage(db, {
      catalogKind, page, filters: state.filters || {}, seed: state.catalogSeeds[catalogKind],
    }),
    ensureWebsiteUser(db, userId).then(u => u.id),
    userRole(db, env, userId),
  ]);
  if (stateWork) await stateWork;
  const { items, total } = pageResult;
  if (!items.length) {
    await replaceWithText(ctx, "По этим фильтрам пока ничего не найдено.", {
      inline_keyboard: [
        [{ text: "🔎 Изменить фильтры", callback_data: "filters" }],
        [{ text: "Сбросить", callback_data: "filterclear" }],
      ],
    });
    return;
  }
  const item = items[0];
  const suffix = `\n\n_${page + 1} из ${total}_`;
  const design = formatDesign(item);
  const caption = truncateCaption(design, CAPTION_LIMIT - suffix.length) + suffix;
  const favorite = await isFavorite(db, userPk, item.id);
  const keyboard = catalogKeyboard({
    page, total, hasFilters: Object.keys(state.filters || {}).length > 0,
    designId: item.id, favorite, catalogKind, role,
  });
  await sendCard(ctx, item, caption, design + suffix, keyboard);
}

async function showFavorites(ctx, deps, page) {
  const { db, env } = deps;
  const userId = ctx.from.id;
  const userPk = (await ensureWebsiteUser(db, userId)).id;
  const items = await favoriteDesigns(db, userPk);
  if (!items.length) {
    const role = await userRole(db, env, userId);
    await replaceWithText(ctx, "В избранном пока ничего нет.", menuKeyboard(role, ctx.botEnv));
    return;
  }
  const safePage = Math.max(0, Math.min(Number(page) || 0, items.length - 1));
  const item = items[safePage];
  const suffix = `\n\n_Избранное: ${safePage + 1} из ${items.length}_`;
  const design = formatDesign(item);
  const caption = truncateCaption(design, CAPTION_LIMIT - suffix.length) + suffix;
  const keyboard = favoritesKeyboard({ page: safePage, total: items.length, designId: item.id });
  await sendCard(ctx, item, caption, design + suffix, keyboard);
}

// ---------- поддержка ----------

export function supportIdentity(row) {
  const username = row.username ? `@${row.username}` : "без username";
  return `${row.display_name || "Без имени"} (${username}, ID ${row.user_id})`;
}

// support_request_text из review_bots.py (формат уведомления сапорт-боту).
export function supportRequestText(row) {
  const header = `🆘 Обращение #${row.id}\nТема: ${SUPPORT_CATEGORY_LABELS[row.category] || "Другое"}\nСтатус: ${row.status || "ожидает"}\nОт: ${supportIdentity(row)}\n\n`;
  let text = row.text;
  const budget = SUPPORT_TEXT_LIMIT - header.length - "…(обрезано)".length;
  if (header.length + text.length > SUPPORT_TEXT_LIMIT) text = `${text.slice(0, Math.max(0, budget))}…(обрезано)`;
  return header + text;
}

export function supportKeyboard(requestId, status = "ожидает") {
  const button = status === "ожидает"
    ? { text: "🟡 Взять в работу", callback_data: `support:take:${requestId}` }
    : { text: "✍️ Ответить и закрыть", callback_data: `support:reply:${requestId}` };
  return { inline_keyboard: [[button]] };
}

async function insertSupportRequest(db, user, text, category, attachmentPath = "") {
  const result = await db.prepare(
    "INSERT INTO bot_support_requests (user_id,username,display_name,text,category,attachment_path) VALUES (?,?,?,?,?,?)"
  ).bind(user.id, user.username || "", displayName(user), text, category, attachmentPath).run();
  // F2-015: «последняя строка пользователя» проигрывает гонку двух быстрых
  // обращений — last_row_id точен всегда; фолбэк оставлен для моков без meta.
  const rowId = Number(result?.meta?.last_row_id || 0);
  if (rowId > 0) return db.prepare("SELECT * FROM bot_support_requests WHERE id=?").bind(rowId).first();
  const row = await db.prepare("SELECT * FROM bot_support_requests WHERE user_id=? ORDER BY id DESC LIMIT 1")
    .bind(user.id).first();
  return row;
}

async function notifySupport(deps, row, file) {
  try {
    await notifyReviewBot(deps, "support", {
      text: supportRequestText(row),
      keyboard: supportKeyboard(row.id, row.status),
      file, requestId: row.id,
    });
  } catch (error) {
    console.error("Не удалось отправить обращение поддержки модератору", error?.message || error);
  }
}

// Импорт обращения с сайта (мини-апп → website_support_requests) в общую
// очередь поддержки. До 08.11 это делал Python-контур (website_support_sync_job
// в app/bot.py каждые 15 с); после его удаления обращения с сайта висели в
// pending и не доходили до сапорт-бота. Бот и сайт теперь один воркер —
// импорт прямой: bot_support_requests + уведомление сапорт-бота.
// Бросает исключение ТОЛЬКО если не создалась строка bot_support_requests.
// Провал уведомления глотается (как в notifySupport): строка уже в общей
// очереди, модераторы увидят её через /requests; повторный свип не должен
// дублировать обращение из-за мёртвого Telegram.
export async function importWebsiteSupportRequest(deps, row) {
  const { db } = deps;
  const identity = await db.prepare(
    "SELECT username, display_name FROM user_starts WHERE user_id=?"
  ).bind(Number(row.telegram_id)).first();
  const supportRow = await insertSupportRequest(db, {
    id: Number(row.telegram_id),
    username: identity?.username || "",
    first_name: identity?.display_name || "",
  }, row.text, row.category);
  if (!supportRow) throw new Error("failed to create bot_support_requests row");
  await notifySupport(deps, supportRow, null);
  return supportRow;
}

// ---------- заявка мастера ----------

async function notifyMasterRequest(deps, row, videoBytes) {
  try {
    await notifyReviewBot(deps, "master", {
      text: `🧑‍🎨 Заявка мастера #${row.id}\nОт: ${supportIdentity(row)}\nЖест: ${row.gesture}`,
      keyboard: { inline_keyboard: [[
        { text: "✅ Подтвердить", callback_data: `master:approve:${row.id}` },
        { text: "❌ Отклонить", callback_data: `master:reject:${row.id}` },
      ]] },
      file: videoBytes ? { method: "sendVideoNote", field: "video_note", filename: `request-${row.id}.mp4`, bytes: videoBytes, fields: {} } : null,
      requestId: row.id,
    });
  } catch (error) {
    console.error("Не удалось отправить заявку мастера модератору", error?.message || error);
  }
}

// ---------- AI-генерация ----------

async function listGenerationRefs(db, userId) {
  const { results } = await db.prepare(
    "SELECT id,file_id,caption FROM bot_media WHERE bot=? AND user_id=? AND kind='generation_ref' ORDER BY id"
  ).bind(BOT, userId).all();
  return results || [];
}

async function runGenerationBackground(bot, deps, info) {
  const { db, env, tokenFor } = deps;
  const { chatId, messageId, userId, role, preferences } = info;
  const fail = async (text) => {
    try {
      await bot.api.editMessageText(chatId, messageId, text, { reply_markup: menuKeyboard(role, env) });
    } catch (error) {
      console.error("Не удалось обновить сообщение генерации", error?.message || error);
    }
  };
  try {
    const refs = await listGenerationRefs(db, userId);
    if (!refs.length) return fail("Мудборд пуст — добавь хотя бы одно фото и попробуй снова.");
    const references = [];
    for (const ref of refs) {
      const { bytes, filePath } = await downloadTelegramFile(deps, ref.file_id);
      const ext = String(filePath.split(".").pop() || "").toLowerCase();
      const mime = MIME_BY_EXT[ext] || "image/jpeg";
      references.push({ type: mime, dataUrl: bytesToDataUrl(bytes, mime) });
    }
    const websiteUser = await ensureWebsiteUser(db, userId);
    const generation = await generationRequest(db, websiteUser, references);
    let images;
    try {
      images = await generateImages(env, references, preferences);
    } catch (error) {
      // refundGeneration из ai.js: статусный флип gated by changes() — повторный
      // возврат невозможен (F-005), cron воркера страхует зависшие running.
      await refundGeneration(db, generation);
      console.error("AI-генерация не удалась", error?.message || error);
      try { await reportCriticalEvent(db, env, "generation_failure"); } catch (alertError) { console.error("critical alert failed", alertError?.message || alertError); }
      return fail("⚠️ Генерация не удалась. Списанная генерация возвращена — попробуй ещё раз.");
    }
    await db.prepare("UPDATE generations SET status='succeeded',completed_at=datetime('now') WHERE id=?").bind(generation.id).run();
    // 02.12.2026: картинки приходят БАЙТАМИ (ai.js generateImages, tooken
    // b64_json) — deliverGeneratedImages отправляет их multipart'ом и держит
    // копию в media_blobs.
    await deliverGeneratedImages({
      db, env, token: tokenFor("main", env), apiRoot: env.TG_API_ROOT, chatId,
      images, generationId: generation.id,
    });
    // Состояние чистим после успеха: референсы больше не нужны.
    await db.prepare("DELETE FROM bot_media WHERE bot=? AND user_id=? AND kind='generation_ref'").bind(BOT, userId).run();
    const state = await loadState(db, BOT, userId);
    state.generationActive = false;
    state.generationPreferences = "";
    await saveState(db, BOT, userId, state);
    await bot.api.editMessageText(
      chatId, messageId,
      `Готово: ${images.length} AI-концепта по мудборду. Это идеи для вдохновения — мастер может адаптировать их под реальную технику.`,
      { reply_markup: menuKeyboard(role, env) },
    );
  } catch (error) {
    console.error("generation background failed", error?.message || error);
    await fail("⚠️ Не удалось запустить генерацию. Попробуй ещё раз.");
  }
}

// ---------- owner-гранты ----------

async function grantEntitlement(db, env, targetTelegramId, productId, grantedBy) {
  const product = PRODUCTS[productId];
  const target = await ensureWebsiteUser(db, targetTelegramId);
  // 19.12.2026 (решение владельца): одна активная подписка на пользователя.
  // /sub при живой подписке отвечает отказом, новая строка не создаётся.
  if (product.type === "subscription" && await hasActiveSubscription(db, target.id)) {
    throw new Error("У пользователя уже есть активная подписка — новая не выдаётся.");
  }
  const isSubscription = product.type === "subscription";
  const expires = product.durationDays === 3 ? "datetime('now','+3 days')" : "datetime('now','+30 days')";
  const entitlementId = randomUUID();
  // Та же вставка, что /internal/generation-entitlement (одна бухгалтерия).
  await db.prepare(
    `INSERT INTO entitlements (id,user_id,product_type,product_name,generations_total,generations_remaining,expires_at,daily_generations,allowance_date,source)
     VALUES (?,?,?,?,?,?,${expires},?,?,?)`
  ).bind(
    entitlementId, target.id, product.type, product.name, product.generations, product.generations,
    isSubscription ? product.generations : null, isSubscription ? todayUTC() : null, "manual",
  ).run();
  return { entitlementId, product };
}

// ---------- загрузка фото в каталог (фаза 3.5) ----------

// Порт receive_upload/begin_upload/finish_upload/cancel_upload и mastercard:*
// из app/bot.py. Оригиналы — D1 BLOB (media_blobs), image_path карточки =
// "blob:<media_blobs.id>", раздача — /img/:id. AI-разметка — analyze.js (порт
// VisionAnalyzer из importer.py); длинные вызовы провайдера живут в
// executionCtx.waitUntil, как генерация.

const MAX_BATCH_UPLOADS = 30;
// 21.12.2026: фото при отправке только сохраняется (blob + очередь разметки).
// AI-разметка пачки стартует по кнопке «Завершить загрузку» (решение
// владельца) и гоняется минутным кроном processMarkupQueue (index.js) с
// ограничением одновременности — провайдер (tooken gpt-6-luna) держит ~16
// одновременных запросов на ключ (дым-тест 21.12), а каждое фото = 2 запроса.
const AI_MARKUP_QUEUED = "⏳ Сохранено. Разметка AI начнётся после «✅ Завершить загрузку».";

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

const jsonList = value => JSON.stringify(Array.isArray(value) ? value : []);

// create_design из catalog.py: значения analyze.js уже нормализованы
// (normalizeShape/normalizeLength/normalizeMetadataTags в validateAnalysis).
async function insertUploadedDesign(db, { analysis, imageHash, imagePath, catalogKind, creatorId, creatorUsername }) {
  await db.prepare(
    `INSERT INTO designs (title,description,shape,length,colors,style,decor,materials,technique,design_types,
       image_path,source_type,status,ai_image_hash,ai_analyzed_at,ai_confidence,ai_review_status,
       creator_id,creator_username,catalog_kind)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    analysis.title, analysis.description, analysis.shape, analysis.length,
    jsonList(analysis.colors), analysis.style, jsonList(analysis.decor), jsonList(analysis.materials),
    jsonList(analysis.technique), jsonList(analysis.design_types),
    imagePath, "собственное фото", catalogKind === "мастера" ? "черновик" : "опубликован",
    imageHash, new Date().toISOString(), JSON.stringify(analysis.ai_confidence || {}),
    analysis.ai_review_status || "", creatorId, creatorUsername, catalogKind,
  ).run();
  return db.prepare("SELECT * FROM designs WHERE image_path=?").bind(imagePath).first();
}

// AI-разметка и создание карточки — фон (waitUntil): вебхук отвечает Telegram
// сразу, прогресс-сообщение редактируется по результату. Провал разметки или
// «не маникюр» — blob удаляется, карточка не создаётся (как unlink в Python).

// Пул моделей AI-разметки (распределение анализа по фото, 26.10.2026):
// каждое фото размечает ровно одна модель — детерминированное назначение
// (userId + номер фото в пакете) % размер пула, дубли исключены конструкцией
// и дедупом по ai_image_hash. Размер пула растёт с числом фото пакета.
// 19.12.2026: провайдер и модель сменил владелец — tooken.club, gpt-6-luna.
// Замер на 9 боевых фото (tmp/model-bench.cjs): luna 9/9 ~11с, deepseek-v4.1-
// flash-1214 2/9 (reasoning до 10К символов рвёт JSON на двух проходах, 78с).
// Ключ — секрет TOOKEN_ANALYZER_KEY (tooken-ключ Ильи), TOOKEN_ANALYZER_BASE_URL
// переопределяет прод-адрес в тестах с мок-сервером (как TG_API_ROOT).
const TOOKEN_ANALYZER_BASE_URL = "https://tooken.club/v1";

function analyzerPool(env) {
  const pool = [];
  const tookenKey = String(env?.TOOKEN_ANALYZER_KEY || "").trim();
  const tookenBaseUrl = String(env?.TOOKEN_ANALYZER_BASE_URL || TOOKEN_ANALYZER_BASE_URL).trim();
  if (tookenKey) {
    // Одна модель в пуле: распределение по фото вырождается в детерминированный
    // выбор, механизм пула и фолбэков не трогаем — владельцу проще вернуть
    // вторую модель, просто дописав в пул.
    pool.push({ model: "gpt-6-luna", baseUrl: tookenBaseUrl, apiKey: tookenKey, maxTokens: 4000, verifMaxTokens: 1000 });
  }
  return pool;
}

// Фото 1–4 → 1 модель, 5–14 → 2, 15–30 → 3 (position — 1-based номер фото в пакете).
export function analyzerPoolSize(position) {
  const n = Number(position) || 1;
  return n < 5 ? 1 : n < 15 ? 2 : 3;
}

// Разметка с распределением по пулу: назначение (userId + count) % size,
// фолбэк — остальные модели пула по порядку, начиная с назначенной.
// IrrelevantImageError — окончательный ответ («не маникюр»), не фолбэчим.
export async function analyzeWithPool(env, { bytes, mimeType, userId, count }) {
  const pool = analyzerPool(env);
  if (!pool.length) throw new Error("Для AI-разметки нужен секрет TOOKEN_ANALYZER_KEY (провайдер tooken.club, 19.12.2026)");
  const position = (Number(count) || 0) + 1;
  const size = Math.min(analyzerPoolSize(position), pool.length);
  const start = Math.abs((Number(userId) || 0) + (Number(count) || 0)) % size;
  const order = [...pool.slice(start, size), ...pool.slice(0, start), ...pool.slice(size)];
  let lastError = null;
  for (const candidate of order) {
    try {
      console.log(`AI-разметка: фото ${position}, модель ${candidate.model}`);
      return await analyzeImage(env, {
        bytes, mimeType,
        model: candidate.model, baseUrl: candidate.baseUrl, apiKey: candidate.apiKey,
        maxTokens: candidate.maxTokens, verifMaxTokens: candidate.verifMaxTokens,
      });
    } catch (error) {
      if (error instanceof IrrelevantImageError) throw error;
      lastError = error;
      console.error(`AI-разметка: модель ${candidate.model} не ответила, пробуем следующую`, error?.message || error);
    }
  }
  throw lastError || new Error("Пул AI-разметки пуст");
}

// Разметка ОДНОЙ строки очереди markup_queue (её запускает минутный крон
// processMarkupQueue). Логика = прежняя runUploadMarkup 1:1 (дедуп,
// IrrelevantImageError-отказ, критический алерт), но байты берём из
// media_blobs по blob_id, а результат фиксируется в markup_queue.
export async function processMarkupRow(bot, deps, row) {
  const { db, env } = deps;
  const finish = async (text, keyboard) => {
    try {
      await bot.api.editMessageText(row.chat_id, row.message_id, text, { reply_markup: keyboard, parse_mode: "Markdown" });
    } catch (error) {
      console.error("Не удалось обновить сообщение загрузки", error?.message || error);
    }
  };
  const discardBlob = async () => {
    try { await db.prepare("DELETE FROM media_blobs WHERE id=?").bind(row.blob_id).run(); } catch { /* уже удалён */ }
  };
  const markStatus = (status, errorText = "") => db.prepare(
    "UPDATE markup_queue SET status=?, last_error=?, completed_at=datetime('now') WHERE id=?"
  ).bind(status, String(errorText).slice(0, 300), row.id).run();
  // Ретрай: claim уже инкрементнул attempts, поэтому max_attempts достигнут,
  // когда attempts >= max_attempts. Строка вернётся в queued (крон повторит).
  const retryOrFail = async (error, userText) => {
    console.error("AI-разметка из очереди не удалась", row.id, error?.message || error);
    try { await reportCriticalEvent(db, env, "ai_markup_failure"); } catch (alertError) { console.error("critical alert failed", alertError?.message || alertError); }
    const dead = Number(row.attempts) >= Number(row.max_attempts);
    await db.prepare("UPDATE markup_queue SET status=?, last_error=?, completed_at=datetime('now') WHERE id=?")
      .bind(dead ? "failed" : "queued", String(error?.message || error).slice(0, 300), row.id).run();
    if (dead) {
      await discardBlob();
      return finish(`Не удалось обработать фото: ${String(error?.message || error).slice(0, 200)}`, uploadKeyboard());
    }
    return finish(userText, uploadKeyboard());
  };
  try {
    let analysis;
    try {
      analysis = await analyzeWithPool(env, {
        bytes: row.bytes, mimeType: row.mime_type || "image/jpeg",
        userId: row.user_id, count: Number(row.position) - 1,
      });
    } catch (error) {
      if (error instanceof IrrelevantImageError) {
        await markStatus("skipped", "не маникюр");
        await discardBlob();
        return finish(
          "🤖 AI не распознал маникюр на фото — карточка не создана, файл удалён. " +
          "Отправь снимок, где ногти видны крупно и чётко, либо другое фото.",
          uploadKeyboard(),
        );
      }
      // Любой сбой провайдера (429 queue_full / 5xx / сеть) — ретрай до
      // max_attempts. Перегрузка (429) не сжигает фото: вернём в queued.
      const quota = error?.name === "AIQuotaError" || /429|rate.?limit|queue_full/i.test(String(error?.message || error));
      return retryOrFail(error, quota
        ? "⚠️ Провайдер AI перегружен — фото вернётся в обработку автоматически."
        : "⚠️ Временный сбой AI — фото вернётся в обработку автоматически.");
    }
    const imageHash = await sha256Hex(row.bytes);
    // Дедуп по содержимому: гонка пакета могла создать карточку, пока строка
    // ждала провайдера (в Python то же проверял import_photo по ai_image_hash).
    const duplicate = await db.prepare("SELECT id FROM designs WHERE ai_image_hash=? AND image_path != ?")
      .bind(imageHash, `blob:${row.blob_id}`).first();
    if (duplicate) {
      await markStatus("skipped", "дубликат");
      await discardBlob();
      return finish("♻️ Такое же фото уже есть в каталоге — новый AI-запрос не выполнялся, копия удалена.", uploadKeyboard());
    }
    const catalogKind = row.catalog_kind === "мастера" ? "мастера" : "общий";
    const imagePath = `blob:${row.blob_id}`;
    const creatorId = catalogKind === "мастера" ? Number(row.user_id) : null;
    const creatorUsername = catalogKind === "мастера" && row.username ? `@${row.username}` : "";
    const card = await insertUploadedDesign(db, { analysis, imageHash, imagePath, catalogKind, creatorId, creatorUsername });
    await markStatus("done");
    if (catalogKind === "мастера") {
      // Черновик мастера: фото с подписью и кнопками публикации.
      try { await bot.api.deleteMessage(row.chat_id, row.message_id); } catch { /* могло быть удалено */ }
      const caption = truncateCaption(
        "📝 *Черновик для каталога мастеров*\n\n" + formatDesign(card) +
        "\n\nПроверь AI-описание. Можешь опубликовать его, либо нажать «Изменить описание» и отправить свой текст.",
        CAPTION_LIMIT,
      );
      await bot.api.sendPhoto(row.chat_id, new InputFile(row.bytes, `draft-${card.id}.jpg`), {
        caption, parse_mode: "Markdown", reply_markup: masterDraftKeyboard(card.id),
      });
      return;
    }
    return finish(
      `✅ Фото ${Number(row.position)} размечено и добавлено в каталог\n*${mdEscape(card.title)}*\n${mdEscape(card.description)}`,
      uploadKeyboard(),
    );
  } catch (error) {
    console.error("markup queue row failed", row.id, error?.message || error);
    const dead = Number(row.attempts) >= Number(row.max_attempts);
    await db.prepare("UPDATE markup_queue SET status=?, last_error=?, completed_at=datetime('now') WHERE id=?")
      .bind(dead ? "failed" : "queued", String(error?.message || error).slice(0, 300), row.id).run();
    if (dead) {
      await discardBlob();
      return finish("⚠️ Не удалось обработать фото. Попробуй загрузить его ещё раз.", uploadKeyboard());
    }
  }
}

// Постановка фото в очередь разметки при получении (вместо мгновенной
// waitUntil-разметки). Дедуп по содержимому — ДО blob: копия не хранится.
async function enqueueUploadMarkup(bot, ctx, deps, state, { catalogKind, count }) {
  const { db } = deps;
  const photo = ctx.message.photo?.[ctx.message.photo.length - 1];
  if (!photo) return;
  let bytes;
  try {
    bytes = (await downloadTelegramFile(deps, photo.file_id)).bytes;
  } catch (error) {
    await ctx.reply(`Не удалось обработать фото: ${String(error?.message || error).slice(0, 200)}`);
    return;
  }
  const imageHash = await sha256Hex(bytes);
  // Дедуп ДО дорогого AI-запроса (import_photo: копия не анализируется).
  const duplicate = await db.prepare("SELECT id FROM designs WHERE ai_image_hash=?").bind(imageHash).first();
  if (duplicate) {
    await ctx.reply("♻️ Такое же фото уже есть в каталоге — новый AI-запрос не выполнялся, копия удалена.", { reply_markup: uploadKeyboard() });
    return;
  }
  const inserted = await db.prepare(
    "INSERT INTO media_blobs (mime_type,data,size_bytes,file_name) VALUES (?,?,?,?)"
  ).bind("image/jpeg", bytes, bytes.length, `telegram_${ctx.from.id}.jpg`).run();
  const blobId = Number(inserted.meta?.last_row_id || 0);
  if (!blobId) {
    await ctx.reply("Не удалось сохранить фото. Попробуй ещё раз.");
    return;
  }
  await db.prepare(
    "INSERT INTO markup_queue (blob_id,catalog_kind,user_id,username,chat_id,message_id,position,image_hash) VALUES (?,?,?,?,?,?,?,?)"
  ).bind(blobId, catalogKind, ctx.from.id, ctx.from.username || "", ctx.chat.id, ctx.message.message_id, count + 1, imageHash).run();
  // Счётчик пакета ведём и в состоянии (лимит 30 и текст «фото N»).
  state.uploadCount = count + 1;
  await saveState(db, BOT, ctx.from.id, state);
  await ctx.reply(`${AI_MARKUP_QUEUED}\n📷 Фото ${count + 1}/${MAX_BATCH_UPLOADS} в пакете.`);
}

async function receiveUploadPhoto(bot, ctx, deps, state) {
  const { db, env } = deps;
  const userId = ctx.from.id;
  const role = await userRole(db, env, userId);
  if (!hasPermission(role, "catalog_upload")) return;
  const catalogKind = state.uploadKind === "мастера" ? "мастера" : "общий";
  const count = Number(state.uploadCount) || 0;
  if (count >= MAX_BATCH_UPLOADS) {
    await ctx.reply(`Лимит одного пакета — ${MAX_BATCH_UPLOADS} фото. Нажми «Завершить загрузку».`, { reply_markup: uploadKeyboard() });
    return;
  }
  // 21.12.2026: фото при отправке только сохраняется и становится в очередь;
  // AI-разметка пачки стартует по «Завершить загрузку» (минутный крон).
  await enqueueUploadMarkup(bot, ctx, deps, state, { catalogKind, count });
}

// ---------- онбординг мастера (v2.0) ----------

const MASTER_ONBOARDING_HINTS = {
  name: "👤 Шаг 1 из 3. Как тебя зовут? Это имя увидят клиенты в каталоге работ.",
  city: "🌆 Шаг 2 из 3. В каком городе ты работаешь? Город увидят клиенты рядом с твоим именем.",
  avatar: "📸 Шаг 3 из 3. Отправь фото-аватар: портрет или логотип студии.",
};

export function masterOnboardingPrompt(step) {
  return MASTER_ONBOARDING_HINTS[step] || MASTER_ONBOARDING_HINTS.name;
}

// Уведомление владельцу о новом профиле мастера: аватар (байтами — file_id
// основного бота чужому боту не годится) и карточка с данными. Основной бот шлёт
// владельцу напрямую: это не модераторская очередь, а просто «пришёл новый мастер».
async function notifyAdminMasterProfile(deps, bot, profile, avatarBytes) {
  const { env } = deps;
  const ownerId = ownerIdFromEnv(env);
  if (ownerId === null) return;
  try {
    await bot.api.sendPhoto(ownerId, new InputFile(avatarBytes, `master-${profile.user_id}.jpg`), {
      caption: `🧑‍🎨 Новый профиль мастера\n\nИмя: ${profile.name}\nГород: ${profile.city}\nID: ${profile.user_id}${profile.username ? `\n@${profile.username}` : ""}`,
    });
  } catch (error) {
    console.error("Не удалось отправить профиль мастера владельцу", error?.message || error);
  }
}

// Завершение онбординга: фото-аватар → байты в media_blobs (для витрины, /img/:id)
// → upsert masters_profile по user_id → сброс состояния → уведомление админа →
// подтверждение мастеру. Идемпотентно: повторный онбординг перезаписывает профиль.
async function finishMasterOnboarding(bot, ctx, deps, state, fileId) {
  const { db } = deps;
  const userId = ctx.from.id;
  const onboarding = state.masterOnboarding || {};
  if (!onboarding.name || !onboarding.city) {
    delete state.masterOnboarding;
    await saveState(db, BOT, userId, state);
    await ctx.reply("Профиль не заполнен: не хватает имени или города. Начни заново из меню «Профиль мастера».");
    return;
  }
  let avatarBytes = null;
  try {
    avatarBytes = (await downloadTelegramFile(deps, fileId)).bytes;
  } catch (error) {
    console.error("Не удалось скачать аватар мастера", error?.message || error);
    await ctx.reply("Не удалось загрузить фото. Отправь аватар ещё раз.", { reply_markup: onboardingCancelKeyboard() });
    return;
  }
  const username = ctx.from.username || "";
  // Аватар для витрины: отдельный BLOB (media_blobs), раздача /img/:id.
  // file_id Telegram витрине не годится (только тот же бот может отдать файл).
  const avatarInsert = await db.prepare(
    "INSERT INTO media_blobs (mime_type,data,size_bytes,file_name) VALUES (?,?,?,?)"
  ).bind("image/jpeg", avatarBytes, avatarBytes.length, `master_avatar_${userId}.jpg`).run();
  const avatarBlobId = Number(avatarInsert.meta?.last_row_id || 0);
  await db.prepare(
    "INSERT INTO masters_profile (user_id,name,city,avatar_file_id,avatar_blob_id,status,updated_at) VALUES (?,?,?,?,?,'ожидает',datetime('now')) " +
    "ON CONFLICT(user_id) DO UPDATE SET name=excluded.name, city=excluded.city, avatar_file_id=excluded.avatar_file_id, avatar_blob_id=excluded.avatar_blob_id, status=excluded.status, updated_at=datetime('now')"
  ).bind(userId, onboarding.name, onboarding.city, fileId, avatarBlobId).run();
  delete state.masterOnboarding;
  await saveState(db, BOT, userId, state);
  const profile = { user_id: userId, username, name: onboarding.name, city: onboarding.city };
  if (avatarBytes) await notifyAdminMasterProfile(deps, bot, profile, avatarBytes);
  const role = await userRole(db, deps.env, userId);
  await ctx.reply(
    `✅ Профиль мастера сохранён!\nИмя: ${onboarding.name}\nГород: ${onboarding.city}\n\n` +
    "Клиенты увидят твоё имя и город рядом с твоими работами в каталоге.",
    { reply_markup: menuKeyboard(role, ctx.botEnv) },
  );
}

// ---------- регистрация обработчиков ----------

export function registerMainHandlers(bot, deps) {
  const { db, env } = deps;

  const stateOf = ctx => loadState(db, BOT, ctx.from.id);

  // Фоторежимы (генерация мудборда и загрузка каталога) взаимоисключающие.
  // Баг 26.10.2026: generationActive гасился только после generate:run, а
  // состояние в D1 персистентное — залипший флаг перехватывал ВСЕ фото в
  // референсы, даже при активном /upload (ветка генерации проверяется раньше).
  // В Python-версии user_data обнулялась перезапуском бота и баг не всплывал.
  const exitPhotoModes = state => {
    state.generationActive = false;
    delete state.uploadActive; delete state.uploadKind; delete state.uploadCount;
    return state;
  };

  // ----- команды -----

  bot.command("start", async ctx => {
    const user = ctx.from;
    const inserted = await db.prepare(
      "INSERT OR IGNORE INTO user_starts (user_id,username,display_name) VALUES (?,?,?)"
    ).bind(user.id, user.username || "", displayName(user)).run();
    const isNew = Number(inserted.meta?.changes || 0) > 0;
    // /start возвращает в главное меню — залипшие фоторежимы гасим.
    const startState = await stateOf(ctx);
    exitPhotoModes(startState);
    await saveState(db, BOT, user.id, startState);
    const role = await userRole(db, env, user.id);
    const menu = await ctx.reply(welcomeText(), { parse_mode: "Markdown", reply_markup: menuKeyboard(role, ctx.botEnv) });
    await recordMenuMessage(db, user.id, menu.chat.id, menu.message_id);
    if (isNew) {
      // Новому пользователю — приглашение в новостной канал (send_news_once).
      try {
        const delivered = await db.prepare(
          "INSERT INTO news_deliveries (user_id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM news_deliveries WHERE user_id=?)"
        ).bind(user.id, user.id).run();
        if (Number(delivered.meta?.changes || 0) > 0) {
          await bot.api.sendMessage(user.id, newsText(), { reply_markup: newsKeyboard() });
        }
      } catch (error) {
        console.error("Не удалось отправить новостной канал новому пользователю", error?.message || error);
      }
    }
  });

  bot.command("menu", async ctx => {
    const state = await stateOf(ctx);
    // Онбординг мастера (v2.0): текстовые шаги обрабатываются в message:text,
    // /menu во время онбординга только напоминает текущий шаг.
    if (state.masterOnboarding) {
      await ctx.reply(masterOnboardingPrompt(state.masterOnboarding.step));
      return;
    }
    exitPhotoModes(state);
    await saveState(db, BOT, ctx.from.id, state);
    const role = await userRole(db, env, ctx.from.id);
    const menu = await ctx.reply(menuText(), { parse_mode: "Markdown", reply_markup: menuKeyboard(role, ctx.botEnv) });
    await recordMenuMessage(db, ctx.from.id, menu.chat.id, menu.message_id);
  });

  bot.command("catalog", ctx => showCatalog(ctx, deps, 0, "общий", { freshSeed: true }));
  bot.command("favorites", ctx => showFavorites(ctx, deps, 0));

  // /upload (фаза 3.5): пакетная загрузка фото в общий каталог.
  bot.command("upload", async ctx => {
    const role = await userRole(db, env, ctx.from.id);
    if (!hasPermission(role, "catalog_upload")) {
      await ctx.reply("Добавлять фото могут только владелец, администратор или мастер.", { reply_markup: menuKeyboard(role, ctx.botEnv) });
      return;
    }
    const state = await stateOf(ctx);
    state.generationActive = false; // фоторежимы взаимоисключающие
    state.uploadActive = true;
    state.uploadKind = "общий";
    state.uploadCount = 0;
    await saveState(db, BOT, ctx.from.id, state);
    await ctx.reply(
      "Отправь до 30 фото — по одному или альбомом. Фото сохранятся, а AI-разметка " +
      "запустится, когда нажмёшь «✅ Завершить загрузку».",
      { reply_markup: uploadKeyboard() },
    );
  });

  bot.command("support", async ctx => {
    const state = await stateOf(ctx);
    delete state.supportCategory;
    await saveState(db, BOT, ctx.from.id, state);
    await ctx.reply("Выбери тему обращения.", { reply_markup: supportCategoriesKeyboard() });
  });

  bot.command("ideas", async ctx => {
    const userId = ctx.from.id;
    const userPk = (await ensureWebsiteUser(db, userId)).id;
    if (!await hasGenerationAccess(db, userPk)) {
      await ctx.reply(`Для AI-генерации нужен активный пакет или подписка. Оформи их на сайте: ${WEB_CATALOG_URL}`);
      return;
    }
    const state = await stateOf(ctx);
    exitPhotoModes(state);
    state.generationActive = true;
    state.generationPreferences = "";
    await db.prepare("DELETE FROM bot_media WHERE bot=? AND user_id=? AND kind='generation_ref'").bind(BOT, userId).run();
    await saveState(db, BOT, userId, state);
    await ctx.reply(
      "Отправь от 1 до 6 фото: это могут быть ногти, палитры, одежда, интерьеры или любой мудборд вайба. " +
      "Можно добавить пожелание в подписи к фото. Когда закончишь — нажми «Создать 3 AI-идеи».\n\n" +
      `Пакет или подписку для генераций можно оформить только на сайте: ${WEB_CATALOG_URL}`,
      { reply_markup: generationKeyboard() },
    );
  });

  // ----- owner-команды -----

  const ownerOnly = async ctx => {
    if (await userRole(db, env, ctx.from.id) === "владелец") return true;
    await ctx.reply("Эта команда доступна только владельцу.");
    return false;
  };

  // /roles (20.12.2026): команда оставлена владельцу (текст-шпаргалка по
  // /setrole//rolelist//removerole), кнопка из меню убрана — роли правятся в
  // админке. Не удалять вместе с кнопкой: owner-команды /setrole и т.д. живы.
  bot.command("roles", async ctx => {
    if (!await ownerOnly(ctx)) return;
    await ctx.reply(
      "👥 Управление ролями\n\n" +
      "Текущие роли: владелец, администратор, мастер, пользователь.\n\n" +
      "Чтобы назначить роль, отправь:\n`/setrole ID_пользователя роль`\n\n" +
      "Пример: `/setrole 123456789 мастер`\n\n" +
      "Посмотреть текущие роли: `/rolelist`\n" +
      "Снять роль и вернуть обычного пользователя: `/removerole ID_пользователя`",
      { parse_mode: "Markdown", reply_markup: menuKeyboard("владелец", ctx.botEnv) },
    );
  });

  bot.command("rolelist", async ctx => {
    if (!await ownerOnly(ctx)) return;
    const entries = await listUsersWithRoles(db, env);
    await ctx.reply(formatRoleList(entries));
  });

  bot.command("setrole", async ctx => {
    if (!await ownerOnly(ctx)) return;
    const parts = String(ctx.message.text || "").trim().split(/\s+/);
    const targetId = Number(parts[1]);
    const role = parts.slice(2).join(" ").trim().toLowerCase();
    if (!Number.isSafeInteger(targetId) || !role) {
      await ctx.reply("Формат: `/setrole ID_пользователя роль`", { parse_mode: "Markdown" });
      return;
    }
    try {
      const assigned = await assignRole(db, targetId, role, ctx.from.id, env);
      await syncWebsiteRole(db, targetId, assigned);
      await refreshUserMenu(bot, db, env, targetId);
      await ctx.reply(`✅ Пользователю ${targetId} назначена роль: ${assigned}.`, { reply_markup: menuKeyboard("владелец", ctx.botEnv) });
    } catch (error) {
      await ctx.reply(String(error?.message || error));
    }
  });

  bot.command("removerole", async ctx => {
    if (!await ownerOnly(ctx)) return;
    const parts = String(ctx.message.text || "").trim().split(/\s+/);
    const targetId = Number(parts[1]);
    if (!Number.isSafeInteger(targetId)) {
      await ctx.reply("Формат: `/removerole ID_пользователя`", { parse_mode: "Markdown" });
      return;
    }
    try {
      await assignRole(db, targetId, ROLE_USER, ctx.from.id, env);
      await syncWebsiteRole(db, targetId, ROLE_USER);
      await refreshUserMenu(bot, db, env, targetId);
      await ctx.reply(`✅ Роль у пользователя ${targetId} снята: теперь обычный пользователь.`, { reply_markup: menuKeyboard("владелец", ctx.botEnv) });
    } catch (error) {
      await ctx.reply(String(error?.message || error));
    }
  });

  bot.command("news", async ctx => {
    if (!await ownerOnly(ctx)) return;
    // /news <текст> — broadcast владельца всем АКТИВНЫМ пользователям
    // (решение Ильи 26.10: он считал /news рассылкой инфы от админа — так оно
    // и станет). Без текста — прежняя семантика: одноразовое приглашение в
    // новостной канал тем, кто его ещё не получал (send_news_once из bot.py).
    const broadcastText = String(ctx.message.text || "").split(/\s+/).slice(1).join(" ").trim();
    if (broadcastText) {
      const { results } = await db.prepare("SELECT user_id FROM user_starts ORDER BY user_id").all();
      let sent = 0;
      let failed = 0;
      let blocked = 0;
      // Волна оптимизаций 21.12: последовательный await на каждого юзера
      // растягивал рассылку на сотни сетевых задержек (CPU-лимит воркера).
      // Пачки по 10 параллельных отправок — тот же порядок вызовов Telegram
      // (~30 msg/s на бот), счётчики и обработка 403 не изменились.
      const rows = results || [];
      for (let index = 0; index < rows.length; index += 10) {
        const outcomes = await Promise.all(rows.slice(index, index + 10).map(async row => {
          try {
            await bot.api.sendMessage(row.user_id, `📢 ${broadcastText}`);
            return { ok: true };
          } catch (error) {
            const message = String(error?.message || error);
            if (message.includes("bot was blocked by the user")) return { ok: false, blocked: true };
            console.error(`Не удалось разослать новость пользователю ${row.user_id}`, message);
            return { ok: false, blocked: false };
          }
        }));
        for (const outcome of outcomes) {
          if (outcome.ok) sent += 1;
          else if (outcome.blocked) blocked += 1;
          else failed += 1;
        }
      }
      await ctx.reply(`📢 Рассылка: доставлено ${sent}, не доставлено ${failed}, заблокировали бота ${blocked}.`);
      return;
    }
    const { results } = await db.prepare(
      "SELECT user_id FROM user_starts WHERE user_id NOT IN (SELECT user_id FROM news_deliveries) ORDER BY user_id"
    ).all();
    let sent = 0;
    let failed = 0;
    for (const row of results || []) {
      try {
        await bot.api.sendMessage(row.user_id, newsText(), { reply_markup: newsKeyboard() });
        await db.prepare("INSERT OR IGNORE INTO news_deliveries (user_id) VALUES (?)").bind(row.user_id).run();
        sent += 1;
      } catch (error) {
        failed += 1;
        // Заблокировавшие бота не получат рассылку никогда — фиксируем их
        // в news_deliveries, чтобы /news не долбил Telegram 403-ми при каждом
        // вызове (живая приёмка 26.10: 5 мёртвых юзеров из августа ретраились
        // бесконечно).
        if (String(error?.message || error).includes("bot was blocked by the user")) {
          await db.prepare("INSERT OR IGNORE INTO news_deliveries (user_id) VALUES (?)").bind(row.user_id).run();
          failed -= 1;
          console.log(`news: пользователь ${row.user_id} заблокировал бота — исключён из рассылки`);
        } else {
          console.error(`Не удалось отправить новостной канал пользователю ${row.user_id}`, error?.message || error);
        }
      }
    }
    await ctx.reply(`📰 Приглашение в новостной канал: отправлено ${sent}, не доставлено ${failed}.`);
  });

  bot.command("starts", async ctx => {
    if (!await ownerOnly(ctx)) return;
    const { results } = await db.prepare(
      "SELECT user_id,username,display_name,started_at FROM user_starts ORDER BY started_at DESC, user_id DESC"
    ).all();
    await ctx.reply(formatFirstStartLog(results || []));
  });

  // 10.12.2026: короткие команды выдачи (/pkg, /sub) по просьбе владельца.
  // Длинные /grant_package и /grant_subscription остаются алиасами — старые
  // привычки и записанные инструкции продолжают работать.
  const grantPackage = async ctx => {
    if (!await ownerOnly(ctx)) return;
    const parts = String(ctx.message.text || "").trim().split(/\s+/);
    const targetId = Number(parts[1]);
    const name = parts.slice(2).join(" ").trim();
    const productId = PACKAGE_PRODUCTS[name];
    if (!Number.isSafeInteger(targetId) || !productId) {
      await ctx.reply(`Формат: /pkg ID_пользователя Старт\nДоступно: ${Object.keys(PACKAGE_PRODUCTS).join(", ")}`);
      return;
    }
    const { product } = await grantEntitlement(db, env, targetId, productId, ctx.from.id);
    await ctx.reply(`✅ Пользователю ${targetId} выдан пакет «${product.name}».`);
    await bot.api.sendMessage(targetId, `🎁 Тебе вручную выдан пакет «${product.name}» — ${product.generations} генераций.`)
      .catch(error => console.error("Не удалось уведомить пользователя о пакете", error?.message || error));
  };

  const grantSubscription = async ctx => {
    if (!await ownerOnly(ctx)) return;
    const parts = String(ctx.message.text || "").trim().split(/\s+/);
    const targetId = Number(parts[1]);
    const name = parts.slice(2).join(" ").trim();
    const productId = SUBSCRIPTION_PRODUCTS[name];
    if (!Number.isSafeInteger(targetId) || !productId) {
      await ctx.reply(`Формат: /sub ID_пользователя Start\nДоступно: ${Object.keys(SUBSCRIPTION_PRODUCTS).join(", ")}`);
      return;
    }
    try {
      const { product } = await grantEntitlement(db, env, targetId, productId, ctx.from.id);
      await ctx.reply(`✅ Пользователю ${targetId} выдана подписка «${product.name}» на 30 дней.`);
      await bot.api.sendMessage(targetId, `🎁 Тебе вручную выдана подписка «${product.name}» на 30 дней — ${product.generations} генераций в день.`)
        .catch(error => console.error("Не удалось уведомить пользователя о подписке", error?.message || error));
    } catch (error) {
      // 19.12.2026: вторая активная подписка не выдаётся (hasActiveSubscription).
      await ctx.reply(String(error?.message || error));
    }
  };

  bot.command("pkg", grantPackage);
  bot.command("grant_package", grantPackage);
  bot.command("sub", grantSubscription);
  bot.command("grant_subscription", grantSubscription);

  // ----- callback'и -----

  bot.callbackQuery("menu", async ctx => {
    const state = await stateOf(ctx);
    delete state.supportCategory;
    exitPhotoModes(state); // «🏠 Меню»/«🏠 Отмена» — выход из режимов фото
    const role = userRole(db, env, ctx.from.id);
    const [, saved] = await Promise.all([saveState(db, BOT, ctx.from.id, state), role]);
    const work = replaceWithText(ctx, menuText(), menuKeyboard(saved, ctx.botEnv), { parseMode: "Markdown" });
    await Promise.all([ctx.answerCallbackQuery(), work]);
  });

  bot.callbackQuery(/^catalog:(\d+)$/, async ctx => {
    const page = Number(ctx.match[1]);
    // answerCallbackQuery не зависит от показа карточки — гоняем параллельно:
    // спиннер кнопки гаснет сразу, карточка рендерится по готовности (перк 26.10).
    const work = showCatalog(ctx, deps, page, "общий", { freshSeed: page === 0 });
    await Promise.all([ctx.answerCallbackQuery(), work]);
  });

  bot.callbackQuery(/^masters:(\d+)$/, async ctx => {
    const page = Number(ctx.match[1]);
    const work = showCatalog(ctx, deps, page, "мастера", { freshSeed: page === 0 });
    await Promise.all([ctx.answerCallbackQuery(), work]);
  });

  bot.callbackQuery("favorites", async ctx => {
    const work = showFavorites(ctx, deps, 0);
    await Promise.all([ctx.answerCallbackQuery(), work]);
  });

  bot.callbackQuery(/^favorites:(\d+)$/, async ctx => {
    const work = showFavorites(ctx, deps, Number(ctx.match[1]));
    await Promise.all([ctx.answerCallbackQuery(), work]);
  });

  bot.callbackQuery(/^favorite:(\d+):(-?\d+)$/, async ctx => {
    const designId = Number(ctx.match[1]);
    const page = Number(ctx.match[2]);
    const userPk = (await ensureWebsiteUser(db, ctx.from.id)).id;
    const result = await toggleFavorite(db, userPk, designId);
    // Текущий экран — избранное, если на нём есть его навигация/кнопка выхода
    // (в bot.py проверка по callback_data «favorites:»; одиночная карточка
    // избранного без навигации опознаётся по кнопке выхода).
    const buttons = (ctx.callbackQuery.message?.reply_markup?.inline_keyboard || []).flat();
    const inFavorites = buttons.some(b => String(b.callback_data || "").startsWith("favorites:") || b.text === "🏠 Выйти из избранного");
    await ctx.answerCallbackQuery(result.favorite ? "Добавлено в избранное" : "Убрано из избранного");
    if (inFavorites) await showFavorites(ctx, deps, page);
    else await showCatalog(ctx, deps, page, "общий");
  });

  bot.callbackQuery("filters", async ctx => {
    await ctx.answerCallbackQuery();
    const state = await stateOf(ctx);
    await replaceWithText(ctx, "Выбери независимый фильтр:", filtersKeyboard(state.filters || {}));
  });

  bot.callbackQuery("filterclear", async ctx => {
    await ctx.answerCallbackQuery();
    const state = await stateOf(ctx);
    state.filters = {};
    await saveState(db, BOT, ctx.from.id, state);
    await replaceWithText(ctx, "Выбери независимый фильтр:", filtersKeyboard({}));
  });

  bot.callbackQuery(/^filtermenu:([a-z_]+)(?::(\d+))?$/, async ctx => {
    await ctx.answerCallbackQuery();
    const field = ctx.match[1];
    const page = Number(ctx.match[2] || 0);
    if (!FILTERS.some(([key]) => key === field)) return;
    const state = await stateOf(ctx);
    const options = await filterOptions(db);
    const values = options[OPTION_KEYS[field] || field] || [];
    let selected = (state.filters || {})[field] ?? [];
    if (!Array.isArray(selected)) selected = [selected];
    const label = FILTERS.find(([key]) => key === field)[1];
    await replaceWithText(ctx, `Выбери один или несколько: ${label}`, optionsKeyboard({ field, values, selected, page }));
  });

  bot.callbackQuery(/^filterset:([a-z_]+):(\d+)$/, async ctx => {
    await ctx.answerCallbackQuery();
    const field = ctx.match[1];
    const index = Number(ctx.match[2]);
    if (!FILTERS.some(([key]) => key === field)) return;
    const state = await stateOf(ctx);
    const options = await filterOptions(db);
    const values = options[OPTION_KEYS[field] || field] || [];
    const value = values[index];
    if (value === undefined) {
      await ctx.answerCallbackQuery({ text: "Список значений устарел — открой фильтр заново.", show_alert: true });
      return;
    }
    state.filters = state.filters || {};
    let selected = state.filters[field] ?? [];
    if (!Array.isArray(selected)) selected = [selected];
    selected = selected.includes(value) ? selected.filter(v => v !== value) : [...selected, value];
    if (selected.length) state.filters[field] = selected;
    else delete state.filters[field];
    // Состояние сохраняем ДО перерисовки кнопок (урок ViTuCoin §35/§38).
    await saveState(db, BOT, ctx.from.id, state);
    const label = FILTERS.find(([key]) => key === field)[1];
    await replaceWithText(ctx, `Выбери один или несколько: ${label}`, optionsKeyboard({ field, values, selected }));
  });

  // ----- поддержка -----

  bot.callbackQuery("support:start", async ctx => {
    await ctx.answerCallbackQuery();
    const state = await stateOf(ctx);
    delete state.supportCategory;
    await saveState(db, BOT, ctx.from.id, state);
    await replaceWithText(ctx, "Выбери тему обращения.", supportCategoriesKeyboard());
  });

  bot.callbackQuery(/^support:category:([a-z]+)$/, async ctx => {
    const category = ctx.match[1];
    if (!SUPPORT_CATEGORIES.has(category)) return ctx.answerCallbackQuery();
    await ctx.answerCallbackQuery();
    const state = await stateOf(ctx);
    state.supportCategory = category;
    await saveState(db, BOT, ctx.from.id, state);
    await replaceWithText(ctx,
      "Опиши проблему одним сообщением: что ты делала, что ожидала увидеть и что произошло. " +
      "Обращение попадёт в отдельный бот поддержки; ответ придёт сюда.",
      { inline_keyboard: [[{ text: "🏠 Отмена", callback_data: "menu" }]] });
  });

  // ----- заявка мастера -----

  // Профиль мастера (v2.0): вход в пошаговый онбординг имя → город → аватар.
  bot.callbackQuery("master:profile", async ctx => {
    const role = await userRole(db, env, ctx.from.id);
    if (role !== ROLE_MASTER) {
      await ctx.answerCallbackQuery({ text: "Профиль мастера доступен после подтверждения заявки.", show_alert: true });
      return;
    }
    const state = await stateOf(ctx);
    state.masterOnboarding = { step: "name" };
    delete state.masterGesture;
    exitPhotoModes(state);
    // Состояние ДО ответа и ДО следующего шага (ViTuCoin §38).
    await saveState(db, BOT, ctx.from.id, state);
    await ctx.answerCallbackQuery();
    await replaceWithText(ctx,
      "👤 Шаг 1 из 3. Как тебя зовут? Это имя увидят клиенты в каталоге работ.",
      onboardingCancelKeyboard());
  });

  bot.callbackQuery("master:onboard:cancel", async ctx => {
    const state = await stateOf(ctx);
    delete state.masterOnboarding;
    await saveState(db, BOT, ctx.from.id, state);
    await ctx.answerCallbackQuery({ text: "Заполнение профиля отменено." });
    const role = await userRole(db, env, ctx.from.id);
    await replaceWithText(ctx, menuText(), menuKeyboard(role, ctx.botEnv), { parseMode: "Markdown" });
  });

  bot.callbackQuery("master:apply", async ctx => {
    const role = await userRole(db, env, ctx.from.id);
    if (role !== ROLE_USER) {
      await ctx.answerCallbackQuery({ text: "Заявка доступна пользователям без роли мастера.", show_alert: true });
      return;
    }
    const gesture = MASTER_GESTURES[crypto.getRandomValues(new Uint32Array(1))[0] % MASTER_GESTURES.length];
    const state = await stateOf(ctx);
    state.masterGesture = gesture;
    await saveState(db, BOT, ctx.from.id, state);
    await ctx.answerCallbackQuery();
    await replaceWithText(ctx,
      "Для проверки сними *видео-кружок* (не обычное видео): в кадре должны быть твоё рабочее место и ты, " +
      `показывающий жест ${gesture}. Отправь кружок сюда — он появится в отдельном боте рассмотрения заявок.`,
      { inline_keyboard: [[{ text: "🏠 Отмена", callback_data: "menu" }]] },
      { parseMode: "Markdown" });
  });

  // ----- AI-генерация -----

  bot.callbackQuery("generate:start", async ctx => {
    await ctx.answerCallbackQuery();
    const userId = ctx.from.id;
    const userPk = (await ensureWebsiteUser(db, userId)).id;
    if (!await hasGenerationAccess(db, userPk)) {
      await replaceWithText(ctx,
        `Для AI-генерации нужен активный пакет или подписка. Оформи их на сайте: ${WEB_CATALOG_URL}`,
        generationKeyboard(false));
      return;
    }
    const state = await stateOf(ctx);
    exitPhotoModes(state);
    state.generationActive = true;
    state.generationPreferences = "";
    await db.prepare("DELETE FROM bot_media WHERE bot=? AND user_id=? AND kind='generation_ref'").bind(BOT, userId).run();
    await saveState(db, BOT, userId, state);
    await replaceWithText(ctx,
      "Отправь от 1 до 6 фото: это могут быть ногти, палитры, одежда, интерьеры или любой мудборд вайба. " +
      "Можно добавить пожелание в подписи к фото. Когда закончишь — нажми «Создать 3 AI-идеи».",
      generationKeyboard());
  });

  bot.callbackQuery("generate:clear", async ctx => {
    await ctx.answerCallbackQuery();
    const userId = ctx.from.id;
    await db.prepare("DELETE FROM bot_media WHERE bot=? AND user_id=? AND kind='generation_ref'").bind(BOT, userId).run();
    const state = await stateOf(ctx);
    state.generationPreferences = "";
    await saveState(db, BOT, userId, state);
    await replaceWithText(ctx, "Мудборд очищен. Добавь новые фото или вернись в меню.", generationKeyboard());
  });

  bot.callbackQuery(/^generate:order:/, async ctx => {
    await ctx.answerCallbackQuery({ text: "Правило фиксированное: сначала списываются генерации пакета, затем подписки.", show_alert: true });
  });

  bot.callbackQuery("generate:run", async ctx => {
    const userId = ctx.from.id;
    const userPk = (await ensureWebsiteUser(db, userId)).id;
    if (!await hasGenerationAccess(db, userPk)) {
      await ctx.answerCallbackQuery({ text: "Нужен активный пакет или подписка. Оформи их на сайте.", show_alert: true });
      await replaceWithText(ctx,
        `Для AI-генерации нужен активный пакет или подписка. Оформи их на сайте: ${WEB_CATALOG_URL}`,
        generationKeyboard(false));
      return;
    }
    const refs = await listGenerationRefs(db, userId);
    if (!refs.length) {
      await ctx.answerCallbackQuery({ text: "Сначала добавь хотя бы одно фото мудборда.", show_alert: true });
      return;
    }
    // Те же лимиты, что у сайт-пути /me/generations (один scope на бота и сайт).
    if (!await enforceRateLimit(db, "generation", `user:${userId}`, 1, 60)) {
      await ctx.answerCallbackQuery({ text: "Слишком много попыток. Попробуйте позже.", show_alert: true });
      return;
    }
    if (!await enforceRateLimit(db, "generation-global", "global", internalGenerationGlobalLimit(env), 3600)) {
      try { await reportCriticalEvent(db, env, "generation_abuse", { telegramId: String(userId), source: "bot" }); } catch (alertError) { console.error("critical alert failed", alertError?.message || alertError); }
      await ctx.answerCallbackQuery({ text: "Слишком много попыток. Попробуйте позже.", show_alert: true });
      return;
    }
    // Single-flight: учитываем и running, и queued — бот-генерация живёт в
    // queued всё время фонового выполнения (сайт проверяет только running,
    // но его генерация короткая; у бота окно минутное).
    const running = await db.prepare("SELECT COUNT(*) AS count FROM generations WHERE user_id=? AND status IN ('running','queued')").bind(userPk).first();
    if ((running?.count || 0) >= 1) {
      await ctx.answerCallbackQuery({ text: "Предыдущая генерация ещё выполняется.", show_alert: true });
      return;
    }
    const state = await stateOf(ctx);
    const role = await userRole(db, env, userId);
    await ctx.answerCallbackQuery("Генерация запущена. Это не больше пяти минут.");
    const progress = await replaceWithText(ctx, AI_PROGRESS_MESSAGE, generationKeyboard());
    if (!progress) return; // «not modified» — сообщение уже занято другим обработчиком
    // editMessageText из callback возвращает true, не Message — координаты
    // прогресс-сообщения берём из ответа ИЛИ из исходного callback-сообщения.
    const progressChatId = typeof progress === "object" ? progress.chat.id : ctx.callbackQuery.message.chat.id;
    const progressMessageId = typeof progress === "object" ? progress.message_id : ctx.callbackQuery.message.message_id;
    const task = runGenerationBackground(bot, deps, {
      chatId: progressChatId, messageId: progressMessageId, userId, role,
      preferences: state.generationPreferences || "",
    });
    // Вебхук отвечает Telegram сразу; генерация доживает в waitUntil.
    if (ctx.executionCtx?.waitUntil) ctx.executionCtx.waitUntil(task);
    else await task;
  });

  // ----- загрузка фото и черновики мастеров (фаза 3.5) -----

  bot.callbackQuery(/^upload:start:(общий|мастера)$/, async ctx => {
    const catalogKind = ctx.match[1];
    const role = await userRole(db, env, ctx.from.id);
    if (!hasPermission(role, "catalog_upload")) {
      await ctx.answerCallbackQuery({ text: "Добавлять фото могут только владелец, администратор или мастер.", show_alert: true });
      return;
    }
    if (catalogKind === "мастера" && role !== ROLE_MASTER) {
      await ctx.answerCallbackQuery({ text: "Публиковать в каталог мастеров могут только подтверждённые мастера.", show_alert: true });
      return;
    }
    const state = await stateOf(ctx);
    state.generationActive = false; // фоторежимы взаимоисключающие
    state.uploadActive = true;
    state.uploadKind = catalogKind;
    state.uploadCount = 0;
    await saveState(db, BOT, ctx.from.id, state);
    await ctx.answerCallbackQuery();
    await replaceWithText(ctx,
      "Отправь до 30 фото — по одному или альбомом. Фото сохранятся, а AI-разметка " +
      "запустится, когда нажмёшь «✅ Завершить загрузку».",
      uploadKeyboard());
  });

  bot.callbackQuery("upload:finish", async ctx => {
    const role = await userRole(db, env, ctx.from.id);
    if (!hasPermission(role, "catalog_upload")) {
      const state = await stateOf(ctx);
      delete state.uploadActive; delete state.uploadKind; delete state.uploadCount;
      await saveState(db, BOT, ctx.from.id, state);
      await ctx.answerCallbackQuery({ text: "Права на загрузку больше не действуют.", show_alert: true });
      return;
    }
    const state = await stateOf(ctx);
    const count = Number(state.uploadCount) || 0;
    // РЕЛИЗ очереди пользователя: крон больше не ждёт кнопки. Батч ограничен
    // пакетом загрузки (≤30 строк). Фото без blob в теории нет (ставятся вместе).
    const released = await db.prepare(
      "UPDATE markup_queue SET released=1 WHERE user_id=? AND status='queued' AND released=0"
    ).bind(ctx.from.id).run();
    const queued = Math.max(count, Number(released.meta?.changes || 0));
    delete state.uploadActive; delete state.uploadKind; delete state.uploadCount;
    await saveState(db, BOT, ctx.from.id, state);
    await ctx.answerCallbackQuery();
    await replaceWithText(ctx,
      queued > 0
        ? `Готово: ${queued} фото в очереди разметки AI — по одному пришлю результат. Обычно это пара минут.`
        : "Готово. Новых фото для разметки не было.",
      menuKeyboard(role, ctx.botEnv));
  });

  bot.callbackQuery("upload:cancel", async ctx => {
    const state = await stateOf(ctx);
    // Отмена: сохранённые, но ещё НЕ размеченные фото убираем из очереди,
    // blob удаляем; уже созданные карточки остаются (как раньше).
    const pending = await db.prepare(
      "SELECT id,blob_id FROM markup_queue WHERE user_id=? AND status='queued' AND released=0"
    ).bind(ctx.from.id).all();
    for (const row of pending.results || []) {
      try { await db.prepare("DELETE FROM media_blobs WHERE id=?").bind(row.blob_id).run(); } catch { /* уже удалён */ }
    }
    await db.prepare(
      "UPDATE markup_queue SET status='skipped', last_error='отменено пользователем', completed_at=datetime('now') WHERE user_id=? AND status='queued' AND released=0"
    ).bind(ctx.from.id).run();
    delete state.uploadActive; delete state.uploadKind; delete state.uploadCount;
    await saveState(db, BOT, ctx.from.id, state);
    await ctx.answerCallbackQuery();
    const role = await userRole(db, env, ctx.from.id);
    await replaceWithText(ctx, "Загрузка отменена. Уже обработанные фото остаются в каталоге.", menuKeyboard(role, ctx.botEnv));
  });

  // publish_master_draft из catalog.py: только свой черновик каталога мастеров.
  bot.callbackQuery(/^mastercard:publish:(\d+)$/, async ctx => {
    const designId = Number(ctx.match[1]);
    const card = await db.prepare("SELECT * FROM designs WHERE id=?").bind(designId).first();
    if (!card || card.catalog_kind !== "мастера" || card.status !== "черновик") {
      await ctx.answerCallbackQuery({ text: "Черновик мастера не найден", show_alert: true });
      return;
    }
    if (Number(card.creator_id) !== Number(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "Публиковать черновик может только его мастер", show_alert: true });
      return;
    }
    await db.prepare("UPDATE designs SET status='опубликован' WHERE id=?").bind(designId).run();
    await ctx.answerCallbackQuery();
    const role = await userRole(db, env, ctx.from.id);
    await replaceWithText(ctx, "✅ Карточка опубликована в каталоге мастеров.", menuKeyboard(role, ctx.botEnv));
  });

  bot.callbackQuery(/^mastercard:edit:(\d+)$/, async ctx => {
    const designId = Number(ctx.match[1]);
    const card = await db.prepare("SELECT * FROM designs WHERE id=?").bind(designId).first();
    if (!card || card.catalog_kind !== "мастера" || card.status !== "черновик" || Number(card.creator_id) !== Number(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "Редактировать можно только свой черновик.", show_alert: true });
      return;
    }
    const state = await stateOf(ctx);
    state.editingMasterDraft = designId;
    await saveState(db, BOT, ctx.from.id, state);
    await ctx.answerCallbackQuery();
    await replaceWithText(ctx,
      "Отправь новое описание одним текстовым сообщением. Оно заменит AI-описание; после этого карточку можно опубликовать.",
      { inline_keyboard: [[{ text: "🏠 Отмена", callback_data: "menu" }]] });
  });

  bot.callbackQuery(/^mastercard:discard:(\d+)$/, async ctx => {
    const designId = Number(ctx.match[1]);
    const card = await db.prepare("SELECT * FROM designs WHERE id=?").bind(designId).first();
    if (!card || card.catalog_kind !== "мастера" || card.status !== "черновик" || Number(card.creator_id) !== Number(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "Удалить можно только свой черновик.", show_alert: true });
      return;
    }
    await db.prepare("UPDATE designs SET status='скрыт' WHERE id=?").bind(designId).run();
    await ctx.answerCallbackQuery();
    const role = await userRole(db, env, ctx.from.id);
    await replaceWithText(ctx, "Карточка не опубликована.", menuKeyboard(role, ctx.botEnv));
  });

  // Управление карточками (card:*, reanalyze:*) — в админке; старые меню с ПК их
  // ещё содержат, поэтому отвечаем внятно, а не молча.
  bot.callbackQuery(/^(card:|reanalyze:)/, async ctx => {
    await ctx.answerCallbackQuery({ text: "Управление карточками доступно в панели «Управление».", show_alert: true });
  });

  // ----- медиа и текст -----

  // Видео-кружок заявки мастера (MessageHandler VIDEO_NOTE в bot.py).
  bot.on("message:video_note", async ctx => {
    const state = await stateOf(ctx);
    if (!state.masterGesture) return;
    const videoNote = ctx.message.video_note;
    if (!videoNote) {
      await ctx.reply("Нужен именно видео-кружок. Нажми «Стать мастером» и запиши его ещё раз.");
      return;
    }
    const userId = ctx.from.id;
    let videoBytes = null;
    try {
      const downloaded = await downloadTelegramFile(deps, videoNote.file_id);
      videoBytes = downloaded.bytes;
    } catch (error) {
      await ctx.reply(`Не удалось сохранить видео-кружок: ${String(error?.message || error).slice(0, 200)}`);
      return;
    }
    const pending = await db.prepare("SELECT id FROM master_requests WHERE user_id=? AND status='ожидает'").bind(userId).first();
    if (pending) {
      const role = await userRole(db, env, userId);
      await ctx.reply("Заявка уже ожидает проверки", { reply_markup: menuKeyboard(role, ctx.botEnv) });
      return;
    }
    await db.prepare(
      "INSERT INTO master_requests (user_id,username,display_name,video_file_id,gesture,video_path) VALUES (?,?,?,?,?,'')"
    ).bind(userId, ctx.from.username || "", displayName(ctx.from), videoNote.file_id, state.masterGesture).run();
    const row = await db.prepare("SELECT * FROM master_requests WHERE user_id=? ORDER BY id DESC LIMIT 1").bind(userId).first();
    delete state.masterGesture;
    await saveState(db, BOT, userId, state);
    await notifyMasterRequest(deps, row, videoBytes);
    const role = await userRole(db, env, userId);
    await ctx.reply(`✅ Заявка #${row.id} отправлена на рассмотрение. Ответ придёт после проверки.`, { reply_markup: menuKeyboard(role, ctx.botEnv) });
  });

  // Обычный текст: описание черновика мастера (фаза 3.5), онбординг мастера
  // (v2.0) или диалог поддержки (receive_message в bot.py; Python-фильтр
  // ~filters.COMMAND — команды сюда не попадают).
  bot.on("message:text", async ctx => {
    if (ctx.message.entities?.some(e => e.type === "bot_command" && e.offset === 0)) return;
    const state = await stateOf(ctx);

    // editing_master_draft из bot.py: только ROLE_MASTER, только свой черновик.
    if (state.editingMasterDraft) {
      const designId = Number(state.editingMasterDraft);
      const role = await userRole(db, env, ctx.from.id);
      if (role !== ROLE_MASTER) return;
      const text = String(ctx.message.text || "").trim();
      if (!text) {
        await ctx.reply("Отправь текст описания одним сообщением.");
        return;
      }
      const card = await db.prepare("SELECT * FROM designs WHERE id=?").bind(designId).first();
      if (!card || card.catalog_kind !== "мастера" || card.status !== "черновик" || Number(card.creator_id) !== Number(ctx.from.id)) {
        delete state.editingMasterDraft;
        await saveState(db, BOT, ctx.from.id, state);
        await ctx.reply("Черновик мастера не найден");
        return;
      }
      await db.prepare("UPDATE designs SET description=? WHERE id=?").bind(text, designId).run();
      delete state.editingMasterDraft;
      await saveState(db, BOT, ctx.from.id, state);
      await ctx.reply("✅ Описание обновлено. Проверь карточку и опубликуй, когда будешь готова.");
      const updated = await db.prepare("SELECT * FROM designs WHERE id=?").bind(designId).first();
      const caption = truncateCaption(formatDesign(updated), CAPTION_LIMIT);
      try {
        await ctx.replyWithPhoto(designImageUrl(updated, ctx.botEnv), { caption, parse_mode: "Markdown", reply_markup: masterDraftKeyboard(designId) });
      } catch (error) {
        console.error("draft photo failed, falling back to text", error?.message || error);
        await ctx.reply(formatDesign(updated), { parse_mode: "Markdown", reply_markup: masterDraftKeyboard(designId) });
      }
      return;
    }

    // Онбординг мастера: имя и город приходят текстом, аватар — фото
    // (обработчик message:photo). Шаг аватара текстом не принимается: просим
    // фото, чтобы диалог не завис на неправильном вводе.
    if (state.masterOnboarding) {
      const step = state.masterOnboarding.step;
      const text = String(ctx.message.text || "").trim();
      if (step === "name") {
        if (text.length < 2 || text.length > 60) {
          await ctx.reply("Имя должно быть от 2 до 60 символов. Попробуй ещё раз.", { reply_markup: onboardingCancelKeyboard() });
          return;
        }
        state.masterOnboarding.name = text;
        state.masterOnboarding.step = "city";
        // Состояние ДО ответа (ViTuCoin §38): быстрый следующий ввод не должен
        // прочитать старый шаг.
        await saveState(db, BOT, ctx.from.id, state);
        await ctx.reply("🌆 Шаг 2 из 3. В каком городе ты работаешь? Город увидят клиенты рядом с твоим именем.", { reply_markup: onboardingCancelKeyboard() });
        return;
      }
      if (step === "city") {
        if (text.length < 2 || text.length > 60) {
          await ctx.reply("Название города должно быть от 2 до 60 символов. Попробуй ещё раз.", { reply_markup: onboardingCancelKeyboard() });
          return;
        }
        state.masterOnboarding.city = text;
        state.masterOnboarding.step = "avatar";
        await saveState(db, BOT, ctx.from.id, state);
        await ctx.reply("📸 Шаг 3 из 3. Отправь фото-аватар: портрет или логотип студии.", { reply_markup: onboardingCancelKeyboard() });
        return;
      }
      if (step === "avatar") {
        await ctx.reply("Аватар — это фото. Отправь изображение.", { reply_markup: onboardingCancelKeyboard() });
        return;
      }
      // Неизвестный шаг — гасим диалог, чтобы не блокировать остальные ветки.
      delete state.masterOnboarding;
      await saveState(db, BOT, ctx.from.id, state);
    }

    const category = state.supportCategory;
    if (!category) return;
    const text = String(ctx.message.text || "").trim();
    if (!text) {
      await ctx.reply("Опиши проблему текстом");
      return;
    }
    const row = await insertSupportRequest(db, ctx.from, text, category);
    // Обращение отправлено — гасим категорию ДО ответа (иначе любой следующий
    // текст и фото продолжат уходить в поддержку; баг приёмки 20.10).
    delete state.supportCategory;
    await saveState(db, BOT, ctx.from.id, state);
    await ctx.reply(`✅ Обращение #${row.id} отправлено в поддержку. Ответ придёт сюда.`, {
      reply_markup: menuKeyboard(await userRole(db, env, ctx.from.id), env),
    });
    await notifySupport(deps, row, null);
  });

  // Фото: референс генерации или фото обращения (receive_photo в bot.py).
  bot.on("message:photo", async ctx => {
    const state = await stateOf(ctx);
    const userId = ctx.from.id;
    const photo = ctx.message.photo?.[ctx.message.photo.length - 1];
    if (!photo) return;

    // Онбординг мастера: шаг аватара перехватываем до остальных веток.
    if (state.masterOnboarding?.step === "avatar") {
      return finishMasterOnboarding(bot, ctx, deps, state, photo.file_id);
    }

    if (state.supportCategory) {
      const row = await insertSupportRequest(
        db, ctx.from,
        String(ctx.message.caption || "Фото без дополнительного описания").trim(),
        state.supportCategory,
        `tg:${photo.file_id}`,
      );
      let photoBytes = null;
      try {
        photoBytes = (await downloadTelegramFile(deps, photo.file_id)).bytes;
      } catch (error) {
        console.error("Не удалось скачать фото обращения", error?.message || error);
      }
      // Как и с текстом: обращение закрыто — категория гаснет.
      delete state.supportCategory;
      await saveState(db, BOT, userId, state);
      await ctx.reply(`✅ Обращение #${row.id} с фотографией отправлено в поддержку. Ответ придёт сюда.`, {
        reply_markup: menuKeyboard(await userRole(db, env, userId), env),
      });
      await notifySupport(deps, row, photoBytes
        ? { method: "sendPhoto", field: "photo", filename: `support-${row.id}.jpg`, bytes: photoBytes, fields: {} }
        : null);
      return;
    }

    if (state.generationActive && state.uploadActive) {
      // Легаси-залипание (баг до 26.10.2026: режимы не были взаимоисключающими,
      // generationActive гасился только после generate:run) — приоритет у
      // загрузки каталога, состояние лечится на месте.
      state.generationActive = false;
      await saveState(db, BOT, userId, state);
    }
    if (!state.generationActive) {
      // Фаза 3.5: активная загрузка каталога — порт receive_photo из bot.py
      // (порядок веток тот же: поддержка → генерация → загрузка).
      if (state.uploadActive) return receiveUploadPhoto(bot, ctx, deps, state);
      return;
    }
    const refs = await listGenerationRefs(db, userId);
    if (refs.length >= MAX_GENERATION_REFERENCES) {
      const userPk = (await ensureWebsiteUser(db, userId)).id;
      await ctx.reply(
        `Можно добавить не больше ${MAX_GENERATION_REFERENCES} фото. Теперь нажми «Создать 3 AI-идеи».`,
        { reply_markup: generationKeyboard(await hasGenerationAccess(db, userPk)) },
      );
      return;
    }
    await db.prepare(
      "INSERT INTO bot_media (bot,user_id,kind,file_id,caption) VALUES (?,?,?,?,?)"
    ).bind(BOT, userId, "generation_ref", photo.file_id, String(ctx.message.caption || "")).run();
    if (ctx.message.caption) {
      state.generationPreferences = String(ctx.message.caption);
      await saveState(db, BOT, userId, state);
    }
    const userPk = (await ensureWebsiteUser(db, userId)).id;
    await ctx.reply(
      `✅ Референс ${refs.length + 1}/${MAX_GENERATION_REFERENCES} добавлен. Добавь ещё фото или нажми «Создать 3 AI-идеи».`,
      { reply_markup: generationKeyboard(await hasGenerationAccess(db, userPk)) },
    );
  });

  // Неизвестная кнопка (в т.ч. из старых меню локального бота) — внятный ответ.
  bot.on("callback_query", async ctx => {
    await ctx.answerCallbackQuery({ text: "Действие недоступно в этой версии бота.", show_alert: true });
  });
}

export const _mainInternals = {
  ensureWebsiteUser, hasGenerationAccess, supportRequestText, MASTER_GESTURES, SITE_ORIGIN,
};
