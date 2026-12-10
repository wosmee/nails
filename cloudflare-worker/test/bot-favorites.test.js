import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import worker, { verifiedTelegramId } from "../src/index.js";

function signedBotToken(telegramId, secret) {
  const encoded = Buffer.from(JSON.stringify({ telegram_id: telegramId, exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64");
  const signature = createHmac("sha256", secret).update(encoded).digest("base64");
  return `${encoded}.${signature}`;
}

function dbMock() {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...args) { calls.push({ sql, args }); return this; },
        async first() { return String(sql).includes("SELECT id,telegram_id,role FROM users") ? { id: "user_42", telegram_id: "42", role: "user" } : null; },
        async run() { return { success: true }; },
        async all() { return { results: [] }; },
      };
    },
    async batch() { return [{ meta: { changes: 1 } }]; },
  };
}

describe("bot favorites", () => {
  it("creates the bot user and returns its server-side favorites", async () => {
    const secret = "bot-secret";
    const db = dbMock();
    const token = signedBotToken(42, secret);
    const request = new Request("https://api.example/me/favorites", { headers: { Authorization: `Bearer ${token}` } });
    expect(await verifiedTelegramId(request, secret)).toBe("42");
    const response = await worker.fetch(request, { DB: db, BOT_AUTH_SECRET: secret });

    expect(response.status, await response.text()).toBe(200);
    expect(db.calls.some(call => String(call.sql).includes("INSERT OR IGNORE INTO users"))).toBe(true);
    expect(db.calls.some(call => String(call.sql).includes("SELECT design_id FROM favorites"))).toBe(true);
  });

  it("explicit favorite state is idempotent (INSERT OR IGNORE, never toggle)", async () => {
    const secret = "bot-secret";
    for (const [active, expectedSql, forbiddenSql] of [
      [true, "INSERT OR IGNORE INTO favorites", "DELETE FROM favorites"],
      [false, "DELETE FROM favorites", "INSERT OR IGNORE INTO favorites"],
    ]) {
      const db = dbMock();
      const request = new Request("https://api.example/me/favorites/17", {
        method: "POST",
        headers: { Authorization: `Bearer ${signedBotToken(42, secret)}`, "content-type": "application/json" },
        body: JSON.stringify({ favorite: active }),
      });
      const response = await worker.fetch(request, { DB: db, BOT_AUTH_SECRET: secret });
      expect(response.status, await response.text()).toBe(200);
      expect(db.calls.some(call => String(call.sql).includes(expectedSql))).toBe(true);
      expect(db.calls.some(call => String(call.sql).includes(forbiddenSql))).toBe(false);
    }
  });

  it("allows only the configured owner to change a target user's role", async () => {
    const secret = "bot-secret";
    const db = dbMock();
    const request = new Request("https://api.example/internal/user-role", {
      method: "POST",
      headers: { Authorization: `Bearer ${signedBotToken(42, secret)}`, "content-type": "application/json" },
      body: JSON.stringify({ telegram_id: "99", role: "master" }),
    });

    const response = await worker.fetch(request, { DB: db, BOT_AUTH_SECRET: secret, ADMIN_TELEGRAM_USER_ID: "42" });

    expect(response.status, await response.text()).toBe(200);
    expect(db.calls.some(call => call.args.includes("99") && call.args.includes("master"))).toBe(true);
  });

  it("rejects a stale non-owner role-change request", async () => {
    const secret = "bot-secret";
    const request = new Request("https://api.example/internal/user-role", {
      method: "POST",
      headers: { Authorization: `Bearer ${signedBotToken(99, secret)}`, "content-type": "application/json" },
      body: JSON.stringify({ telegram_id: "42", role: "master" }),
    });

    const response = await worker.fetch(request, { DB: dbMock(), BOT_AUTH_SECRET: secret, ADMIN_TELEGRAM_USER_ID: "42" });

    expect(response.status).toBe(401);
  });
});
