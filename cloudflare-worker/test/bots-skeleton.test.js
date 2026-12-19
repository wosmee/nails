// Фаза 2 миграции: grammY-скелет вебхуков четырёх ботов.
// Bot API мокается локальным http-сервером через TG_API_ROOT — тесты не ходят
// в интернет (api.telegram.org из среды недостижим, VPN выключен).
import { createServer } from "node:http";
import { describe, expect, it, beforeAll, afterAll, beforeEach } from "vitest";
import worker from "../src/index.js";
import { resetBotInfoCache, BOT_KINDS } from "../src/bots.js";
import { createDb } from "./real-sql-harness.mjs";

const TEST_BOT_INFO = { id: 1, is_bot: true, first_name: "test", username: "nailmood_test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };

let apiRoot;
let server;
let sent; // перехваченные вызовы Bot API

const SECRETS = { main: "s-main", master: "s-master", support: "s-support", receipt: "s-receipt" };

function envFor(db, extra = {}) {
  return {
    DB: db,
    TG_TEST_MODE: "true",
    TG_ADMIN_KEY: "admin-key",
    TG_WEBHOOK_SECRETS: JSON.stringify(SECRETS),
    TG_API_ROOT: apiRoot,
    TEST_MAIN_BOT_TOKEN: "1000:TESTMAIN",
    TEST_MASTER_BOT_TOKEN: "2000:TESTMASTER",
    TEST_SUPPORT_BOT_TOKEN: "3000:TESTSUPPORT",
    TEST_RECEIPT_BOT_TOKEN: "4000:TESTRECEIPT",
    ...extra,
  };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const method = req.url.split("/").pop();
      let payload; try { payload = JSON.parse(body || "{}"); } catch { payload = {}; }
      sent.push({ method, url: req.url, payload });
      const reply = (result) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true, result })); };
      if (method === "getMe") return reply(TEST_BOT_INFO);
      if (method === "sendMessage") return reply({ message_id: sent.length, chat: { id: payload.chat_id, type: "private" }, text: payload.text });
      if (method === "setWebhook") return reply(true);
      if (method === "deleteWebhook") return reply(true);
      if (method === "getWebhookInfo") return reply({ url: "", has_custom_certificate: false, pending_update_count: 3 });
      return reply(true);
    });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  apiRoot = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => server?.close());
beforeEach(() => { sent = []; resetBotInfoCache(); });

function textUpdate(updateId, tgId, text) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId, date: 1760000000,
      chat: { id: tgId, type: "private" },
      from: { id: tgId, is_bot: false, first_name: "Тест" },
      text,
      entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] : undefined,
    },
  };
}

function post(path, body, headers = {}) {
  return new Request(`https://api.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("скелет вебхуков ботов (фаза 2)", () => {
  it("отклоняет апдейт без секрета (fail-closed)", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/main", textUpdate(1, 5, "привет")), envFor(db));
    expect(res.status).toBe(401);
    expect(sent.length).toBe(0);
  });

  it("отклоняет апдейт с неверным секретом", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/main", textUpdate(1, 5, "привет"), { "X-Telegram-Bot-Api-Secret-Token": "wrong-secret" }), envFor(db));
    expect(res.status).toBe(401);
  });

  it("receipt портирован: текст от постороннего — «Нет доступа.», не эхо (порт 21.10)", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/receipt", textUpdate(10, 5, "привет мир"), { "X-Telegram-Bot-Api-Secret-Token": SECRETS.receipt }), envFor(db));
    const resText = await res.text();
    expect(res.status, resText).toBe(200);
    const send = sent.find(c => c.method === "sendMessage");
    expect(send).toBeTruthy();
    expect(send.payload.text).toBe("Нет доступа.");
  });

  // master/support портированы в фазе 4, receipt — 21.10; скелетных ботов нет.
  it("master без доступа: список заявок не отдаёт (порт фазы 4, не эхо)", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/master", textUpdate(30, 5, "привет мир"), { "X-Telegram-Bot-Api-Secret-Token": SECRETS.master }), envFor(db));
    expect(res.status).toBe(200);
    const send = sent.find(c => c.method === "sendMessage");
    expect(send.payload.text).toContain("бот рассмотрения заявок мастеров");
  });

  it("main: произвольный текст без активного диалога не получает эха (фаза 3)", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/main", textUpdate(10, 5, "привет мир"), { "X-Telegram-Bot-Api-Secret-Token": SECRETS.main }), envFor(db));
    const resText = await res.text();
    expect(res.status, resText).toBe(200);
    expect(sent.find(c => c.method === "sendMessage")).toBeFalsy();
  });

  it("receipt: /start владельца — инструкция по отправке чека", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/receipt", textUpdate(12, 7, "/start"), { "X-Telegram-Bot-Api-Secret-Token": SECRETS.receipt }), envFor(db, { ADMIN_TELEGRAM_USER_ID: "7" }));
    const resText = await res.text();
    expect(res.status, resText).toBe(200);
    const send = sent.find(c => c.method === "sendMessage");
    expect(send.payload.text).toContain("Нажми «Отправить чек»");
  });

  it("идемпотентность: повторный update_id не обрабатывается дважды", async () => {
    const db = createDb();
    const env = envFor(db);
    const h = { "X-Telegram-Bot-Api-Secret-Token": SECRETS.main };
    const first = await worker.fetch(post("/tg/main", textUpdate(20, 5, "дубль"), h), env);
    expect(first.status).toBe(200);
    const sendsAfterFirst = sent.filter(c => c.method === "sendMessage").length;
    const second = await worker.fetch(post("/tg/main", textUpdate(20, 5, "дубль"), h), env);
    expect(second.status).toBe(200);
    const body = await second.json();
    expect(body.skipped).toBe(true);
    const sendsAfterSecond = sent.filter(c => c.method === "sendMessage").length;
    expect(sendsAfterSecond).toBe(sendsAfterFirst);
  });

  it("неизвестный бот → 404", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/unknown", textUpdate(1, 5, "x"), { "X-Telegram-Bot-Api-Secret-Token": "any" }), envFor(db));
    expect(res.status).toBe(404);
  });

  it("GET на вебхук → 405", async () => {
    const db = createDb();
    const res = await worker.fetch(new Request("https://api.example/tg/main"), envFor(db));
    expect(res.status).toBe(405);
  });

  it("битый JSON апдейта → 400, не 500", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/main", "{не json", { "X-Telegram-Bot-Api-Secret-Token": SECRETS.main }), envFor(db));
    expect(res.status).toBe(400);
  });

  it("bootstrap без админ-ключа → 403 (fail-closed)", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/bootstrap", {}, { "X-Admin-Key": "wrong-key" }), envFor(db));
    expect(res.status).toBe(403);
  });

  it("bootstrap с админ-ключом ставит вебхуки всем настроенным ботам", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/bootstrap", {}, { "X-Admin-Key": "admin-key" }), envFor(db));
    const resText = await res.text();
    expect(res.status, resText).toBe(200);
    const body = JSON.parse(resText);
    expect(body.ok).toBe(true);
    expect(body.mode).toBe("test");
    const setWebhook = sent.filter(c => c.method === "setWebhook");
    expect(setWebhook.length).toBe(BOT_KINDS.length);
    for (const call of setWebhook) {
      expect(call.payload.url).toMatch(/^https:\/\/api\.example\/tg\/(main|master|support|receipt)$/);
      expect(call.payload.secret_token).toBeTruthy();
      expect(call.payload.drop_pending_updates).toBe(false);
    }
    expect(body.bots.main.username).toBe("nailmood_test_bot");
    expect(body.bots.main.pending_update_count).toBe(3);
  });

  it("bootstrap выставляет меню команд сапорт-ревью боту", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/bootstrap", {}, { "X-Admin-Key": "admin-key" }), envFor(db));
    expect(res.status).toBe(200);
    const body = await res.json();
    const calls = sent.filter(c => c.method === "setMyCommands");
    // 19.12.2026: меню есть у всех четырёх ботов (см. следующий тест).
    expect(calls.length).toBe(4);
    const supportCall = calls.find(c => c.url.includes("3000:TESTSUPPORT"));
    const commands = supportCall.payload.commands.map(item => item.command);
    for (const name of ["start", "requests", "my", "closed", "cancel", "help"]) expect(commands).toContain(name);
    expect(body.bots.support.commands).toEqual(commands.map(name => `/${name}`));
    // 19.12.2026: у каждого бота своё меню (см. следующий тест) — main не пустой.
    expect(body.bots.main.commands.length).toBeGreaterThan(0);
  });

  it("bootstrap выставляет актуальное меню команд всем ботам (19.12)", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/bootstrap", {}, { "X-Admin-Key": "admin-key" }), envFor(db));
    expect(res.status).toBe(200);
    const body = await res.json();
    const byBot = {};
    for (const call of sent.filter(c => c.method === "setMyCommands")) byBot[call.url.match(/bot(\d+):/)[1]] = call.payload.commands.map(c => c.command);
    // Клиентский бот: базовые команды, /pkg /sub в меню НЕ попадают (owner-only).
    expect(body.bots.main.commands).toEqual(["/start", "/menu", "/catalog", "/favorites", "/ideas", "/support"]);
    // Ревью-боты: свои минимальные списки.
    expect(body.bots.master.commands).toEqual(["/start", "/requests"]);
    expect(body.bots.support.commands).toEqual(["/start", "/requests", "/my", "/closed", "/cancel", "/help"]);
    expect(body.bots.receipt.commands).toEqual(["/start", "/cancel"]);
    // Каждому боту setMyCommands ушёл ровно один раз.
    expect(Object.keys(byBot).length).toBe(4);
  });

  it("teardown без админ-ключа → 403 (fail-closed)", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/teardown", {}, { "X-Admin-Key": "wrong-key" }), envFor(db));
    expect(res.status).toBe(403);
  });

  it("teardown mode=test снимает вебхуки тестовых ботов, prod-токены не трогает", async () => {
    const db = createDb();
    const env = envFor(db, { TELEGRAM_BOT_TOKEN: "9000:PRODMAIN" });
    const res = await worker.fetch(post("/tg/teardown", { mode: "test" }, { "X-Admin-Key": "admin-key" }), env);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.mode).toBe("test");
    const deletes = sent.filter(c => c.method === "deleteWebhook");
    expect(deletes.length).toBe(BOT_KINDS.length);
    // Каждый вызов — с TEST-токеном (url содержит bot<token>), прод-токен не использован.
    for (const call of deletes) {
      expect(call.url).toMatch(/bot\d+:TEST/);
      expect(call.url).not.toContain("9000:PRODMAIN");
    }
    expect(body.bots.main.deleted).toBe(true);
    // Независимое подтверждение: getWebhookInfo после deleteWebhook (мок отдаёт url:"").
    expect(body.bots.main.webhook_url_after).toBe("");
    expect(sent.some(c => c.method === "getWebhookInfo")).toBe(true);
  });

  it("teardown mode=prod снимает вебхуки прод-ботов (механизм отката)", async () => {
    const db = createDb();
    const env = envFor(db, {
      TELEGRAM_BOT_TOKEN: "9000:PRODMAIN",
      MASTER_REVIEW_BOT_TOKEN: "9001:PRODMASTER",
      SUPPORT_REVIEW_BOT_TOKEN: "9002:PRODSUPPORT",
      RECEIPT_BOT_TOKEN: "9003:PRODRECEIPT",
    });
    const res = await worker.fetch(post("/tg/teardown", { mode: "prod" }, { "X-Admin-Key": "admin-key" }), env);
    const body = await res.json();
    expect(body.mode).toBe("prod");
    const deletes = sent.filter(c => c.method === "deleteWebhook");
    expect(deletes.length).toBe(BOT_KINDS.length);
    for (const call of deletes) expect(call.url).toMatch(/bot900\d:PROD/);
  });

  it("teardown по умолчанию (пустое тело) — режим test", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/teardown", "", { "X-Admin-Key": "admin-key" }), envFor(db));
    const body = await res.json();
    expect(body.mode).toBe("test");
  });

  it("refresh-menu без админ-ключа → 403 (fail-closed)", async () => {
    const db = createDb();
    const res = await worker.fetch(post("/tg/refresh-menu", {}, { "X-Admin-Key": "wrong-key" }), envFor(db));
    expect(res.status).toBe(403);
    expect(sent.some(c => c.method === "sendMessage")).toBe(false);
  });

  it("refresh-menu шлёт свежее меню с актуальным URL витрины и обновляет bot_menu_messages", async () => {
    const db = createDb();
    const env = envFor(db, { ADMIN_TELEGRAM_USER_ID: "673947355" });
    const res = await worker.fetch(post("/tg/refresh-menu", {}, { "X-Admin-Key": "admin-key" }), env);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.user_id).toBe(673947355);
    expect(body.url).toMatch(/^https:\/\/nailmood\.pages\.dev\/\?v=[0-9a-f]{12}$/);
    const send = sent.find(c => c.method === "sendMessage");
    expect(send).toBeTruthy();
    expect(send.payload.chat_id).toBe(673947355);
    const keyboard = send.payload.reply_markup.inline_keyboard;
    expect(keyboard[0]).toEqual([{ text: "🌐 Открыть сайт", web_app: { url: body.url } }]);
    // Сохранённая ссылка на меню нужна будущим refreshUserMenu (смена роли).
    const saved = await db.prepare("SELECT user_id, chat_id, message_id FROM bot_menu_messages WHERE user_id=?").bind(673947355).first();
    expect(saved).not.toBeNull();
    expect(saved.message_id).toBeGreaterThan(0);
    expect(saved.chat_id).toBe(673947355);
  });

  it("bootstrap пропускает ботов без токена", async () => {
    const db = createDb();
    // Убираем токен receipt: бот должен быть пропущен, остальные поставлены.
    const res = await worker.fetch(post("/tg/bootstrap", {}, { "X-Admin-Key": "admin-key" }), envFor(db, { TEST_RECEIPT_BOT_TOKEN: "" }));
    const body = await res.json();
    expect(body.bots.receipt.skipped).toBe("нет токена");
    const setWebhook = sent.filter(c => c.method === "setWebhook");
    expect(setWebhook.length).toBe(3);
  });
});
