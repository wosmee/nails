import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import worker, { generationRequest } from "../src/index.js";

function signedInitData(telegramId, botToken) {
  const params = new URLSearchParams({ user: JSON.stringify({ id: telegramId }), auth_date: "1" });
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const checkString = [...params.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${key}=${value}`).join("\n");
  params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
  return params.toString();
}
function dbMock() {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...args) { calls.push({ sql, args }); return this; },
        async first() { return null; },
        async run() { return { success: true, meta: { changes: 1 } }; },
        async all() { return { results: [] }; },
      };
    },
    async batch(statements) { calls.push({ batch: statements }); return []; },
  };
}

describe("website generations", () => {
  it("rejects a request without an uploaded reference", async () => {
    const db = dbMock();
    await expect(generationRequest(db, { id: "user_1" }, [])).rejects.toThrow("reference");
  });

  it("limits a request to six reference images", async () => {
    const db = dbMock();
    await expect(generationRequest(db, { id: "user_1" }, Array(7).fill({ type: "image/jpeg" }))).rejects.toThrow("six");
  });

  it("rejects a generation without an active package or subscription", async () => {
    const db = dbMock();
    await expect(generationRequest(db, { id: "user_1" }, [{ type: "image/jpeg", dataUrl: "data:image/jpeg;base64,cmVm" }])).rejects.toThrow("No active generation access");
  });

  it("reserves one generation from an active entitlement before recording the request", async () => {
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return String(sql).includes("FROM entitlements") ? { id: "credit_1", product_type: "trial" } : null; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    await generationRequest(db, { id: "user_1" }, [{ type: "image/jpeg", dataUrl: "data:image/jpeg;base64,cmVm" }]);
    expect(db.calls.some(call => String(call.sql).includes("UPDATE entitlements SET generations_remaining=generations_remaining-1"))).toBe(true);
    expect(db.calls.some(call => String(call.sql).includes("INSERT INTO generations (id,user_id,entitlement_id,status)"))).toBe(true);
  });

  it("rejects a generation when the authenticated account exceeded its short rate limit", async () => {
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return String(sql).includes("COUNT(*) AS count FROM request_rate_limits") ? { count: 1 } : { id: "user_1", telegram_id: "42", role: "user" }; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    const request = new Request("https://api.example/me/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7", "X-Telegram-Init-Data": signedInitData(42, "telegram-token") },
      body: JSON.stringify({ references: [{ type: "image/jpeg", dataUrl: "data:image/jpeg;base64,cmVm" }] }),
    });

    const response = await worker.fetch(request, { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token" });

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: "Слишком много попыток. Попробуйте позже." });
  });

  it("trims configured API secrets before sending generation requests", async () => {
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return String(sql).includes("FROM entitlements") || String(sql).includes("SELECT id,telegram_id,role FROM users") ? { id: "user_1", telegram_id: "42", role: "user" } : null; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    const fetcher = async (_url, options) => {
      if (/\s$/.test(options.headers.Authorization)) return new Response("invalid authorization header", { status: 400 });
      if (options.body.includes('"model":"vision"')) return Response.json({ choices: [{ message: { content: "молочная палитра" } }] });
      return Response.json({ data: [{ b64_json: "cG5n" }] });
    };
    const request = new Request("https://api.example/me/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Init-Data": signedInitData(42, "telegram-token") },
      body: JSON.stringify({ references: [{ type: "image/jpeg", dataUrl: "data:image/jpeg;base64,cmVm" }] }),
    });
    const response = await worker.fetch(request, { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", AI_API_KEY: "vision-key ", AI_BASE_URL: "https://api.example/v1", AI_MODEL: "vision", IMAGE_AI_API_KEY: "image-key ", IMAGE_AI_BASE_URL: "https://api.example/v1", IMAGE_AI_MODEL: "image", FETCH: fetcher });

    expect(response.status).toBe(200);
  });

  it("retries a temporary vision gateway timeout before generating ideas", async () => {
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return String(sql).includes("FROM entitlements") || String(sql).includes("SELECT id,telegram_id,role FROM users") ? { id: "user_1", telegram_id: "42", role: "user" } : null; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    let visionAttempts = 0;
    const fetcher = async (_url, options) => {
      if (options.body.includes('"model":"vision"')) {
        visionAttempts += 1;
        return visionAttempts === 1 ? new Response("gateway timeout", { status: 504 }) : Response.json({ choices: [{ message: { content: "молочная палитра" } }] });
      }
      return Response.json({ data: [{ b64_json: "cG5n" }] });
    };
    const request = new Request("https://api.example/me/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Init-Data": signedInitData(42, "telegram-token") },
      body: JSON.stringify({ references: [{ type: "image/jpeg", dataUrl: "data:image/jpeg;base64,cmVm" }] }),
    });

    const response = await worker.fetch(request, { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", AI_API_KEY: "vision-key", AI_BASE_URL: "https://api.example/v1", AI_MODEL: "vision", IMAGE_AI_API_KEY: "image-key", IMAGE_AI_BASE_URL: "https://api.example/v1", IMAGE_AI_MODEL: "image", FETCH: fetcher });

    expect(response.status).toBe(200);
    expect(visionAttempts).toBe(2);
  });

  it("retries a transient network failure from the vision provider", async () => {
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return String(sql).includes("FROM entitlements") || String(sql).includes("SELECT id,telegram_id,role FROM users") ? { id: "user_1", telegram_id: "42", role: "user" } : null; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    let visionAttempts = 0;
    const fetcher = async (_url, options) => {
      if (options.body.includes('"model":"vision"')) {
        visionAttempts += 1;
        if (visionAttempts === 1) throw new TypeError("network connection lost");
        return Response.json({ choices: [{ message: { content: "молочная палитра" } }] });
      }
      return Response.json({ data: [{ b64_json: "cG5n" }] });
    };
    const request = new Request("https://api.example/me/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Init-Data": signedInitData(42, "telegram-token") },
      body: JSON.stringify({ references: [{ type: "image/jpeg", dataUrl: "data:image/jpeg;base64,cmVm" }] }),
    });

    const response = await worker.fetch(request, { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", AI_API_KEY: "vision-key", AI_BASE_URL: "https://api.example/v1", AI_MODEL: "vision", IMAGE_AI_API_KEY: "image-key", IMAGE_AI_BASE_URL: "https://api.example/v1", IMAGE_AI_MODEL: "image", FETCH: fetcher });

    expect(response.status).toBe(200);
    expect(visionAttempts).toBe(2);
  });

  it("returns three transient images for an authenticated generation", async () => {
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() {
        if (String(sql).includes("SELECT id,telegram_id,role FROM users")) return { id: "user_1", telegram_id: "42", role: "user" };
        return String(sql).includes("FROM entitlements") ? { id: "credit_1" } : null;
      },
      async run() { return String(sql).startsWith("UPDATE entitlements") ? { success: true, meta: { changes: 1 } } : { success: true }; },
    });
    const fetcher = async (_url, options) => {
      if (options.body.includes('"model":"vision"')) return Response.json({ choices: [{ message: { content: "молочная палитра, тонкий блеск" } }] });
      return Response.json({ data: [{ b64_json: "cG5n" }] });
    };
    const request = new Request("https://api.example/me/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Init-Data": signedInitData(42, "telegram-token") },
      body: JSON.stringify({ references: [{ type: "image/jpeg", dataUrl: "data:image/jpeg;base64,cmVm" }], preferences: "миндаль" }),
    });
    const response = await worker.fetch(request, { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", AI_API_KEY: "vision-key", AI_BASE_URL: "https://api.example/v1", AI_MODEL: "vision", IMAGE_AI_API_KEY: "image-key", IMAGE_AI_BASE_URL: "https://api.example/v1", IMAGE_AI_MODEL: "image", FETCH: fetcher });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ images: ["data:image/png;base64,cG5n", "data:image/png;base64,cG5n", "data:image/png;base64,cG5n"] });
    expect(db.calls.some(call => String(call.sql).includes("status='succeeded'"))).toBe(true);
  });
});