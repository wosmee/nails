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

  it("advertises DELETE in the CORS preflight response", async () => {
    const response = await worker.fetch(new Request("https://api.example/internal/admin-catalog/42", {
      method: "OPTIONS",
      headers: { Origin: "https://nailmood-admin.vinogradrossii.workers.dev", "Access-Control-Request-Method": "DELETE" },
    }), { DB: catalogDb() });

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-methods")).toContain("DELETE");
  });

  it("passes synced card materials through to the public catalog payload", async () => {
    const db = catalogDb();
    const response = await worker.fetch(new Request("https://api.example/internal/public-catalog/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${signedBotToken(99, "bot-secret")}`, "content-type": "application/json" },
      body: JSON.stringify({ cards: [{ id: 8, title: "С материалами", status: "опубликован", catalog_kind: "общий", materials: '["гель-лак"]', decor: '["стразы"]' }] }),
    }), { DB: db, BOT_AUTH_SECRET: "bot-secret", ADMIN_TELEGRAM_USER_ID: "99" });

    expect(response.status).toBe(200);
    const insert = db.calls.find(call => String(call.sql).includes("INSERT INTO public_catalog") && call.args.length);
    expect(insert).toBeTruthy();
    const payload = JSON.parse(insert.args[2]);
    expect(payload.materials).toEqual(["гель-лак"]);
    expect(payload.decor).toEqual(["стразы"]);
  });

  it("defaults missing materials to an empty array in the synced payload", async () => {
    const db = catalogDb();
    const response = await worker.fetch(new Request("https://api.example/internal/public-catalog/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${signedBotToken(99, "bot-secret")}`, "content-type": "application/json" },
      body: JSON.stringify({ cards: [{ id: 9, title: "Без материалов", status: "опубликован", catalog_kind: "общий" }] }),
    }), { DB: db, BOT_AUTH_SECRET: "bot-secret", ADMIN_TELEGRAM_USER_ID: "99" });

    expect(response.status).toBe(200);
    const insert = db.calls.find(call => String(call.sql).includes("INSERT INTO public_catalog") && call.args.length);
    expect(JSON.parse(insert.args[2]).materials).toEqual([]);
  });

  it("rejects an empty snapshot instead of wiping the showcase", async () => {
    const db = catalogDb();
    const response = await worker.fetch(new Request("https://api.example/internal/public-catalog/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${signedBotToken(99, "bot-secret")}`, "content-type": "application/json" },
      body: JSON.stringify({ cards: [] }),
    }), { DB: db, BOT_AUTH_SECRET: "bot-secret", ADMIN_TELEGRAM_USER_ID: "99" });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "empty catalog" });
    expect(db.calls.some(call => call.batch)).toBe(false);
  });

  it("rejects a drafts-only snapshot so the live catalog survives", async () => {
    const db = catalogDb();
    const response = await worker.fetch(new Request("https://api.example/internal/public-catalog/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${signedBotToken(99, "bot-secret")}`, "content-type": "application/json" },
      body: JSON.stringify({ cards: [{ id: 10, title: "Черновик", status: "черновик", catalog_kind: "общий" }] }),
    }), { DB: db, BOT_AUTH_SECRET: "bot-secret", ADMIN_TELEGRAM_USER_ID: "99" });

    expect(response.status).toBe(400);
    expect(db.calls.some(call => call.batch)).toBe(false);
  });
});
