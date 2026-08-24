import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import worker, { createPayment, handleRobokassaWebhook, robokassaSignature, createYooKassaPayment, handleYooKassaWebhook, accountSummary, receiptNotificationText } from "../src/index.js";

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
        async first() { return rows.first ?? null; },
        async all() { return rows.all ?? { results: [] }; },
        async run() { return { success: true }; },
      };
    },
    async batch(statements) {
      calls.push({ batch: statements });
      if (rows.first) rows.first.status = "paid";
      return [];
    },
  };
}

const config = {
  merchantLogin: "nailmood",
  password1: "pass-one",
  password2: "pass-two",
  successUrl: "https://nailmood-site.vinogradrossii.workers.dev/?payment=success",
  failUrl: "https://nailmood-site.vinogradrossii.workers.dev/?payment=fail",
  resultUrl: "https://nailmood-api.vinogradrossii.workers.dev/webhooks/robokassa",
};

describe("Robokassa payments and entitlements", () => {
  it("creates a server-priced pending order and signed hosted payment URL", async () => {
    const db = dbMock({ first: { id: "user_1", role: "master" } });
    const result = await createPayment(db, { telegramId: "42", productId: "package-starter" }, config);
    expect(result.orderId).toEqual(expect.any(String));
    expect(result.paymentUrl).toMatch(/^https:\/\/auth\.robokassa\.ru\/Merchant\/Index\.aspx\?/);
    expect(result.paymentUrl).toContain("MerchantLogin=nailmood");
    expect(result.paymentUrl).toContain("OutSum=20.00");
    expect(result.paymentUrl).toContain("Shp_order=");
    const order = db.calls.find((call) => String(call.sql).includes("INSERT INTO orders"));
    expect(order.args).toEqual([expect.any(String), "user_1", "package", "Старт", 2000, "RUB", "robokassa", expect.any(String), expect.any(String)]);
  });

  it("uses the approved 149 RUB master price for Pro", async () => {
    const db = dbMock({ first: { id: "user_1", role: "master" } });
    await createPayment(db, { telegramId: "42", productId: "subscription-pro" }, config);
    const order = db.calls.find((call) => String(call.sql).includes("INSERT INTO orders"));
    expect(order.args[4]).toBe(14900);
  });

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
    const params = new URLSearchParams({ user: JSON.stringify({ id: 42 }), auth_date: "1" });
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
    expect(JSON.parse(request.body).amount).toEqual({ value: "35.00", currency: "RUB" });
    const order = db.calls.find((call) => String(call.sql).includes("INSERT INTO orders"));
    expect(order.args).toEqual([expect.any(String), "user_1", "package", "Старт", 3500, "RUB", "yookassa", expect.any(String)]);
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
    expect(db.calls.filter((call) => call.batch).length).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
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
});
