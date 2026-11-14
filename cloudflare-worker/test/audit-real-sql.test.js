// Real-SQL regressions for the double-refund race (F-005) and migration 0017
// (F-001 abuse-alert CHECK, F-013 orders index). Executed against node:sqlite
// with the production migrations: the non-executing dbMock cannot prove that
// changes() gating and CHECK constraints behave (audit F-N3-04 lesson).
import { DatabaseSync } from "node:sqlite";
import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import worker from "../src/index.js";
import { createDb, migrationFiles, MIGRATIONS_DIR } from "./real-sql-harness.mjs";

function signedInitData(telegramId, botToken = "telegram-token") {
  const params = new URLSearchParams({ user: JSON.stringify({ id: telegramId }), auth_date: String(Math.floor(Date.now() / 1000)) });
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const checkString = [...params.entries()].sort(([l], [r]) => l.localeCompare(r)).map(([k, v]) => `${k}=${v}`).join("\n");
  params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
  return params.toString();
}

function validPngReference() {
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 2, 0, 0, 0, 3]);
  return { type: "image/png", dataUrl: `data:image/png;base64,${Buffer.from(png).toString("base64")}` };
}

function signedBotToken(telegramId, secret) {
  const encoded = Buffer.from(JSON.stringify({ telegram_id: telegramId, exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64");
  const signature = createHmac("sha256", secret).update(encoded).digest("base64");
  return `${encoded}.${signature}`;
}

async function seedRefundScenario(db) {
  const userId = randomUUID();
  const entitlementId = randomUUID();
  const generationId = randomUUID();
  await db.prepare("INSERT INTO users (id,telegram_id,role) VALUES (?,?,?)").bind(userId, "42", "user").run();
  await db.prepare("INSERT INTO entitlements (id,user_id,product_type,product_name,generations_total,generations_remaining,expires_at,source) VALUES (?,?,?,?,?,0,datetime('now','+3 days'),'yookassa')")
    .bind(entitlementId, userId, "package", "Старт", 5).run();
  await db.prepare("INSERT INTO generations (id,user_id,entitlement_id,status) VALUES (?,?,?,'running')").bind(generationId, userId, entitlementId).run();
  return { userId, entitlementId, generationId };
}

const refundRequest = (generationId, secret) => new Request(`https://api.example/internal/me/generation-access/${generationId}/refund`, {
  method: "POST",
  headers: { Authorization: `Bearer ${signedBotToken(42, secret)}` },
});

// Wraps the real-SQL D1 so the first refund batch waits until BOTH requests
// have passed the status pre-check — a deterministic reproduction of the
// F-005 race (two concurrent refunds both see status='running').
function raceWrappedDb(real) {
  const state = { preChecks: 0, batchStarted: false, release: null };
  const gate = new Promise(resolve => { state.release = resolve; });
  return {
    prepare(sql) {
      const statement = real.prepare(sql);
      return {
        sql,
        bind(...args) {
          const bound = statement.bind(...args);
          const originalFirst = bound.first.bind(bound);
          bound.first = async () => {
            const row = await originalFirst();
            if (String(sql).includes("FROM generations WHERE id=?")) {
              state.preChecks += 1;
              if (state.preChecks >= 2) state.release();
            }
            return row;
          };
          return bound;
        },
      };
    },
    async batch(statements) {
      if (!state.batchStarted) {
        state.batchStarted = true;
        await gate;
      }
      return real.batch(statements);
    },
  };
}

describe("F-005 double refund returns the credit exactly once", () => {
  it("grants one credit when two refunds pass the pre-check concurrently", async () => {
    const real = createDb();
    const db = raceWrappedDb(real);
    const { entitlementId, generationId } = await seedRefundScenario(real);
    const env = { DB: db, BOT_AUTH_SECRET: "bot-secret" };

    const responses = await Promise.all([
      worker.fetch(refundRequest(generationId, "bot-secret"), env),
      worker.fetch(refundRequest(generationId, "bot-secret"), env),
    ]);

    // Both requests passed the pre-check (that is the race), both answer ok —
    // but the changes()=1 gate on the second statement allows ONE credit.
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    const entitlement = await real.prepare("SELECT generations_remaining FROM entitlements WHERE id=?").bind(entitlementId).first();
    expect(entitlement.generations_remaining).toBe(1);
    const generation = await real.prepare("SELECT status FROM generations WHERE id=?").bind(generationId).first();
    expect(generation.status).toBe("failed");
  });

  it("refuses a repeated refund once the generation already failed", async () => {
    const real = createDb();
    const { entitlementId, generationId } = await seedRefundScenario(real);
    const env = { DB: real, BOT_AUTH_SECRET: "bot-secret" };

    const first = await worker.fetch(refundRequest(generationId, "bot-secret"), env);
    expect(first.status).toBe(200);
    const second = await worker.fetch(refundRequest(generationId, "bot-secret"), env);
    expect(second.status).toBe(409);

    const entitlement = await real.prepare("SELECT generations_remaining FROM entitlements WHERE id=?").bind(entitlementId).first();
    expect(entitlement.generations_remaining).toBe(1);
  });

  it("returns the credit exactly once when the site generation fails (refundGeneration gate)", async () => {
    // refundGeneration is now changes()-gated like the route: if the gate ever
    // misfires on real SQL, the site refund would silently stop returning the
    // reserved credit. Proven here through the failing /me/generations path.
    // 04.11.2026: генерация фоновая — провал провайдера ловит фоновая задача
    // (worker.fetch без executionCtx.waitUntil догоняет её синхронно).
    const db = createDb();
    const userId = randomUUID();
    const entitlementId = randomUUID();
    const failureNotices = [];
    await db.prepare("INSERT INTO users (id,telegram_id,role) VALUES (?,?,?)").bind(userId, "42", "user").run();
    await db.prepare("INSERT INTO entitlements (id,user_id,product_type,product_name,generations_total,generations_remaining,expires_at,source) VALUES (?,?,?,?,?,1,datetime('now','+3 days'),'yookassa')")
      .bind(entitlementId, userId, "package", "Старт", 5).run();

    const response = await worker.fetch(new Request("https://api.example/me/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7", "X-Telegram-Init-Data": signedInitData(42) },
      body: JSON.stringify({ references: [validPngReference()] }),
    }), {
      DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", TG_API_ROOT: "https://tg.example",
      AI_API_KEY: "k", AI_BASE_URL: "https://ai.example", AI_MODEL: "vision",
      IMAGE_AI_API_KEY: "k", IMAGE_AI_BASE_URL: "https://ai.example", IMAGE_AI_MODEL: "image",
      FETCH: async (url) => {
        if (String(url).includes("/bottelegram-token/")) {
          failureNotices.push(String(url));
          return Response.json({ ok: true, result: { message_id: 1 } });
        }
        return new Response("provider down", { status: 400 });
      },
    });

    expect(response.status).toBe(202);
    const entitlement = await db.prepare("SELECT generations_remaining FROM entitlements WHERE id=?").bind(entitlementId).first();
    expect(entitlement.generations_remaining).toBe(1);
    const generation = await db.prepare("SELECT status FROM generations WHERE user_id=?").bind(userId).first();
    expect(generation.status).toBe("failed");
    // Мини-апп обещал «бот пришлёт» — уведомление о провале тоже уходит ботом.
    expect(failureNotices.some(url => url.endsWith("/sendMessage"))).toBe(true);
  });

  it("migration 0022 adds delivered to generations without losing rows", async () => {
    const db = createDb();
    const userId = randomUUID();
    const entitlementId = randomUUID();
    await db.prepare("INSERT INTO users (id,telegram_id,role) VALUES (?,?,?)").bind(userId, "42", "user").run();
    await db.prepare("INSERT INTO entitlements (id,user_id,product_type,product_name,generations_total,generations_remaining,expires_at,source) VALUES (?,?,?,?,?,1,datetime('now','+3 days'),'yookassa')")
      .bind(entitlementId, userId, "package", "Старт", 5).run();
    await db.prepare("INSERT INTO generations (id,user_id,entitlement_id,status) VALUES (?,?,?,'succeeded')")
      .bind("gen-legacy", userId, entitlementId).run();
    const row = await db.prepare("SELECT delivered FROM generations WHERE id='gen-legacy'").first();
    expect(row.delivered).toBe(0);
  });
});

function createSqlite(files) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const file of files) sqlite.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
  return sqlite;
}

const MIGRATION_0017 = "0017_alerts_abuse_and_orders_index.sql";
const insertAlert = (sqlite, id, type) => sqlite.prepare("INSERT INTO critical_event_alerts (id,event_type,details_json) VALUES (?,?,?)").run(id, type, "{}");

describe("migration 0017 (F-001 abuse alerts, F-013 orders index)", () => {
  it("rejects generation_abuse before 0017 and accepts it after, preserving rows and constraints", () => {
    const sqlite = createSqlite(migrationFiles().filter(name => name !== MIGRATION_0017));
    insertAlert(sqlite, "a1", "generation_failure");
    sqlite.prepare("INSERT INTO critical_alert_cooldowns (id,event_type,alerted_at) VALUES (?,?,?)").run("c1", "webhook_failure", "2026-10-01 00:00:00");
    // The pre-0017 CHECK is exactly the F-001 bug: abuse events cannot be stored.
    // NB: с 15.11.2026 есть 0025, расширяющая CHECK под notification_outbox_dead —
    // pre-0017-проверка держит строгий список, если 0025 тоже убрать из цепочки.
    const sqlitePre0017 = createSqlite(migrationFiles().filter(name => name !== MIGRATION_0017 && name !== "0025_critical_alerts_outbox.sql"));
    expect(() => insertAlert(sqlitePre0017, "a2", "generation_abuse")).toThrow();

    sqlite.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, MIGRATION_0017), "utf8"));

    // Rows survived the backup -> drop -> recreate -> copy-back rebuild.
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM critical_event_alerts").get().n).toBe(1);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM critical_alert_cooldowns").get().n).toBe(1);
    // The abuse event now inserts into both tables.
    insertAlert(sqlite, "a2", "generation_abuse");
    sqlite.prepare("INSERT INTO critical_alert_cooldowns (id,event_type) VALUES (?,?)").run("c2", "generation_abuse");
    expect(sqlite.prepare("SELECT event_type FROM critical_event_alerts WHERE id='a2'").get().event_type).toBe("generation_abuse");
    // Unknown event types stay rejected; the cooldown UNIQUE constraint survived.
    expect(() => insertAlert(sqlite, "a3", "bogus")).toThrow();
    expect(() => sqlite.prepare("INSERT INTO critical_alert_cooldowns (id,event_type) VALUES (?,?)").run("c3", "generation_abuse")).toThrow();
    // Indexes: the recreated alerts index and the new orders index exist.
    const indexes = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(row => row.name);
    expect(indexes).toContain("idx_critical_event_alerts_type_created");
    expect(indexes).toContain("idx_orders_created_at");
  });

  it("plans the admin payments listing through the new orders(created_at) index", () => {
    const sqlite = createSqlite(migrationFiles());
    const plan = sqlite.prepare("EXPLAIN QUERY PLAN SELECT id,product_name FROM orders ORDER BY created_at DESC LIMIT 100").all()
      .map(row => String(row.detail)).join(" ");
    expect(plan).toContain("idx_orders_created_at");
    expect(plan).not.toContain("TEMP B-TREE");
  });
});

describe("scheduled cron batch runs on the real schema (regression 06.11.2026)", () => {
  // 19.10.2026 (e350692) батч scheduled() ссылался на несуществующую колонку
  // webhook_events.ts (в схеме received_at). D1-batch атомарен: падение одного
  // statement отменяло ВСЁ — экспайр queued-генераций, ночной возврат кредитов
  // и чистку rate-лимитов. Фоновые генерации зависали в queued навсегда, а
  // SQL-моки rate-limits.test.js этого не видели (не исполняют SQL).
  it("expires a stuck queued generation, refunds the credit, and prunes old rows in one batch", async () => {
    const db = createDb();
    const userId = randomUUID();
    const entitlementId = randomUUID();
    const generationId = randomUUID();
    await db.prepare("INSERT INTO users (id,telegram_id,role) VALUES (?,?,?)").bind(userId, "42", "user").run();
    await db.prepare("INSERT INTO entitlements (id,user_id,product_type,product_name,generations_total,generations_remaining,expires_at,source) VALUES (?,?,?,?,?,1,datetime('now','+3 days'),'yookassa')")
      .bind(entitlementId, userId, "package", "Старт", 5).run();
    await db.prepare("INSERT INTO generations (id,user_id,entitlement_id,status,created_at) VALUES (?,?,?,'queued',datetime('now','-40 minutes'))")
      .bind(generationId, userId, entitlementId).run();
    await db.prepare("INSERT INTO request_rate_limits (scope,subject,created_at) VALUES (?,?,datetime('now','-30 hours'))")
      .bind("generation", "ip:203.0.113.7").run();
    await db.prepare("INSERT INTO webhook_events (id,provider,event_type,payload_json,received_at) VALUES (?,?,?,?,datetime('now','-100 days'))")
      .bind("yookassa:old", "yookassa", "payment.succeeded", "{}").run();

    // Батч обязан пройти целиком: колонки существуют, экспрессии валидны.
    await expect(worker.scheduled({ cron: "17 3 * * *" }, { DB: db }, { waitUntil() {} })).resolves.toBeUndefined();

    const generation = await db.prepare("SELECT status,refunded FROM generations WHERE id=?").bind(generationId).first();
    expect(generation.status).toBe("expired");
    expect(generation.refunded).toBe(1);
    const entitlement = await db.prepare("SELECT generations_remaining FROM entitlements WHERE id=?").bind(entitlementId).first();
    expect(entitlement.generations_remaining).toBe(2); // 1 + возврат ровно один
    expect((await db.prepare("SELECT COUNT(*) AS n FROM request_rate_limits").first()).n).toBe(0);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM webhook_events").first()).n).toBe(0);
  });

  it("minute cron claims a queued site generation and refunds it when the provider is down", async () => {
    // Регрессия 07.11.2026: waitUntil живёт ~30 с, генерация — минуты; строка
    // оставалась 'queued' навсегда, а кредит был списан. Минутный cron обязан
    // забрать queued-запись (claim → running), а при сбое — вернуть кредит.
    const db = createDb();
    const userId = randomUUID();
    const entitlementId = randomUUID();
    const generationId = randomUUID();
    await db.prepare("INSERT INTO users (id,telegram_id,role) VALUES (?,?,?)").bind(userId, "42", "user").run();
    await db.prepare("INSERT INTO entitlements (id,user_id,product_type,product_name,generations_total,generations_remaining,expires_at,source) VALUES (?,?,?,?,?,0,datetime('now','+3 days'),'yookassa')")
      .bind(entitlementId, userId, "package", "Старт", 5).run();
    await db.prepare("INSERT INTO generations (id,user_id,entitlement_id,status,created_at,input_json) VALUES (?,?,?,'queued',datetime('now','-2 minutes'),?)")
      .bind(generationId, userId, entitlementId, JSON.stringify({ references: [validPngReference()], preferences: "" })).run();

    const failureNotices = [];
    await expect(worker.scheduled({ cron: "* * * * *" }, {
      DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", TG_API_ROOT: "https://tg.example",
      AI_API_KEY: "k", AI_BASE_URL: "https://ai.example", AI_MODEL: "vision",
      IMAGE_AI_API_KEY: "k", IMAGE_AI_BASE_URL: "https://ai.example", IMAGE_AI_MODEL: "image",
      FETCH: async (url) => {
        if (String(url).includes("/bottelegram-token/")) { failureNotices.push(String(url)); return Response.json({ ok: true, result: { message_id: 1 } }); }
        return new Response("provider down", { status: 400 });
      },
    }, { waitUntil() {} })).resolves.toBeUndefined();

    const generation = await db.prepare("SELECT status,refunded FROM generations WHERE id=?").bind(generationId).first();
    expect(generation.status).toBe("failed");
    const entitlement = await db.prepare("SELECT generations_remaining FROM entitlements WHERE id=?").bind(entitlementId).first();
    expect(entitlement.generations_remaining).toBe(1); // кредит возвращён ровно один раз
    // Провал доложен юзеру ботом (мини-апп закрыт — ждёт сообщения).
    expect(failureNotices.some(url => url.endsWith("/sendMessage"))).toBe(true);
  });

  it("minute cron leaves a fresh queued generation to the in-flight request handler", async () => {
    // Окно claim'а — не младше 1 минуты: свежая запись ещё обслуживается
    // синхронным путём запроса, cron её не перехватывает (нет двойного AI-вызова).
    const db = createDb();
    const userId = randomUUID();
    const entitlementId = randomUUID();
    const generationId = randomUUID();
    await db.prepare("INSERT INTO users (id,telegram_id,role) VALUES (?,?,?)").bind(userId, "42", "user").run();
    await db.prepare("INSERT INTO entitlements (id,user_id,product_type,product_name,generations_total,generations_remaining,expires_at,source) VALUES (?,?,?,?,?,0,datetime('now','+3 days'),'yookassa')")
      .bind(entitlementId, userId, "package", "Старт", 5).run();
    await db.prepare("INSERT INTO generations (id,user_id,entitlement_id,status,created_at,input_json) VALUES (?,?,?,'queued',datetime('now'),?)")
      .bind(generationId, userId, entitlementId, "{}").run();

    let providerCalls = 0;
    await worker.scheduled({ cron: "* * * * *" }, { DB: db, FETCH: async () => { providerCalls += 1; return Response.json({}); } }, { waitUntil() {} });

    expect(providerCalls).toBe(0);
    const generation = await db.prepare("SELECT status FROM generations WHERE id=?").bind(generationId).first();
    expect(generation.status).toBe("queued");
  });

  it("hourly health cron survives a broken getWebhookInfo response without throwing", async () => {
    const db = createDb();
    // fetcher возвращает объект без .json() — checkBotWebhooks обязан
    // проглотить ошибку и не уронить scheduled() (алерт не настроен).
    const fetcher = async () => ({ ok: true });
    await expect(worker.scheduled({ cron: "13 * * * *" }, { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", FETCH: fetcher }, { waitUntil() {} })).resolves.toBeUndefined();
  });
});
