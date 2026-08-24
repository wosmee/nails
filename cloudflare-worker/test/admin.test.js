import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import worker from "../src/index.js";

function signedBotToken(telegramId, secret) {
  const encoded = Buffer.from(JSON.stringify({ telegram_id: telegramId, exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64");
  const signature = createHmac("sha256", secret).update(encoded).digest("base64");
  return `${encoded}.${signature}`;
}

function auth(telegramId, secret = "bot-secret") {
  return { Authorization: `Bearer ${signedBotToken(telegramId, secret)}` };
}

function dbMock() {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      calls.push({ sql, args: [] });
      return {
        bind(...args) { calls.push({ sql, args }); return this; },
        async first() {
          if (String(sql).includes("payment_receipts")) return { count: 1 };
          return null;
        },
        async all() {
          if (String(sql).includes("FROM payment_receipts")) return { results: [{ order_id: "order_1", status: "pending" }] };
          return { results: [] };
        },
        async run() { return { success: true, meta: { changes: 1 } }; },
      };
    },
  };
}

const ownerEnv = (DB) => ({ DB, BOT_AUTH_SECRET: "bot-secret", ADMIN_TELEGRAM_USER_ID: "99" });

describe("owner-only admin API", () => {
  it("rejects a valid signed identity that is not the configured owner", async () => {
    const response = await worker.fetch(new Request("https://api.example/admin/overview", { headers: auth(42) }), ownerEnv(dbMock()));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  it("returns dashboard data only for the configured owner", async () => {
    const response = await worker.fetch(new Request("https://api.example/admin/overview", { headers: auth(99) }), ownerEnv(dbMock()));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.today).toEqual(expect.objectContaining({ users: 0, generations: 0, payments: 0 }));
    expect(payload.funnel.days).toBe(7);
    expect(payload.funnel.events).toEqual(expect.any(Object));
    expect(payload.attention.pendingReceipts).toBe(1);
  });

  it("queues an owner-only catalog update with allowed fields only", async () => {
    const db = dbMock();
    const response = await worker.fetch(new Request("https://api.example/admin/catalog/42", {
      method: "PATCH", headers: { ...auth(99), "content-type": "application/json" }, body: JSON.stringify({ title: "Новое", ignored: "нельзя" }),
    }), ownerEnv(db));
    expect(response.status).toBe(202);
    const operation = db.calls.find(call => String(call.sql).includes("admin_catalog_operations") && call.args.length);
    expect(operation.args).toEqual([expect.any(String), 42, "update", JSON.stringify({ title: "Новое" })]);
  });

  it("removes an admin snapshot through the signed internal endpoint", async () => {
    const db = dbMock();
    const response = await worker.fetch(new Request("https://api.example/internal/admin-catalog/42", { method: "DELETE", headers: auth(99) }), ownerEnv(db));
    expect(response.status).toBe(200);
    expect(db.calls.some(call => String(call.sql).includes("DELETE FROM admin_catalog") && call.args[0] === 42)).toBe(true);
  });

  it("does not disclose a catalog card to another signed Telegram identity", async () => {
    const response = await worker.fetch(new Request("https://api.example/admin/catalog/42", { headers: auth(42) }), ownerEnv(dbMock()));
    expect(response.status).toBe(401);
  });

  it("returns safe identity data that supports username search to the owner", async () => {
    const db = dbMock();
    const response = await worker.fetch(new Request("https://api.example/admin/users", { headers: auth(99) }), ownerEnv(db));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ users: [] });
    const query = db.calls.find(call => String(call.sql).includes("FROM admin_users"));
    expect(query.sql).toContain("username");
    expect(query.sql).toContain("display_name");
  });
});
