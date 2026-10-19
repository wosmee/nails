import { randomUUID } from "node:crypto";
import { handleBotRoute } from "./bots.js";

// Authentication is carried in a request header, never a browser cookie.
// CORS is restricted to the deployed frontends instead of a wildcard origin.
const ALLOWED_ORIGINS = new Set([
  "https://nailmood.pages.dev",
  "https://nailmood-site.vinogradrossii.workers.dev",
  "https://nailmood-admin.vinogradrossii.workers.dev",
]);

function corsHeaders(request) {
  const origin = request?.headers?.get?.("origin") || "";
  return {
    "access-control-allow-origin": ALLOWED_ORIGINS.has(origin) ? origin : "",
    "vary": "origin",
    "access-control-allow-headers": "authorization, content-type, x-telegram-init-data",
    "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
  };
}

const INIT_DATA_MAX_AGE_SECONDS = 900;

const json = (data, status = 200, request) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json", ...corsHeaders(request) },
});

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
  "YooKassa is not configured",
  "YooKassa payment creation failed",
]);

const publicErrorMessage = (error, fallback) => (PUBLIC_ERROR_MESSAGES.has(error?.message || "") ? error.message : fallback);

const PRODUCTS = {
  "package-starter": { type: "package", name: "Старт", amountMinor: 3500, masterAmountMinor: 2500, generations: 5, durationDays: 3 },
  "package-fan": { type: "package", name: "Любитель", amountMinor: 5000, masterAmountMinor: 3500, generations: 10, durationDays: 3 },
  "subscription-start": { type: "subscription", name: "Start", amountMinor: 14900, masterAmountMinor: 9900, generations: 5, durationDays: 30 },
  "subscription-pro": { type: "subscription", name: "Pro", amountMinor: 19900, masterAmountMinor: 13900, generations: 8, durationDays: 30 },
  "subscription-premium": { type: "subscription", name: "Premium", amountMinor: 25900, masterAmountMinor: 17900, generations: 11, durationDays: 30 },
};

async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
}

async function productForUser(db, telegramId, productId) {
  const product = PRODUCTS[productId];
  if (!product) throw new Error("Unknown product");
  const user = await db.prepare("SELECT id, role FROM users WHERE telegram_id=?").bind(telegramId).first();
  if (!user) throw new Error("Unknown user");
  return { userId: user.id, ...product, amountMinor: user.role === "master" ? product.masterAmountMinor : product.amountMinor };
}

export async function createYooKassaPayment(db, input, config) {
  const product = await productForUser(db, input.telegramId, input.productId);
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
  const user = await db.prepare("SELECT role FROM users WHERE id=?").bind(userId).first();
  const entitlements = await db.prepare("SELECT product_type,product_name,generations_total,generations_remaining,expires_at,created_at FROM entitlements WHERE user_id=? AND (expires_at IS NULL OR expires_at > datetime('now')) ORDER BY created_at DESC").bind(userId).all();
  const orders = await db.prepare("SELECT product_name,amount_minor,currency,status,paid_at,created_at FROM orders WHERE user_id=? ORDER BY created_at DESC LIMIT 20").bind(userId).all();
  const trial = await db.prepare("SELECT 1 AS used FROM entitlements WHERE user_id=? AND product_type='trial' LIMIT 1").bind(userId).first();
  return { role: user?.role || "user", entitlements: entitlements.results, orders: orders.results, trial_used: Boolean(trial), trial_available: !trial };
}
export async function toggleFavorite(db, userId, designId) {
  const existing = await db.prepare("SELECT 1 FROM favorites WHERE user_id=? AND design_id=?").bind(userId, designId).first();
  if (existing) {
    await db.prepare("DELETE FROM favorites WHERE user_id=? AND design_id=?").bind(userId, designId).run();
    return { designId, favorite: false };
  }
  await db.prepare("INSERT INTO favorites (user_id,design_id) VALUES (?,?)").bind(userId, designId).run();
  return { designId, favorite: true };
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

async function enforceRateLimit(db, scope, subject, limit, windowSeconds) {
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

const rateLimitSubjects = (request, user) => [`user:${user.telegram_id}`, `ip:${clientIp(request)}`];

const CRITICAL_ALERTS = Object.freeze({
  generation_failure: { threshold: 3, windowSeconds: 5 * 60, cooldownSeconds: 15 * 60, label: "сбоя генерации" },
  webhook_failure: { threshold: 5, windowSeconds: 30 * 60, cooldownSeconds: 120 * 60, label: "сбое webhook" },
  generation_abuse: { threshold: 3, windowSeconds: 5 * 60, cooldownSeconds: 60 * 60, label: "блокировок генераций по лимиту" },
});

const INTERNAL_GENERATION_LIMITS = Object.freeze({
  perUser: { limit: 1, windowSeconds: 60 },
  global: { limit: 60, windowSeconds: 3600 },
});

function internalGenerationGlobalLimit(env) {
  const configured = Number(env.INTERNAL_GENERATION_GLOBAL_LIMIT);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : INTERNAL_GENERATION_LIMITS.global.limit;
}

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

const REFERENCE_LIMITS = Object.freeze({ maxReferences: 6, maxBytes: 2 * 1024 * 1024, maxWidth: 8192, maxHeight: 8192, maxPixels: 25_000_000 });

function decodeBase64(data) {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 !== 0) throw new Error("Reference image has invalid base64 data");
  const binary = atob(data);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function readU32(bytes, offset, littleEndian = false) {
  if (offset + 4 > bytes.length) throw new Error("Reference image metadata is truncated");
  return littleEndian
    ? bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)
    : bytes[offset] * 0x1000000 + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3];
}

function pngMetadata(bytes) {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 24 || !signature.every((value, index) => bytes[index] === value)) throw new Error("Reference image has invalid PNG signature");
  if (readU32(bytes, 8) !== 13 || String.fromCharCode(...bytes.slice(12, 16)) !== "IHDR") throw new Error("Reference image has invalid PNG header");
  return { format: "png", width: readU32(bytes, 16), height: readU32(bytes, 20) };
}

function jpegMetadata(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error("Reference image has invalid JPEG signature");
  for (let offset = 2; offset + 9 < bytes.length;) {
    if (bytes[offset] !== 0xff) throw new Error("Reference image has invalid JPEG structure");
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker >= 0xd0 && marker <= 0xd7) continue;
    if (offset + 2 > bytes.length) break;
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) throw new Error("Reference image has invalid JPEG structure");
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { format: "jpeg", width: (bytes[offset + 5] << 8) | bytes[offset + 6], height: (bytes[offset + 3] << 8) | bytes[offset + 4] };
    }
    offset += length;
  }
  throw new Error("Reference image has no JPEG dimensions");
}

function webpMetadata(bytes) {
  if (bytes.length < 30 || String.fromCharCode(...bytes.slice(0, 4)) !== "RIFF" || String.fromCharCode(...bytes.slice(8, 12)) !== "WEBP") throw new Error("Reference image has invalid WebP signature");
  const kind = String.fromCharCode(...bytes.slice(12, 16));
  if (kind === "VP8X") return { format: "webp", width: 1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16), height: 1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16) };
  if (kind === "VP8 " && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) return { format: "webp", width: ((bytes[26] | (bytes[27] << 8)) & 0x3fff), height: ((bytes[28] | (bytes[29] << 8)) & 0x3fff) };
  if (kind === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) { const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24); return { format: "webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }; }
  throw new Error("Reference image has unsupported WebP header");
}

export function validateReferenceImages(references) {
  if (!Array.isArray(references) || !references.length) throw new Error("At least one reference image is required");
  if (references.length > REFERENCE_LIMITS.maxReferences) throw new Error("At most six reference images are allowed");
  return references.map((file) => {
    const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]*={0,2})$/.exec(String(file?.dataUrl || ""));
    if (!match) throw new Error("References must be JPEG, PNG, or WebP data URLs");
    const bytes = decodeBase64(match[2]);
    if (!bytes.length || bytes.length > REFERENCE_LIMITS.maxBytes) throw new Error("Reference image exceeds 2 MB");
    const metadata = match[1] === "png" ? pngMetadata(bytes) : match[1] === "jpeg" ? jpegMetadata(bytes) : webpMetadata(bytes);
    if (String(file?.type || "").toLowerCase() !== `image/${metadata.format}`) throw new Error("Reference image MIME type does not match its actual format");
    const pixels = metadata.width * metadata.height;
    if (!Number.isSafeInteger(pixels) || metadata.width < 1 || metadata.height < 1 || metadata.width > REFERENCE_LIMITS.maxWidth || metadata.height > REFERENCE_LIMITS.maxHeight || pixels > REFERENCE_LIMITS.maxPixels) throw new Error("Reference image is too large or has too many pixels");
    return { ...metadata, bytes: bytes.length, pixels };
  });
}

function todayUTC() {
  // YYYY-MM-DD in UTC, matching SQLite date('now'). Used for the daily
  // subscription allowance so resets land on the same calendar day everywhere.
  return new Date().toISOString().slice(0, 10);
}

// Top a user's active subscriptions up to their per-day generation allowance.
// Subscriptions grant `daily_generations` each UTC day; any balance left unused
// at the next refill is forfeited (the offer states the daily portion does not
// roll over). Packages, trial and manual one-shot grants have a NULL
// daily_generations and are left untouched.
async function refillDailyAllowances(db, userId) {
  await db.prepare(`
    UPDATE entitlements
    SET generations_remaining = daily_generations,
        allowance_date = date('now')
    WHERE user_id = ?
      AND product_type = 'subscription'
      AND daily_generations IS NOT NULL
      AND (allowance_date IS NULL OR allowance_date < date('now'))
      AND (expires_at IS NULL OR expires_at > datetime('now'))
  `).bind(userId).run();
}

export async function generationRequest(db, user, references) {
  validateReferenceImages(references);
  // Top up any subscription that has a fresh daily allowance before reserving a
  // generation, so "N per day" is enforced at request time and does not depend
  // on the nightly cron having already run.
  await refillDailyAllowances(db, user.id);

  const entitlement = await db.prepare("SELECT id,product_type FROM entitlements WHERE user_id=? AND generations_remaining>0 AND (expires_at IS NULL OR expires_at>datetime('now')) ORDER BY CASE product_type WHEN 'package' THEN 0 WHEN 'trial' THEN 0 ELSE 1 END, created_at LIMIT 1").bind(user.id).first();
  if (!entitlement) throw new Error("No active generation access");
  const reserved = await db.prepare("UPDATE entitlements SET generations_remaining=generations_remaining-1 WHERE id=? AND generations_remaining>0").bind(entitlement.id).run();
  if (!reserved.meta?.changes) throw new Error("No active generation access");
  const id = randomUUID();
  await db.prepare("INSERT INTO generations (id,user_id,entitlement_id,status) VALUES (?,?,?,'queued')").bind(id, user.id, entitlement.id).run();
  return { id, entitlementId: entitlement.id };
}

async function fetchWithTransientRetries(fetcher, url, options, attempts = 3) {
  let response;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      response = await fetcher(url, options);
    } catch (error) {
      if (attempt === attempts - 1) throw error;
      await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
      continue;
    }
    if (response.ok || (response.status !== 429 && response.status < 500) || attempt === attempts - 1) return response;
    await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
  }
  return response;
}

async function imageToDataUrl(fetcher, item) {
  const encoded = typeof item?.b64_json === "string" ? item.b64_json : "";
  if (encoded && /^[A-Za-z0-9+/=]+$/.test(encoded)) return `data:image/png;base64,${encoded}`;
  // Some gateways (ofox) ignore response_format and only return a temporary URL.
  const url = typeof item?.url === "string" ? item.url.trim() : "";
  if (!url) throw new Error("Image API returned no image");
  const response = await fetchWithTransientRetries(fetcher, url, { headers: { "User-Agent": "nailmood-generator" } });
  if (!response.ok) throw new Error(`Image download failed: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 0x8000));
  return `data:image/png;base64,${btoa(binary)}`;
}

async function generateImages(env, references, preferences) {
  const fetcher = env.FETCH || fetch;
  const secret = (value) => typeof value === "string" ? value.trim() : "";
  const visionKey = secret(env.AI_API_KEY);
  const visionBaseUrl = secret(env.AI_BASE_URL);
  const visionModel = secret(env.AI_MODEL);
  const imageKey = secret(env.IMAGE_AI_API_KEY);
  const imageKey2 = secret(env.IMAGE_AI_API_KEY_2);
  const imageBaseUrl = secret(env.IMAGE_AI_BASE_URL);
  const imageModel = secret(env.IMAGE_AI_MODEL);
  // The second key may live on another gateway: *_2 overrides keep it untouched.
  const imageBaseUrl2 = secret(env.IMAGE_AI_BASE_URL_2) || imageBaseUrl;
  const imageModel2 = secret(env.IMAGE_AI_MODEL_2) || imageModel;
  if (![visionKey, visionBaseUrl, visionModel, imageKey, imageBaseUrl, imageModel].every(Boolean)) throw new Error("AI generation is not configured");
  const vision = await fetchWithTransientRetries(fetcher, `${visionBaseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${visionKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: visionModel,
      max_tokens: 300,
      messages: [{ role: "user", content: [{ type: "text", text: "Проанализируй мудборд для оригинального маникюра. Кратко опиши только палитру, настроение, текстуры, яркость и подходящие техники. Не копируй конкретный дизайн или текст." }, ...references.map(reference => ({ type: "image_url", image_url: { url: reference.dataUrl } }))] }],
    }),
  });
  if (!vision.ok) throw new Error(`Vision API request failed: ${vision.status} ${await vision.text()}`);
  const mood = (await vision.json()).choices?.[0]?.message?.content?.trim();
  if (!mood) throw new Error("Vision API returned no moodboard analysis");
  const prompt = `Create an original, realistic manicure concept image. Use this moodboard interpretation only as high-level inspiration: ${mood}. User preferences: ${typeof preferences === "string" && preferences.trim() ? preferences.trim() : "balanced original interpretation"}. Do not copy exact designs, logos, text, or identifiable artwork. Show a clean close-up of one hand with well-formed nails, natural anatomy and coherent lighting. No text, watermark, collage, or multiple hands.`;
  const requests = [1, 2, 3].map(async index => {
    const second = index % 2 === 0 && imageKey2;
    const apiKey = second ? imageKey2 : imageKey;
    const baseUrl = second ? imageBaseUrl2 : imageBaseUrl;
    const model = second ? imageModel2 : imageModel;
    const response = await fetchWithTransientRetries(fetcher, `${baseUrl.replace(/\/$/, "")}/images/generations`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model, prompt: `${prompt} Variation ${index}: make it clearly distinct from the other two.`, n: 1, size: "1024x1024" }),
    });
    if (!response.ok) throw new Error(`Image API request failed: ${response.status} ${(await response.text()).slice(0, 500)}`);
    const payload = await response.json();
    return imageToDataUrl(fetcher, payload?.data?.[0]);
  });
  return Promise.all(requests);
}

async function refundGeneration(db, generation) {
  // F-005 (same pattern as the refund route): the credit return is gated by
  // changes() from the status flip, and the flip itself only matches an
  // in-flight generation — a repeated call (or one racing the cron that
  // expires stuck generations) changes 0 rows and cannot refund twice.
  await db.batch([
    db.prepare("UPDATE generations SET status='failed',completed_at=datetime('now') WHERE id=? AND status IN ('queued','running')").bind(generation.id),
    db.prepare("UPDATE entitlements SET generations_remaining=generations_remaining+1 WHERE id=? AND changes()=1").bind(generation.entitlementId),
  ]);
}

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

async function authenticatedUser(db, request, botAuthSecret, telegramBotToken) {
  const telegramId = await verifiedTelegramId(request, botAuthSecret);
  if (telegramId) {
    await db.prepare("INSERT OR IGNORE INTO users (id,telegram_id) VALUES (?,?)").bind(randomUUID(), telegramId).run();
    return db.prepare("SELECT id,telegram_id,role FROM users WHERE telegram_id=?").bind(telegramId).first();
  }
  const initData = request.headers.get("X-Telegram-Init-Data");
  if (!initData || !telegramBotToken) return null;
  try {
    const telegramUser = await verifyTelegramInitData(initData, telegramBotToken);
    const id = String(telegramUser.id);
    await db.prepare("INSERT OR IGNORE INTO users (id,telegram_id) VALUES (?,?)").bind(randomUUID(), id).run();
    return db.prepare("SELECT id,telegram_id,role FROM users WHERE telegram_id=?").bind(id).first();
  } catch {
    return null;
  }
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

export default {
  async fetch(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request) });
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/catalog") {
    const kind = url.searchParams.get("kind") === "masters" ? "мастера" : "общий";
    const rows = await env.DB.prepare("SELECT payload_json FROM public_catalog WHERE catalog_kind=? ORDER BY id DESC").bind(kind).all();
    return json({ designs: (rows.results || []).map(row => JSON.parse(row.payload_json)) }, 200, request);
  }
  // Фаза 2 миграции: вебхуки четырёх ботов (секрет в X-Telegram-Bot-Api-Secret-Token).
  if (url.pathname.startsWith("/tg/")) return handleBotRoute(request, env, url);
  const user = await authenticatedUser(env.DB, request, env.BOT_AUTH_SECRET, env.TELEGRAM_BOT_TOKEN);
    const ownerTelegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
    const configuredOwnerId = String(env.ADMIN_TELEGRAM_USER_ID || "");
    const isOwner = (user && user.telegram_id === configuredOwnerId) || ownerTelegramId === configuredOwnerId;
    const isAdmin = user?.role === "администратор";
    if (url.pathname.startsWith("/admin/") && !isOwner && !isAdmin) return json({ error: "unauthorized" }, 401, request);
    if (url.pathname.startsWith("/me/") && !user) return json({ error: "unauthorized" }, 401, request);
    if (url.pathname.startsWith("/internal/me/") && !user && !url.pathname.endsWith("/refund")) return json({ error: "unauthorized" }, 401, request);
    if (request.method === "POST" && url.pathname === "/internal/public-catalog/sync") {
      const telegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!telegramId || telegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      const { ok: bodyOk, data: payload } = await safeJson(request);
      if (!bodyOk) return json({ error: "bad request" }, 400, request);
      const cards = Array.isArray(payload?.cards) ? payload.cards : [];
      // 2000: the catalog holds 245 cards today and keeps growing; the old 500
      // cap covered both catalog kinds combined and was already tight.
      if (cards.length > 2000 || cards.some(card => !Number.isSafeInteger(card?.id) || card.id < 1 || typeof card.title !== "string" || !["опубликован", "черновик"].includes(card.status) || !["общий", "мастера"].includes(card.catalog_kind))) return json({ error: "invalid catalog" }, 400, request);
      const published = cards.filter(card => card.status === "опубликован");
      // An empty snapshot (no cards, or drafts only) must never wipe the live
      // showcase: the batch below starts with DELETE FROM public_catalog.
      if (!published.length) return json({ error: "empty catalog" }, 400, request);
      // F-019: malformed JSON in a list field of any card is a client error
      // (400), not an unhandled SyntaxError crashing the whole sync (500).
      const parsedCards = [];
      for (const card of published) {
        const fields = {};
        for (const [key, source] of [["colors", card.colors], ["decor", card.decor], ["materials", card.materials], ["technique", card.technique], ["designTypes", card.design_types]]) {
          try { fields[key] = JSON.parse(source || "[]"); } catch { return json({ error: "invalid catalog" }, 400, request); }
        }
        parsedCards.push({ card, fields });
      }
      await env.DB.batch([
        env.DB.prepare("DELETE FROM public_catalog"),
        ...parsedCards.map(({ card, fields }) => env.DB.prepare("INSERT INTO public_catalog (id,catalog_kind,payload_json,updated_at) VALUES (?,?,?,datetime('now'))").bind(card.id, card.catalog_kind, JSON.stringify({
          id: card.id, title: card.title, description: card.description || "", shape: card.shape || "", length: card.length || "",
          colors: fields.colors, style: card.style || "", decor: fields.decor, materials: fields.materials, technique: fields.technique,
          designTypes: fields.designTypes, image: `images/${card.id}.webp`, thumbnail: `images/${card.id}-480.webp`, thumbnailSrcset: `images/${card.id}-320.webp 320w, images/${card.id}-480.webp 480w`,
          sourceType: card.source_type || "", createdAt: card.created_at || "", catalogKind: card.catalog_kind,
        })))
      ]);
      return json({ ok: true, count: published.length }, 200, request);
    }
    if (request.method === "POST" && url.pathname === "/internal/admin-users/sync") {
      const telegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!telegramId || telegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      const { ok: bodyOk, data: { users: syncedUsers } = {} } = await safeJson(request);
      if (!bodyOk) return json({ error: "bad request" }, 400, request);
      if (!Array.isArray(syncedUsers) || syncedUsers.length > 1000 || syncedUsers.some(item => !Number.isSafeInteger(item?.user_id) || item.user_id < 1 || typeof item.role !== "string" || typeof item.username !== "string" || typeof item.display_name !== "string")) return json({ error: "invalid users" }, 400, request);
      await env.DB.batch(syncedUsers.map(item => env.DB.prepare("INSERT INTO admin_users (telegram_id,username,display_name,role,created_at,updated_at) VALUES (?,?,?,?,COALESCE(?,datetime('now')),datetime('now')) ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username,display_name=excluded.display_name,role=excluded.role,updated_at=datetime('now')").bind(String(item.user_id), item.username, item.display_name, item.role, item.started_at || null)));
      return json({ ok: true, count: syncedUsers.length }, 200, request);
    }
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
    if (request.method === "GET" && url.pathname === "/internal/admin-users/operations") {
      const telegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!telegramId || telegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      const rows = await env.DB.prepare("SELECT id,telegram_id,role FROM admin_user_operations WHERE status='pending' ORDER BY created_at LIMIT 50").all();
      return json({ operations: rows.results || [] }, 200, request);
    }
    if (request.method === "POST" && /^\/internal\/admin-users\/operations\/[^/]+\/complete$/.test(url.pathname)) {
      const telegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!telegramId || telegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      const operationId = url.pathname.split("/")[4];
      const { ok: bodyOk, data: { status: operationStatus, error = "" } = {} } = await safeJson(request);
      if (!bodyOk) return json({ error: "bad request" }, 400, request);
      if (!["applied", "failed"].includes(operationStatus)) return json({ error: "invalid status" }, 400, request);
      await env.DB.prepare("UPDATE admin_user_operations SET status=?,error=?,applied_at=datetime('now') WHERE id=? AND status='pending'").bind(operationStatus, String(error).slice(0, 200), operationId).run();
      return json({ ok: true }, 200, request);
    }
    if (request.method === "PATCH" && /^\/admin\/users\/\d+$/.test(url.pathname)) {
      const telegramId = url.pathname.split("/").pop();
      const { ok: bodyOk, data: { role } = {} } = await safeJson(request);
      if (!bodyOk) return json({ error: "bad request" }, 400, request);
      if (!["администратор", "мастер", "пользователь с подпиской", "пользователь без подписки"].includes(role)) return json({ error: "invalid role" }, 400, request);
      const operationId = randomUUID();
      await env.DB.prepare("INSERT INTO admin_user_operations (id,telegram_id,role) VALUES (?,?,?)").bind(operationId, telegramId, role).run();
      return json({ operationId, status: "pending" }, 202, request);
    }
    if (request.method === "GET" && url.pathname === "/admin/users") {
      const rows = await env.DB.prepare("SELECT telegram_id,username,display_name,role,created_at,updated_at FROM admin_users ORDER BY created_at DESC, telegram_id DESC LIMIT 500").all();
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
    if (request.method === "POST" && url.pathname === "/internal/admin-catalog/sync") {
      const telegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!telegramId || telegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      const { ok: bodyOk, data: payload } = await safeJson(request);
      if (!bodyOk) return json({ error: "bad request" }, 400, request);
      const cards = Array.isArray(payload?.cards) ? payload.cards : [payload];
      if (!cards.length || cards.length > 200 || cards.some(card => !Number.isSafeInteger(card?.id) || card.id < 1 || typeof card.title !== "string")) return json({ error: "invalid card" }, 400, request);
      await env.DB.batch(cards.map(card => env.DB.prepare("INSERT INTO admin_catalog (id,payload_json,updated_at) VALUES (?,?,datetime('now')) ON CONFLICT(id) DO UPDATE SET payload_json=excluded.payload_json,updated_at=datetime('now')").bind(card.id, JSON.stringify(card))));
      return json({ ok: true, count: cards.length }, 200, request);
    }
    if (request.method === "GET" && /^\/admin\/catalog\/\d+$/.test(url.pathname)) {
      const id = Number(url.pathname.split("/").pop());
      const card = await env.DB.prepare("SELECT payload_json FROM admin_catalog WHERE id=?").bind(id).first();
      return card ? json({ card: JSON.parse(card.payload_json) }, 200, request) : json({ error: "card not found" }, 404, request);
    }
    if (request.method === "DELETE" && /^\/internal\/admin-catalog\/\d+$/.test(url.pathname)) {
      const telegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!telegramId || telegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      const designId = Number(url.pathname.split("/").pop());
      await env.DB.prepare("DELETE FROM admin_catalog WHERE id=?").bind(designId).run();
      return json({ ok: true }, 200, request);
    }
    if (["PATCH", "DELETE"].includes(request.method) && /^\/admin\/catalog\/\d+$/.test(url.pathname)) {
      const designId = Number(url.pathname.split("/").pop());
      let payload = {};
      if (request.method === "PATCH") {
        const parsed = await safeJson(request);
        if (!parsed.ok) return json({ error: "bad request" }, 400, request);
        const received = parsed.data;
        const allowed = ["title", "description", "shape", "length", "colors", "style", "decor", "technique", "design_types", "status", "catalog_kind"];
        payload = Object.fromEntries(Object.entries(received || {}).filter(([key, value]) => allowed.includes(key) && (typeof value === "string" || Array.isArray(value))));
        if (!Object.keys(payload).length) return json({ error: "no editable fields" }, 400, request);
      }
      const operationId = randomUUID();
      await env.DB.prepare("INSERT INTO admin_catalog_operations (id,design_id,action,payload_json) VALUES (?,?,?,?)").bind(operationId, designId, request.method === "DELETE" ? "delete" : "update", JSON.stringify(payload)).run();
      return json({ operationId, status: "pending" }, 202, request);
    }
    if (request.method === "GET" && url.pathname === "/internal/admin-catalog/operations") {
      const telegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!telegramId || telegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      const rows = await env.DB.prepare("SELECT id,design_id,action,payload_json FROM admin_catalog_operations WHERE status='pending' ORDER BY created_at LIMIT 20").all();
      return json({ operations: (rows.results || []).map(row => ({ ...row, payload: JSON.parse(row.payload_json) })) }, 200, request);
    }
    if (request.method === "POST" && /^\/internal\/admin-catalog\/operations\/[^/]+\/complete$/.test(url.pathname)) {
      const telegramId = await verifiedTelegramId(request, env.BOT_AUTH_SECRET);
      if (!telegramId || telegramId !== configuredOwnerId) return json({ error: "unauthorized" }, 401, request);
      const operationId = url.pathname.split("/")[4];
      const { ok: bodyOk, data: { status: operationStatus, error = "" } = {} } = await safeJson(request);
      if (!bodyOk) return json({ error: "bad request" }, 400, request);
      if (!["applied", "failed"].includes(operationStatus)) return json({ error: "invalid status" }, 400, request);
      await env.DB.prepare("UPDATE admin_catalog_operations SET status=?,error=?,applied_at=datetime('now') WHERE id=? AND status='pending'").bind(operationStatus, String(error).slice(0, 200), operationId).run();
      return json({ ok: true }, 200, request);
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
      const result = await toggleFavorite(env.DB, user.id, designId);
      if (result.favorite) await trackAnalyticsEvent(env.DB, user.id, "favorite_added");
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
      try {
        const { ok: bodyOk, data: { references, preferences } = {} } = await safeJson(request);
        if (!bodyOk) return json({ error: "bad request" }, 400, request);
        const running = await env.DB.prepare("SELECT COUNT(*) AS count FROM generations WHERE user_id=? AND status='running'").bind(user.id).first();
        if ((running?.count || 0) >= 1) return json({ error: "Предыдущая генерация ещё выполняется." }, 429, request);
        await trackAnalyticsEvent(env.DB, user.id, "generation_started");
        generation = await generationRequest(env.DB, user, references);
        const images = await generateImages(env, references, preferences);
        await env.DB.prepare("UPDATE generations SET status='succeeded',completed_at=datetime('now') WHERE id=?").bind(generation.id).run();
        await trackAnalyticsEvent(env.DB, user.id, "generation_succeeded");
        return json({ id: generation.id, images }, 200, request);
      } catch (error) {
        console.error("website generation failed", error?.message || error);
        if (generation) await refundGeneration(env.DB, generation);
        try { await reportCriticalEvent(env.DB, env, "generation_failure"); } catch (alertError) { console.error("critical alert failed", alertError?.message || alertError); }
        return json({ error: "Не удалось создать идеи." }, 502, request);
      }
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
          returnUrl: env.YOOKASSA_SUCCESS_URL || "https://nailmood-site.vinogradrossii.workers.dev/?payment=success",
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
      const entitlementId = randomUUID();
      const expires = product.durationDays === 3 ? "datetime('now','+3 days')" : "datetime('now','+30 days')";
      const isSubscription = product.type === "subscription";
      await env.DB.prepare(`INSERT INTO entitlements (id,user_id,product_type,product_name,generations_total,generations_remaining,expires_at,daily_generations,allowance_date,source) VALUES (?,?,?,?,?,?,${expires},?,?,?)`)
        .bind(entitlementId, target.id, product.type, product.name, product.generations, product.generations, isSubscription ? product.generations : null, isSubscription ? todayUTC() : null, "manual").run();
      return json({ entitlementId, telegramId: String(targetTelegramId), productId }, 200, request);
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
      env.DB.prepare("DELETE FROM request_rate_limits WHERE created_at < datetime('now','-25 hours')"),
      // F-015: analytics and critical alerts grew without bound. Both keep a
      // 90-day window (created_at exists on analytics_events since 0009 and on
      // critical_event_alerts since 0011); dashboards only look back 7 days.
      env.DB.prepare("DELETE FROM analytics_events WHERE created_at < datetime('now','-90 days')"),
      env.DB.prepare("DELETE FROM critical_event_alerts WHERE created_at < datetime('now','-90 days')"),
      env.DB.prepare("UPDATE generations SET status='expired',completed_at=datetime('now') WHERE status IN ('running','queued') AND created_at < datetime('now','-30 minutes') AND refunded=0"),
      env.DB.prepare("UPDATE entitlements SET generations_remaining=generations_remaining+1 WHERE id IN (SELECT entitlement_id FROM generations WHERE status='expired' AND refunded=0 AND entitlement_id IS NOT NULL)"),
      env.DB.prepare("UPDATE generations SET refunded=1 WHERE status='expired' AND refunded=0"),
    ]);
  },
};

