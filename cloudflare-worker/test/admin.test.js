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
  const db = {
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
    // Фаза 5: прямые записи (роли, карточки) идут одним батчем.
    async batch(statements) { calls.push({ batch: statements.length }); return []; },
  };
  return db;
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

  // Фаза 5: PATCH пишет designs напрямую (без очереди), недопустимые поля отсекаются.
  it("applies an owner-only catalog update to designs with allowed fields only", async () => {
    const db = dbMock();
    const response = await worker.fetch(new Request("https://api.example/admin/catalog/42", {
      method: "PATCH", headers: { ...auth(99), "content-type": "application/json" }, body: JSON.stringify({ title: "Новое", ignored: "нельзя" }),
    }), ownerEnv(db));
    expect(response.status).toBe(200);
    const update = db.calls.find(call => String(call.sql).includes("UPDATE designs") && call.args.length);
    expect(update.sql).toContain("title=?");
    expect(update.sql).not.toContain("ignored");
    expect(update.args).toEqual(["Новое", 42]);
    expect(db.calls.some(call => String(call.sql).includes("admin_catalog_operations"))).toBe(false);
  });

  it("serializes list fields and rejects an unknown card with 404", async () => {
    const db = dbMock();
    db.prepare = function (sql) {
      const statement = {
        sql,
        bind(...args) { db.calls.push({ sql, args }); return statement; },
        async first() { return null; },
        async all() { return { results: [] }; },
        // Карточки нет → changes=0 → 404.
        async run() { return { success: true, meta: { changes: 0 } }; },
      };
      return statement;
    };
    const response = await worker.fetch(new Request("https://api.example/admin/catalog/43", {
      method: "PATCH", headers: { ...auth(99), "content-type": "application/json" }, body: JSON.stringify({ colors: ["  молочный ", ""], status: "опубликован" }),
    }), ownerEnv(db));
    expect(response.status).toBe(404);
    const update = db.calls.find(call => String(call.sql).includes("UPDATE designs") && call.args.length);
    expect(update.args[0]).toBe(JSON.stringify(["молочный"]));
  });

  it("rejects an invalid status value with 400", async () => {
    const response = await worker.fetch(new Request("https://api.example/admin/catalog/42", {
      method: "PATCH", headers: { ...auth(99), "content-type": "application/json" }, body: JSON.stringify({ status: "в архиве" }),
    }), ownerEnv(dbMock()));
    expect(response.status).toBe(400);
  });

  // Канонная валидация из мини-аппа (задача Todoist 01.11): scalar shape/length/style
  // вне канона — 400 со списком допустимых значений, UPDATE не выполняется.
  it("rejects a shape value outside the canon with 400 and allowed list", async () => {
    const db = dbMock();
    const response = await worker.fetch(new Request("https://api.example/admin/catalog/42", {
      method: "PATCH", headers: { ...auth(99), "content-type": "application/json" }, body: JSON.stringify({ shape: "трапеция" }),
    }), ownerEnv(db));
    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload.error).toBe("invalid shape");
    expect(payload.allowed).toContain("овал");
    expect(db.calls.some(call => String(call.sql).includes("UPDATE designs"))).toBe(false);
  });

  it("rejects a length value outside the canon with 400", async () => {
    const response = await worker.fetch(new Request("https://api.example/admin/catalog/42", {
      method: "PATCH", headers: { ...auth(99), "content-type": "application/json" }, body: JSON.stringify({ length: "средне-длинные" }),
    }), ownerEnv(dbMock()));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid length");
  });

  it("rejects a style value outside the canon with 400", async () => {
    const response = await worker.fetch(new Request("https://api.example/admin/catalog/42", {
      method: "PATCH", headers: { ...auth(99), "content-type": "application/json" }, body: JSON.stringify({ style: "диско" }),
    }), ownerEnv(dbMock()));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid style");
  });

  it("accepts canonical scalar values (shape/length/style pass)", async () => {
    const db = dbMock();
    const response = await worker.fetch(new Request("https://api.example/admin/catalog/42", {
      method: "PATCH", headers: { ...auth(99), "content-type": "application/json" }, body: JSON.stringify({ shape: "овал", length: "средние", style: "минимализм" }),
    }), ownerEnv(db));
    expect(response.status).toBe(200);
    const update = db.calls.find(call => String(call.sql).includes("UPDATE designs") && call.args.length);
    expect(update.sql).toContain("shape=?");
    expect(update.sql).toContain("length=?");
    expect(update.sql).toContain("style=?");
  });

  // Прод-снимок 01.11: в designs живут стилет (41), миндаль (15), квадрат (49),
  // когти (5) — канон формы обязан их пропускать (полный список промпта анализа).
  it("accepts prod-real shapes: стилет, миндаль, квадрат, когти", async () => {
    for (const shape of ["стилет", "миндаль", "квадрат", "когти"]) {
      const db = dbMock();
      const response = await worker.fetch(new Request("https://api.example/admin/catalog/42", {
        method: "PATCH", headers: { ...auth(99), "content-type": "application/json" }, body: JSON.stringify({ shape }),
      }), ownerEnv(db));
      expect(response.status, shape).toBe(200);
    }
  });

  it("deletes a card straight from designs", async () => {
    const db = dbMock();
    const response = await worker.fetch(new Request("https://api.example/admin/catalog/42", { method: "DELETE", headers: auth(99) }), ownerEnv(db));
    expect(response.status).toBe(200);
    expect(db.calls.some(call => String(call.sql).includes("DELETE FROM designs") && call.args[0] === 42)).toBe(true);
  });

  it("удалённые internal-эндпоинты очередей больше не отвечают (404)", async () => {
    for (const path of ["/internal/admin-catalog/sync", "/internal/admin-catalog/operations", "/internal/admin-users/sync", "/internal/admin-users/operations", "/internal/admin-catalog/42"]) {
      const response = await worker.fetch(new Request(`https://api.example${path}`, { method: path.endsWith("/42") ? "DELETE" : "POST", headers: { ...auth(99), "content-type": "application/json" }, body: "{}" }), ownerEnv(dbMock()));
      expect(response.status, path).toBeGreaterThanOrEqual(400);
    }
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
    // Фаза 5 (F-008): роли из первоисточника user_roles ∪ user_starts, не из admin_users.
    const query = db.calls.find(call => String(call.sql).includes("FROM (SELECT telegram_id FROM user_roles"));
    expect(query.sql).toContain("username");
    expect(query.sql).toContain("display_name");
    expect(db.calls.some(call => String(call.sql).includes("FROM admin_users"))).toBe(false);
  });

  it("PATCH /admin/users/:id пишет роль напрямую (owner-only, без очереди)", async () => {
    const db = dbMock();
    const response = await worker.fetch(new Request("https://api.example/admin/users/202", {
      method: "PATCH", headers: { ...auth(99), "content-type": "application/json" }, body: JSON.stringify({ role: "мастер" }),
    }), ownerEnv(db));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, telegramId: "202", role: "мастер" });
    expect(db.calls.some(call => call.batch)).toBe(true);
    expect(db.calls.some(call => String(call.sql).includes("admin_user_operations"))).toBe(false);
  });

  it("PATCH /admin/users/:id нормализует легас-роли подписки в «пользователь» (M-02)", async () => {
    const response = await worker.fetch(new Request("https://api.example/admin/users/202", {
      method: "PATCH", headers: { ...auth(99), "content-type": "application/json" }, body: JSON.stringify({ role: "пользователь с подпиской" }),
    }), ownerEnv(dbMock()));
    expect(response.status).toBe(200);
    expect((await response.json()).role).toBe("пользователь");
  });

  it("PATCH /admin/users/:id отклоняет неизвестную роль и роль владельца", async () => {
    const invalid = await worker.fetch(new Request("https://api.example/admin/users/202", {
      method: "PATCH", headers: { ...auth(99), "content-type": "application/json" }, body: JSON.stringify({ role: "владелец" }),
    }), ownerEnv(dbMock()));
    expect(invalid.status).toBe(400);
    const ownerTarget = await worker.fetch(new Request("https://api.example/admin/users/99", {
      method: "PATCH", headers: { ...auth(99), "content-type": "application/json" }, body: JSON.stringify({ role: "мастер" }),
    }), ownerEnv(dbMock()));
    expect(ownerTarget.status).toBe(400);
  });

  it("PATCH /admin/users/:id недоступен администратору (manage_roles — только владелец, M-02)", async () => {
    // Администратор входит через initData сайта; его роль гейт берёт из
    // user_roles (F-007: users.role больше не источник для isAdmin).
    const { createHmac } = await import("node:crypto");
    const params = new URLSearchParams({ user: JSON.stringify({ id: 555 }), auth_date: String(Math.floor(Date.now() / 1000)) });
    const secret = createHmac("sha256", "WebAppData").update("telegram-token").digest();
    const checkString = [...params.entries()].sort(([l], [r]) => l.localeCompare(r)).map(([k, v]) => `${k}=${v}`).join("\n");
    params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
    const db = dbMock();
    const originalPrepare = db.prepare.bind(db);
    db.prepare = (sql) => ({
      bind(...args) { db.calls.push({ sql, args }); return this; },
      async first() {
        if (String(sql).includes("FROM user_roles")) return { role: "администратор" };
        if (String(sql).includes("FROM users")) return { id: "user-555", telegram_id: "555", role: "user" };
        return null;
      },
      async all() { return { results: [] }; },
      async run() { return { success: true, meta: { changes: 1 } }; },
    });
    void originalPrepare;
    const response = await worker.fetch(new Request("https://api.example/admin/users/202", {
      method: "PATCH",
      headers: { "content-type": "application/json", "X-Telegram-Init-Data": params.toString() },
      body: JSON.stringify({ role: "мастер" }),
    }), { DB: db, BOT_AUTH_SECRET: "bot-secret", ADMIN_TELEGRAM_USER_ID: "99", TELEGRAM_BOT_TOKEN: "telegram-token" });
    // Гейт /admin/* администратора пропускает, но смена роли — только владелец.
    expect(response.status).toBe(401);
    expect(db.calls.some(call => call.batch)).toBe(false);
  });
});
