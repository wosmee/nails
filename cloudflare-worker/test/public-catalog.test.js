import { describe, expect, it } from "vitest";
import worker from "../src/index.js";
import { createDb } from "./real-sql-harness.mjs";

// Фаза 5 миграции: /catalog читает designs напрямую. public_catalog как вторая
// копия и /internal/public-catalog/sync удалены — рассинхрон (F-028) невозможен
// структурно.

function catalogDb() {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...args) { calls.push({ sql, args }); return this; },
        async first() { return null; },
        async all() {
          if (String(sql).includes("FROM designs")) {
            return { results: [{
              id: 7, title: "Быстрая карточка", description: "", shape: "миндаль", length: "средние",
              colors: '["молочный"]', style: "", decor: "[]", materials: '["гель-лак"]', technique: "[]",
              design_types: "[]", source_type: "собственное фото", created_at: "2026-10-20 10:00:00",
              catalog_kind: "общий", status: "опубликован",
            }] };
          }
          return { results: [] };
        },
        async run() { return { success: true, meta: { changes: 1 } }; },
      };
    },
    async batch(statements) { calls.push({ batch: statements }); return []; },
  };
}

describe("public catalog API (фаза 5: designs — единственный источник)", () => {
  it("allows the deployed admin WebApp origin for authenticated API calls", async () => {
    const response = await worker.fetch(new Request("https://api.example/me/account", {
      headers: { Origin: "https://admin.example" },
    }), { DB: catalogDb(), EXTRA_ALLOWED_ORIGINS: "https://admin.example" });

    expect(response.headers.get("access-control-allow-origin")).toBe("https://admin.example");
  });

  it("returns published catalog cards without Telegram authentication", async () => {
    const db = catalogDb();
    const response = await worker.fetch(new Request("https://api.example/catalog?kind=ideas"), { DB: db });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.designs).toHaveLength(1);
    const card = body.designs[0];
    expect(card.id).toBe(7);
    expect(card.title).toBe("Быстрая карточка");
    expect(card.colors).toEqual(["молочный"]);
    expect(card.materials).toEqual(["гель-лак"]);
    expect(card.image).toBe("images/7.webp");
    expect(card.thumbnailSrcset).toContain("320w");
    expect(card.catalogKind).toBe("общий");
    // Читаем designs, а не public_catalog.
    const query = db.calls.find(call => String(call.sql).includes("FROM designs"));
    expect(query.sql).toContain("status='опубликован'");
    // limit/offset добавлены в серверную пагинацию (перф-пасс 15.11.2026).
    expect(query.args).toEqual(["общий", 60, 0]);
  });

  it("maps kind=masters to catalog_kind «мастера»", async () => {
    const db = catalogDb();
    await worker.fetch(new Request("https://api.example/catalog?kind=masters"), { DB: db });
    const query = db.calls.find(call => String(call.sql).includes("FROM designs"));
    expect(query.args).toEqual(["мастера", 60, 0]);
  });

  it("v2.1: карточки мастеров отдают автора из masters_profile + username, общий каталог — master=null", async () => {
    const db = createDb();
    // Мастер с профилем, работа мастера и общая карточка.
    await db.prepare("INSERT INTO user_starts (user_id,username,display_name) VALUES (?,?,?)").bind(555, "master_nn", "Мастер").run();
    await db.prepare(
      "INSERT INTO masters_profile (user_id,name,city,avatar_file_id,avatar_blob_id,status) VALUES (?,?,?,?,?,'ожидает')"
    ).bind(555, "Анастасия", "Нижний Новгород", "tg-file-1", 42).run();
    await db.prepare(
      "INSERT INTO designs (id,title,status,catalog_kind,creator_id,image_path) VALUES (?,?, 'опубликован','мастера',?, 'blob:42')"
    ).bind(201, "Работа мастера", 555).run();
    await db.prepare(
      "INSERT INTO designs (id,title,status,catalog_kind,creator_id,image_path) VALUES (?,?, 'опубликован','общий',NULL,'images/x.webp')"
    ).bind(202, "Общая карточка").run();

    const masters = await worker.fetch(new Request("https://api.example/catalog?kind=masters"), { DB: db });
    const masterBody = await masters.json();
    expect(masterBody.designs).toHaveLength(1);
    expect(masterBody.designs[0].master).toEqual({ id: 555, name: "Анастасия", city: "Нижний Новгород", avatar: "/img/42", username: "master_nn" });

    const ideas = await worker.fetch(new Request("https://api.example/catalog?kind=ideas"), { DB: db });
    const ideasBody = await ideas.json();
    expect(ideasBody.designs[0].master).toBeNull();
  });

  it("v2.0: работа мастера без профиля — master=null, витрина не падает", async () => {
    const db = createDb();
    await db.prepare(
      "INSERT INTO designs (id,title,status,catalog_kind,creator_id,image_path) VALUES (?,?, 'опубликован','мастера',?, 'blob:43')"
    ).bind(203, "Без профиля", 999).run();
    const response = await worker.fetch(new Request("https://api.example/catalog?kind=masters"), { DB: db });
    const body = await response.json();
    expect(body.designs[0].master).toBeNull();
  });

  it("defaults malformed list fields to an empty array (F-019: битый JSON не роняет витрину)", async () => {
    const db = {
      prepare() {
        return {
          bind() { return this; },
          async first() { return null; },
          async all() {
            return { results: [{
              id: 9, title: "Битая", description: "", shape: "", length: "", colors: "НЕ-JSON",
              style: "", decor: "[]", materials: "[]", technique: "[]", design_types: "[]",
              source_type: "", created_at: "", catalog_kind: "общий", status: "опубликован",
            }] };
          },
          async run() { return { success: true, meta: { changes: 1 } }; },
        };
      },
      async batch() { return []; },
    };
    const response = await worker.fetch(new Request("https://api.example/catalog"), { DB: db });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.designs[0].colors).toEqual([]);
  });

  it("advertises DELETE in the CORS preflight response", async () => {
    const response = await worker.fetch(new Request("https://api.example/admin/catalog/42", {
      method: "OPTIONS",
      headers: { Origin: "https://admin.example", "Access-Control-Request-Method": "DELETE" },
    }), { DB: catalogDb(), EXTRA_ALLOWED_ORIGINS: "https://admin.example" });

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-methods")).toContain("DELETE");
  });

  it("удалённый sync-эндпоинт больше не отвечает 200 (404/401)", async () => {
    const response = await worker.fetch(new Request("https://api.example/internal/public-catalog/sync", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cards: [] }),
    }), { DB: catalogDb() });
    expect(response.status).toBeGreaterThanOrEqual(400);
  });

  it("на реальном SQL: опубликованная карточка видна на витрине мгновенно после PATCH админки", async () => {
    const db = createDb();
    await db.prepare(
      "INSERT INTO designs (id,title,description,shape,length,colors,status,catalog_kind,image_path) VALUES (?,?, 'описание','овал','короткие','[]','опубликован','общий','')"
    ).bind(101, "Старое название").run();
    const before = await worker.fetch(new Request("https://api.example/catalog"), { DB: db });
    expect((await before.json()).designs[0].title).toBe("Старое название");
    // PATCH напрямую в designs (без очереди).
    const patch = await worker.fetch(new Request("https://api.example/admin/catalog/101", {
      method: "PATCH",
      headers: { "content-type": "application/json", Authorization: `Bearer ${await signedOwnerToken()}` },
      body: JSON.stringify({ title: "Новое название" }),
    }), { DB: db, BOT_AUTH_SECRET: "bot-secret", ADMIN_TELEGRAM_USER_ID: "99" });
    expect(patch.status).toBe(200);
    const after = await worker.fetch(new Request("https://api.example/catalog"), { DB: db });
    expect((await after.json()).designs[0].title).toBe("Новое название");
  });
});

// HMAC-подпись владельца (как RemoteFavorites._token).
async function signedOwnerToken(telegramId = 99, secret = "bot-secret") {
  const { createHmac } = await import("node:crypto");
  const encoded = Buffer.from(JSON.stringify({ telegram_id: telegramId, exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64");
  return `${encoded}.${createHmac("sha256", secret).update(encoded).digest("base64")}`;
}
