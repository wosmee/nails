import { createHmac } from "node:crypto";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import worker from "../src/index.js";

const BOT_TOKEN = "telegram-token";

function signedInitData(telegramId, botToken = BOT_TOKEN, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams({ user: JSON.stringify({ id: telegramId }), auth_date: String(authDate) });
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const checkString = [...params.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${key}=${value}`).join("\n");
  params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
  return params.toString();
}

function dbMock({ firstBySql, batchChanges = 1 } = {}) {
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
            const result = firstBySql(sql);
            if (result !== undefined) return result;
          }
          if (String(sql).includes("SELECT id,telegram_id,role FROM users")) return { id: "user_1", telegram_id: "42", role: "user" };
          return null;
        },
        async run() { return { success: true, meta: { changes: 1 } }; },
        async all() {
          calls.push({ sql, args: statement.boundArgs });
          if (firstBySql) {
            const result = firstBySql(sql);
            if (result !== undefined) return { results: [result] };
          }
          return { results: [] };
        },
      };
      return statement;
    },
    async batch(statements) {
      statements.forEach(statement => calls.push({ batch: [statement] }));
      return statements.map(statement => ({ success: true, meta: { changes: typeof batchChanges === "function" ? Number(batchChanges(statement)) : batchChanges } }));
    },
  };
}

// FETCH-заглушка: health-прогон зовёт getWebhookInfo — в песочнице сети нет,
// без стаба тесты висели бы на реальных таймаутах.
const healthyWebhookFetch = async () => Response.json({ ok: true, result: { url: "https://api.example/tg/main" } });
const env = (db) => ({ DB: db, TELEGRAM_BOT_TOKEN: BOT_TOKEN, FETCH: healthyWebhookFetch });
const post = (path, body, headers = {}) => new Request(`https://api.example${path}`, {
  method: "POST",
  headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7", "X-Telegram-Init-Data": signedInitData(42), ...headers },
  body: JSON.stringify(body),
});

describe("internal endpoint authentication", () => {
  it("rejects unauthenticated access to internal generation completion", async () => {
    const response = await worker.fetch(new Request(`https://api.example/internal/me/generation-access/${randomUUID()}/complete`, { method: "POST" }), env(dbMock()));
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
  });

  it("still allows the bot-HMAC refund endpoint without a browser session", async () => {
    const db = dbMock();
    const response = await worker.fetch(new Request(`https://api.example/internal/me/generation-access/${randomUUID()}/refund`, { method: "POST" }), env(db));
    expect(response.status).not.toBe(401);
    expect(response.status).toBe(409);
  });
});

describe("trial claim rate limits", () => {
  it("returns the trial for an honest first claim", async () => {
    const db = dbMock({
      firstBySql: (sql) => String(sql).includes("product_type='trial' ORDER BY") ? { id: "trial_1", generations_remaining: 2, expires_at: "soon" } : undefined,
    });
    const response = await worker.fetch(post("/me/trial", {}), env(db));
    expect(response.status).toBe(200);
    expect(db.calls.some(call => String(call.sql).includes("INSERT INTO entitlements"))).toBe(true);
    expect(db.calls.some(call => Array.isArray(call.batch) && String(call.batch[0].sql).includes("INSERT INTO request_rate_limits"))).toBe(true);
  });

  it("rejects a repeated trial claim within the hour", async () => {
    const db = dbMock({ batchChanges: 0 });
    const response = await worker.fetch(post("/me/trial", {}), env(db));
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: "Слишком много попыток. Попробуйте позже." });
  });

  it("enforces a per-IP daily cap of five trial claims", async () => {
    const db = dbMock();
    await worker.fetch(post("/me/trial", {}), env(db));
    const trialLimitBatches = db.calls.filter(call => Array.isArray(call.batch) && String(call.batch[0].sql).includes("INSERT INTO request_rate_limits"));
    expect(trialLimitBatches.length).toBe(3);
    expect(trialLimitBatches.some(call => call.batch[0].boundArgs.includes("-86400 seconds"))).toBe(true);
  });
});

describe("write endpoint rate limits and quotas", () => {
  it("rate limits analytics events at 30 per 10 minutes", async () => {
    const limited = dbMock({ batchChanges: 0 });
    const blocked = await worker.fetch(post("/me/events", { eventType: "site_opened" }), env(limited));
    expect(blocked.status).toBe(429);

    const db = dbMock();
    const ok = await worker.fetch(post("/me/events", { eventType: "site_opened" }), env(db));
    expect(ok.status).toBe(202);
    const limits = db.calls.filter(call => Array.isArray(call.batch) && String(call.batch[0].sql).includes("INSERT INTO request_rate_limits"));
    expect(limits.length).toBe(2);
    expect(limits.every(call => call.batch[0].boundArgs.includes("-600 seconds"))).toBe(true);
  });



  it("blocks a fourth pending support request within a day", async () => {
    const db = dbMock({ firstBySql: (sql) => String(sql).includes("FROM website_support_requests") && String(sql).includes("status='pending'") ? { count: 4 } : undefined });
    const response = await worker.fetch(post("/me/support", { category: "payment", text: "Кнопка оплаты не работает" }), env(db));
    expect(response.status).toBe(429);
    expect(db.calls.some(call => String(call.sql).includes("INSERT INTO website_support_requests"))).toBe(false);
  });

  it("accepts a support request within the daily quota", async () => {
    const db = dbMock();
    const response = await worker.fetch(post("/me/support", { category: "payment", text: "Кнопка оплаты не работает" }), env(db));
    expect(response.status).toBe(200);
  });

  it("keeps separate NAT-friendly IP limits: 10/hour for generations and 30/hour for payments", async () => {
    const genDb = dbMock();
    await worker.fetch(post("/me/generations", {}), env(genDb));
    const genLimits = genDb.calls.filter(call => Array.isArray(call.batch) && String(call.batch[0].sql).includes("INSERT INTO request_rate_limits"));
    expect(genLimits.length).toBe(2);
    expect(genLimits.map(call => call.batch[0].boundArgs.at(-1)).sort()).toEqual([1, 10]);
    expect(genLimits.map(call => call.batch[0].boundArgs.at(-2)).every(w => w === "-60 seconds" || w === "-3600 seconds")).toBe(true);

    const payDb = dbMock();
    await worker.fetch(post("/payments", { productId: "package-starter" }), env(payDb));
    const payLimits = payDb.calls.filter(call => Array.isArray(call.batch) && String(call.batch[0].sql).includes("INSERT INTO request_rate_limits"));
    expect(payLimits.length).toBe(2);
    expect(payLimits.map(call => call.batch[0].boundArgs.at(-1)).sort()).toEqual([3, 30]);
  });

  it("rejects a second concurrent queued generation with its own message", async () => {
    // Фоновая веб-генерация живёт в 'queued' всё время waitUntil — single-flight
    // обязан учитывать оба статуса (04.11.2026), иначе параллельные запуски
    // списывали бы два кредита сразу.
    const db = dbMock({ firstBySql: (sql) => String(sql).includes("status IN ('running','queued')") ? { count: 1 } : undefined });
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 2, 0, 0, 0, 3]);
    const reference = { type: "image/png", dataUrl: `data:image/png;base64,${Buffer.from(png).toString("base64")}` };
    const response = await worker.fetch(post("/me/generations", { references: [reference] }), env(db));
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: "Предыдущая генерация ещё выполняется." });
  });
});

describe("internal bot generation limits", () => {
  const reserve = () => post("/internal/me/generation-access", {});
  const limitBatches = (db) => db.calls.filter(call => Array.isArray(call.batch) && String(call.batch[0].sql).includes("INSERT INTO request_rate_limits"));

  it("throttles the bot path with the same per-user limit as the site", async () => {
    const db = dbMock();
    const response = await worker.fetch(reserve(), env(db));
    expect(response.status).toBe(409);
    const perUser = limitBatches(db).find(call => call.batch[0].boundArgs.includes("generation"));
    expect(perUser.batch[0].boundArgs).toContain("user:42");
    expect(perUser.batch[0].boundArgs.at(-1)).toBe(1);
    expect(perUser.batch[0].boundArgs.at(-2)).toBe("-60 seconds");
  });

  it("rejects the bot path once the per-user limit is spent", async () => {
    const db = dbMock({ batchChanges: 0 });
    const response = await worker.fetch(reserve(), env(db));
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: "Слишком много попыток. Попробуйте позже." });
    expect(db.calls.some(call => String(call.sql).includes("INSERT INTO generations (id,user_id,entitlement_id,status)"))).toBe(false);
  });

  it("caps the whole bot path at sixty generations an hour, configurable per environment", async () => {
    const blocked = dbMock({ batchChanges: statement => (statement.boundArgs?.includes("generation-global") ? 0 : 1) });
    const blockedResponse = await worker.fetch(reserve(), env(blocked));
    expect(blockedResponse.status).toBe(429);
    expect(blocked.calls.some(call => String(call.sql).includes("INSERT INTO critical_event_alerts"))).toBe(true);

    const db = dbMock();
    await worker.fetch(reserve(), env(db));
    const globalLimit = limitBatches(db).find(call => call.batch[0].boundArgs.includes("generation-global"));
    expect(globalLimit.batch[0].boundArgs.at(-1)).toBe(60);
    expect(globalLimit.batch[0].boundArgs.at(-2)).toBe("-3600 seconds");

    const tuned = dbMock();
    await worker.fetch(reserve(), { ...env(tuned), INTERNAL_GENERATION_GLOBAL_LIMIT: "15" });
    const tunedLimit = limitBatches(tuned).find(call => call.batch[0].boundArgs.includes("generation-global"));
    expect(tunedLimit.batch[0].boundArgs.at(-1)).toBe(15);
  });

  it("rejects a second generation while the previous one is still running", async () => {
    const db = dbMock({ firstBySql: sql => String(sql).includes("status='running'") ? { count: 1 } : undefined });
    const response = await worker.fetch(reserve(), env(db));
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: "Предыдущая генерация ещё выполняется." });
  });

  it("reserves a credit for an honest bot request", async () => {
    const db = dbMock({ firstBySql: sql => String(sql).includes("FROM entitlements") && String(sql).includes("generations_remaining>0") ? { id: "credit_1" } : undefined });
    const response = await worker.fetch(reserve(), env(db));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(typeof body.generationId).toBe("string");
    expect(db.calls.some(call => String(call.sql).includes("UPDATE entitlements SET generations_remaining=generations_remaining-1"))).toBe(true);
  });
});

describe("scheduled maintenance", () => {
  it("cleans old rate-limit rows, expires stuck generations, and refunds each credit once (nightly cron)", async () => {
    const db = dbMock();
    await worker.scheduled({ cron: "17 3 * * *" }, env(db), { waitUntil() {} });
    const sqls = db.calls.flatMap(call => call.batch || []).map(s => String(s.sql));
    expect(sqls.some(sql => sql.includes("DELETE FROM request_rate_limits") && sql.includes("-25 hours"))).toBe(true);
    expect(sqls.some(sql => sql.includes("status='expired'") && sql.includes("-30 minutes") && sql.includes("refunded=0"))).toBe(true);
    expect(sqls.some(sql => sql.includes("UPDATE entitlements SET generations_remaining=generations_remaining+1") && sql.includes("refunded=0"))).toBe(true);
    expect(sqls.filter(sql => sql.includes("UPDATE generations SET refunded=1")).length).toBe(1);
  });

  it("hourly health cron skips rate-limit cleanup but keeps expiring stuck generations", async () => {
    const db = dbMock();
    await worker.scheduled({ cron: "13 * * * *" }, env(db), { waitUntil() {} });
    const sqls = db.calls.flatMap(call => call.batch || []).map(s => String(s.sql));
    expect(sqls.some(sql => sql.includes("DELETE FROM request_rate_limits"))).toBe(false);
    expect(sqls.some(sql => sql.includes("status='expired'") && sql.includes("-30 minutes"))).toBe(true);
  });

  it("hourly health cron alerts the owner when a bot webhook is removed", async () => {
    // 07.11.2026: «час без апдейтов в webhook_events» давал ложные алерты
    // (вечером трафика нет и у здоровых ботов). Признак поломки теперь —
    // getWebhookInfo Telegram: снятый вебхук или свежие ошибки доставки.
    const sent = [];
    const fetcher = async (url, init) => {
      if (String(url).endsWith("/getWebhookInfo")) return Response.json({ ok: true, result: { url: "" } });
      sent.push({ url, body: JSON.parse(init.body) });
      return { ok: true };
    };
    const db = dbMock({ firstBySql: sql => {
      if (String(sql).includes("critical_alert_cooldowns")) return null;
      return undefined;
    } });
    const testEnv = { DB: db, TELEGRAM_BOT_TOKEN: BOT_TOKEN, ADMIN_TELEGRAM_USER_ID: "80085", OWNER_ALERT_BOT_TOKEN: "alert-token", FETCH: fetcher };
    await worker.scheduled({ cron: "13 * * * *" }, testEnv, { waitUntil() {} });
    expect(sent.length).toBe(1);
    expect(sent[0].url).toContain("botalert-token/sendMessage");
    expect(sent[0].body.chat_id).toBe("80085");
    expect(sent[0].body.text).toContain("вебхук снят");
    expect(sent[0].body.text).toContain("клиентский (main)");
    // cooldown-строка записана после доставки алерта
    expect(db.calls.some(call => String(call.sql).includes("INSERT INTO critical_alert_cooldowns") && call.args.includes("silent_bots"))).toBe(true);
  });

  it("hourly health cron alerts on recent Telegram delivery errors", async () => {
    const sent = [];
    const fetcher = async (url, init) => {
      if (String(url).endsWith("/getWebhookInfo")) {
        return Response.json({ ok: true, result: { url: "https://api.example/tg/main", last_error_date: Math.floor(Date.now() / 1000) - 600, last_error_message: "Read Timeout" } });
      }
      sent.push({ url, body: JSON.parse(init.body) });
      return { ok: true };
    };
    const db = dbMock({ firstBySql: sql => (String(sql).includes("critical_alert_cooldowns") ? null : undefined) });
    await worker.scheduled({ cron: "13 * * * *" }, { DB: db, TELEGRAM_BOT_TOKEN: BOT_TOKEN, ADMIN_TELEGRAM_USER_ID: "80085", OWNER_ALERT_BOT_TOKEN: "alert-token", FETCH: fetcher }, { waitUntil() {} });
    expect(sent.length).toBe(1);
    expect(sent[0].body.text).toContain("не доставляет апдейты");
    expect(sent[0].body.text).toContain("Read Timeout");
  });

  it("hourly health cron stays silent when webhooks are healthy even without traffic", async () => {
    // Именно этот случай спамил владельцу 07.11: боты живы, апдейтов просто нет.
    const sent = [];
    const fetcher = async (url, init) => {
      if (String(url).endsWith("/getWebhookInfo")) return Response.json({ ok: true, result: { url: "https://api.example/tg/main", pending_update_count: 0 } });
      sent.push(1);
      return { ok: true };
    };
    const db = dbMock();
    await worker.scheduled({ cron: "13 * * * *" }, { DB: db, TELEGRAM_BOT_TOKEN: BOT_TOKEN, ADMIN_TELEGRAM_USER_ID: "80085", OWNER_ALERT_BOT_TOKEN: "alert-token", FETCH: fetcher }, { waitUntil() {} });
    expect(sent.length).toBe(0);
  });

  it("hourly health alert respects the 6-hour cooldown", async () => {
    const sent = [];
    const fetcher = async (url) => {
      if (String(url).endsWith("/getWebhookInfo")) return Response.json({ ok: true, result: { url: "" } });
      sent.push(1);
      return { ok: true };
    };
    const db = dbMock({ firstBySql: sql => {
      if (String(sql).includes("critical_alert_cooldowns")) return { id: "recent" };
      return undefined;
    } });
    await worker.scheduled({ cron: "13 * * * *" }, { DB: db, TELEGRAM_BOT_TOKEN: BOT_TOKEN, ADMIN_TELEGRAM_USER_ID: "80085", OWNER_ALERT_BOT_TOKEN: "alert-token", FETCH: fetcher }, { waitUntil() {} });
    expect(sent.length).toBe(0);
  });

  it("prunes analytics events and critical alerts older than 90 days (F-015)", async () => {
    const db = dbMock();
    await worker.scheduled({}, env(db), { waitUntil() {} });
    const sqls = db.calls.flatMap(call => call.batch || []).map(s => String(s.sql));
    expect(sqls.some(sql => sql.includes("DELETE FROM analytics_events") && sql.includes("-90 days"))).toBe(true);
    expect(sqls.some(sql => sql.includes("DELETE FROM critical_event_alerts") && sql.includes("-90 days"))).toBe(true);
  });

  it("prunes webhook events older than 90 days and expires stale pending orders (F2-016/F2-017)", async () => {
    const db = dbMock();
    await worker.scheduled({}, env(db), { waitUntil() {} });
    const sqls = db.calls.flatMap(call => call.batch || []).map(s => String(s.sql));
    expect(sqls.some(sql => sql.includes("DELETE FROM webhook_events") && sql.includes("-90 days"))).toBe(true);
    expect(sqls.some(sql => sql.includes("UPDATE orders SET status='cancelled'") && sql.includes("status='pending'") && sql.includes("-30 days"))).toBe(true);
  });
});
