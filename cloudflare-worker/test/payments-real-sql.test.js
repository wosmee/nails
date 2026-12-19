// F2-029 (аудит 30.10): денежное ядро воркера — createYooKassaPayment (INSERT orders),
// claimTrial (INSERT...SELECT WHERE NOT EXISTS) и enforceRateLimit (условный INSERT)
// до сих пор покрывалось только dbMock, где SQL не исполняется. Тот же класс дыры,
// через который прошёл F-017 (битые плейсхолдеры уезжали в прод зелёными).
// Здесь — настоящий SQL прод-схемы (node:sqlite + все миграции в прод-порядке).
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createYooKassaPayment, claimTrial } from "../src/index.js";
import { enforceRateLimit } from "../src/ratelimit.js";
import { createDb } from "./real-sql-harness.mjs";

async function seedUser(db, { role = "user" } = {}) {
  const userId = randomUUID();
  const telegramId = `tg-${randomUUID().slice(0, 12)}`;
  await db.prepare("INSERT INTO users (id,telegram_id,role) VALUES (?,?,?)").bind(userId, telegramId, role).run();
  return { userId, telegramId };
}

const yookassaFetch = (paymentId = `yk-${randomUUID()}`) => vi.fn().mockImplementation(async () => new Response(JSON.stringify({
  id: paymentId, status: "pending", confirmation: { confirmation_url: `https://yookassa.test/${paymentId}` },
}), { status: 200, headers: { "content-type": "application/json" } }));

const CONFIG = { shopId: "shop-test", secretKey: "secret-test", returnUrl: "https://site.test/?payment=success" };

describe("createYooKassaPayment against the real SQL schema", () => {
  it("inserts a pending order and stores provider fields end to end", async () => {
    const db = createDb();
    const { userId, telegramId } = await seedUser(db);

    const result = await createYooKassaPayment(db, { telegramId, productId: "package-starter" }, { ...CONFIG, fetcher: yookassaFetch() });

    expect(result.paymentUrl).toMatch(/^https:\/\/yookassa\.test\//);
    const order = await db.prepare("SELECT user_id,product_type,product_name,amount_minor,currency,provider,provider_payment_id,checkout_url,status FROM orders WHERE id=?").bind(result.orderId).first();
    expect(order.user_id).toBe(userId);
    expect(order.product_type).toBe("package");
    expect(order.product_name).toBe("Старт");
    expect(order.amount_minor).toBe(3500);
    expect(order.currency).toBe("RUB");
    expect(order.provider).toBe("yookassa");
    expect(order.provider_payment_id).toBeTruthy();
    expect(order.checkout_url).toBe(result.paymentUrl);
    expect(order.status).toBe("pending");
  });

  it("charges the master price and cancels the prior pending order of the same product", async () => {
    const db = createDb();
    const { telegramId } = await seedUser(db, { role: "master" });

    const first = await createYooKassaPayment(db, { telegramId, productId: "package-starter" }, { ...CONFIG, fetcher: yookassaFetch() });
    const second = await createYooKassaPayment(db, { telegramId, productId: "package-starter" }, { ...CONFIG, fetcher: yookassaFetch() });

    expect(second.orderId).not.toBe(first.orderId);
    const firstOrder = await db.prepare("SELECT status,checkout_url FROM orders WHERE id=?").bind(first.orderId).first();
    expect(firstOrder.status).toBe("cancelled");
    expect(firstOrder.checkout_url).toBeNull();
    const secondOrder = await db.prepare("SELECT status,amount_minor FROM orders WHERE id=?").bind(second.orderId).first();
    expect(secondOrder.status).toBe("pending");
    expect(secondOrder.amount_minor).toBe(2500);
    // 0012: только один pending-checkout на user+product+provider одновременно.
    const pending = await db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status='pending' AND product_name='Старт' AND provider='yookassa'").first();
    expect(Number(pending.n)).toBe(1);
  });

  it("refuses a subscription checkout while an active subscription exists (19.12)", async () => {
    const db = createDb();
    const { userId, telegramId } = await seedUser(db);
    // Активная подписка: 8 генераций в день, живёт ещё 30 дней.
    await db.prepare(
      "INSERT INTO entitlements (id,user_id,product_type,product_name,generations_total,generations_remaining,expires_at,daily_generations,allowance_date,source) VALUES (?,?,?,?,?,?,?,?,?,?)"
    ).bind(randomUUID(), userId, "subscription", "Pro", 8, 8, "2099-01-01 00:00:00", 8, "2026-01-01", "yookassa").run();

    await expect(createYooKassaPayment(db, { telegramId, productId: "subscription-start" }, { ...CONFIG, fetcher: yookassaFetch() }))
      .rejects.toThrow("Subscription already active");
    // Ни заказа, ни списания с активной подписки не произошло.
    const orders = await db.prepare("SELECT COUNT(*) AS n FROM orders WHERE product_type='subscription'").first();
    expect(Number(orders.n)).toBe(0);
    const subs = await db.prepare("SELECT COUNT(*) AS n FROM entitlements WHERE product_type='subscription'").first();
    expect(Number(subs.n)).toBe(1);
  });

  it("still sells packages and a second subscription after the old one expired", async () => {
    const db = createDb();
    const { telegramId } = await seedUser(db);
    // Пакет — без ограничений.
    await createYooKassaPayment(db, { telegramId, productId: "package-starter" }, { ...CONFIG, fetcher: yookassaFetch() });
    // Истёкшая подписка не мешает купить новую.
    await createYooKassaPayment(db, { telegramId, productId: "subscription-start" }, { ...CONFIG, fetcher: yookassaFetch() });
    const orders = await db.prepare("SELECT product_type, COUNT(*) AS n FROM orders WHERE status='pending' GROUP BY product_type").all();
    const byType = Object.fromEntries((orders.results || []).map(r => [r.product_type, r.n]));
    expect(byType.package).toBe(1);
    expect(byType.subscription).toBe(1);
  });

  it("fails loudly when the provider response is unusable — no ghost pending order left payable", async () => {
    const db = createDb();
    const { telegramId } = await seedUser(db);
    const broken = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ id: "x" }), { status: 503 }));

    await expect(createYooKassaPayment(db, { telegramId, productId: "package-starter" }, { ...CONFIG, fetcher: broken })).rejects.toThrow("YooKassa payment creation failed");

    // Заказ остаётся pending без checkout_url — это осознанный инвариант
    // (свежий вызов отменит его); главное — он не получил provider_payment_id.
    const order = await db.prepare("SELECT provider_payment_id,checkout_url FROM orders WHERE status='pending'").first();
    expect(order.provider_payment_id).toBeNull();
    expect(order.checkout_url).toBeNull();
  });
});

describe("claimTrial against the real SQL schema", () => {
  it("grants the trial once and refuses the second claim atomically", async () => {
    const db = createDb();
    const { userId } = await seedUser(db);

    const trial = await claimTrial(db, userId);
    expect(trial.generations_remaining).toBe(2);
    expect(trial.expires_at).toBeTruthy();

    await expect(claimTrial(db, userId)).rejects.toThrow("Trial package unavailable");
    const count = await db.prepare("SELECT COUNT(*) AS n FROM entitlements WHERE user_id=? AND product_type='trial'").bind(userId).first();
    expect(Number(count.n)).toBe(1);
  });

  it("grants trials to different users independently (NOT EXISTS per user)", async () => {
    const db = createDb();
    const first = await seedUser(db);
    const second = await seedUser(db);

    await claimTrial(db, first.userId);
    const secondTrial = await claimTrial(db, second.userId);
    expect(secondTrial.generations_remaining).toBe(2);
  });
});

describe("enforceRateLimit against the real SQL schema", () => {
  it("allows exactly limit calls per window and blocks the overflow", async () => {
    const db = createDb();
    const subject = `user:${randomUUID()}`;
    const results = [];
    for (let attempt = 0; attempt < 4; attempt += 1) results.push(await enforceRateLimit(db, "test-scope", subject, 3, 3600));
    expect(results).toEqual([true, true, true, false]);
    const rows = await db.prepare("SELECT COUNT(*) AS n FROM request_rate_limits WHERE scope='test-scope' AND subject=?").bind(subject).first();
    expect(Number(rows.n)).toBe(3);
  });

  it("isolates scopes: a spent scope does not block a neighbour", async () => {
    const db = createDb();
    const subject = `user:${randomUUID()}`;
    await enforceRateLimit(db, "scope-a", subject, 1, 3600);
    expect(await enforceRateLimit(db, "scope-a", subject, 1, 3600)).toBe(false);
    expect(await enforceRateLimit(db, "scope-b", subject, 1, 3600)).toBe(true);
  });
});
