import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import worker from "../src/index.js";

function signedBotToken(telegramId, secret) {
  const encoded = Buffer.from(JSON.stringify({ telegram_id: telegramId, exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64");
  return `${encoded}.${createHmac("sha256", secret).update(encoded).digest("base64")}`;
}

function catalogDb() {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...args) { calls.push({ sql, args }); return this; },
        async first() { return null; },
        async all() {
          if (String(sql).includes("FROM public_catalog")) return { results: [{ payload_json: JSON.stringify({ id: 7, title: "Быстрая карточка", catalogKind: "общий" }) }] };
          return { results: [] };
        },
        async run() { return { success: true, meta: { changes: 1 } }; },
      };
    },
    async batch(statements) { calls.push({ batch: statements }); return []; },
  };
}

describe("public catalog API", () => {
  it("allows the deployed admin WebApp origin for authenticated API calls", async () => {
    const response = await worker.fetch(new Request("https://api.example/me/account", {
      headers: { Origin: "https://nailmood-admin.vinogradrossii.workers.dev" },
    }), { DB: catalogDb() });

    expect(response.headers.get("access-control-allow-origin")).toBe("https://nailmood-admin.vinogradrossii.workers.dev");
  });

  it("returns published catalog cards without Telegram authentication", async () => {
    const response = await worker.fetch(new Request("https://api.example/catalog?kind=ideas"), { DB: catalogDb() });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ designs: [{ id: 7, title: "Быстрая карточка", catalogKind: "общий" }] });
  });

  it("accepts a full signed snapshot from the owner", async () => {
    const db = catalogDb();
    const response = await worker.fetch(new Request("https://api.example/internal/public-catalog/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${signedBotToken(99, "bot-secret")}`, "content-type": "application/json" },
      body: JSON.stringify({ cards: [{ id: 7, title: "Быстрая карточка", status: "опубликован", catalog_kind: "общий" }] }),
    }), { DB: db, BOT_AUTH_SECRET: "bot-secret", ADMIN_TELEGRAM_USER_ID: "99" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, count: 1 });
    expect(db.calls.some(call => String(call.sql).includes("public_catalog"))).toBe(true);
  });
});
