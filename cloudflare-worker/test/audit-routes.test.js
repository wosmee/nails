// Audit hardening regressions for worker routes (18.10.2026): F-019 safeJson,
// F-010 malformed base64, F-N3-05 untested routes, F-N3-10 auth edge cases.
import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import worker, { verifiedTelegramId, verifyTelegramInitData } from "../src/index.js";

const SECRET = "bot-secret";
const TG_BOT_TOKEN = "telegram-token";

function signedBotToken(telegramId, secret = SECRET, exp = Math.floor(Date.now() / 1000) + 60) {
  const encoded = Buffer.from(JSON.stringify({ telegram_id: telegramId, exp })).toString("base64");
  return `${encoded}.${createHmac("sha256", secret).update(encoded).digest("base64")}`;
}

const auth = (telegramId, exp) => ({ Authorization: `Bearer ${signedBotToken(telegramId, SECRET, exp)}` });

function signedInitData(telegramId, botToken = TG_BOT_TOKEN) {
  const params = new URLSearchParams({ user: JSON.stringify({ id: telegramId }), auth_date: String(Math.floor(Date.now() / 1000)) });
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const checkString = [...params.entries()].sort(([l], [r]) => l.localeCompare(r)).map(([k, v]) => `${k}=${v}`).join("\n");
  params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
  return params.toString();
}

// Recording mock: firstBySql maps a SQL string to a row (or a thrown Error);
// run/batch report configurable changes counts.
function dbMock({ firstBySql, batchChanges = 1, runChanges = 1 } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        sql,
        bind(...args) { calls.push({ sql, args }); return this; },
        async first() {
          if (firstBySql) {
            const result = firstBySql(String(sql));
            if (result instanceof Error) throw result;
            if (result !== undefined) return result;
          }
          return null;
        },
        async all() { return { results: [] }; },
        async run() { return { success: true, meta: { changes: runChanges } }; },
      };
    },
    async batch(statements) {
      calls.push({ batch: statements });
      return statements.map(() => ({ success: true, meta: { changes: batchChanges } }));
    },
  };
}

const userRow = { id: "user_1", telegram_id: "42", role: "user" };
const authedDb = (opts) => dbMock({
  ...opts,
  firstBySql: (sql) => {
    if (sql.includes("SELECT id,telegram_id,role FROM users")) return userRow;
    return opts?.firstBySql ? opts.firstBySql(sql) : undefined;
  },
});

const ownerEnv = (db) => ({ DB: db, BOT_AUTH_SECRET: SECRET, ADMIN_TELEGRAM_USER_ID: "99" });
const userEnv = (db) => ({ DB: db, BOT_AUTH_SECRET: SECRET, TELEGRAM_BOT_TOKEN: TG_BOT_TOKEN });

describe("F-019 malformed request bodies produce 400, not 500", () => {
  it("rejects a non-JSON /me/events body with 400", async () => {
    const response = await worker.fetch(new Request("https://api.example/me/events", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7", "X-Telegram-Init-Data": signedInitData(42) },
      body: "не-json",
    }), userEnv(authedDb()));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "bad request" });
  });

  it("rejects an empty /me/events body with 400", async () => {
    const response = await worker.fetch(new Request("https://api.example/me/events", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7", "X-Telegram-Init-Data": signedInitData(42) },
    }), userEnv(authedDb()));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "bad request" });
  });

  // Фаза 5: /internal/public-catalog/sync удалён (витрина читает designs
  // напрямую). F-019 «битое тело → 400, не 500» перепроверен на живом роуте
  // PATCH /admin/catalog/:id, который принимает JSON из админки.
  it("rejects a non-JSON admin catalog PATCH body with 400", async () => {
    const response = await worker.fetch(new Request("https://api.example/admin/catalog/7", {
      method: "PATCH",
      headers: { ...auth(99), "content-type": "application/json" },
      body: "{",
    }), ownerEnv(dbMock()));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "bad request" });
  });

  it("rejects a PATCH with no editable fields with 400", async () => {
    const response = await worker.fetch(new Request("https://api.example/admin/catalog/7", {
      method: "PATCH",
      headers: { ...auth(99), "content-type": "application/json" },
      body: JSON.stringify({ ignored: "нельзя", colors: "не-массив" }),
    }), ownerEnv(dbMock()));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "no editable fields" });
  });

  it("the removed public-catalog sync endpoint answers 404", async () => {
    const response = await worker.fetch(new Request("https://api.example/internal/public-catalog/sync", {
      method: "POST", headers: { ...auth(99), "content-type": "application/json" },
      body: JSON.stringify({ cards: [{ id: 7, title: "Карточка", status: "опубликован", catalog_kind: "общий" }] }),
    }), ownerEnv(dbMock()));
    expect(response.status).toBe(404);
  });

  it("rejects a non-JSON /payments body with 400", async () => {
    const response = await worker.fetch(new Request("https://api.example/payments", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7", "X-Telegram-Init-Data": signedInitData(42) },
      body: "мусор",
    }), userEnv(authedDb()));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "bad request" });
  });
});

describe("F-010 malformed base64 in Authorization never yields 500", () => {
  it("answers 401 on an owner route instead of crashing", async () => {
    const response = await worker.fetch(new Request("https://api.example/internal/support-requests", {
      headers: { Authorization: "Bearer aaa.!!!!" },
    }), ownerEnv(dbMock()));
    expect(response.status).toBe(401);
  });

  it("answers 401 on /me/account with a broken token half", async () => {
    const response = await worker.fetch(new Request("https://api.example/me/account", {
      headers: { Authorization: "Bearer %%%.%%% " },
    }), userEnv(dbMock()));
    expect(response.status).toBe(401);
  });

  it("verifiedTelegramId returns null for invalid base64 in either token half", async () => {
    const brokenSignature = new Request("https://api.example/x", { headers: { Authorization: "Bearer aaa.!!!!" } });
    await expect(verifiedTelegramId(brokenSignature, SECRET)).resolves.toBeNull();
    // A valid signature over a payload that is itself invalid base64: the
    // decode inside the try must return null, not throw (F-010).
    const brokenPayload = "%%%";
    const signature = createHmac("sha256", SECRET).update(brokenPayload).digest("base64");
    const request = new Request("https://api.example/x", { headers: { Authorization: `Bearer ${brokenPayload}.${signature}` } });
    await expect(verifiedTelegramId(request, SECRET)).resolves.toBeNull();
  });
});

describe("F-N3-05 previously untested routes", () => {
  it("POST /internal/generation-entitlement grants access for the owner", async () => {
    const db = dbMock({ firstBySql: (sql) => sql.includes("SELECT id FROM users WHERE telegram_id=?") ? { id: "target_user" } : undefined });
    const response = await worker.fetch(new Request("https://api.example/internal/generation-entitlement", {
      method: "POST", headers: { ...auth(99), "content-type": "application/json" },
      body: JSON.stringify({ telegram_id: "777", product_id: "package-starter" }),
    }), ownerEnv(db));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ telegramId: "777", productId: "package-starter", entitlementId: expect.any(String) });
    const insert = db.calls.find(call => String(call.sql).includes("INSERT INTO entitlements") && call.args.length);
    expect(insert).toBeTruthy();
    // (id, user_id, product_type, product_name, generations_total, generations_remaining,
    //  daily_generations, allowance_date, source) — expires_at is inline SQL.
    expect(insert.args).toEqual([expect.any(String), "target_user", "package", "Старт", 5, 5, null, null, "manual"]);
  });

  it("POST /internal/generation-entitlement rejects a non-owner signed identity", async () => {
    const response = await worker.fetch(new Request("https://api.example/internal/generation-entitlement", {
      method: "POST", headers: { ...auth(42), "content-type": "application/json" },
      body: JSON.stringify({ telegram_id: "777", product_id: "package-starter" }),
    }), ownerEnv(dbMock()));
    expect(response.status).toBe(401);
  });

  it("POST /internal/generation-entitlement refuses a second active subscription (19.12)", async () => {
    // firstBySql: users-lookup даёт цель, hasActiveSubscription находит живую подписку.
    const db = dbMock({ firstBySql: (sql) => {
      if (sql.includes("SELECT id FROM users WHERE telegram_id=?")) return { id: "target_user" };
      if (sql.includes("product_type='subscription'")) return { id: "active-sub" };
      return undefined;
    } });
    const response = await worker.fetch(new Request("https://api.example/internal/generation-entitlement", {
      method: "POST", headers: { ...auth(99), "content-type": "application/json" },
      body: JSON.stringify({ telegram_id: "777", product_id: "subscription-start" }),
    }), ownerEnv(db));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Subscription already active" });
    expect(db.calls.some(call => String(call.sql).includes("INSERT INTO entitlements"))).toBe(false);
  });

  it("POST /internal/me/generation-access/:id/complete marks a running generation succeeded", async () => {
    const generationId = randomUUID();
    const db = authedDb();
    const response = await worker.fetch(new Request(`https://api.example/internal/me/generation-access/${generationId}/complete`, {
      method: "POST", headers: auth(42),
    }), userEnv(db));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    const update = db.calls.find(call => String(call.sql).includes("UPDATE generations SET status='succeeded'"));
    expect(update.args).toEqual([generationId, "user_1"]);
  });

  it("POST /internal/me/generation-access/:id/complete answers 409 when nothing was updated", async () => {
    const db = authedDb({ runChanges: 0 });
    const response = await worker.fetch(new Request(`https://api.example/internal/me/generation-access/${randomUUID()}/complete`, {
      method: "POST", headers: auth(42),
    }), userEnv(db));
    expect(response.status).toBe(409);
  });

  it("GET /admin/payments returns payments and receipts for the owner", async () => {
    const db = dbMock();
    db.prepare = (sql) => ({
      sql,
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return null; },
      async all() {
        if (String(sql).includes("FROM orders ORDER BY created_at DESC")) return { results: [{ id: "order_1", product_name: "Старт", status: "paid" }] };
        if (String(sql).includes("FROM payment_receipts JOIN orders")) return { results: [{ order_id: "order_1", status: "pending", telegram_id: "42" }] };
        return { results: [] };
      },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    const response = await worker.fetch(new Request("https://api.example/admin/payments", { headers: auth(99) }), ownerEnv(db));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      payments: [{ id: "order_1", product_name: "Старт", status: "paid" }],
      receipts: [{ order_id: "order_1", status: "pending", telegram_id: "42" }],
    });
  });

  it("GET /internal/receipts/:id reads the pending receipt for the owner", async () => {
    const db = dbMock({
      firstBySql: (sql) => sql.includes("FROM payment_receipts JOIN users") ? { status: "pending", telegram_id: "42" } : undefined,
    });
    const response = await worker.fetch(new Request("https://api.example/internal/receipts/order_1", { headers: auth(99) }), ownerEnv(db));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: "pending", telegram_id: "42" });
  });

  it("GET /internal/receipts/:id answers 404 for an unknown order", async () => {
    const response = await worker.fetch(new Request("https://api.example/internal/receipts/missing", { headers: auth(99) }), ownerEnv(dbMock()));
    expect(response.status).toBe(404);
  });

  it("POST /internal/receipts/:id marks a pending receipt sent", async () => {
    const db = dbMock();
    const response = await worker.fetch(new Request("https://api.example/internal/receipts/order_1", { method: "POST", headers: auth(99) }), ownerEnv(db));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    const update = db.calls.find(call => String(call.sql).includes("UPDATE payment_receipts SET status='sent'"));
    expect(update.args).toEqual(["order_1"]);
  });

  it("POST /internal/receipts/:id answers 409 when the receipt is not pending", async () => {
    const db = dbMock({ runChanges: 0 });
    const response = await worker.fetch(new Request("https://api.example/internal/receipts/order_1", { method: "POST", headers: auth(99) }), ownerEnv(db));
    expect(response.status).toBe(409);
  });

  it("rejects receipts access for a signed non-owner identity", async () => {
    const response = await worker.fetch(new Request("https://api.example/internal/receipts/order_1", { headers: auth(42) }), ownerEnv(dbMock()));
    expect(response.status).toBe(401);
  });
});

describe("F-N3-10 authentication edge cases", () => {
  it("does not authenticate a bot HMAC token whose exp is in the past", async () => {
    const expired = Math.floor(Date.now() / 1000) - 120;
    const response = await worker.fetch(new Request("https://api.example/internal/generation-entitlement", {
      method: "POST", headers: { ...auth(99, expired), "content-type": "application/json" },
      body: JSON.stringify({ telegram_id: "777", product_id: "package-starter" }),
    }), ownerEnv(dbMock()));
    expect(response.status).toBe(401);
  });

  it("does not authenticate an expired token on an owner-only GET route", async () => {
    const expired = Math.floor(Date.now() / 1000) - 1;
    const response = await worker.fetch(new Request("https://api.example/internal/support-requests", {
      headers: auth(99, expired),
    }), ownerEnv(dbMock()));
    expect(response.status).toBe(401);
  });

  it("rejects initData whose hash was signed with a different bot token", async () => {
    const response = await worker.fetch(new Request("https://api.example/me/account", {
      headers: { "X-Telegram-Init-Data": signedInitData(42, "wrong-bot-token") },
    }), userEnv(dbMock()));
    expect(response.status).toBe(401);
  });

  it("verifyTelegramInitData throws for a hash signed with another token", async () => {
    await expect(verifyTelegramInitData(signedInitData(42, "wrong-bot-token"), TG_BOT_TOKEN))
      .rejects.toThrow("Invalid Telegram init data");
  });
});
