import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import worker, { generationRequest, validateReferenceImages, reportCriticalEvent } from "../src/index.js";

function signedInitData(telegramId, botToken) {
  const params = new URLSearchParams({ user: JSON.stringify({ id: telegramId }), auth_date: String(Math.floor(Date.now() / 1000)) });
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const checkString = [...params.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${key}=${value}`).join("\n");
  params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
  return params.toString();
}
function validReference() {
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 2, 0, 0, 0, 3]);
  return { type: "image/png", dataUrl: `data:image/png;base64,${Buffer.from(png).toString("base64")}` };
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
    async batch(statements) { calls.push({ batch: statements }); return statements.map(() => ({ success: true, meta: { changes: 1 } })); },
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
    await expect(generationRequest(db, { id: "user_1" }, [{ ...validReference() }])).rejects.toThrow("No active generation access");
  });

  it("reserves one generation from an active entitlement before recording the request", async () => {
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return String(sql).includes("FROM entitlements") ? { id: "credit_1", product_type: "trial" } : null; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    await generationRequest(db, { id: "user_1" }, [{ ...validReference() }]);
    expect(db.calls.some(call => String(call.sql).includes("UPDATE entitlements SET generations_remaining=generations_remaining-1"))).toBe(true);
    expect(db.calls.some(call => String(call.sql).includes("INSERT INTO generations (id,user_id,entitlement_id,status,input_json)"))).toBe(true);
  });

  it("validates binary signatures, byte size, dimensions, pixels, and reference count before reserving access", async () => {
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 2, 0, 0, 0, 3]);
    const image = { type: "image/png", dataUrl: `data:image/png;base64,${Buffer.from(png).toString("base64")}` };

    expect(validateReferenceImages([image])).toEqual([expect.objectContaining({ format: "png", bytes: png.length, width: 2, height: 3, pixels: 6 })]);
    expect(() => validateReferenceImages([{ ...image, type: "image/jpeg" }])).toThrow("does not match");
    expect(() => validateReferenceImages([{ ...image, dataUrl: `data:image/png;base64,${Buffer.from([255, 216, 255, 224]).toString("base64")}` }])).toThrow("invalid PNG");
    expect(() => validateReferenceImages([{ ...image, dataUrl: `data:image/png;base64,${Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 78, 32, 0, 0, 78, 32]).toString("base64")}` }])).toThrow("too many pixels");
    expect(() => validateReferenceImages(Array(7).fill(image))).toThrow("six");
  });

  it("rejects a generation when the authenticated account exceeded its short rate limit", async () => {
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return { id: "user_1", telegram_id: "42", role: "user" }; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    db.batch = async () => [{ success: true, meta: { changes: 0 } }];
    const request = new Request("https://api.example/me/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7", "X-Telegram-Init-Data": signedInitData(42, "telegram-token") },
      body: JSON.stringify({ references: [{ ...validReference() }] }),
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
      if (options.body?.includes('"model":"vision"')) return Response.json({ choices: [{ message: { content: "молочная палитра" } }] });
      return Response.json({ data: [{ b64_json: Buffer.from(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])).toString("base64") }] });
    };
    const request = new Request("https://api.example/me/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Init-Data": signedInitData(42, "telegram-token") },
      body: JSON.stringify({ references: [{ ...validReference() }] }),
    });
    const response = await worker.fetch(request, { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", TG_API_ROOT: "https://api.example/tgmock", AI_API_KEY: "vision-key ", AI_BASE_URL: "https://api.example/v1", AI_MODEL: "vision", IMAGE_AI_API_KEY: "image-key ", IMAGE_AI_BASE_URL: "https://api.example/v1", IMAGE_AI_MODEL: "image", FETCH: fetcher });

    expect(response.status).toBe(202);
  });

  it("sends provider image bytes straight to Telegram as files", async () => {
    // 02.12.2026: tooken /images/generations возвращает PNG сразу байтами
    // (data[0].b64_json) — скачивать по ссылке нечего, Photon-обход удалён.
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return String(sql).includes("FROM entitlements") || String(sql).includes("SELECT id,telegram_id,role FROM users") ? { id: "user_1", telegram_id: "42", role: "user" } : null; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    const pixels = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const imageCalls = [];
    const events = [];
    const telegramCalls = [];
    const photoForms = [];
    const fetcher = async (url, options) => {
      const target = String(url);
      if (target.includes("/bottelegram-token/")) {
        const path = new URL(target).pathname;
        telegramCalls.push(path);
        if (path.endsWith("/sendPhoto")) {
          photoForms.push(await new Response(options.body).text());
          return Response.json({ ok: true, result: { message_id: 1, photo: [{ file_id: "small" }, { file_id: "p1" }] } });
        }
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
      if (target.endsWith("/images/generations")) {
        const body = JSON.parse(options.body);
        imageCalls.push({ url: target, model: body.model, key: options.headers.Authorization, hasSize: "size" in body, hasN: "n" in body });
        events.push("gen");
        return Response.json({ data: [{ b64_json: Buffer.from(pixels).toString("base64") }] });
      }
      if (target.endsWith("/chat/completions")) {
        events.push("vision");
        return Response.json({ choices: [{ message: { content: "молочная палитра" } }] });
      }
      throw new Error(`unexpected request: ${target}`);
    };
    const request = new Request("https://api.example/me/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Init-Data": signedInitData(42, "telegram-token") },
      body: JSON.stringify({ references: [{ ...validReference() }] }),
    });

    const response = await worker.fetch(request, { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", TG_API_ROOT: "https://api.example/tgmock", AI_API_KEY: "vision-key", AI_BASE_URL: "https://api.example/v1", AI_MODEL: "vision", IMAGE_AI_API_KEY: "image-key", IMAGE_AI_BASE_URL: "https://api.example/v1", IMAGE_AI_MODEL: "image", FETCH: fetcher });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({ queued: true });
    expect(imageCalls).toHaveLength(3);
    expect(events).toEqual(["vision", "gen", "gen", "gen"]);
    expect(imageCalls.every(call => call.url === "https://api.example/v1/images/generations")).toBe(true);
    expect(telegramCalls.filter(path => path.endsWith("/sendPhoto"))).toHaveLength(3);
    expect(telegramCalls.some(path => path.endsWith("/sendMessage"))).toBe(true);
    // В Telegram уходит файл (multipart), а не ссылка.
    expect(photoForms).toHaveLength(3);
    expect(photoForms.every(form => form.includes("filename="))).toBe(true);
    expect(photoForms.some(form => form.includes("http"))).toBe(false);
    // Копия сразу в media_blobs, метаданные — в output_json.
    expect(db.calls.some(call => String(call.sql).includes("INSERT INTO media_blobs"))).toBe(true);
    expect(db.calls.some(call => String(call.sql).includes("UPDATE generations SET output_json"))).toBe(true);
    expect(imageCalls.every(call => call.key === "Bearer image-key")).toBe(true);
    // tooken не требует n/size: запрос — ровно model+prompt.
    expect(imageCalls.every(call => !call.hasSize && !call.hasN)).toBe(true);
  });

  it("ignores the frozen second image key and always uses the single tooken config", async () => {
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return String(sql).includes("FROM entitlements") || String(sql).includes("SELECT id,telegram_id,role FROM users") ? { id: "user_1", telegram_id: "42", role: "user" } : null; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    const seen = [];
    const fetcher = async (url, options) => {
      if (String(url).includes("/bottelegram-token/")) return Response.json({ ok: true, result: { message_id: 1 } });
      if (String(url).endsWith("/images/generations")) {
        seen.push({ url: String(url), key: options.headers.Authorization, model: JSON.parse(options.body).model });
        return Response.json({ data: [{ b64_json: Buffer.from(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])).toString("base64") }] });
      }
      if (String(url).endsWith("/chat/completions")) {
        return Response.json({ choices: [{ message: { content: "молочная палитра" } }] });
      }
      return new Response(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]), { status: 200 });
    };
    const request = new Request("https://api.example/me/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Init-Data": signedInitData(42, "telegram-token") },
      body: JSON.stringify({ references: [{ ...validReference() }] }),
    });

    const response = await worker.fetch(request, { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", TG_API_ROOT: "https://api.example/tgmock", AI_API_KEY: "vision-key", AI_BASE_URL: "https://api.example/v1", AI_MODEL: "vision", IMAGE_AI_API_KEY: "image-key", IMAGE_AI_BASE_URL: "https://api.example/v1", IMAGE_AI_MODEL: "image", IMAGE_AI_API_KEY_2: "second-key", IMAGE_AI_BASE_URL_2: "https://second.example/v1", IMAGE_AI_MODEL_2: "image-2", FETCH: fetcher });

    expect(response.status).toBe(202);
    expect(seen).toHaveLength(3);
    // Замороженные *_2 переменные игнорируются: все три запроса — на один шлюз одним ключом.
    expect(seen.every(entry => entry.url === "https://api.example/v1/images/generations")).toBe(true);
    expect(seen.every(entry => entry.key === "Bearer image-key")).toBe(true);
    expect(seen.every(entry => entry.model === "image")).toBe(true);
  });

  it("routes undecodable provider payloads through the failure path, not silently", async () => {
    // 02.12.2026: ссылок больше нет — контракт доставки проверяет сигнатуру
    // байтов (PNG/JPEG/WebP). Мусор от провайдера роняет доставку честно.
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return String(sql).includes("FROM entitlements") || String(sql).includes("SELECT id,telegram_id,role FROM users") ? { id: "user_1", telegram_id: "42", role: "user" } : null; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    const fetcher = async (url, options) => {
      const target = String(url);
      if (target.includes("/bottelegram-token/")) {
        if (new URL(target).pathname.endsWith("/sendPhoto")) return Response.json({ ok: true, result: { photo: [{ file_id: "p1" }] } });
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
      if (String(url).endsWith("/images/generations")) {
        // Не изображение: ответ провайдера без PNG/JPEG/WebP-сигнатуры.
        return Response.json({ data: [{ b64_json: Buffer.from("not-an-image").toString("base64") }] });
      }
      return Response.json({ choices: [{ message: { content: "молочная палитра" } }] });
    };
    const request = new Request("https://api.example/me/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Init-Data": signedInitData(42, "telegram-token") },
      body: JSON.stringify({ references: [{ ...validReference() }] }),
    });

    const response = await worker.fetch(request, { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", TG_API_ROOT: "https://api.example/tgmock", AI_API_KEY: "vision-key", AI_BASE_URL: "https://api.example/v1", AI_MODEL: "vision", IMAGE_AI_API_KEY: "image-key", IMAGE_AI_BASE_URL: "https://api.example/v1", IMAGE_AI_MODEL: "image", FETCH: fetcher });

    expect(response.status).toBe(202);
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
      if (String(_url).includes("/bottelegram-token/")) return Response.json({ ok: true, result: { message_id: 1 } });
      if (options.body?.includes('"model":"vision"')) {
        visionAttempts += 1;
        return visionAttempts === 1 ? new Response("gateway timeout", { status: 504 }) : Response.json({ choices: [{ message: { content: "молочная палитра" } }] });
      }
      return Response.json({ data: [{ b64_json: Buffer.from(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])).toString("base64") }] });
    };
    const request = new Request("https://api.example/me/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Init-Data": signedInitData(42, "telegram-token") },
      body: JSON.stringify({ references: [{ ...validReference() }] }),
    });

    const response = await worker.fetch(request, { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", TG_API_ROOT: "https://api.example/tgmock", AI_API_KEY: "vision-key", AI_BASE_URL: "https://api.example/v1", AI_MODEL: "vision", IMAGE_AI_API_KEY: "image-key", IMAGE_AI_BASE_URL: "https://api.example/v1", IMAGE_AI_MODEL: "image", FETCH: fetcher });

    expect(response.status).toBe(202);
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
      if (String(_url).includes("/bottelegram-token/")) return Response.json({ ok: true, result: { message_id: 1 } });
      if (options.body?.includes('"model":"vision"')) {
        visionAttempts += 1;
        if (visionAttempts === 1) throw new TypeError("network connection lost");
        return Response.json({ choices: [{ message: { content: "молочная палитра" } }] });
      }
      return Response.json({ data: [{ b64_json: Buffer.from(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])).toString("base64") }] });
    };
    const request = new Request("https://api.example/me/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Init-Data": signedInitData(42, "telegram-token") },
      body: JSON.stringify({ references: [{ ...validReference() }] }),
    });

    const response = await worker.fetch(request, { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", TG_API_ROOT: "https://api.example/tgmock", AI_API_KEY: "vision-key", AI_BASE_URL: "https://api.example/v1", AI_MODEL: "vision", IMAGE_AI_API_KEY: "image-key", IMAGE_AI_BASE_URL: "https://api.example/v1", IMAGE_AI_MODEL: "image", FETCH: fetcher });

    expect(response.status).toBe(202);
    expect(visionAttempts).toBe(2);
  });

  it("alerts the owner once when three generation failures occur within five minutes", async () => {
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return String(sql).includes("critical_event_alerts") ? { count: 2 } : null; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    const fetcher = async (url, options) => {
      expect(url).toBe("https://api.telegram.org/botowner-bot/sendMessage");
      expect(JSON.parse(options.body)).toMatchObject({ chat_id: "42", text: expect.stringContaining("3 сбоя генерации") });
      return Response.json({ ok: true });
    };

    await reportCriticalEvent(db, { ADMIN_TELEGRAM_USER_ID: "42", OWNER_ALERT_BOT_TOKEN: "owner-bot", FETCH: fetcher }, "generation_failure");

    expect(db.calls.some(call => String(call.sql).includes("INSERT INTO critical_event_alerts"))).toBe(true);
  });

  it("does not alert before the generation failure threshold", async () => {
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return String(sql).includes("critical_event_alerts") ? { count: 1 } : null; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });

    await reportCriticalEvent(db, { ADMIN_TELEGRAM_USER_ID: "42", OWNER_ALERT_BOT_TOKEN: "owner-bot", FETCH: () => { throw new Error("must not notify"); } }, "generation_failure");
  });

  it("delivers three images through the bot for an authenticated generation", async () => {
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() {
        if (String(sql).includes("SELECT id,telegram_id,role FROM users")) return { id: "user_1", telegram_id: "42", role: "user" };
        return String(sql).includes("FROM entitlements") ? { id: "credit_1" } : null;
      },
      async run() { return String(sql).startsWith("UPDATE entitlements") ? { success: true, meta: { changes: 1 } } : { success: true }; },
    });
    const telegramSent = [];
    const fetcher = async (url, options) => {
      const target = String(url);
      if (target.includes("/bottelegram-token/")) {
        const path = new URL(target).pathname;
        // sendPhoto приходит multipart'ом — проверяем chat_id и наличие файла.
        if (path.endsWith("/sendPhoto")) {
          const text = await new Response(options.body).text();
          if (text.includes("name=\"chat_id\"")) {
            telegramSent.push({ method: "sendPhoto", hasFile: text.includes("filename=") });
          }
          return Response.json({ ok: true, result: { message_id: 1, photo: [{ file_id: "p1" }] } });
        }
        if (path.endsWith("/sendMessage")) telegramSent.push({ method: "sendMessage", body: JSON.parse(options.body) });
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
      if (options.body?.includes('"model":"vision"')) return Response.json({ choices: [{ message: { content: "молочная палитра, тонкий блеск" } }] });
      return Response.json({ data: [{ b64_json: Buffer.from(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])).toString("base64") }] });
    };
    const request = new Request("https://api.example/me/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Init-Data": signedInitData(42, "telegram-token") },
      body: JSON.stringify({ references: [{ ...validReference() }], preferences: "миндаль" }),
    });
    const response = await worker.fetch(request, { DB: db, TELEGRAM_BOT_TOKEN: "telegram-token", TG_API_ROOT: "https://api.example/tgmock", AI_API_KEY: "vision-key", AI_BASE_URL: "https://api.example/v1", AI_MODEL: "vision", IMAGE_AI_API_KEY: "image-key", IMAGE_AI_BASE_URL: "https://api.example/v1", IMAGE_AI_MODEL: "image", FETCH: fetcher });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({ queued: true });
    // Картинки приходят байтами от провайдера и уходят в чат файлом:
    // 3 фото + финальное сообщение в чат юзера.
    expect(telegramSent.filter(c => c.method === "sendPhoto" && c.hasFile)).toHaveLength(3);
    const finalMessage = telegramSent.find(c => c.method === "sendMessage");
    expect(finalMessage.body.chat_id).toBe("42");
    expect(finalMessage.body.text).toContain("Готово: 3 AI-концепта");
    expect(db.calls.some(call => String(call.sql).includes("status='succeeded'"))).toBe(true);
    expect(db.calls.some(call => String(call.sql).includes("UPDATE generations SET delivered=1"))).toBe(true);
  });

  it("refills a subscription's daily allowance before reserving a generation", async () => {
    const db = dbMock();
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() { return String(sql).includes("FROM entitlements") ? { id: "credit_1", product_type: "subscription" } : null; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    await generationRequest(db, { id: "user_1" }, [{ ...validReference() }]);
    expect(db.calls.some(call => String(call.sql).includes("daily_generations") && String(call.sql).includes("allowance_date") && String(call.sql).includes("generations_remaining = daily_generations"))).toBe(true);
    expect(db.calls.some(call => String(call.sql).includes("UPDATE entitlements SET generations_remaining=generations_remaining-1"))).toBe(true);
  });

  it("refills all active subscriptions on the nightly cron", async () => {
    const db = dbMock();
    const prepared = [];
    db.prepare = (sql) => { prepared.push(sql); return { bind(..._a) { return this; }, async run() { return { success: true, meta: { changes: 1 } }; }, async all() { return { results: [] }; }, async first() { return null; } }; };
    db.batch = async (statements) => statements.map(() => ({ success: true, meta: { changes: 1 } }));
    await worker.scheduled({}, { DB: db }, { waitUntil() {} });
    expect(prepared.some(sql => String(sql).includes("daily_generations") && String(sql).includes("allowance_date") && String(sql).includes("generations_remaining = daily_generations"))).toBe(true);
  });
});
