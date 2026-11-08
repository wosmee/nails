// Импорт обращений с сайта в поддержку (08.11): Python-контур удалён,
// website_support_sync_job больше нет — импорт живёт в воркере:
// инлайн в POST /me/support + почасовой свип importPendingWebsiteSupport.
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import worker, { importPendingWebsiteSupport } from "../src/index.js";

const BOT_TOKEN = "telegram-token";
const SUPPORT_TOKEN = "support-review-token";
const OWNER_ID = "673947355";

function signedInitData(telegramId, botToken = BOT_TOKEN) {
  const params = new URLSearchParams({ user: JSON.stringify({ id: Number(telegramId) }), auth_date: String(Math.floor(Date.now() / 1000)) });
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const checkString = [...params.entries()].sort(([l], [r]) => l.localeCompare(r)).map(([k, v]) => `${k}=${v}`).join("\n");
  params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
  return params.toString();
}

// D1-мок с настраиваемым поведением: pending-строки website_support_requests
// (для свипа) и счётчики лимитов. Записывает все вызовы для ассертов.
function dbMock({ pendingWebsiteRows = [], firstBySql } = {}) {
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
          if (String(sql).includes("SELECT id,telegram_id,role FROM users")) return { id: "user_1", telegram_id: OWNER_ID, role: "user" };
          if (String(sql).includes("SELECT COUNT(*) AS count FROM website_support_requests")) return { count: 0 };
          if (String(sql).includes("SELECT * FROM bot_support_requests WHERE id=?")) return { id: 51, user_id: Number(OWNER_ID), username: "wqqut", display_name: "Илья", text: "текст", category: "other", status: "ожидает" };
          return null;
        },
        async run() { return { success: true, meta: { changes: 1, last_row_id: 51 } }; },
        async all() {
          if (String(sql).includes("FROM website_support_requests WHERE status='pending'")) return { results: pendingWebsiteRows };
          if (firstBySql) {
            const result = firstBySql(sql);
            if (result !== undefined) return { results: Array.isArray(result) ? result : [result] };
          }
          return { results: [] };
        },
      };
      return statement;
    },
    async batch(statements) { return statements.map(() => ({ success: true, meta: { changes: 1 } })); },
  };
}

// FETCH-заглушка: Telegram-sendMessage (уведомление сапорт-бота) + getWebhookInfo.
function fetchMock({ supportBotOk = true } = {}) {
  const calls = [];
  return {
    calls,
    fetch: async (url, init = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).includes("/sendMessage") && SUPPORT_TOKEN && String(url).includes(SUPPORT_TOKEN)) {
        return supportBotOk ? Response.json({ ok: true }) : new Response("boom", { status: 502 });
      }
      return Response.json({ ok: true, result: {} });
    },
  };
}

function makeEnv({ db, supportBotOk = true }) {
  const fm = fetchMock({ supportBotOk });
  return {
    env: {
      DB: db, TELEGRAM_BOT_TOKEN: BOT_TOKEN, SUPPORT_REVIEW_BOT_TOKEN: SUPPORT_TOKEN,
      ADMIN_TELEGRAM_USER_ID: OWNER_ID, FETCH: fm.fetch,
    },
    fetches: fm.calls,
  };
}

const supportPost = (body) => new Request("https://api.example/me/support", {
  method: "POST",
  headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7", "X-Telegram-Init-Data": signedInitData(OWNER_ID) },
  body: JSON.stringify(body),
});

describe("POST /me/support inline import", () => {
  it("imports the request into bot_support_requests and notifies the support bot", async () => {
    const db = dbMock();
    const { env, fetches } = makeEnv({ db });
    const response = await worker.fetch(supportPost({ category: "payment", text: "Кнопка оплаты не работает" }), env);
    expect(response.status).toBe(200);
    // Строка создана в очереди поддержки
    expect(db.calls.some(c => String(c.sql).includes("INSERT INTO bot_support_requests"))).toBe(true);
    // Сапорт-бот уведомлён
    expect(fetches.some(c => c.url.includes(SUPPORT_TOKEN) && c.url.includes("sendMessage"))).toBe(true);
    // website-строка помечена applied
    const applied = db.calls.find(c => String(c.sql).includes("UPDATE website_support_requests SET status='applied'"));
    expect(applied).toBeTruthy();
  });

  it("keeps 200 and marks applied even when the support-bot notification fails", async () => {
    // Строка уже в bot_support_requests — свип не должен дублировать обращение
    // из-за мёртвого Telegram; модераторы увидят его через /requests.
    const db = dbMock();
    const { env } = makeEnv({ db, supportBotOk: false });
    const response = await worker.fetch(supportPost({ category: "other", text: "Тест при мёртвом сапорт-боте" }), env);
    expect(response.status).toBe(200);
    expect(db.calls.some(c => String(c.sql).includes("INSERT INTO bot_support_requests"))).toBe(true);
    expect(db.calls.some(c => String(c.sql).includes("UPDATE website_support_requests SET status='applied'"))).toBe(true);
  });
});

describe("importPendingWebsiteSupport sweep", () => {
  it("imports pending rows and marks them applied", async () => {
    const pendingWebsiteRows = [
      { id: "wsr-1", telegram_id: Number(OWNER_ID), category: "other", text: "Старое зависшее обращение" },
    ];
    const db = dbMock({ pendingWebsiteRows });
    const { env, fetches } = makeEnv({ db });
    await importPendingWebsiteSupport(env);
    expect(db.calls.some(c => String(c.sql).includes("INSERT INTO bot_support_requests"))).toBe(true);
    expect(fetches.some(c => c.url.includes(SUPPORT_TOKEN) && c.url.includes("sendMessage"))).toBe(true);
    const applied = db.calls.find(c => String(c.sql).includes("UPDATE website_support_requests SET status='applied'"));
    expect(applied).toBeTruthy();
    expect(applied.args[0]).toBe("wsr-1");
  });

  it("does nothing when there are no pending rows", async () => {
    const db = dbMock();
    const { env } = makeEnv({ db });
    await importPendingWebsiteSupport(env);
    expect(db.calls.some(c => String(c.sql).includes("INSERT INTO bot_support_requests"))).toBe(false);
  });

  it("leaves a row pending when the bot_support_requests insert fails", async () => {
    // Единственный путь «строка не applied»: не создалась запись поддержки
    // (нет last_row_id и нет фолбэк-строки) — свип повторит на следующем тике.
    const pendingWebsiteRows = [
      { id: "wsr-2", telegram_id: Number(OWNER_ID), category: "other", text: "Обращение при битой вставке" },
    ];
    const db = dbMock({ pendingWebsiteRows });
    db.prepare = ((orig) => function patched(sql) {
      const st = orig.call(db, sql);
      if (String(sql).includes("INSERT INTO bot_support_requests")) {
        st.run = async () => ({ success: false, meta: {} });
      }
      if (String(sql).includes("SELECT * FROM bot_support_requests WHERE user_id=?")) {
        st.first = async () => null;
      }
      return st;
    })(db.prepare);
    const { env } = makeEnv({ db });
    await importPendingWebsiteSupport(env);
    expect(db.calls.some(c => String(c.sql).includes("UPDATE website_support_requests SET status='applied'"))).toBe(false);
  });
});
