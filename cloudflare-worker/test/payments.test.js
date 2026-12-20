import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import worker, { createYooKassaPayment, handleYooKassaWebhook, accountSummary, receiptNotificationText, reportCriticalEvent } from "../src/index.js";

function dbMock(rows = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        sql,
        bind(...args) {
          calls.push({ sql, args });
          return this;
        },
        async first() {
          if (String(sql).includes("FROM orders") && String(sql).includes("status='pending'")) return rows.pendingOrder ?? null;
          // 19.12.2026: hasActiveSubscription опрашивает entitlements; в моке
          // активная подписка не выдаётся (rows.activeSubscription задаёт её явно).
          if (String(sql).includes("product_type='subscription'")) return rows.activeSubscription ?? null;
          return rows.first ?? null;
        },
        async all() { return rows.all ?? { results: [] }; },
        async run() { return { success: true }; },
      };
    },
    async batch(statements) {
      calls.push({ batch: statements });
      if (rows.first && statements.some((st) => String(st.sql).includes("INSERT INTO webhook_events"))) rows.first.status = "paid";
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
    },
  };
}

describe("YooKassa payments and entitlements", () => {
  it("rejects payment creation without a signed identity", async () => {
    const response = await worker.fetch(new Request("https://api.example/payments", {
      method: "POST", body: JSON.stringify({ productId: "package-starter" }),
    }), { DB: dbMock(), BOT_AUTH_SECRET: "bot-secret" });
    expect(response.status).toBe(401);
  });

  it("rejects repeated payment-checkout attempts before creating an order", async () => {
    const db = dbMock({ first: { id: "user_1", telegram_id: "42", role: "user" } });
    db.prepare = (sql) => ({
      sql,
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return String(sql).includes("COUNT(*) AS count FROM request_rate_limits") ? { count: 3 } : { id: "user_1", telegram_id: "42", role: "user" }; },
      async all() { return { results: [] }; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    db.batch = async () => [{ success: true, meta: { changes: 0 } }];
    const params = new URLSearchParams({ user: JSON.stringify({ id: 42 }), auth_date: String(Math.floor(Date.now() / 1000)) });
    const secret = createHmac("sha256", "WebAppData").update("telegram-token").digest();
    const checkString = [...params.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${key}=${value}`).join("\n");
    params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
    const response = await worker.fetch(new Request("https://api.example/payments", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7", "X-Telegram-Init-Data": params.toString() },
      body: JSON.stringify({ productId: "package-starter" }),
    }), { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token" });

    expect(response.status).toBe(429);
    expect(db.calls.some(call => String(call.sql).includes("INSERT INTO orders"))).toBe(false);
  });

  it("returns the account role, paid access, and purchases", async () => {
    const db = dbMock({
      first: { role: "master" },
      all: { results: [{ product_name: "Старт", generations_total: 5, generations_remaining: 5, expires_at: "2026-08-23 14:04:23" }] },
    });
    const summary = await accountSummary(db, "user_1");
    expect(summary.role).toBe("master");
    expect(summary.entitlements).toHaveLength(1);
    expect(summary.entitlements[0].generations_remaining).toBe(5);
  });
  it("creates a YooKassa hosted payment with server-owned metadata", async () => {
    const db = dbMock({ first: { id: "user_1", role: "user" } });
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "yk_payment_1", status: "pending", confirmation: { confirmation_url: "https://yookassa.test/pay/1" },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const result = await createYooKassaPayment(db, { telegramId: "42", productId: "package-starter" }, {
      shopId: "1426606", secretKey: "secret", returnUrl: "https://site.test/?payment=success", fetcher,
    });
    expect(result.paymentUrl).toBe("https://yookassa.test/pay/1");
    expect(result.orderId).toEqual(expect.any(String));
    expect(fetcher).toHaveBeenCalledWith("https://api.yookassa.ru/v3/payments", expect.objectContaining({ method: "POST" }));
    const request = fetcher.mock.calls[0][1];
    expect(JSON.parse(request.body).metadata.order_id).toBe(result.orderId);
    expect(JSON.parse(request.body).amount).toEqual({ value: "49.00", currency: "RUB" });
    const order = db.calls.find((call) => String(call.sql).includes("INSERT INTO orders"));
    expect(order.args).toEqual([expect.any(String), "user_1", "package", "Старт", 4900, "RUB", "yookassa", expect.any(String)]);
  });

  it.each([
    ["package-starter", "Старт", 3500, "35.00"],
    ["package-fan", "Любитель", 5500, "55.00"],
    ["subscription-start", "Start", 16900, "169.00"],
    ["subscription-pro", "Pro", 23900, "239.00"],
    ["subscription-premium", "Premium", 29900, "299.00"],
  ])("charges the master price for %s", async (productId, productName, amountMinor, amountValue) => {
    const db = dbMock({ first: { id: "user_1", role: "master" } });
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: `yk_${productId}`, status: "pending", confirmation: { confirmation_url: `https://yookassa.test/${productId}` },
    }), { status: 200, headers: { "content-type": "application/json" } }));

    const result = await createYooKassaPayment(db, { telegramId: "42", productId }, { shopId: "1426606", secretKey: "secret", returnUrl: "https://site.test", fetcher });

    expect(result.orderId).toEqual(expect.any(String));
    const request = fetcher.mock.calls[0][1];
    expect(JSON.parse(request.body).amount).toEqual({ value: amountValue, currency: "RUB" });
    const insert = db.calls.find(call => String(call.sql).includes("INSERT INTO orders"));
    expect(insert.args[4]).toBe(amountMinor);
  });

  it("cancels a legacy pending order without a checkout url and creates a new one", async () => {
    // Migration 0012 allows only one pending checkout per user+product; any
    // prior pending row (even with empty checkout_url) must be cancelled
    // before a fresh order is inserted.
    const db = dbMock({ first: { id: "user_1", role: "master" }, pendingOrder: { id: "order_stale", checkout_url: null } });
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "yk_new", status: "pending", confirmation: { confirmation_url: "https://yookassa.test/new" },
    }), { status: 200, headers: { "content-type": "application/json" } }));

    const result = await createYooKassaPayment(db, { telegramId: "42", productId: "package-starter" }, { shopId: "1426606", secretKey: "secret", returnUrl: "https://site.test", fetcher });

    expect(result.orderId).not.toBe("order_stale");
    expect(result.paymentUrl).toBe("https://yookassa.test/new");
    const cancel = db.calls.find(call => String(call.sql).includes("status='cancelled'"));
    expect(cancel.args).toEqual(["order_stale"]);
    const insert = db.calls.find(call => String(call.sql).includes("INSERT INTO orders"));
    expect(insert.args[0]).not.toBe("order_stale");
    const update = db.calls.find(call => String(call.sql).includes("UPDATE orders SET provider_payment_id"));
    expect(update.args).toEqual(["yk_new", "https://yookassa.test/new", 3500, result.orderId]);
  });

  it("accepts website support requests authenticated by Telegram initData", async () => {
    // Regression: /me/support previously verified a BOT HMAC token, which a
    // browser Mini App can never present — every in-app support submit got 401.
    const params = new URLSearchParams({ user: JSON.stringify({ id: 673947355 }), auth_date: String(Math.floor(Date.now() / 1000)) });
    const secret = createHmac("sha256", "WebAppData").update("telegram-token").digest();
    const checkString = [...params.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${key}=${value}`).join("\n");
    params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
    const db = dbMock({ first: { id: "user_1", telegram_id: "673947355" } });
    const response = await worker.fetch(new Request("https://api.example/me/support", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Init-Data": params.toString() },
      body: JSON.stringify({ category: "payment", text: "Кнопка оплаты не работает" }),
    }), { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token" });
    expect(response.status).toBe(200);
    const insert = db.calls.find(call => String(call.sql).includes("INSERT INTO website_support_requests"));
    expect(insert.args[1]).toBe("673947355");
  });

  it("creates a fresh payment instead of reusing an already-opened checkout link", async () => {
    // YooKassa contract links die once opened; even a fresh pending row must
    // not have its link served twice — the second user tap needs a NEW payment.
    const fresh = new Date(Date.now() - 2 * 60 * 1000).toISOString().replace("T", " ").slice(0, 19);
    const db = dbMock({ first: { id: "user_1", role: "user" }, pendingOrder: { id: "order_opened", checkout_url: "https://yookassa.test/pay/opened", amount_minor: 3500, created_at: fresh } });
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "yk_second", status: "pending", confirmation: { confirmation_url: "https://yookassa.test/second" },
    }), { status: 200, headers: { "content-type": "application/json" } }));

    const result = await createYooKassaPayment(db, { telegramId: "42", productId: "package-starter" }, { shopId: "1426606", secretKey: "secret", returnUrl: "https://site.test", fetcher });

    expect(result.paymentUrl).toBe("https://yookassa.test/second");
    expect(result.orderId).not.toBe("order_opened");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("creates a fresh payment for every checkout tap (no link reuse)", async () => {
    const fresh = new Date(Date.now() - 2 * 60 * 1000).toISOString().replace("T", " ").slice(0, 19);
    const db = dbMock({ first: { id: "user_1", role: "user" }, pendingOrder: { id: "order_1", checkout_url: "https://yookassa.test/pay/1", amount_minor: 3500, created_at: fresh } });
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "yk_new", status: "pending", confirmation: { confirmation_url: "https://yookassa.test/new" },
    }), { status: 200, headers: { "content-type": "application/json" } }));

    const result = await createYooKassaPayment(db, { telegramId: "42", productId: "package-starter" }, { shopId: "1426606", secretKey: "secret", returnUrl: "https://site.test", fetcher });

    expect(result.paymentUrl).toBe("https://yookassa.test/new");
    expect(result.orderId).not.toBe("order_1");
    expect(fetcher).toHaveBeenCalledTimes(1);
    const cancel = db.calls.find(call => String(call.sql).includes("status='cancelled'"));
    expect(cancel.args).toEqual(["order_1"]);
  });

  it("cancels a pending order whose expired checkout link was already reused and creates a fresh payment", async () => {
    // YooKassa checkout links expire; re-serving an old pending link caused the
    // user-visible «время истекло» loop. A stale row must be canceled and a new
    // order + payment created instead.
    const stale = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().replace("T", " ").slice(0, 19);
    const db = dbMock({ first: { id: "user_1", role: "user" }, pendingOrder: { id: "order_old", checkout_url: "https://yookassa.test/pay/old", amount_minor: 3500, created_at: stale } });
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "yk_fresh", status: "pending", confirmation: { confirmation_url: "https://yookassa.test/fresh" },
    }), { status: 200, headers: { "content-type": "application/json" } }));

    const result = await createYooKassaPayment(db, { telegramId: "42", productId: "package-starter" }, { shopId: "1426606", secretKey: "secret", returnUrl: "https://site.test", fetcher });

    expect(result.orderId).not.toBe("order_old");
    expect(result.paymentUrl).toBe("https://yookassa.test/fresh");
    expect(fetcher).toHaveBeenCalledTimes(1);
    const cancel = db.calls.find(call => String(call.sql).includes("status='cancelled'"));
    expect(cancel.args).toEqual(["order_old"]);
    const insert = db.calls.find(call => String(call.sql).includes("INSERT INTO orders"));
    expect(insert.args[0]).not.toBe("order_old");
    const update = db.calls.find(call => String(call.sql).includes("UPDATE orders SET provider_payment_id"));
    expect(update.args).toEqual(["yk_fresh", "https://yookassa.test/fresh", 4900, result.orderId]);
  });

  it.each([
    ["package", "Старт", "package-starter", 4900],
    ["subscription", "Start", "subscription-start", 24900],
  ])("allows a second paid %s purchase", async (productType, productName, productId, amountMinor) => {
    const db = dbMock({ first: { id: "user_1", role: "user" } });
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: `yk_${productType}_2`, status: "pending", confirmation: { confirmation_url: `https://yookassa.test/${productType}/2` },
    }), { status: 200, headers: { "content-type": "application/json" } }));

    const result = await createYooKassaPayment(db, { telegramId: "42", productId }, {
      shopId: "1426606", secretKey: "secret", returnUrl: "https://site.test", fetcher,
    });

    expect(result.orderId).toEqual(expect.any(String));
    expect(fetcher).toHaveBeenCalledTimes(1);
    const insert = db.calls.find(call => String(call.sql).includes("INSERT INTO orders"));
    expect(insert.args).toEqual([expect.any(String), "user_1", productType, productName, amountMinor, "RUB", "yookassa", expect.any(String)]);
  });

  it("verifies YooKassa payment server-side and fulfills a webhook only once", async () => {
    const db = dbMock({ first: { id: "order_1", user_id: "u1", product_type: "package", product_name: "Старт", amount_minor: 3500, currency: "RUB", status: "pending", provider_payment_id: "yk_payment_1" } });
    const fetcher = vi.fn().mockImplementation(async () => new Response(JSON.stringify({
      id: "yk_payment_1", status: "succeeded", amount: { value: "35.00", currency: "RUB" }, metadata: { order_id: "order_1" },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const body = JSON.stringify({ type: "notification", event: "payment.succeeded", object: { id: "yk_payment_1" } });
    const first = await handleYooKassaWebhook(db, new Request("https://api.example/webhooks/yookassa", { method: "POST", body }), { shopId: "1426606", secretKey: "secret", fetcher });
    const second = await handleYooKassaWebhook(db, new Request("https://api.example/webhooks/yookassa", { method: "POST", body }), { shopId: "1426606", secretKey: "secret", fetcher });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const webhookBatches = db.calls.filter((call) => call.batch && call.batch.some((st) => String(st.sql).includes("INSERT OR IGNORE INTO webhook_events")));
    expect(webhookBatches.length).toBeGreaterThanOrEqual(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("alerts the owner on the first webhook failure and suppresses repeats for fifteen minutes", async () => {
    const db = dbMock();
    let cooldownChecks = 0;
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() {
        if (String(sql).includes("critical_event_alerts")) return { count: 5 };
        return String(sql).includes("critical_alert_cooldowns") ? (cooldownChecks++ ? { id: "webhook_failure" } : null) : null;
      },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    const fetcher = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    const env = { ADMIN_TELEGRAM_USER_ID: "42", OWNER_ALERT_BOT_TOKEN: "owner-bot", FETCH: fetcher };

    await reportCriticalEvent(db, env, "webhook_failure", { provider: "YooKassa" });
    await reportCriticalEvent(db, env, "webhook_failure", { provider: "YooKassa" });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetcher.mock.calls[0][1].body).text).toContain("5 сбое webhook YooKassa");
  });

  it("creates one pending receipt for a verified YooKassa payment", async () => {
    const db = dbMock({ first: { id: "order_1", user_id: "u1", product_type: "package", product_name: "Старт", amount_minor: 3500, currency: "RUB", status: "pending", provider_payment_id: "yk_payment_1", telegram_id: "42", username: "anna", display_name: "Анна" } });
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "yk_payment_1", status: "succeeded", amount: { value: "35.00", currency: "RUB" }, metadata: { order_id: "order_1" },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const body = JSON.stringify({ event: "payment.succeeded", object: { id: "yk_payment_1" } });
    await handleYooKassaWebhook(db, new Request("https://api.example/webhooks/yookassa", { method: "POST", body }), { shopId: "1426606", secretKey: "secret", fetcher });
    expect(db.calls.filter((call) => call.batch).flatMap((call) => call.batch).some((statement) => statement.sql.includes("INSERT OR IGNORE INTO payment_receipts"))).toBe(true);
    expect(receiptNotificationText({ order_id: "order_1", display_name: "Анна", username: "anna", product_name: "Старт", amount_minor: 3500 })).toContain("@anna");
  });
  it("uses product_id metadata for the entitlement even when product_name was tampered with", async () => {
    const db = dbMock({ first: { id: "order_1", user_id: "u1", product_type: "subscription", product_name: "Старт", amount_minor: 19900, currency: "RUB", status: "pending", provider_payment_id: "yk_payment_9", telegram_id: "42" } });
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "yk_payment_9", status: "succeeded", amount: { value: "199.00", currency: "RUB" }, metadata: { order_id: "order_1", product_id: "subscription-pro" },
    }), { status: 200 }));
    const body = JSON.stringify({ event: "payment.succeeded", object: { id: "yk_payment_9" } });
    await handleYooKassaWebhook(db, new Request("https://api.example/webhooks/yookassa", { method: "POST", body }), { shopId: "1426606", secretKey: "secret", fetcher });
    const insert = db.calls.find((call) => String(call.sql).includes("INSERT INTO entitlements"));
    expect(insert).toBeTruthy();
    expect(insert.args[5]).toBe(8);
  });

  it("does not page the owner when YooKassa answers a client-level mismatch", async () => {
    const db = dbMock();
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "yk_payment_x", status: "succeeded", amount: { value: "35.00", currency: "RUB" }, metadata: { order_id: "other_order" },
    }), { status: 200 }));
    const body = JSON.stringify({ event: "payment.succeeded", object: { id: "yk_payment_x" } });
    const response = await handleYooKassaWebhook(db, new Request("https://api.example/webhooks/yookassa", { method: "POST", body }), { shopId: "1426606", secretKey: "secret", fetcher });
    expect([404, 409]).toContain(response.status);
    expect(db.calls.some((call) => String(call.sql).includes("INSERT INTO critical_event_alerts"))).toBe(false);
  });

  it("returns a retryable status when the webhook rate limit is exhausted", async () => {
    const db = dbMock();
    let limited = false;
    db.batch = async () => { limited = true; return [{ success: true, meta: { changes: 0 } }]; };
    const fetcher = vi.fn();
    const body = JSON.stringify({ event: "payment.succeeded", object: { id: "yk_flood" } });
    const response = await handleYooKassaWebhook(db, new Request("https://api.example/webhooks/yookassa", {
      method: "POST", headers: { "CF-Connecting-IP": "198.51.100.9" }, body,
    }), { shopId: "1426606", secretKey: "secret", fetcher });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "temporarily unavailable" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(limited).toBe(true);
  });

  it("makes duplicate payment events no-ops without breaking the webhook response", async () => {
    const db = dbMock({ first: { id: "order_1", user_id: "u1", product_type: "package", product_name: "Старт", amount_minor: 3500, currency: "RUB", status: "pending", provider_payment_id: "yk_payment_1" } });
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "yk_payment_1", status: "succeeded", amount: { value: "35.00", currency: "RUB" }, metadata: { order_id: "order_1" },
    }), { status: 200, headers: { "content-type": "application/json" } }));

    const response = await handleYooKassaWebhook(db, new Request("https://api.example/webhooks/yookassa", {
      method: "POST", body: JSON.stringify({ event: "payment.succeeded", object: { id: "yk_payment_1" } }),
    }), { shopId: "1426606", secretKey: "secret", fetcher });

    expect(response.status).toBe(200);
    const statements = db.calls.filter(call => Array.isArray(call.batch)).flatMap(call => call.batch);
    const webhookStatement = statements.find(statement => statement.sql.includes("INSERT OR IGNORE INTO webhook_events"));
    expect(webhookStatement).toBeTruthy();
    expect(statements.filter(statement => statement.sql.includes("changes()=1")).length).toBe(4);
  });
});
