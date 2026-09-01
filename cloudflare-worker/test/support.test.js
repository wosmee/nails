import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import worker from "../src/index.js";

// Minimal D1 mock: records SQL calls, returns the auth user row so /me routes
// authenticate, but no pending-support rows / no rate-limit hits.
function dbMock() {
  const calls = [];
  const user = { id: "user_1", telegram_id: "673947355", role: "user" };
  return {
    calls,
    prepare(sql) {
      return {
        sql,
        bind(...args) { calls.push({ sql, args }); return this; },
        async first() { return user; },
        async all() { return { results: [] }; },
        async run() { return { success: true }; },
      };
    },
    async batch() { return [{ success: true, meta: { changes: 1 } }]; },
  };
}

// Signed Telegram initData so /me routes authenticate like a real Mini App.
function initData(telegramId = 673947355, botToken = "telegram-token") {
  const params = new URLSearchParams({ user: JSON.stringify({ id: telegramId }), auth_date: String(Math.floor(Date.now() / 1000)) });
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const checkString = [...params.entries()].sort(([l], [r]) => l.localeCompare(r)).map(([k, v]) => `${k}=${v}`).join("\n");
  params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
  return params.toString();
}

function post(body) {
  return new Request("https://api.example/me/support", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Telegram-Init-Data": initData() },
    body: JSON.stringify(body),
  });
}

const env = { DB: dbMock(), TELEGRAM_BOT_TOKEN: "telegram-token" };

describe("POST /me/support server-side validation (task 1)", () => {
  it("accepts a well-formed support request and inserts it", async () => {
    const db = dbMock();
    const response = await worker.fetch(post({ category: "payment", text: "Кнопка оплаты не работает" }), { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token" });
    expect(response.status).toBe(200);
    expect(db.calls.some((c) => String(c.sql).includes("INSERT INTO website_support_requests"))).toBe(true);
  });

  it("rejects an unknown category and inserts nothing", async () => {
    const db = dbMock();
    const response = await worker.fetch(post({ category: "hack", text: "Кнопка оплаты не работает" }), { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token" });
    expect(response.status).toBe(400);
    expect(db.calls.some((c) => String(c.sql).includes("INSERT INTO website_support_requests"))).toBe(false);
  });

  it("rejects a missing category and inserts nothing", async () => {
    const db = dbMock();
    const response = await worker.fetch(post({ text: "Кнопка оплаты не работает" }), { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token" });
    expect(response.status).toBe(400);
    expect(db.calls.some((c) => String(c.sql).includes("INSERT INTO website_support_requests"))).toBe(false);
  });

  it("rejects empty text and inserts nothing", async () => {
    const db = dbMock();
    const response = await worker.fetch(post({ category: "other", text: "    " }), { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token" });
    expect(response.status).toBe(400);
    expect(db.calls.some((c) => String(c.sql).includes("INSERT INTO website_support_requests"))).toBe(false);
  });

  it("rejects too-short text and inserts nothing", async () => {
    const db = dbMock();
    const response = await worker.fetch(post({ category: "other", text: "хм" }), { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token" });
    expect(response.status).toBe(400);
    expect(db.calls.some((c) => String(c.sql).includes("INSERT INTO website_support_requests"))).toBe(false);
  });

  it("rejects over-long text and inserts nothing", async () => {
    const db = dbMock();
    const response = await worker.fetch(post({ category: "other", text: "я".repeat(2001) }), { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token" });
    expect(response.status).toBe(400);
    expect(db.calls.some((c) => String(c.sql).includes("INSERT INTO website_support_requests"))).toBe(false);
  });
});
