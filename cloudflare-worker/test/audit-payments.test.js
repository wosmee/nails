// Payment hardening regressions (18.10.2026): F-018 provider-side cancel of a
// superseded pending payment, F-016 error-message whitelist, F-N3-07 returnUrl
// from env, F-012 webhook rate limit raised to 60/hour.
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import worker, { createYooKassaPayment, handleYooKassaWebhook } from "../src/index.js";

function dbMock({ firstBySql, rows = {} } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      const statement = {
        sql,
        boundArgs: [],
        bind(...args) { statement.boundArgs = args; calls.push({ sql, args }); return statement; },
        async first() {
          if (firstBySql) {
            const result = firstBySql(String(sql));
            if (result instanceof Error) throw result;
            if (result !== undefined) return result;
          }
          if (String(sql).includes("FROM orders") && String(sql).includes("status='pending'")) return rows.pendingOrder ?? null;
          return rows.first ?? null;
        },
        async all() { return rows.all ?? { results: [] }; },
        async run() {
          if (firstBySql) {
            const result = firstBySql(String(sql));
            if (result instanceof Error) throw result;
          }
          return { success: true, meta: { changes: 1 } };
        },
      };
      return statement;
    },
    async batch(statements) {
      calls.push({ batch: statements });
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
    },
  };
}

const ykResponse = (id, url) => new Response(JSON.stringify({ id, status: "pending", confirmation: { confirmation_url: url } }), {
  status: 200, headers: { "content-type": "application/json" },
});

function signedInitData(telegramId, botToken = "telegram-token") {
  const params = new URLSearchParams({ user: JSON.stringify({ id: telegramId }), auth_date: String(Math.floor(Date.now() / 1000)) });
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const checkString = [...params.entries()].sort(([l], [r]) => l.localeCompare(r)).map(([k, v]) => `${k}=${v}`).join("\n");
  params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
  return params.toString();
}

describe("F-018 superseded pending payment is cancelled at the provider", () => {
  it("cancels the old provider payment before creating the new one", async () => {
    const db = dbMock({
      rows: {
        first: { id: "user_1", role: "user" },
        pendingOrder: { id: "order_old", checkout_url: "https://yookassa.test/old", provider_payment_id: "yk_old" },
      },
    });
    const fetcher = vi.fn(async (url, options) => {
      if (String(url).endsWith("/cancel")) return ykResponse("yk_old", "");
      return ykResponse("yk_new", "https://yookassa.test/new");
    });

    const result = await createYooKassaPayment(db, { telegramId: "42", productId: "package-starter" }, {
      shopId: "1426606", secretKey: "secret", returnUrl: "https://site.test", fetcher,
    });

    expect(result.paymentUrl).toBe("https://yookassa.test/new");
    const cancelCall = fetcher.mock.calls.find(([url]) => String(url).includes("/payments/yk_old/cancel"));
    expect(cancelCall).toBeTruthy();
    expect(cancelCall[1].method).toBe("POST");
    expect(cancelCall[1].headers.Authorization).toBe(`Basic ${btoa("1426606:secret")}`);
    // The SELECT now carries provider_payment_id.
    expect(db.calls.some(call => String(call.sql).includes("provider_payment_id FROM orders"))).toBe(true);
  });

  it("still creates the new payment when the provider cancel fails", async () => {
    const db = dbMock({
      rows: {
        first: { id: "user_1", role: "user" },
        pendingOrder: { id: "order_old", checkout_url: "https://yookassa.test/old", provider_payment_id: "yk_old" },
      },
    });
    const fetcher = vi.fn(async (url) => {
      if (String(url).endsWith("/cancel")) throw new Error("provider unavailable");
      return ykResponse("yk_new", "https://yookassa.test/new");
    });

    const result = await createYooKassaPayment(db, { telegramId: "42", productId: "package-starter" }, {
      shopId: "1426606", secretKey: "secret", returnUrl: "https://site.test", fetcher,
    });

    expect(result.paymentUrl).toBe("https://yookassa.test/new");
  });

  it("does not call cancel when the pending order has no provider payment id", async () => {
    const db = dbMock({
      rows: { first: { id: "user_1", role: "user" }, pendingOrder: { id: "order_old", checkout_url: null, provider_payment_id: null } },
    });
    const fetcher = vi.fn(async () => ykResponse("yk_new", "https://yookassa.test/new"));

    await createYooKassaPayment(db, { telegramId: "42", productId: "package-starter" }, {
      shopId: "1426606", secretKey: "secret", returnUrl: "https://site.test", fetcher,
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe("https://api.yookassa.ru/v3/payments");
  });
});

describe("F-016 error messages leaving the worker are whitelisted", () => {
  it("hides D1 internals from the /payments 502 body", async () => {
    const db = dbMock({
      firstBySql: (sql) => {
        if (sql.includes("SELECT id,telegram_id,role FROM users")) return { id: "user_1", telegram_id: "42", role: "user" };
        if (sql.includes("SELECT id, role FROM users WHERE telegram_id=?")) return { id: "user_1", role: "user" };
        if (sql.includes("status='pending'")) throw new Error("D1_ERROR: UNIQUE constraint failed: orders.user_id, orders.product_type, orders.product_name, orders.provider");
        return undefined;
      },
    });
    const response = await worker.fetch(new Request("https://api.example/payments", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7", "X-Telegram-Init-Data": signedInitData(42) },
      body: JSON.stringify({ productId: "package-starter" }),
    }), { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", YOOKASSA_SHOP_ID: "1", YOOKASSA_SECRET_KEY: "s" });

    expect(response.status).toBe(502);
    const text = await response.text();
    expect(text).not.toContain("D1_ERROR");
    expect(text).not.toContain("UNIQUE");
    expect(text).not.toContain("orders");
  });

  it("still passes business validation texts through with 400", async () => {
    const db = dbMock({ rows: { first: { id: "user_1", telegram_id: "42", role: "user" } } });
    const response = await worker.fetch(new Request("https://api.example/payments", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7", "X-Telegram-Init-Data": signedInitData(42) },
      body: JSON.stringify({ productId: "no-such-product" }),
    }), { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", YOOKASSA_SHOP_ID: "1", YOOKASSA_SECRET_KEY: "s" });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Unknown product" });
  });

  it("hides D1 internals from the /me/trial 409 body", async () => {
    const db = dbMock({
      firstBySql: (sql) => {
        if (sql.includes("SELECT id,telegram_id,role FROM users")) return { id: "user_1", telegram_id: "42", role: "user" };
        if (sql.includes("INSERT INTO entitlements")) throw new Error("D1_ERROR: table entitlements is locked");
        return undefined;
      },
    });
    const response = await worker.fetch(new Request("https://api.example/me/trial", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.8", "X-Telegram-Init-Data": signedInitData(42) },
      body: JSON.stringify({}),
    }), { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token" });

    expect(response.status).toBe(409);
    const text = await response.text();
    expect(text).not.toContain("D1_ERROR");
    expect(text).not.toContain("locked");
  });
});

describe("F-N3-07 returnUrl comes from YOOKASSA_SUCCESS_URL", () => {
  const paymentsPost = (productId) => new Request("https://api.example/payments", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7", "X-Telegram-Init-Data": signedInitData(42) },
    body: JSON.stringify({ productId }),
  });

  it("puts the env returnUrl into confirmation.return_url", async () => {
    const db = dbMock({ rows: { first: { id: "user_1", telegram_id: "42", role: "user" } } });
    let capturedBody;
    const fetcher = vi.fn(async (_url, options) => { capturedBody = JSON.parse(options.body); return ykResponse("yk_1", "https://yookassa.test/1"); });
    // FETCH is read by generateImages only; /payments uses the global fetch
    // through createYooKassaPayment's config.fetcher default. Stub globalThis.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetcher;
    try {
      const response = await worker.fetch(paymentsPost("package-starter"), {
        DB: db, TELEGRAM_BOT_TOKEN: "telegram-token",
        YOOKASSA_SHOP_ID: "1426606", YOOKASSA_SECRET_KEY: "secret",
        YOOKASSA_SUCCESS_URL: "https://nailmood.pages.dev/?payment=success",
      });
      expect(response.status).toBe(200);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(capturedBody.confirmation.return_url).toBe("https://nailmood.pages.dev/?payment=success");
  });

  it("falls back to the legacy hardcoded returnUrl when the env var is absent", async () => {
    const db = dbMock({ rows: { first: { id: "user_1", telegram_id: "42", role: "user" } } });
    let capturedBody;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_url, options) => { capturedBody = JSON.parse(options.body); return ykResponse("yk_2", "https://yookassa.test/2"); });
    try {
      const response = await worker.fetch(paymentsPost("package-starter"), {
        DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", YOOKASSA_SHOP_ID: "1426606", YOOKASSA_SECRET_KEY: "secret",
      });
      expect(response.status).toBe(200);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(capturedBody.confirmation.return_url).toBe("https://nailmood-site.vinogradrossii.workers.dev/?payment=success");
  });
});

describe("F-012 webhook rate limit is 60 events per hour per provider IP", () => {
  it("passes the raised limit into enforceRateLimit", async () => {
    const db = dbMock();
    let limited = false;
    db.batch = async (statements) => {
      limited = true;
      db.calls.push({ batch: statements });
      return statements.map(() => ({ success: true, meta: { changes: 0 } }));
    };
    const response = await handleYooKassaWebhook(db, new Request("https://api.example/webhooks/yookassa", {
      method: "POST",
      headers: { "CF-Connecting-IP": "198.51.100.9", "content-type": "application/json" },
      body: JSON.stringify({ event: "payment.succeeded", object: { id: "yk_probe" } }),
    }), { shopId: "1", secretKey: "s", fetcher: vi.fn() });

    expect(response.status).toBe(503);
    expect(limited).toBe(true);
    const limitCall = db.calls.find(call => Array.isArray(call.batch));
    const args = limitCall.batch[0].boundArgs;
    expect(args).toContain("webhook");
    expect(args).toContain(60);
    expect(args).toContain("-3600 seconds");
  });
});
