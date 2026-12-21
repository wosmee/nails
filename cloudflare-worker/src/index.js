import { randomUUID } from "node:crypto";
import { handleBotRoute, makeBot, BOT_KINDS, _internals as botInternals } from "./bots.js";
import { userRole as botUserRole, ROLE_ADMIN } from "./bot-roles.js";
import { normalizeShape } from "./bot-catalog.js";
import { generationRequest, generateImages, refundGeneration, refillDailyAllowances, todayUTC } from "./ai.js";
import { deliverGeneratedImages } from "./generation-delivery.js";
import { PRODUCTS } from "./products.js";
import { toggleFavorite, setFavorite } from "./favorites.js";
import { enforceRateLimit, INTERNAL_GENERATION_LIMITS, internalGenerationGlobalLimit } from "./ratelimit.js";
import { reportCriticalEvent } from "./alerts.js";
import { analyzeWithPool, processMarkupRow, importWebsiteSupportRequest, sendReviewNotification } from "./bot-main.js";
import { SHAPE_CANON_VALUES, LENGTH_CANON_VALUES, STYLE_CANON_VALUES } from "./analyze.js";
import { scanPins, downloadPinImage, markSeen } from "./pinterest.js";
import { hasActiveSubscription } from "./subscriptions.js";

// Authentication is carried in a request header, never a browser cookie.
// CORS is restricted to the deployed frontends instead of a wildcard origin.
// Дополнительные origin'ы (админка, приёмочный близнец) — CSV-секрет
// EXTRA_ALLOWED_ORIGINS: workers.dev-адреса не светятся в репозитории.
function allowedOrigins(env) {
  const origins = new Set(["https://nailmood.pages.dev"]);
  for (const extra of String(env?.EXTRA_ALLOWED_ORIGINS || "").split(",")) {
    const trimmed = extra.trim();
    if (trimmed) origins.add(trimmed);
  }
  return origins;
}

// env опционален: фронтенды ходят через same-origin прокси (Pages Functions /
// proxy-worker), поэтому базового списка (pages.dev) достаточно для json()
// помощника; полный список с EXTRA_ALLOWED_ORIGINS нужен только на входах fetch.
function corsHeaders(request, env) {
  const origin = request?.headers?.get?.("origin") || "";
  return {
    "access-control-allow-origin": allowedOrigins(env).has(origin) ? origin : "",
    "vary": "origin",
    "access-control-allow-headers": "authorization, content-type, x-telegram-init-data",
    "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
  };
}

const INIT_DATA_MAX_AGE_SECONDS = 900;

const jsonWith = (data, status = 200, request, env) => {
  const body = JSON.stringify(data);
  // Content-Length позволяет CDN/клиенту точно измерять объём и корректно
  // обрабатывать проксирование (Pages Functions → service binding).
  // Cloudflare сам сжимает JSON (br/gzip), поэтому Content-Encoding не нужен.
  const bodyBytes = new TextEncoder().encode(body).length;
  return new Response(body, {
    status,
    headers: {
      "content-type": "application/json",
      "content-length": String(bodyBytes),
      ...corsHeaders(request, env),
    },
  });
};
// Вне fetch (вебхук ЮKassa и пр.) env нет: server-to-server, браузерных
// origin там не бывает — базового списка corsHeaders достаточно.
const json = (data, status = 200, request) => jsonWith(data, status, request);

// F-019: a garbage or empty request body must produce a controlled 400, never
// an unhandled SyntaxError (which surfaces to the client as a 500). Non-object
// JSON (null, numbers, strings) is normalized to {} so destructuring is safe
// and per-route validation rejects it with its own 400.
async function safeJson(request) {
  try {
    const data = await request.json();
    return { ok: true, data: data && typeof data === "object" ? data : {} };
  } catch {
    return { ok: false, data: {} };
  }
}

// F-016: only these business-facing texts may leave the worker. Anything else
// (D1 errors, provider internals) is replaced by a neutral message so table
// and index names never leak into response bodies.
const PUBLIC_ERROR_MESSAGES = new Set([
  "Unknown product",
  "Unknown user",
  "Trial package unavailable",
  // 19.12.2026: одна активная подписка на пользователя — вторая не продаётся
  // (request владельца), не выдаётся ботом и не выдаётся internal-роутом.
  "Subscription already active",
  "YooKassa is not configured",
  "YooKassa payment creation failed",
]);

const publicErrorMessage = (error, fallback) => (PUBLIC_ERROR_MESSAGES.has(error?.message || "") ? error.message : fallback);

export { PRODUCTS } from "./products.js";
export { toggleFavorite, setFavorite } from "./favorites.js";

async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
}

// SHA-256 от бинарных данных (media_blobs дедуп Pinterest-импорта).
async function sha256Bytes(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

async function productForUser(db, telegramId, productId) {
  const product = PRODUCTS[productId];
  if (!product) throw new Error("Unknown product");
  const user = await db.prepare("SELECT id, role FROM users WHERE telegram_id=?").bind(telegramId).first();
  if (!user) throw new Error("Unknown user");
  return { userId: user.id, ...product, amountMinor: user.role === "master" ? product.masterAmountMinor : product.amountMinor };
}

export { hasActiveSubscription } from "./subscriptions.js";

export async function createYooKassaPayment(db, input, config) {
  const product = await productForUser(db, input.telegramId, input.productId);
  // 19.12.2026: одна активная подписка — вторая не продаётся (ошибка попадает в
  // /payments 502 с публичным текстом «Subscription already active»).
  if (product.type === "subscription" && await hasActiveSubscription(db, product.userId)) {
    throw new Error("Subscription already active");
  }
  if (!config.shopId || !config.secretKey) throw new Error("YooKassa is not configured");
  const fetcher = config.fetcher || fetch;
  const existing = await db.prepare("SELECT id,checkout_url,amount_minor,created_at,provider_payment_id FROM orders WHERE user_id=? AND product_type=? AND product_name=? AND provider='yookassa' AND status='pending' ORDER BY created_at DESC LIMIT 1")
    .bind(product.userId, product.type, product.name).first();
  // YooKassa contract links effectively die once used/opened, so a stored
  // checkout_url must NEVER be served twice. Any prior pending order for the
  // same product is cancelled and a completely fresh payment is created.
  const orderId = randomUUID();
  if (existing) {
    await db.prepare("UPDATE orders SET status='cancelled',checkout_url=NULL WHERE id=?")
      .bind(existing.id).run();
    // F-018: the local order is cancelled, but the provider-side payment from
    // the previous tap would stay alive and payable — money could arrive on a
    // cancelled order and hang until a manual refund. Best-effort cancel it;
    // a provider failure must never block the fresh payment.
    if (existing.provider_payment_id) {
      try {
        await fetcher(`https://api.yookassa.ru/v3/payments/${encodeURIComponent(existing.provider_payment_id)}/cancel`, {
          method: "POST",
          headers: {
            Authorization: `Basic ${btoa(`${config.shopId}:${config.secretKey}`)}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        });
      } catch (error) {
        console.error("provider payment cancel failed", error?.message || error);
      }
    }
  }
  const amount = (product.amountMinor / 100).toFixed(2);
  const idempotenceKey = randomUUID();
  await db.prepare("INSERT INTO orders (id,user_id,product_type,product_name,amount_minor,currency,provider,idempotency_key) VALUES (?,?,?,?,?,?,?,?)")
    .bind(orderId, product.userId, product.type, product.name, product.amountMinor, "RUB", "yookassa", idempotenceKey).run();
  const body = {
    amount: { value: amount, currency: "RUB" },
    capture: true,
    confirmation: { type: "redirect", return_url: config.returnUrl },
    description: `NailMood ${product.name}`,
    metadata: { order_id: orderId, product_id: input.productId },
  };
  const response = await fetcher("https://api.yookassa.ru/v3/payments", {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${config.shopId}:${config.secretKey}`)}`,
      "Idempotence-Key": idempotenceKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.id || !payload.confirmation?.confirmation_url) throw new Error("YooKassa payment creation failed");
  await db.prepare("UPDATE orders SET provider_payment_id=?,checkout_url=?,amount_minor=? WHERE id=? AND status='pending'")
    .bind(payload.id, payload.confirmation.confirmation_url, product.amountMinor, orderId).run();
  return { orderId, paymentUrl: payload.confirmation.confirmation_url };
}

export async function handleYooKassaWebhook(db, request, config) {
  // F-012: all YooKassa notifications arrive from a small fixed pool of
  // provider IPs, and the counter runs BEFORE the event-type filter (any event
  // counts). 30/hour could throttle legitimate payment confirmations on any
  // provider-side noise; 60/hour keeps abuse bounded while leaving headroom.
  if (!await enforceRateLimit(db, "webhook", clientIp(request), 60, 3600)) return json({ error: "temporarily unavailable" }, 503, request);
  let notification;
  try { notification = await request.json(); } catch { return json({ error: "bad request" }, 400, request); }
  const paymentId = notification?.object?.id;
  if (!paymentId || !["payment.succeeded", "payment.refunded"].includes(notification.event)) return json({ ok: true }, 200, request);
  const fetcher = config.fetcher || fetch;
  const response = await fetcher(`https://api.yookassa.ru/v3/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: `Basic ${btoa(`${config.shopId}:${config.secretKey}`)}` },
  });
  const payment = await response.json().catch(() => ({}));
  if (!response.ok || payment.id !== paymentId || payment.status !== "succeeded") return json({ error: "payment not confirmed" }, 409, request);
  if (notification.event === "payment.refunded") {
    // A refund does not change the payment status; the provider marks it with
    // refunded_amount. Without a real refunded amount there is nothing to act on.
    if (!(Number(payment.refunded_amount?.value) > 0)) return json({ error: "refund not confirmed" }, 409, request);
    return handleRefund(db, request, paymentId);
  }
  const order = await db.prepare("SELECT orders.*, users.telegram_id FROM orders JOIN users ON users.id=orders.user_id WHERE provider='yookassa' AND provider_payment_id=?").bind(paymentId).first();
  if (!order) return json({ error: "order not found" }, 404, request);
  if (payment.metadata?.order_id !== order.id) return json({ error: "order mismatch" }, 409, request);
  if (order.status === "paid") return json({ ok: true }, 200, request);
  const paidMinor = Math.round(Number(payment.amount?.value) * 100);
  if (order.status !== "pending" || !Number.isSafeInteger(paidMinor) || paidMinor !== order.amount_minor || payment.amount?.currency !== order.currency) return json({ error: "amount mismatch" }, 409, request);
  const access = entitlementDetails(order, payment.metadata?.product_id);
  // A duplicate event is ignored without aborting the batch. Every following
  // statement is gated by changes() from its predecessor, so only the request
  // that claimed the event can transition the order and grant access.
  const batchResult = await db.batch([
    db.prepare("INSERT OR IGNORE INTO webhook_events (id,provider,event_type,payload_json) VALUES (?,?,?,?)").bind(`yookassa:${paymentId}`, "yookassa", "payment.succeeded", JSON.stringify({ payment_id: paymentId })),
    db.prepare("UPDATE orders SET status='paid',paid_at=datetime('now') WHERE id=? AND status='pending' AND changes()=1").bind(order.id),
    db.prepare(`INSERT INTO entitlements (id,user_id,order_id,product_type,product_name,generations_total,generations_remaining,expires_at,daily_generations,allowance_date,source) SELECT ?,?,?,?,?,?,?,${access.expires},?,?,? WHERE changes()=1`).bind(randomUUID(), order.user_id, order.id, order.product_type, order.product_name, access.generations, access.remaining, access.dailyGenerations, access.allowanceDate, "yookassa"),
    db.prepare("INSERT OR IGNORE INTO payment_receipts (order_id,user_id) SELECT ?,? WHERE changes()=1").bind(order.id, order.user_id),
    db.prepare("INSERT INTO analytics_events (id,user_id,event_type) SELECT ?,?,? WHERE changes()=1").bind(randomUUID(), order.user_id, "payment_succeeded"),
  ]);
  if (!batchResult?.[0]?.meta?.changes) return json({ ok: true }, 200, request);
  if (config.receiptBotToken && config.receiptOwnerTelegramId) {
    try {
      await sendReceiptNotification(config, order);
    } catch (error) {
      console.error("receipt notification failed", error?.message || error);
    }
  }
  return json({ ok: true }, 200, request);
}

async function handleRefund(db, request, paymentId) {
  const order = await db.prepare("SELECT orders.*, users.telegram_id FROM orders JOIN users ON users.id=orders.user_id WHERE provider='yookassa' AND provider_payment_id=?").bind(paymentId).first();
  if (!order) return json({ error: "order not found" }, 404, request);
  if (order.status === "refunded") return json({ ok: true }, 200, request);
  // Refunding anything but a paid order is an anomaly: pending/cancelled/failed
  // orders never granted access, so there is nothing to revoke.
  if (order.status !== "paid") return json({ error: "refund not applicable" }, 409, request);
  // Duplicate deliveries are absorbed by the unique webhook_events key; every
  // following statement is gated by changes() from its predecessor, so only the
  // request that claimed the event can flip the order and revoke the access.
  // A duplicate (changes=0) and a fresh claim both end in the same 200 ok.
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO webhook_events (id,provider,event_type,payload_json) VALUES (?,?,?,?)").bind(`yookassa:refund:${paymentId}`, "yookassa", "payment.refunded", JSON.stringify({ payment_id: paymentId })),
    db.prepare("UPDATE orders SET status='refunded' WHERE id=? AND status='paid' AND changes()=1").bind(order.id),
    db.prepare("UPDATE entitlements SET generations_remaining=0,expires_at=datetime('now') WHERE order_id=? AND changes()=1").bind(order.id),
  ]);
  return json({ ok: true }, 200, request);
}

export function receiptNotificationText(order) {
  const identity = order.username ? `@${order.username}` : order.display_name || `Telegram ID ${order.telegram_id || "неизвестен"}`;
  return `Оплата подтверждена\nКлиентка: ${identity}\nТариф: ${order.product_name}\nСумма: ${(order.amount_minor / 100).toFixed(2)} ${order.currency || "RUB"}\nЗаказ: ${order.order_id || order.id}`;
}

async function sendReceiptNotification(config, order) {
  const fetcher = config.fetcher || fetch;
  const chatResponse = await fetcher(`https://api.telegram.org/bot${config.mainBotToken}/getChat?chat_id=${encodeURIComponent(order.telegram_id)}`);
  const chat = await chatResponse.json().catch(() => ({}));
  const identity = chat.ok && chat.result ? { ...order, username: chat.result.username, display_name: [chat.result.first_name, chat.result.last_name].filter(Boolean).join(" ") } : order;
  const response = await fetcher(`https://api.telegram.org/bot${config.receiptBotToken}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: config.receiptOwnerTelegramId, text: receiptNotificationText(identity), reply_markup: { inline_keyboard: [[{ text: "Отправить чек", callback_data: `receipt:send:${order.id}` }]] } }),
  });
  if (!response.ok) throw new Error(`Telegram receipt notification failed: ${response.status}`);
}
function entitlementDetails(order, productId) {
  const product = productId ? PRODUCTS[productId] : undefined;
  if (productId && !product) console.warn(`Unknown product_id in payment metadata: ${productId}`);
  const generations = product
    ? product.generations
    : order.product_type === "package" ? (order.product_name === "Любитель" ? 10 : 5) : (order.product_name === "Premium" ? 11 : order.product_name === "Pro" ? 8 : 5);
  const durationDays = product?.durationDays || (order.product_type === "package" ? 3 : 30);
  // Subscriptions are sold as "N generations per day" (web-catalog/offer.html
  // section 3). Packages and trial are one-time, so they keep a NULL daily
  // portion and their existing lump-sum behaviour.
  const isSubscription = product ? product.type === "subscription" : order.product_type === "subscription";
  return {
    generations,
    remaining: generations,
    dailyGenerations: isSubscription ? generations : null,
    allowanceDate: isSubscription ? todayUTC() : null,
    expires: `datetime('now','+${durationDays} days')`,
  };
}

export async function accountSummary(db, userId) {
  // Волна оптимизаций 21.12: 4 последовательных awaited-запроса = 4 сетевых
  // рейндтрипа к D1 на каждый /me/account (открытие сайта и профиля).
  // Запросы независимы — гоняем их параллельно.
  const [user, entitlements, orders, trial] = await Promise.all([
    db.prepare("SELECT role FROM users WHERE id=?").bind(userId).first(),
    db.prepare("SELECT product_type,product_name,generations_total,generations_remaining,expires_at,created_at FROM entitlements WHERE user_id=? AND (expires_at IS NULL OR expires_at > datetime('now')) ORDER BY created_at DESC").bind(userId).all(),
    db.prepare("SELECT product_name,amount_minor,currency,status,paid_at,created_at FROM orders WHERE user_id=? ORDER BY created_at DESC LIMIT 20").bind(userId).all(),
    db.prepare("SELECT 1 AS used FROM entitlements WHERE user_id=? AND product_type='trial' LIMIT 1").bind(userId).first(),
  ]);
  return { role: user?.role || "user", entitlements: entitlements.results, orders: orders.results, trial_used: Boolean(trial), trial_available: !trial };
}
export async function claimTrial(db, userId) {
  const granted = await db.prepare("INSERT INTO entitlements (id,user_id,product_type,product_name,generations_total,generations_remaining,expires_at,source) SELECT ?,?,'trial','Пробный',2,2,datetime('now','+72 hours'),'trial' WHERE NOT EXISTS (SELECT 1 FROM entitlements WHERE user_id=? AND product_type='trial')")
    .bind(randomUUID(), userId, userId).run();
  if (!granted.meta?.changes) throw new Error("Trial package unavailable");
  return db.prepare("SELECT id,generations_remaining,expires_at FROM entitlements WHERE user_id=? AND product_type='trial' ORDER BY created_at DESC LIMIT 1").bind(userId).first();
}

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

// Фоновая веб-генерация (04.11.2026): POST /me/generations отвечает 202 сразу,
// а картинки генерятся в waitUntil и доставляются в Telegram основным ботом
// (как notifyReviewBot из bot-main.js: fetch к Bot API, multipart для фото).
// Пользователь мини-аппа может закрыть раздел сразу после запуска — результат
// придёт сообщением бота, а не HTTP-ответом, который умрёт вместе с вкладкой.
// 02.12.2026: images — БАЙТЫ (Uint8Array) прямо из ответа tooken (b64_json),
// скачивать по ссылке нечего (см. generation-delivery.js).
export async function deliverGenerationToTelegram(env, telegramId, images, generationId = "") {
  const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!token) throw new Error("main bot token is not configured");
  await deliverGeneratedImages({
    db: env.DB, env, token, apiRoot: env.TG_API_ROOT, chatId: telegramId,
    images, generationId,
  });
  const fetcher = env.FETCH || fetch;
  const apiRoot = String(env.TG_API_ROOT || "https://api.telegram.org");
  const finalText = "Готово: 3 AI-концепта по твоему запросу из сайта. Это идеи для вдохновения — мастер может адаптировать их под реальную технику.";
  const response = await fetcher(`${apiRoot}/bot${token}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: String(telegramId), text: finalText }),
  });
  if (!response.ok) throw new Error(`sendMessage failed: ${response.status}`);
}

export async function runWebsiteGenerationBackground(env, { generation, user, references, preferences }) {
  try {
    const images = await generateImages(env, references, preferences);
    await env.DB.prepare("UPDATE generations SET status='succeeded',completed_at=datetime('now') WHERE id=? AND status IN ('queued','running')").bind(generation.id).run();
    await trackAnalyticsEvent(env.DB, user.id, "generation_succeeded");
    try {
      await deliverGenerationToTelegram(env, user.telegram_id, images, generation.id);
      await env.DB.prepare("UPDATE generations SET delivered=1 WHERE id=?").bind(generation.id).run();
    } catch (deliveryError) {
      // Картинки сгенерированы и кредит уже потрачен честно — провал доставки
      // (юзер заблокировал бота и т.п.) не откатывает генерацию, но помечает
      // строку недоставленной для крона и сообщаем юзеру, где искать результат.
      console.error("website generation delivery failed", deliveryError?.message || deliveryError);
      try {
        const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
        if (token) {
          const fetcher = env.FETCH || fetch;
          const apiRoot = String(env.TG_API_ROOT || "https://api.telegram.org");
          await fetcher(`${apiRoot}/bot${token}/sendMessage`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: String(user.telegram_id), text: "Генерация готова, но не получилось прислать фото в чат. Напиши в поддержку — поможем получить идеи." }),
          });
        }
      } catch (notifyError) { console.error("delivery failure notice failed", notifyError?.message || notifyError); }
    }
  } catch (error) {
    console.error("website generation failed", error?.message || error);
    await refundGeneration(env.DB, generation);
    try { await reportCriticalEvent(env.DB, env, "generation_failure"); } catch (alertError) { console.error("critical alert failed", alertError?.message || alertError); }
    // Мини-апп уже обещал «бот пришлёт» — провал тоже должен прийти ботом,
    // иначе юзер ждёт до таймаута молчания.
    try {
      const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
      if (token) {
        const fetcher = env.FETCH || fetch;
        const apiRoot = String(env.TG_API_ROOT || "https://api.telegram.org");
        await fetcher(`${apiRoot}/bot${token}/sendMessage`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: String(user.telegram_id), text: "⚠️ Генерация не удалась. Списанная генерация возвращена — попробуй ещё раз из мини-приложения." }),
        });
      }
    } catch (notifyError) { console.error("generation failure notice failed", notifyError?.message || notifyError); }
  }
}

const rateLimitSubjects = (request, user) => [`user:${user.telegram_id}`, `ip:${clientIp(request)}`];

export { reportCriticalEvent, CRITICAL_ALERTS } from "./alerts.js";
export { validateReferenceImages, generationRequest, generateImages, refundGeneration, refillDailyAllowances, todayUTC } from "./ai.js";

export async function verifyTelegramInitData(initData, botToken) {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash || !botToken) throw new Error("Invalid Telegram init data");
  params.delete("hash");
  const checkString = [...params.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${key}=${value}`).join("\n");
  const encoder = new TextEncoder();
  const webAppKey = await crypto.subtle.importKey("raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", webAppKey, encoder.encode(botToken));
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signature = Uint8Array.from(hash.match(/.{1,2}/g) || [], value => Number.parseInt(value, 16));
  if (!await crypto.subtle.verify("HMAC", key, signature, encoder.encode(checkString))) throw new Error("Invalid Telegram init data");
  const authDate = Number.parseInt(params.get("auth_date") || "", 10);
  if (!Number.isSafeInteger(authDate) || Date.now() / 1000 - authDate > INIT_DATA_MAX_AGE_SECONDS) throw new Error("Invalid Telegram init data");
  const user = JSON.parse(params.get("user") || "null");
  if (!Number.isSafeInteger(user?.id)) throw new Error("Invalid Telegram init data");
  return user;
}

async function authenticatedUser(db, request, botAuthSecret, telegramBotToken, testMainBotToken = "") {
  const telegramId = await verifiedTelegramId(request, botAuthSecret);
  if (telegramId) {
    await db.prepare("INSERT OR IGNORE INTO users (id,telegram_id) VALUES (?,?)").bind(randomUUID(), telegramId).run();
    return db.prepare("SELECT id,telegram_id,role FROM users WHERE telegram_id=?").bind(telegramId).first();
  }
  const initData = request.headers.get("X-Telegram-Init-Data");
  if (!initData) return null;
  // Фаза 3: WebApp сайт открывается и из прод-бота, и (до cutover) из тест-бота,
  // а initData подписывается токеном ТОГО бота, из которого открыли. Пробуем
  // прод-токен, затем тест-токен основного бота — иначе сайт из тест-бота
  // отдаёт unauthorized (баг живой приёмки 20.10).
  const candidates = [telegramBotToken, testMainBotToken].filter(t => t);
  for (const token of candidates) {
    try {
      const telegramUser = await verifyTelegramInitData(initData, token);
      const id = String(telegramUser.id);
      await db.prepare("INSERT OR IGNORE INTO users (id,telegram_id) VALUES (?,?)").bind(randomUUID(), id).run();
      return db.prepare("SELECT id,telegram_id,role FROM users WHERE telegram_id=?").bind(id).first();
    } catch { /* пробуем следующий токен */ }
  }
  return null;
}

export async function verifiedTelegramId(request, secret) {
  const token = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  if (!token || !secret) return null;
  const [encoded, signature] = token.split(".");
  if (!encoded || !signature) return null;
  // F-010: atob throws on malformed base64 ("Bearer aaa.!!!!" used to surface
  // as an unhandled 500). Decode both halves defensively: broken encoding is
  // simply an unauthenticated request (null → 401), never a server error.
  let decodedSignature;
  try {
    decodedSignature = Uint8Array.from(atob(signature.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
  const data = new TextEncoder().encode(encoded);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  if (!await crypto.subtle.verify("HMAC", key, decodedSignature, data)) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0))));
    return Number.isSafeInteger(payload.telegram_id) && payload.exp > Math.floor(Date.now() / 1000) ? String(payload.telegram_id) : null;
  } catch {
    return null;
  }
}

async function trackAnalyticsEvent(db, userId, eventType) {
  const allowed = new Set(["site_opened", "catalog_viewed", "favorite_added", "generation_started", "generation_succeeded", "trial_claimed", "checkout_opened", "payment_succeeded"]);
  if (!allowed.has(eventType)) return;
  await db.prepare("INSERT INTO analytics_events (id,user_id,event_type) VALUES (?,?,?)").bind(randomUUID(), userId, eventType).run();
}

// Фаза 5 миграции: витрина читает designs напрямую — public_catalog как вторая
// копия каталога исчезает (рассинхрон F-028/F-N1-03 невозможен структурно:
// правка карточки в админке мгновенно видна и на сайте, и в боте).
// При этом edge-кэш /catalog надо инвалидировать, иначе "мгновенно" превращается
// в "через минуту". Общий helper чистит оба варианта kind (ideas/masters).
async function invalidateCatalogCache() {
  if (typeof caches === "undefined") return;
  try {
    // Edge-кэш ключуется полным URL, включая limit/offset — инвалидируем
    // обе страницы первой порции, которыми пользуется фронт.
    for (const origin of ["https://nailmood.pages.dev", "https://api.internal"]) {
      for (const kind of ["ideas", "masters"]) {
        await caches.default.delete(new Request(`${origin}/catalog?kind=${kind}&limit=60&offset=0`));
        await caches.default.delete(new Request(`${origin}/catalog?kind=${kind}`));
      }
    }
  } catch (error) { console.error("catalog cache invalidation failed", error?.message || error); }
}
const parseList = (value) => {
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

export function designToPublicPayload(row, apiOrigin = "") {
  // Фаза 3.5: новые загрузки бота живут BLOB'ом в D1 (image_path = "blob:<id>")
  // и раздаются роутом /img/:id воркера — webp для них не рендерится (решение
  // §6.6), поэтому image и thumbnail указывают на один и тот же оригинал, srcset пуст.
  // apiOrigin пустой → относительный /img/:id: фронтенды ходят через same-origin
  // прокси (Pages Functions / proxy-worker), абсолютный origin не раскрывается.
  const blobMatch = /^blob:(\d+)$/.exec(String(row.image_path || ""));
  const image = blobMatch
    ? `${apiOrigin}/img/${blobMatch[1]}`
    : `images/${row.id}.webp`;
  return {
    id: row.id, title: row.title, description: row.description || "", shape: row.shape || "", length: row.length || "",
    colors: parseList(row.colors), style: row.style || "", decor: parseList(row.decor), materials: parseList(row.materials),
    technique: parseList(row.technique), designTypes: parseList(row.design_types),
    image,
    thumbnail: blobMatch ? image : `images/${row.id}-480.webp`,
    thumbnailSrcset: blobMatch ? "" : `images/${row.id}-320.webp 320w, images/${row.id}-480.webp 480w`,
    sourceType: row.source_type || "", createdAt: row.created_at || "", catalogKind: row.catalog_kind,
    // v2.0: автор работы мастера (masters_profile). master = null для общего каталога
    // и для работ, у которых мастер ещё не заполнил профиль. Аватар — /img/:id
    // (media_blobs), относительный путь: витрина ходит через same-origin прокси.
    master: row.master_name ? {
      id: row.master_user_id,
      name: row.master_name,
      city: row.master_city || "",
      avatar: row.master_avatar_blob_id ? `${apiOrigin}/img/${row.master_avatar_blob_id}` : "",
      username: String(row.master_username || "").trim(),
    } : null,
  };
}

export default {
  async fetch(request, env, executionCtx) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  const url = new URL(request.url);
  // Локальная тень модульного json: внутри fetch CORS-список знает env
  // (EXTRA_ALLOWED_ORIGINS), call-сайты не меняются.
  const json = (data, status = 200, req = request) => jsonWith(data, status, req, env);
  if (request.method === "GET" && url.pathname === "/catalog") {
    const kind = url.searchParams.get("kind") === "masters" ? "мастера" : "общий";
    // Пагинация API: limit/offset с границами (1..60), total для ленивой
    // загрузки фронта. Без параметров — первая страница по 60 (каталог ~250
    // карточек: 60 — первый экран + скролл-подгрузка).
    const limit = Math.min(60, Math.max(1, Number(url.searchParams.get("limit")) || 60));
    const offset = Math.max(0, Math.floor(Number(url.searchParams.get("offset")) || 0));
    // Витрина тянет весь каталог одним запросом (~236 КБ сжатого JSON) при
    // каждом открытии. Кэш на edge на 60 с снимает нагрузку с D1 и разгружает
    // CPU воркера на повторных запросах; правки каталога инвалидируют кэш
    // явно (invalidateCatalogCache), поэтому минута — только страховка.
    const cache = typeof caches !== "undefined" ? caches.default : null;
    const cacheKey = new Request(url.toString(), { method: "GET" });
    if (cache) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
    }
    // Явные колонки вместо SELECT *: витрина берёт из строки только поля
    // payload'а ниже; тяжёлые служебные (image_path оригинала и прочие)
    // не гоняются по сети D1 → воркер. Покрытие — idx_designs_kind_status
    // (0018): filter+sort идут по индексу без full scan.
    // v2.0: автор работы мастера подтягивается из masters_profile одним JOIN'ом
    // (без N+1): имя, город и флаг наличия аватара. Для общего каталога
    // master-колонки пустые.
    // «Написать мастеру» (20.12.2026): username для t.me-ссылки — из user_starts
    // (обновляется на каждом /start), фолбэк на creator_username карточки
    // (хранится с @, поэтому срезается).
    const rows = await env.DB.prepare(
      `SELECT d.id, d.title, d.description, d.shape, d.length, d.colors, d.style, d.decor, d.materials,
              d.technique, d.design_types, d.image_path, d.source_type, d.created_at, d.catalog_kind,
              d.creator_id AS master_user_id, mp.name AS master_name, mp.city AS master_city,
              CASE WHEN mp.avatar_blob_id IS NOT NULL AND mp.avatar_blob_id != 0 THEN 1 ELSE 0 END AS master_has_avatar,
              mp.avatar_blob_id AS master_avatar_blob_id,
              COALESCE(NULLIF(us.username, ''), NULLIF(REPLACE(d.creator_username, '@', ''), ''), '') AS master_username
       FROM designs d
       LEFT JOIN masters_profile mp ON mp.user_id = d.creator_id
       LEFT JOIN user_starts us ON us.user_id = d.creator_id
       WHERE d.status='опубликован' AND d.catalog_kind=? ORDER BY d.id DESC LIMIT ? OFFSET ?`
    ).bind(kind, limit, offset).all();
    const totalRow = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM designs WHERE status='опубликован' AND catalog_kind=?"
    ).bind(kind).first();
    const response = json({ designs: (rows.results || []).map(row => designToPublicPayload(row)), total: totalRow?.n || 0 }, 200, request);
    response.headers.set("cache-control", "public, max-age=0, s-maxage=60, stale-while-revalidate=120");
    if (cache && executionCtx?.waitUntil) executionCtx.waitUntil(cache.put(cacheKey, response.clone()));
    return response;
  }
  // Фаза 3.5: раздача новых загрузок (media_blobs). Байты Telegram как есть;
  // контент неизменяемый (id — автоинкремент, строка не перезаписывается),
  // поэтому долгий кэш. Публичный роут: картинки карточек видит любой посетитель
  // витрины, как и webp на Pages.
  const imgMatch = request.method === "GET" && url.pathname.match(/^\/img\/(\d+)$/);
  if (imgMatch) {
    // Edge-кэш (caches.default): картинки неизменяемы (id автоинкремент),
    // поэтому повторные запросы обслуживаются без обращения к D1.
    const cache = typeof caches !== "undefined" ? caches.default : null;
    const cacheKey = new Request(url.toString(), request);
    if (cache) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
    }
    const row = await env.DB.prepare("SELECT mime_type,data FROM media_blobs WHERE id=?").bind(Number(imgMatch[1])).first();
    if (!row || !row.data) return new Response("not found", { status: 404 });
    // D1 отдаёт BLOB числовым массивом, а не ArrayBuffer: Response из массива
    // дал бы пустое тело (найдено живой приёмкой 24.10). Приводим к байтам явно.
    const bytes = row.data instanceof Uint8Array ? row.data : Uint8Array.from(row.data);
    const response = new Response(bytes, {
      headers: {
        "content-type": row.mime_type || "image/jpeg",
        // immutable для браузера; s-maxage для edge-кэша CF (1 год).
        "cache-control": "public, max-age=31536000, s-maxage=31536000, immutable",
        ...corsHeaders(request, env),
      },
    });
    if (cache && executionCtx?.waitUntil) {
      executionCtx.waitUntil(cache.put(cacheKey, response.clone()));
    }
    return response;
  }
  // Фаза 2 миграции: вебхуки четырёх ботов (секрет в X-Telegram-Bot-Api-Secret-Token).
  if (url.pathname.startsWith("/tg/")) return handleBotRoute(request, env, url, executionCtx);
  // Тест-токен сайта принимается только в TG_TEST_MODE — после cutover (фаза 6)
  // режим переключится, и initData тест-бота снова перестанет действовать.
  const testWebToken = String(env.TG_TEST_MODE || "") === "true" ? String(env.TEST_MAIN_BOT_TOKEN || "").trim() : "";
  const user = await authenticatedUser(env.DB, request, env.BOT_AUTH_SECRET, env.TELEGRAM_BOT_TOKEN, testWebToken);
    const ownerTelegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
    const configuredOwnerId = String(env.ADMIN_TELEGRAM_USER_ID || "");
    const isOwner = (user && user.telegram_id === configuredOwnerId) || ownerTelegramId === configuredOwnerId;
    // F-007/M-02: источник истины ролей — user_roles (общая с ботами таблица),
    // а не users.role ('master'|'user', администратор там недостижим).
    const viewerTelegramId = user?.telegram_id || ownerTelegramId;
    const isAdmin = viewerTelegramId
      ? (await botUserRole(env.DB, env, Number(viewerTelegramId))) === ROLE_ADMIN
      : false;
    if (url.pathname.startsWith("/admin/") && !isOwner && !isAdmin) return json({ error: "unauthorized" }, 401, request);
    if (url.pathname.startsWith("/me/") && !user) return json({ error: "unauthorized" }, 401, request);
    if (url.pathname.startsWith("/internal/me/") && !user && !url.pathname.endsWith("/refund")) return json({ error: "unauthorized" }, 401, request);
    if (request.method === "GET" && url.pathname === "/internal/support-requests") {
      const telegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!telegramId || telegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      const rows = await env.DB.prepare("SELECT id,telegram_id,category,text FROM website_support_requests WHERE status='pending' ORDER BY created_at LIMIT 20").all();
      return json({ requests: rows.results || [] }, 200, request);
    }
    if (request.method === "POST" && /^\/internal\/support-requests\/[^/]+\/complete$/.test(url.pathname)) {
      const telegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!telegramId || telegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      const requestId = url.pathname.split("/")[3];
      const { ok: bodyOk, data: { status: opStatus, error = "" } = {} } = await safeJson(request);
      if (!bodyOk) return json({ error: "bad request" }, 400, request);
      if (!["applied", "failed"].includes(opStatus)) return json({ error: "invalid status" }, 400, request);
      await env.DB.prepare("UPDATE website_support_requests SET status=?,error=?,applied_at=datetime('now') WHERE id=? AND status='pending'")
        .bind(opStatus, String(error).slice(0, 200), requestId).run();
      return json({ ok: true }, 200, request);
    }
    if (request.method === "PATCH" && /^\/admin\/users\/\d+$/.test(url.pathname)) {
      // Фаза 5: прямая запись роли вместо очереди admin_user_operations —
      // user_roles (общая с ботами) + users.role (сайт) одним батчем.
      // Легас-роли подписки нормализуются в «пользователь» (M-02).
      if (!isOwner) return json({ error: "unauthorized" }, 401, request);
      const targetTelegramId = url.pathname.split("/").pop();
      const { ok: bodyOk, data: { role } = {} } = await safeJson(request);
      if (!bodyOk) return json({ error: "bad request" }, 400, request);
      const legacyAliases = { "пользователь с подпиской": "пользователь", "пользователь без подписки": "пользователь" };
      const normalizedRole = legacyAliases[role] || role;
      if (!["администратор", "мастер", "пользователь"].includes(normalizedRole)) return json({ error: "invalid role" }, 400, request);
      if (targetTelegramId === configuredOwnerId) return json({ error: "owner role is fixed" }, 400, request);
      // users.role хранит только master|user (скидка мастера на оплату);
      // администратор — свойство user_roles, сайт читает его оттуда.
      const siteRole = normalizedRole === "мастер" ? "master" : "user";
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO user_roles (telegram_id,role,assigned_by) VALUES (?,?,?) " +
          "ON CONFLICT(telegram_id) DO UPDATE SET role=excluded.role, assigned_at=datetime('now'), assigned_by=excluded.assigned_by"
        ).bind(Number(targetTelegramId), normalizedRole, Number(configuredOwnerId)),
        env.DB.prepare("INSERT OR IGNORE INTO users (id,telegram_id) VALUES (?,?)").bind(randomUUID(), String(targetTelegramId)),
        env.DB.prepare("UPDATE users SET role=? WHERE telegram_id=?").bind(siteRole, String(targetTelegramId)),
      ]);
      return json({ ok: true, telegramId: targetTelegramId, role: normalizedRole }, 200, request);
    }
    if (request.method === "GET" && url.pathname === "/admin/users") {
      // Фаза 5 (F-008): панель показывает роли из первоисточника user_roles ∪
      // user_starts, а не из зеркала admin_users.
      const rows = await env.DB.prepare(`
        SELECT known.telegram_id AS telegram_id,
               COALESCE(ur.role, 'пользователь') AS role,
               COALESCE(us.username, '') AS username,
               COALESCE(us.display_name, '') AS display_name,
               COALESCE(us.started_at, ur.assigned_at) AS created_at,
               COALESCE(ur.assigned_at, us.started_at) AS updated_at
        FROM (SELECT telegram_id FROM user_roles UNION SELECT user_id FROM user_starts) known
        LEFT JOIN user_roles ur ON ur.telegram_id = known.telegram_id
        LEFT JOIN user_starts us ON us.user_id = known.telegram_id
        ORDER BY created_at DESC, telegram_id DESC LIMIT 500
      `).all();
      return json({ users: rows.results || [] }, 200, request);
    }
    if (request.method === "GET" && url.pathname === "/admin/overview") {
      const [todayUsers, todayGenerations, todayPayments, failedGenerations, pendingReceipts, funnelRows] = await Promise.all([
        env.DB.prepare("SELECT COUNT(*) AS count FROM users WHERE date(created_at)=date('now')").first(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM generations WHERE date(created_at)=date('now')").first(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM orders WHERE status='paid' AND date(paid_at)=date('now')").first(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM generations WHERE status='failed' AND date(created_at)>=date('now','-7 day')").first(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM payment_receipts WHERE status='pending'").first(),
        env.DB.prepare("SELECT event_type,COUNT(*) AS count FROM analytics_events WHERE created_at>=datetime('now','-7 day') GROUP BY event_type").all(),
      ]);
      const events = Object.fromEntries((funnelRows.results || []).map(row => [row.event_type, row.count]));
      return json({ today: { users: todayUsers?.count || 0, generations: todayGenerations?.count || 0, payments: todayPayments?.count || 0 }, funnel: { days: 7, events }, attention: { failedGenerations: failedGenerations?.count || 0, pendingReceipts: pendingReceipts?.count || 0 } }, 200, request);
    }
    // Фаза 5: админка читает и пишет designs напрямую — очереди
    // admin_catalog_operations и зеркала admin_catalog/public_catalog исчезают:
    // правка мгновенно видна и витрине (/catalog из designs), и боту (тот же
    // designs). Рассинхроны F-028/F-N1-03/F-007 невозможны структурно.
    if (["GET", "PATCH", "DELETE"].includes(request.method) && /^\/admin\/catalog\/\d+$/.test(url.pathname)) {
      const designId = Number(url.pathname.split("/").pop());
      if (request.method === "GET") {
        const row = await env.DB.prepare("SELECT * FROM designs WHERE id=?").bind(designId).first();
        return row ? json({ card: {
          id: row.id, title: row.title, description: row.description, shape: row.shape, length: row.length,
          colors: parseList(row.colors), style: row.style, decor: parseList(row.decor),
          technique: parseList(row.technique), design_types: parseList(row.design_types),
          materials: parseList(row.materials), status: row.status, catalog_kind: row.catalog_kind,
        } }, 200, request) : json({ error: "card not found" }, 404, request);
      }
      if (request.method === "DELETE") {
        const deleted = await env.DB.prepare("DELETE FROM designs WHERE id=?").bind(designId).run();
        if (Number(deleted.meta?.changes || 0) && executionCtx?.waitUntil) executionCtx.waitUntil(invalidateCatalogCache());
        return Number(deleted.meta?.changes || 0)
          ? json({ ok: true }, 200, request)
          : json({ error: "card not found" }, 404, request);
      }
      const parsed = await safeJson(request);
      if (!parsed.ok) return json({ error: "bad request" }, 400, request);
      const received = parsed.data;
      const scalarFields = ["title", "description", "shape", "length", "style", "status", "catalog_kind"];
      const listFields = ["colors", "decor", "technique", "design_types"];
      // Правки из мини-аппа идут кнопками по канону (задача Todoist 01.11):
      // scalar shape/length/style обязаны входить в канон воркера — значение
      // мимо канона это 400, а не тихо записанная ерунда, ломающая фильтры.
      const scalarCanons = {
        shape: SHAPE_CANON_VALUES,
        length: LENGTH_CANON_VALUES,
        style: STYLE_CANON_VALUES,
      };
      const updates = [];
      const args = [];
      for (const [key, value] of Object.entries(received || {})) {
        if (scalarFields.includes(key) && typeof value === "string") {
          const canon = scalarCanons[key];
          if (canon && !canon.includes(value)) {
            return json({ error: `invalid ${key}`, allowed: canon }, 400, request);
          }
          updates.push(`${key}=?`);
          args.push(key === "shape" ? normalizeShape(value) : value);
        } else if (listFields.includes(key) && Array.isArray(value) && value.every(v => typeof v === "string")) {
          updates.push(`${key}=?`);
          args.push(JSON.stringify(value.filter(v => v.trim()).map(v => v.trim())));
        }
      }
      if (!updates.length) return json({ error: "no editable fields" }, 400, request);
      if (updates.includes("status=?") && !["опубликован", "черновик"].includes(received.status)) return json({ error: "invalid status" }, 400, request);
      if (updates.includes("catalog_kind=?") && !["общий", "мастера"].includes(received.catalog_kind)) return json({ error: "invalid catalog kind" }, 400, request);
      args.push(designId);
      const updated = await env.DB.prepare(`UPDATE designs SET ${updates.join(", ")} WHERE id=?`).bind(...args).run();
      if (Number(updated.meta?.changes || 0) && executionCtx?.waitUntil) executionCtx.waitUntil(invalidateCatalogCache());
      return Number(updated.meta?.changes || 0)
        ? json({ ok: true, id: designId }, 200, request)
        : json({ error: "card not found" }, 404, request);
    }
    if (request.method === "GET" && url.pathname === "/admin/payments") {
      const [payments, receipts] = await Promise.all([
        env.DB.prepare("SELECT id,product_name,amount_minor,currency,status,provider,created_at,paid_at FROM orders ORDER BY created_at DESC LIMIT 100").all(),
        env.DB.prepare("SELECT payment_receipts.order_id,payment_receipts.status,payment_receipts.created_at,payment_receipts.sent_at,orders.product_name,orders.amount_minor,users.telegram_id FROM payment_receipts JOIN orders ON orders.id=payment_receipts.order_id JOIN users ON users.id=payment_receipts.user_id ORDER BY payment_receipts.created_at DESC LIMIT 100").all(),
      ]);
      return json({ payments: payments.results || [], receipts: receipts.results || [] }, 200, request);
    }
    if (request.method === "GET" && url.pathname === "/me/account") return json(await accountSummary(env.DB, user.id), 200, request);
    if (url.pathname === "/internal/me/generation-access") {
      if (!user) return json({ error: "unauthorized" }, 401, request);
      if (request.method === "GET") {
        const entitlement = await env.DB.prepare("SELECT 1 FROM entitlements WHERE user_id=? AND generations_remaining>0 AND (expires_at IS NULL OR expires_at>datetime('now')) LIMIT 1").bind(user.id).first();
        return json({ available: Boolean(entitlement) }, 200, request);
      }
      if (request.method === "POST") {
        // The bot path spends exactly the same credit as /me/generations, so it
        // inherits the site's per-user throttle and its single-flight rule.
        // The site's per-IP cap is deliberately NOT inherited: every bot request
        // arrives from one host, so an IP cap would throttle all users at once.
        // A global hourly cap bounds the damage instead — it is the only guard
        // that holds when a leaked bot token is spread across many identities.
        if (!await enforceRateLimit(env.DB, "generation", `user:${user.telegram_id}`, INTERNAL_GENERATION_LIMITS.perUser.limit, INTERNAL_GENERATION_LIMITS.perUser.windowSeconds)) return json({ error: "Слишком много попыток. Попробуйте позже." }, 429, request);
        if (!await enforceRateLimit(env.DB, "generation-global", "global", internalGenerationGlobalLimit(env), INTERNAL_GENERATION_LIMITS.global.windowSeconds)) {
          try { await reportCriticalEvent(env.DB, env, "generation_abuse", { telegramId: String(user.telegram_id) }); } catch (alertError) { console.error("critical alert failed", alertError?.message || alertError); }
          return json({ error: "Слишком много попыток. Попробуйте позже." }, 429, request);
        }
        const running = await env.DB.prepare("SELECT COUNT(*) AS count FROM generations WHERE user_id=? AND status='running'").bind(user.id).first();
        if ((running?.count || 0) >= 1) return json({ error: "Предыдущая генерация ещё выполняется." }, 429, request);
        await refillDailyAllowances(env.DB, user.id);
        const entitlement = await env.DB.prepare("SELECT id FROM entitlements WHERE user_id=? AND generations_remaining>0 AND (expires_at IS NULL OR expires_at>datetime('now')) ORDER BY CASE product_type WHEN 'package' THEN 0 WHEN 'trial' THEN 0 ELSE 1 END, created_at LIMIT 1").bind(user.id).first();
        if (!entitlement) return json({ error: "no active generation access" }, 409, request);
        const reserved = await env.DB.prepare("UPDATE entitlements SET generations_remaining=generations_remaining-1 WHERE id=? AND generations_remaining>0").bind(entitlement.id).run();
        if (!reserved.meta?.changes) return json({ error: "no active generation access" }, 409, request);
        const generationId = randomUUID();
        await env.DB.prepare("INSERT INTO generations (id,user_id,entitlement_id,status) VALUES (?,?,?,'running')").bind(generationId, user.id, entitlement.id).run();
        return json({ generationId }, 200, request);
      }
    }
    if (request.method === "POST" && /^\/internal\/me\/generation-access\/[^/]+\/complete$/.test(url.pathname)) {
      const generationId = url.pathname.split("/")[4];
      const completed = await env.DB.prepare("UPDATE generations SET status='succeeded',completed_at=datetime('now') WHERE id=? AND user_id=? AND status='running'").bind(generationId, user.id).run();
      return completed.meta?.changes ? json({ ok: true }, 200, request) : json({ error: "generation unavailable" }, 409, request);
    }
    if (request.method === "POST" && /^\/internal\/me\/generation-access\/[^/]+\/refund$/.test(url.pathname)) {
      // Refunds are server-to-server (bot HMAC token) only: a browser client
      // authenticated via initData may consume and complete generations, but
      // must never be able to roll credits back on its own.
      const botTelegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      const generationId = url.pathname.split("/")[4];
      const owner = botTelegramId
        ? await env.DB.prepare("SELECT id FROM users WHERE telegram_id=?").bind(String(botTelegramId)).first()
        : null;
      const generation = owner
        ? await env.DB.prepare("SELECT id,entitlement_id,status FROM generations WHERE id=? AND user_id=?").bind(generationId, owner.id).first()
        : null;
      if (!generation || generation.status !== "running") return json({ error: "generation unavailable" }, 409, request);
      // F-005: the pre-check above is not atomic with the batch — two concurrent
      // (or bot-retried) refunds both pass it. The credit return is gated by
      // changes() from the status flip, so exactly one request can refund.
      await env.DB.batch([
        env.DB.prepare("UPDATE generations SET status='failed',completed_at=datetime('now') WHERE id=? AND status='running'").bind(generationId),
        env.DB.prepare("UPDATE entitlements SET generations_remaining=generations_remaining+1 WHERE id=? AND changes()=1").bind(generation.entitlement_id),
      ]);
      return json({ ok: true }, 200, request);
    }
    if (request.method === "POST" && url.pathname === "/me/events") {
      const eventSubjects = rateLimitSubjects(request, user);
      const eventsAllowed = await Promise.all(eventSubjects.map(subject => enforceRateLimit(env.DB, "events", subject, 30, 600)));
      if (eventsAllowed.includes(false)) return json({ error: "Слишком много попыток. Попробуйте позже." }, 429, request);
      const { ok: bodyOk, data: { eventType } = {} } = await safeJson(request);
      if (!bodyOk) return json({ error: "bad request" }, 400, request);
      await trackAnalyticsEvent(env.DB, user.id, eventType);
      return json({ ok: true }, 202, request);
    }
    if (request.method === "GET" && url.pathname === "/me/favorites") {
      const rows = await env.DB.prepare("SELECT design_id FROM favorites WHERE user_id=? ORDER BY created_at DESC").bind(user.id).all();
      return json({ designIds: rows.results.map(row => row.design_id) }, 200, request);
    }
    if (request.method === "POST" && url.pathname.startsWith("/me/favorites/")) {
      const designId = Number(url.pathname.split("/").pop());
      if (!Number.isSafeInteger(designId) || designId < 1) return json({ error: "invalid design" }, 400, request);
      const favoriteSubjects = rateLimitSubjects(request, user);
      const favoritesAllowed = await Promise.all(favoriteSubjects.map(subject => enforceRateLimit(env.DB, "favorites", subject, 120, 600)));
      if (favoritesAllowed.includes(false)) return json({ error: "Слишком много попыток. Попробуйте позже." }, 429, request);
      // Явное состояние в теле ({favorite:true|false}) — идемпотентный путь сайта;
      // запрос без тела остаётся совместимым toggle для старых клиентов.
      const { data: favoriteBody = {} } = await safeJson(request);
      const desired = favoriteBody.favorite;
      const result = desired === true || desired === false
        ? await setFavorite(env.DB, user.id, designId, desired)
        : await toggleFavorite(env.DB, user.id, designId);
      if (result.favorite && (desired === true ? result.changed : desired === undefined)) {
        await trackAnalyticsEvent(env.DB, user.id, "favorite_added");
      }
      return json(result, 200, request);
    }
    if (request.method === "POST" && url.pathname === "/me/support") {
      // Mini App browsers authenticate with Telegram initData (same as every
      // other /me route), never with a bot HMAC token.
      if (!user) return json({ error: "unauthorized" }, 401, request);
      const supportSubjects = rateLimitSubjects(request, user);
      const supportAllowed = await Promise.all(supportSubjects.map(subject => enforceRateLimit(env.DB, "support", subject, 5, 3600)));
      if (supportAllowed.includes(false)) return json({ error: "Слишком много попыток. Попробуйте позже." }, 429, request);
      const telegramId = String(user.telegram_id);
      const pendingSupport = await env.DB.prepare("SELECT COUNT(*) AS count FROM website_support_requests WHERE telegram_id=? AND status='pending' AND created_at>=datetime('now','-24 hours')").bind(telegramId).first();
      if ((pendingSupport?.count || 0) > 3) return json({ error: "Слишком много попыток. Попробуйте позже." }, 429, request);
      const { ok: bodyOk, data: { category, text } = {} } = await safeJson(request);
      if (!bodyOk) return json({ error: "bad request" }, 400, request);
      const allowed = ["generation", "catalog", "payment", "other"];
      const cleanText = String(text || "").trim();
      if (!allowed.includes(category)) return json({ error: "Выбери вид обращения" }, 400, request);
      if (cleanText.length < 5 || cleanText.length > 2000) return json({ error: "Опиши обращение текстом (5–2000 символов)" }, 400, request);
      const id = randomUUID();
      await env.DB.prepare("INSERT INTO website_support_requests (id,telegram_id,category,text) VALUES (?,?,?,?)")
        .bind(id, telegramId, category, cleanText).run();
      // 08.11: импорт в поддержку больше не живёт в удалённом Python-контуре —
      // пробуем сразу (обращение мгновенно видно сапорт-боту). Провал не
      // роняет ответ пользователю: строка остаётся pending и её довозит
      // почасовой свип importPendingWebsiteSupport в cron.
      try {
        await importWebsiteSupportRequest(botDeps(env), { id, telegram_id: telegramId, category, text: cleanText });
        await env.DB.prepare("UPDATE website_support_requests SET status='applied',applied_at=datetime('now') WHERE id=? AND status='pending'").bind(id).run();
      } catch (error) {
        console.error("website support import failed, will retry", error?.message || error);
      }
      return json({ ok: true, id }, 200, request);
    }
    if (request.method === "POST" && url.pathname === "/me/trial") {
      const trialSubjects = rateLimitSubjects(request, user);
      const trialAllowed = await Promise.all(trialSubjects.map(subject => enforceRateLimit(env.DB, "trial", subject, 1, 3600)));
      const ipTrialAllowed = await enforceRateLimit(env.DB, "trial-ip", `ip:${clientIp(request)}`, 5, 86400);
      if (trialAllowed.includes(false) || !ipTrialAllowed) return json({ error: "Слишком много попыток. Попробуйте позже." }, 429, request);
      try {
        const trial = await claimTrial(env.DB, user.id);
        await trackAnalyticsEvent(env.DB, user.id, "trial_claimed");
        return json(trial, 200, request);
      } catch (error) {
        // F-016: same whitelist as /payments — internal failures stay internal.
        return json({ error: publicErrorMessage(error, "Trial request failed") }, 409, request);
      }
    }
    if (request.method === "POST" && url.pathname === "/me/generations") {
      if (!await enforceRateLimit(env.DB, "generation", `user:${user.telegram_id}`, 1, 60)) return json({ error: "Слишком много попыток. Попробуйте позже." }, 429, request);
      if (!await enforceRateLimit(env.DB, "generation", `ip:${clientIp(request)}`, 10, 3600)) return json({ error: "Слишком много попыток. Попробуйте позже." }, 429, request);
      let generation;
      let references;
      let preferences;
      try {
        const { ok: bodyOk, data: { references: parsedReferences, preferences: parsedPreferences } = {} } = await safeJson(request);
        if (!bodyOk) return json({ error: "bad request" }, 400, request);
        // Single-flight учитывает и running, и queued: фоновая веб-генерация
        // живёт в queued всё время выполнения в waitUntil.
        const running = await env.DB.prepare("SELECT COUNT(*) AS count FROM generations WHERE user_id=? AND status IN ('running','queued')").bind(user.id).first();
        if ((running?.count || 0) >= 1) return json({ error: "Предыдущая генерация ещё выполняется." }, 429, request);
        await trackAnalyticsEvent(env.DB, user.id, "generation_started");
        generation = await generationRequest(env.DB, user, parsedReferences, typeof parsedPreferences === "string" ? parsedPreferences : "");
        references = parsedReferences;
        preferences = typeof parsedPreferences === "string" ? parsedPreferences : "";
      } catch (error) {
        console.error("website generation failed", error?.message || error);
        if (generation) await refundGeneration(env.DB, generation);
        try { await reportCriticalEvent(env.DB, env, "generation_failure"); } catch (alertError) { console.error("critical alert failed", alertError?.message || alertError); }
        return json({ error: "Не удалось создать идеи." }, 502, request);
      }
      // waitUntil живёт максимум ~30 с после ответа (лимит CF Workers), а
      // генерация занимает минуты — в проде она здесь НЕ запускается: строка
      // остаётся 'queued' с input_json и её забирает минутный cron
      // (processQueuedGenerations). Синхронный fallback — только для тестов
      // без executionCtx.
      if (!executionCtx?.waitUntil) await runWebsiteGenerationBackground(env, { generation, user, references, preferences });
      return json({ id: generation.id, queued: true }, 202, request);
    }
    if (request.method === "POST" && url.pathname === "/payments") {
      if (!user) return json({ error: "unauthorized" }, 401, request);
      if (!await enforceRateLimit(env.DB, "payment", `user:${user.telegram_id}`, 3, 600)) return json({ error: "Слишком много попыток. Попробуйте позже." }, 429, request);
      if (!await enforceRateLimit(env.DB, "payment", `ip:${clientIp(request)}`, 30, 3600)) return json({ error: "Слишком много попыток. Попробуйте позже." }, 429, request);
      const { ok: bodyOk, data: { productId } = {} } = await safeJson(request);
      if (!bodyOk) return json({ error: "bad request" }, 400, request);
      try {
        const payment = await createYooKassaPayment(env.DB, { telegramId: user.telegram_id, productId }, {
          shopId: env.YOOKASSA_SHOP_ID,
          secretKey: env.YOOKASSA_SECRET_KEY,
          // F-N3-07: [vars] YOOKASSA_SUCCESS_URL overrides the legacy default.
          returnUrl: env.YOOKASSA_SUCCESS_URL || "https://nailmood.pages.dev/?payment=success",
        });
        await trackAnalyticsEvent(env.DB, user.id, "checkout_opened");
        return json(payment, 200, request);
      } catch (error) {
        // F-016: only whitelisted business messages leave the worker; D1 and
        // provider internals (table/index names) are replaced with a neutral text.
        const known = PUBLIC_ERROR_MESSAGES.has(error?.message);
        return json({ error: known ? error.message : "Payment request failed" }, known && (error.message === "Unknown product" || error.message === "Unknown user") ? 400 : 502, request);
      }
    }
    if (request.method === "POST" && url.pathname === "/internal/user-role") {
      const actorTelegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!actorTelegramId || actorTelegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      const { ok: bodyOk, data: { telegram_id: targetTelegramId, role } = {} } = await safeJson(request);
      if (!bodyOk) return json({ error: "bad request" }, 400, request);
      if (!/^\d+$/.test(String(targetTelegramId || "")) || !["master", "user"].includes(role)) return json({ error: "invalid role" }, 400, request);
      await env.DB.prepare(
        "INSERT INTO users (id,telegram_id,role) VALUES (?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET role=excluded.role"
      ).bind(randomUUID(), String(targetTelegramId), role).run();
      return json({ telegramId: String(targetTelegramId), role }, 200, request);
    }
    if (request.method === "POST" && url.pathname === "/internal/generation-entitlement") {
      const actorTelegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!actorTelegramId || actorTelegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      const { ok: bodyOk, data: { telegram_id: targetTelegramId, product_id: productId } = {} } = await safeJson(request);
      if (!bodyOk) return json({ error: "bad request" }, 400, request);
      const product = PRODUCTS[productId];
      if (!/^\d+$/.test(String(targetTelegramId || "")) || !product) return json({ error: "invalid product" }, 400, request);
      const target = await env.DB.prepare("SELECT id FROM users WHERE telegram_id=?").bind(String(targetTelegramId)).first();
      if (!target) return json({ error: "unknown user" }, 404, request);
      // 19.12.2026: одна активная подписка — повторная выдача владельцем 409.
      if (product.type === "subscription" && await hasActiveSubscription(env.DB, target.id)) {
        return json({ error: "Subscription already active" }, 409, request);
      }
      const entitlementId = randomUUID();
      const expires = product.durationDays === 3 ? "datetime('now','+3 days')" : "datetime('now','+30 days')";
      const isSubscription = product.type === "subscription";
      await env.DB.prepare(`INSERT INTO entitlements (id,user_id,product_type,product_name,generations_total,generations_remaining,expires_at,daily_generations,allowance_date,source) VALUES (?,?,?,?,?,?,${expires},?,?,?)`)
        .bind(entitlementId, target.id, product.type, product.name, product.generations, product.generations, isSubscription ? product.generations : null, isSubscription ? todayUTC() : null, "manual").run();
      return json({ entitlementId, telegramId: String(targetTelegramId), productId }, 200, request);
    }
    // Реанализ карточки каталога (массовая переразметка 28.10.2026): владелец
    // присылает фото (multipart, поле image) — воркер гонит его через
    // analyzeWithPool и перезаписывает поля разметки designs. Идемпотентен по
    // designId; IrrelevantImageError не трогает строку (карточка остаётся).
    if (request.method === "POST" && url.pathname === "/internal/catalog/reanalyze") {
      const actorTelegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!actorTelegramId || actorTelegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      // F2-007: роут гонит картинку в base64 к AI-провайдеру — без лимита размера
      // и rate-limit это биллинг-дыра (владелец или компрометированный HMAC-ключ).
      if (!await enforceRateLimit(env.DB, "reanalyze", `owner:${actorTelegramId}`, 10, 3600)) return json({ error: "Слишком много реанализов. Попробуйте позже." }, 429, request);
      const contentType = request.headers.get("content-type") || "";
      const multipart = contentType.includes("multipart/form-data");
      if (!multipart) return json({ error: "multipart form with designId and image required" }, 400, request);
      const form = await request.formData();
      const designId = Number(form.get("designId"));
      const image = form.get("image");
      if (!Number.isSafeInteger(designId) || designId < 1 || !image || typeof image === "string") return json({ error: "invalid designId or image" }, 400, request);
      const bytes = new Uint8Array(await image.arrayBuffer());
      if (!bytes.length) return json({ error: "empty image" }, 400, request);
      if (bytes.length > 2 * 1024 * 1024) return json({ error: "image exceeds 2 MB" }, 413, request);
      const row = await env.DB.prepare("SELECT id,image_path FROM designs WHERE id=?").bind(designId).first();
      if (!row) return json({ error: "design not found" }, 404, request);
      let analysis;
      try {
        analysis = await analyzeWithPool(env, { bytes, mimeType: image.type || "image/jpeg", userId: Number(actorTelegramId), count: 0 });
      } catch (error) {
        if (error && error.name === "IrrelevantImageError") return json({ error: "not a manicure photo" }, 422, request);
        console.error("reanalyze failed", designId, error?.message || error);
        return json({ error: "analyzer failed" }, 502, request);
      }
      const jsonList = value => JSON.stringify(Array.isArray(value) ? value : []);
      await env.DB.prepare(
        "UPDATE designs SET title=?,description=?,shape=?,length=?,colors=?,style=?,decor=?,materials=?,technique=?,design_types=?,ai_analyzed_at=?,ai_confidence=?,ai_review_status=? WHERE id=?"
      ).bind(
        analysis.title, analysis.description, analysis.shape, analysis.length,
        jsonList(analysis.colors), analysis.style, jsonList(analysis.decor), jsonList(analysis.materials),
        jsonList(analysis.technique), jsonList(analysis.design_types),
        new Date().toISOString(), JSON.stringify(analysis.ai_confidence || {}), analysis.ai_review_status || "",
        designId,
      ).run();
      return json({ ok: true, id: designId, style: analysis.style, materials: analysis.materials, technique: analysis.technique, decor: analysis.decor }, 200, request);
    }
    // T1-A (аудит 30.10, вариант A): Pinterest-контур каталога живёт на воркере.
    // Два owner-роута: scan (какие пины по ссылке новые) и import (скачать,
    // AI-разметка через analyzeWithPool, media_blobs + designs + журнал
    // увиденного). Локальный Python-контур заморожен — один источник истины.
    if (url.pathname === "/internal/catalog/pinterest/scan") {
      const actorTelegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!actorTelegramId || actorTelegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      if (request.method !== "GET") return json({ error: "method not allowed" }, 405, request);
      const limit = Number(url.searchParams.get("limit") || 25);
      let scan;
      try {
        scan = await scanPins(env, { url: url.searchParams.get("url") || "", limit });
      } catch (error) {
        return json({ error: "scan failed", detail: String(error?.message || error).slice(0, 300) }, 502, request);
      }
      return json({ found: scan.found, skippedSeen: scan.skippedSeen, fresh: scan.fresh }, 200, request);
    }
    if (request.method === "POST" && url.pathname === "/internal/catalog/pinterest/import") {
      const actorTelegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!actorTelegramId || actorTelegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      if (!await enforceRateLimit(env.DB, "pinterest-import", `owner:${actorTelegramId}`, 60, 3600)) return json({ error: "Слишком много импортов. Попробуйте позже." }, 429, request);
      const { ok: bodyOk, data: { pins = [] } = {} } = await safeJson(request);
      if (!bodyOk || !Array.isArray(pins) || !pins.length || pins.length > 30) return json({ error: "pins: массив 1–30 элементов из scan-ответа" }, 400, request);
      const results = [];
      for (const pin of pins) {
        if (!pin || typeof pin !== "object" || !pin.image_url || !pin.image_key) {
          results.push({ image_key: String(pin?.image_key || ""), status: "skipped", reason: "битый элемент пина" });
          continue;
        }
        const pinKey = pin.pin_id ? `pin:${pin.pin_id}` : `img:${pin.image_key}`;
        try {
          const { bytes, mimeType } = await downloadPinImage(env, pin.image_url);
          // Дедуп по содержимому (до дорогого AI-запроса, как import_photo).
          const imageHash = await sha256Bytes(bytes);
          const duplicate = await env.DB.prepare("SELECT id FROM designs WHERE ai_image_hash=?").bind(imageHash).first();
          if (duplicate) {
            await markSeen(env.DB, pinKey, "pinterest");
            results.push({ image_key: pin.image_key, status: "duplicate", design_id: duplicate.id });
            continue;
          }
          const inserted = await env.DB.prepare(
            "INSERT INTO media_blobs (mime_type,data,size_bytes,file_name) VALUES (?,?,?,?)"
          ).bind(mimeType, bytes, bytes.length, `pinterest_${pin.image_key}`).run();
          const blobId = Number(inserted.meta?.last_row_id || 0);
          if (!blobId) throw new Error("media_blobs insert failed");
          try {
            const analysis = await analyzeWithPool(env, { bytes, mimeType, userId: Number(actorTelegramId), count: results.length });
            const jsonList = value => JSON.stringify(Array.isArray(value) ? value : []);
            await env.DB.prepare(
              `INSERT INTO designs (title,description,shape,length,colors,style,decor,materials,technique,design_types,
                 image_path,source_type,status,ai_image_hash,ai_analyzed_at,ai_confidence,ai_review_status,catalog_kind)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
            ).bind(
              analysis.title, analysis.description, analysis.shape, analysis.length,
              jsonList(analysis.colors), analysis.style, jsonList(analysis.decor), jsonList(analysis.materials),
              jsonList(analysis.technique), jsonList(analysis.design_types),
              `blob:${blobId}`, "Pinterest", "опубликован",
              imageHash, new Date().toISOString(), JSON.stringify(analysis.ai_confidence || {}), analysis.ai_review_status || "", "общий",
            ).run();
            const design = await env.DB.prepare("SELECT id FROM designs WHERE image_path=?").bind(`blob:${blobId}`).first();
            await markSeen(env.DB, pinKey, "pinterest", design?.id || null);
            results.push({ image_key: pin.image_key, status: "imported", design_id: design?.id });
          } catch (error) {
            // Разметка не удалась / «не маникюр» — blob чистим, как unlink в Python.
            try { await env.DB.prepare("DELETE FROM media_blobs WHERE id=?").bind(blobId).run(); } catch { /* уже удалён */ }
            if (error && error.name === "IrrelevantImageError") {
              await markSeen(env.DB, pinKey, "pinterest");
              results.push({ image_key: pin.image_key, status: "not_manicure" });
            } else {
              results.push({ image_key: pin.image_key, status: "failed", reason: String(error?.message || error).slice(0, 200) });
            }
          }
        } catch (error) {
          results.push({ image_key: pin.image_key, status: "failed", reason: String(error?.message || error).slice(0, 200) });
        }
      }
      const summary = results.reduce((acc, item) => { acc[item.status] = (acc[item.status] || 0) + 1; return acc; }, {});
      if (summary.imported && executionCtx?.waitUntil) executionCtx.waitUntil(invalidateCatalogCache());
      return json({ ok: true, summary, results }, 200, request);
    }
    // Разовый синк карточек из локальной SQLite в D1 (F2-001, T1-A): владелец
    // присылает { cards: [{design_id, mime_type, data_base64}] } — воркер
    // проходит тот же путь, что Pinterest-импорт (дедуп, разметка, blob).
    if (request.method === "POST" && url.pathname === "/internal/catalog/pinterest/sync") {
      const actorTelegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!actorTelegramId || actorTelegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      if (!await enforceRateLimit(env.DB, "pinterest-sync", `owner:${actorTelegramId}`, 30, 3600)) return json({ error: "Слишком много запросов синка. Попробуйте позже." }, 429, request);
      const { ok: bodyOk, data: { cards = [] } = {} } = await safeJson(request);
      if (!bodyOk || !Array.isArray(cards) || !cards.length || cards.length > 10) return json({ error: "cards: массив 1–10 элементов" }, 400, request);
      const results = [];
      for (const card of cards) {
        if (!card || !Number.isSafeInteger(card.design_id) || typeof card.data_base64 !== "string" || !card.data_base64) {
          results.push({ design_id: card?.design_id, status: "skipped", reason: "битый элемент" });
          continue;
        }
        try {
          const bytes = Uint8Array.from(atob(card.data_base64), char => char.charCodeAt(0));
          const imageHash = await sha256Bytes(bytes);
          const duplicate = await env.DB.prepare("SELECT id FROM designs WHERE ai_image_hash=?").bind(imageHash).first();
          if (duplicate) {
            results.push({ design_id: card.design_id, status: "duplicate", new_id: duplicate.id });
            continue;
          }
          const inserted = await env.DB.prepare(
            "INSERT INTO media_blobs (mime_type,data,size_bytes,file_name) VALUES (?,?,?,?)"
          ).bind(card.mime_type || "image/jpeg", bytes, bytes.length, `sync_${card.design_id}`).run();
          const blobId = Number(inserted.meta?.last_row_id || 0);
          if (!blobId) throw new Error("media_blobs insert failed");
          try {
            const analysis = await analyzeWithPool(env, { bytes, mimeType: card.mime_type || "image/jpeg", userId: Number(actorTelegramId), count: results.length });
            const jsonList = value => JSON.stringify(Array.isArray(value) ? value : []);
            await env.DB.prepare(
              `INSERT INTO designs (title,description,shape,length,colors,style,decor,materials,technique,design_types,
                 image_path,source_type,status,ai_image_hash,ai_analyzed_at,ai_confidence,ai_review_status,catalog_kind)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
            ).bind(
              analysis.title, analysis.description, analysis.shape, analysis.length,
              jsonList(analysis.colors), analysis.style, jsonList(analysis.decor), jsonList(analysis.materials),
              jsonList(analysis.technique), jsonList(analysis.design_types),
              `blob:${blobId}`, "Pinterest", "опубликован",
              imageHash, new Date().toISOString(), JSON.stringify(analysis.ai_confidence || {}), analysis.ai_review_status || "", "общий",
            ).run();
            const design = await env.DB.prepare("SELECT id FROM designs WHERE image_path=?").bind(`blob:${blobId}`).first();
            results.push({ design_id: card.design_id, status: "imported", new_id: design?.id });
          } catch (error) {
            try { await env.DB.prepare("DELETE FROM media_blobs WHERE id=?").bind(blobId).run(); } catch { /* уже удалён */ }
            results.push({ design_id: card.design_id, status: String(error?.name === "IrrelevantImageError" ? "not_manicure" : "failed"), reason: String(error?.message || error).slice(0, 200) });
          }
        } catch (error) {
          results.push({ design_id: card.design_id, status: "failed", reason: String(error?.message || error).slice(0, 200) });
        }
      }
      const summary = results.reduce((acc, item) => { acc[item.status] = (acc[item.status] || 0) + 1; return acc; }, {});
      return json({ ok: true, summary, results }, 200, request);
    }
    if (/^\/internal\/receipts\/[^/]+$/.test(url.pathname)) {
      const telegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!telegramId || telegramId !== String(env.ADMIN_TELEGRAM_USER_ID || "")) return json({ error: "unauthorized" }, 401, request);
      const orderId = url.pathname.split("/").pop();
      if (request.method === "GET") {
        const receipt = await env.DB.prepare("SELECT payment_receipts.status, users.telegram_id FROM payment_receipts JOIN users ON users.id=payment_receipts.user_id WHERE payment_receipts.order_id=?").bind(orderId).first();
        return receipt ? json(receipt, 200, request) : json({ error: "receipt not found" }, 404, request);
      }
      if (request.method === "POST") {
        const updated = await env.DB.prepare("UPDATE payment_receipts SET status='sent',sent_at=datetime('now') WHERE order_id=? AND status='pending'").bind(orderId).run();
        return updated.meta?.changes ? json({ ok: true }, 200, request) : json({ error: "receipt unavailable" }, 409, request);
      }
    }
    if (request.method === "POST" && url.pathname === "/webhooks/yookassa") {
      const response = await handleYooKassaWebhook(env.DB, request, {
        shopId: env.YOOKASSA_SHOP_ID,
        secretKey: env.YOOKASSA_SECRET_KEY,
        receiptBotToken: env.RECEIPT_BOT_TOKEN,
        receiptOwnerTelegramId: env.ADMIN_TELEGRAM_USER_ID,
        mainBotToken: env.TELEGRAM_BOT_TOKEN,
      });
      if (response.status >= 500) {
        try { await reportCriticalEvent(env.DB, env, "webhook_failure", { provider: "YooKassa" }); } catch (alertError) { console.error("critical alert failed", alertError?.message || alertError); }
      }
      return response;
    }
    return json({ error: "not found" }, 404, request);
  },
  async scheduled(event, env, ctx) {
    if (event?.cron === "* * * * *") {
      await processQueuedGenerations(env);
      await processNotificationOutbox(env);
      // Очередь AI-разметки загрузок каталога (21.12.2026): фото, отпущенные
      // кнопкой «Завершить загрузку», размечаются с ограничением одновременности.
      await processMarkupQueue(env);
      // Свип обращений с сайта — раз в час (не каждую минуту: инлайн-импорт
      // в /me/support закрывает 99%, здесь только довеска провалившихся).
      if (new Date().getUTCMinutes() === 13) {
        await importPendingWebsiteSupport(env).catch(error => console.error("support sweep failed", error?.message || error));
      }
      return;
    }
    await env.DB.batch([
      // Reset every active subscription to its per-day allowance. Runs nightly so
      // balances recover at midnight even without any generation activity.
      env.DB.prepare(`
        UPDATE entitlements
        SET generations_remaining = daily_generations,
            allowance_date = date('now')
        WHERE product_type = 'subscription'
          AND daily_generations IS NOT NULL
          AND (allowance_date IS NULL OR allowance_date < date('now'))
          AND (expires_at IS NULL OR expires_at > datetime('now'))
      `),
      // F-015: analytics and critical alerts grew without bound. Both keep a
      // 90-day window (created_at exists on analytics_events since 0009 and on
      // critical_event_alerts since 0011); dashboards only look back 7 days.
      env.DB.prepare("DELETE FROM analytics_events WHERE created_at < datetime('now','-90 days')"),
      env.DB.prepare("DELETE FROM critical_event_alerts WHERE created_at < datetime('now','-90 days')"),
      env.DB.prepare("UPDATE generations SET status='expired',completed_at=datetime('now') WHERE status IN ('running','queued') AND created_at < datetime('now','-30 minutes') AND refunded=0"),
      env.DB.prepare("UPDATE entitlements SET generations_remaining=generations_remaining+1 WHERE id IN (SELECT entitlement_id FROM generations WHERE status='expired' AND refunded=0 AND entitlement_id IS NOT NULL)"),
      env.DB.prepare("UPDATE generations SET refunded=1 WHERE status='expired' AND refunded=0"),
      // F2-016: дедупликация вебхуков копится вечно (238 строк на 30.10, монотонный рост).
      // Колонка называется received_at (0001_init.sql): "ts" ронял ВЕСЬ batch
      // (D1-batch атомарен), из-за чего ночной cron молча отменял и экспайр
      // queued-генераций, и чистку rate-лимитов — фоновые генерации навсегда
      // зависали в queued, результаты не доставлялись (репро tmp/repro-cron-batch.mjs).
      env.DB.prepare("DELETE FROM webhook_events WHERE received_at < datetime('now','-90 days')"),
      // bot_states: диалоги завершены/брошены — состояние старше 30 дней мусор.
      env.DB.prepare("DELETE FROM bot_states WHERE updated_at < datetime('now','-30 days')"),
      // bot_menu_messages: ссылки на меню старше 30 дней тоже не нужны.
      env.DB.prepare("DELETE FROM bot_menu_messages WHERE updated_at < datetime('now','-30 days')"),
      // F2-017: pending-заказы, не оплаченные за 30 дней, экспирируются —
      // статистика/человекочитаемые списки перестают тащить мёртвый август.
      env.DB.prepare("UPDATE orders SET status='cancelled' WHERE status='pending' AND created_at < datetime('now','-30 days')"),
      // Волна оптимизаций 21.12: sent/dead-строки outbox старше 30 дней чистились
      // В КАЖДЫЙ минутный тик (1440 бессмысленных DELETE в сутки) — переносим
      // в гигиенический батч вне минутного тика (он общий для hourly 13 * и
      // ночного 17 3 * прогонов, как и чистки выше).
      env.DB.prepare("DELETE FROM notification_outbox WHERE status IN ('sent','dead') AND created_at < datetime('now','-30 days')"),
    ]);
    // Гигиену rate-лимитов держим в ночном прогоне: очистка раз в полчаса
    // не нужна (окно записи — 25 часов), лишние запросы в D1 ни к чему.
    if (event?.cron === "17 3 * * *") {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM request_rate_limits WHERE created_at < datetime('now','-25 hours')"),
      ]);
    } else {
      // Hourly health-прогон. До 07.11.2026 мерили «молчание» webhook_events:
      // час без входящих апдейтов — и владелец получал алерт, хотя боты здоровы
      // (вечером/ночью сообщений просто нет — ложные срабатывания, спам
      // 07.11). Настоящий признак поломки знает Telegram: getWebhookInfo
      // возвращает снятый вебхук и last_error_message при ошибках доставки
      // (октябрьский простой 4.3 ч был именно таким — апдейты не доставлялись).
      try {
        const problems = await checkBotWebhooks(env);
        if (problems.length) {
          const alerted = await reportSilentBots(env, problems);
          console.log("bot health check", JSON.stringify({ problems, alerted }));
        }
      } catch (error) {
        console.error("bot health check failed", error?.message || error);
      }
    }
  },
};

// deps для хелперов bot-main вне вебхука бота (notifyReviewBot ждёт
// { env, tokenFor }; env.FETCH/DB подставляются как в handleBotRoute).
function botDeps(env) {
  return { db: env.DB, env, tokenFor: botInternals.tokenFor };
}

// Очередь AI-разметки загрузок каталога (миграция 0029, 21.12.2026).
// Фото при отправке сохраняется (media_blobs) и ставится в markup_queue
// с released=0; кнопка «Завершить загрузку» ставит released=1, и минутный
// крон гоняет разметку с ограничением одновременности: прод-лимит ключа
// tooken — ~16 ОДНОВРЕМЕННЫХ запросов на ключ (дым-тест 21.12: 16 ок,
// 24 → 429 queue_full), каждое фото = 2 запроса (analysis + verification),
// поэтому дефолт AI_MARKUP_CONCURRENCY=8 фото (16 вызовов) — с запасом.
// Один makeBot("main") на тик: инстанс кэшируется в bots.js.
// Stuck-«running» старше 10 минут — isolate умер посреди разметки (лимит
// CPU воркера): строка возвращается в queued для повторной попытки
// (attempts уже посчитаны при claim).
export async function processMarkupQueue(env) {
  if (!env.DB) return;
  await env.DB.prepare(
    "UPDATE markup_queue SET status='queued', started_at=NULL WHERE status='running' AND started_at<=datetime('now','-10 minutes')"
  ).run();
  const concurrency = Math.max(1, Math.min(16, Math.floor(Number(env.AI_MARKUP_CONCURRENCY) || 8)));
  const running = await env.DB.prepare("SELECT COUNT(*) AS n FROM markup_queue WHERE status='running'").first();
  const slots = Math.max(0, concurrency - Number(running?.n || 0));
  if (!slots) return;
  const rows = await env.DB.prepare(
    "SELECT q.id,q.blob_id,q.catalog_kind,q.user_id,q.username,q.chat_id,q.message_id,q.position,q.attempts,q.max_attempts," +
    "b.data AS bytes,b.mime_type " +
    "FROM markup_queue q JOIN media_blobs b ON b.id=q.blob_id " +
    "WHERE q.status='queued' AND q.released=1 ORDER BY q.created_at LIMIT ?"
  ).bind(slots).all();
  if (!(rows.results || []).length) return;
  const bot = makeBot("main", env);
  // botInfo недоступен до init() (ViTuCoin §37): в кроне нет вебхук-init —
  // инициализируем явно, чтобы editMessageText/sendPhoto ушли от живого бота.
  try { await bot.init(); } catch (error) { console.error("markup bot init failed", error?.message || error); }
  const deps = { db: env.DB, env, tokenFor: botInternals.tokenFor };
  for (const row of rows.results || []) {
    const claimed = await env.DB.prepare(
      "UPDATE markup_queue SET status='running', attempts=attempts+1, started_at=datetime('now') WHERE id=? AND status='queued'"
    ).bind(row.id).run();
    if (!claimed.meta?.changes) continue;
    // row прочитан ДО claim — attempts в нём на 1 меньше реального. Обновляем,
    // иначе dead-check в processMarkupRow сработает на тик позже max_attempts.
    row.attempts = Number(row.attempts) + 1;
    // BLOB из D1 приходит массивом чисел — Uint8Array до analyzeImage.
    const bytes = row.bytes instanceof Uint8Array ? row.bytes : Uint8Array.from(row.bytes || []);
    try {
      await processMarkupRow(bot, deps, { ...row, bytes, mime_type: row.mime_type || "image/jpeg" });
    } catch (error) {
      console.error("markup queue row crashed", row.id, error?.message || error);
    }
  }
}

// Свип pending-обращений с сайта: строки, которые инлайн-импорт не довёз
// (сапорт-бот не отвечал, транзиентный сбой Telegram), импортируются в
// bot_support_requests здесь. Заменяет website_support_sync_job удалённого
// Python-контура (08.11). Батч ограничен 20 строками за тик.
// Минутный свип очереди уведомлений (notification_outbox, миграция 0024).
// Ставим строку в "отправляем" через guarded UPDATE до реальной попытки:
// следующий тик увидит либо status='sent', либо оставшуюся 'pending' (которая
// теперь due) — попытки не сливаются и retry не теряется при падении между
// UPDATE и sendMessage. Экспоненциальная задержка в next_attempt_at растёт
// с каждой попыткой (1,2,4,8,16,32,64,128,256,512 мин).
export async function processNotificationOutbox(env) {
  if (!env.DB) return;
  const rows = await env.DB.prepare(
    "SELECT id,kind,request_id,payload_json FROM notification_outbox WHERE status='pending' AND next_attempt_at<=datetime('now') ORDER BY created_at LIMIT 5"
  ).all();
  for (const row of rows.results || []) {
    const claimed = await env.DB.prepare(
      "UPDATE notification_outbox SET attempts=attempts+1, next_attempt_at=datetime('now','+' || MAX(1, attempts*2) || ' minutes') WHERE id=? AND status='pending'"
    ).bind(row.id).run();
    if (!claimed.meta?.changes) continue;
    let payload = {};
    try {
      payload = JSON.parse(row.payload_json || "{}");
    } catch (error) { console.error("outbox payload parse failed", row.id, error?.message || error); }
    try {
      await sendReviewNotification({ env, tokenFor: botInternals.tokenFor }, row.kind, { text: payload.text || "", keyboard: payload.keyboard });
      await env.DB.prepare("UPDATE notification_outbox SET status='sent',sent_at=datetime('now') WHERE id=?").bind(row.id).run();
    } catch (error) {
      // attempts был уже инкрементирован; dead если он достиг max_attempts.
      const attemptsRow = await env.DB.prepare("SELECT attempts,max_attempts FROM notification_outbox WHERE id=?").bind(row.id).first();
      const dead = (attemptsRow?.attempts || 0) >= (attemptsRow?.max_attempts || 10);
      await env.DB.prepare(
        "UPDATE notification_outbox SET status=?,last_error=? WHERE id=?"
      ).bind(dead ? "dead" : "pending", String(error?.message || error).slice(0, 300), row.id).run();
      if (dead) {
        console.error("notification outbox dead (max attempts)", row.kind, row.request_id);
        try { await reportCriticalEvent(env.DB, env, "notification_outbox_dead", { kind: row.kind, requestId: row.request_id }); } catch (alertError) { console.error("critical alert failed", alertError?.message || alertError); }
      }
    }
  }
  // Чистку sent/dead-истории перенесли в ночной cron-батч scheduled()
  // (волна оптимизаций 21.12): поминутный DELETE был 1440 холостых запросов
  // к D1 в сутки.
}

export async function importPendingWebsiteSupport(env) {
  const rows = await env.DB.prepare(
    "SELECT id,telegram_id,category,text FROM website_support_requests WHERE status='pending' ORDER BY created_at LIMIT 20"
  ).all();
  let imported = 0;
  for (const row of rows.results || []) {
    try {
      await importWebsiteSupportRequest(botDeps(env), row);
      await env.DB.prepare("UPDATE website_support_requests SET status='applied',applied_at=datetime('now') WHERE id=? AND status='pending'").bind(row.id).run();
      imported += 1;
    } catch (error) {
      console.error("pending website support import failed", row.id, error?.message || error);
    }
  }
  if (imported) console.log("website support sweep", JSON.stringify({ imported }));
}

// Обработчик очереди веб-генераций (минутный cron '* * * * *').
// waitUntil живёт ~30 с после ответа, генерация — минуты: строка 'queued' с
// input_json (миграция 0023) — источник истины, выполнение здесь.
async function processQueuedGenerations(env) {
  // Окно: не младше 1 минуты (даём шанс in-flight waitUntil/бот-пути, чтобы не
  // задвоить AI-вызов) и не старше 20 минут — с запасом до expiry-батча (30 мин),
  // чтобы взятая в работу запись гарантированно завершилась ДО того, как hourly
  // cron её экспайрит (иначе гонка: юзер получил бы и картинки, и возврат кредита).
  // Записи старше 20 мин не трогаем — их снимает expiry-батч с возвратом кредита.
  // Одна задача на тик — cron живёт до 15 мин, генерация ~5-6 мин, следующая
  // подхватится следующим тиком.
  const rows = await env.DB.prepare("SELECT g.id,g.entitlement_id,g.user_id,g.input_json,u.telegram_id FROM generations g JOIN users u ON u.id=g.user_id WHERE g.status='queued' AND g.created_at <= datetime('now','-1 minutes') AND g.created_at >= datetime('now','-20 minutes') ORDER BY g.created_at LIMIT 1").all();
  for (const row of rows.results || []) {
    const claimed = await env.DB.prepare("UPDATE generations SET status='running' WHERE id=? AND status='queued'").bind(row.id).run();
    if (!claimed.meta?.changes) continue;
    try {
      const input = JSON.parse(row.input_json || "{}");
      const images = await generateImages(env, input.references || [], input.preferences || "");
      await env.DB.prepare("UPDATE generations SET status='succeeded',completed_at=datetime('now') WHERE id=? AND status='running'").bind(row.id).run();
      await trackAnalyticsEvent(env.DB, row.user_id, "generation_succeeded");
      try {
        await deliverGenerationToTelegram(env, row.telegram_id, images, row.id);
        await env.DB.prepare("UPDATE generations SET delivered=1 WHERE id=?").bind(row.id).run();
      } catch (deliveryError) {
        console.error("queued generation delivery failed", row.id, deliveryError?.message || deliveryError);
      }
    } catch (error) {
      console.error("queued generation failed", row.id, error?.message || error);
      await refundGeneration(env.DB, { id: row.id, entitlementId: row.entitlement_id });
      try { await reportCriticalEvent(env.DB, env, "generation_failure"); } catch (alertError) { console.error("critical alert failed", alertError?.message || alertError); }
      // Как в runWebsiteGenerationBackground: мини-апп обещал «бот придёт» —
      // провал тоже должен прийти ботом, иначе юзер ждёт вечно.
      try {
        const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
        if (token) {
          const fetcher = env.FETCH || fetch;
          const apiRoot = String(env.TG_API_ROOT || "https://api.telegram.org");
          await fetcher(`${apiRoot}/bot${token}/sendMessage`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: String(row.telegram_id), text: "⚠️ Генерация не удалась. Списанная генерация возвращена — попробуй ещё раз из мини-приложения." }),
          });
        }
      } catch (notifyError) { console.error("generation failure notice failed", notifyError?.message || notifyError); }
    }
  }
}

// Состояние вебхуков четырёх ботов глазами Telegram. Молчание без ошибок
// доставки — это здоровый бот без трафика, в problems не попадает.
async function checkBotWebhooks(env) {
  const fetcher = env.FETCH || fetch;
  const apiRoot = String(env.TG_API_ROOT || "https://api.telegram.org");
  const problems = [];
  for (const kind of BOT_KINDS) {
    const token = botInternals.tokenFor(kind, env);
    if (!token) continue;
    let info = null;
    try {
      const response = await fetcher(`${apiRoot}/bot${token}/getWebhookInfo`);
      if (response.ok) info = (await response.json())?.result || null;
    } catch { /* сеть недоступна — не повод для алерта */ }
    if (!info) continue;
    const label = `${botInternals.BOT_LABELS[kind]} (${kind})`;
    if (!info.url) {
      problems.push(`${label}: вебхук снят — выполните /tg/bootstrap`);
      continue;
    }
    const lastErrorAge = info.last_error_date ? Date.now() / 1000 - Number(info.last_error_date) : Infinity;
    if (info.last_error_message && lastErrorAge < 3 * 3600) {
      problems.push(`${label}: Telegram не доставляет апдейты: ${String(info.last_error_message).slice(0, 120)}`);
    }
  }
  return problems;
}

// Прямой алерт владельцу (не через reportCriticalEvent: тот нужен для
// событийных ошибок с порогом, а «простои» — состояние, порог тут сам
// проверен выше; cooldown держим через critical_alert_cooldowns тем же ключом).
async function reportSilentBots(env, offenders) {
  const ownerId = String(env.ADMIN_TELEGRAM_USER_ID || "");
  const botToken = String(env.OWNER_ALERT_BOT_TOKEN || env.RECEIPT_BOT_TOKEN || "").trim();
  if (!/^\d+$/.test(ownerId) || !botToken) {
    console.error("silent-bot alert is not configured");
    return false;
  }
  const key = "silent_bots";
  const cooldown = await env.DB.prepare("SELECT id FROM critical_alert_cooldowns WHERE event_type=? AND alerted_at>=datetime('now','-6 hours')").bind(key).first();
  if (cooldown) return false;
  const text = `⚠️ NailMood: боты молчат дольше часа.\n${offenders.join("\n")}\nПроверьте воркер и вебхуки (/tg/bootstrap).`;
  const response = await (env.FETCH || fetch)(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: ownerId, text }),
  });
  if (!response.ok) throw new Error(`silent-bot alert delivery failed: ${response.status}`);
  await env.DB.prepare("INSERT INTO critical_alert_cooldowns (id,event_type,alerted_at) VALUES (?,?,datetime('now')) ON CONFLICT(event_type) DO UPDATE SET id=excluded.id,alerted_at=excluded.alerted_at")
    .bind(randomUUID(), key).run();
  return true;
}

