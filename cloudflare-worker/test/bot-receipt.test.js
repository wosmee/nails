// Порт receipt-бота (src/bot-receipt.js) на реальном SQL-харнесе и моке Bot API
// (локальный http-сервер через TG_API_ROOT, паттерн фаз 2–4).
// api.telegram.org из среды недостижим — всё только через mock.
import { createServer } from "node:http";
import { describe, expect, it, beforeAll, afterAll, beforeEach } from "vitest";
import worker from "../src/index.js";
import { resetBotInfoCache } from "../src/bots.js";
import { createDb } from "./real-sql-harness.mjs";

const TEST_BOT_INFO = { id: 1, is_bot: true, first_name: "test", username: "nailmood_receipt_test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };
const SECRETS = { main: "s-main", master: "s-master", support: "s-support", receipt: "s-receipt" };
const OWNER_ID = 111;
const CLIENT_ID = 777;

let apiRoot;
let server;
let sent;
let messageId = 100;

const PDF_BYTES = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]); // %PDF-1.4

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const parts = req.url.split("/");
      const method = parts[parts.length - 1];
      let payload = {};
      try {
        payload = JSON.parse(raw.toString("utf8") || "{}");
      } catch {
        // multipart (InputFile): grammY web-сборка пишет content-disposition
        // без пробелов и в нижнем регистре (урок §50).
        payload = { __multipart: true };
        const text = raw.toString("utf8");
        const fieldRe = /content-disposition:\s*form-data;\s*name="([^"]+)"[^]*?\r\n\r\n([\s\S]*?)\r\n--/gi;
        let match;
        while ((match = fieldRe.exec(text)) !== null) payload[match[1]] = match[2];
      }
      sent.push({ method, url: req.url, payload });
      const reply = (result, status = 200) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: status === 200, result }));
      };
      const message = (chatId, extra = {}) => ({
        message_id: ++messageId, chat: { id: chatId, type: "private" }, date: 1760000000, ...extra,
      });
      if (req.method === "GET" && parts[1] === "file") {
        res.setHeader("content-type", "application/octet-stream");
        res.end(Buffer.from(PDF_BYTES));
        return;
      }
      if (method === "getMe") return reply(TEST_BOT_INFO);
      if (method === "sendMessage") return reply(message(payload.chat_id, { text: payload.text }));
      if (method === "sendDocument") return reply(message(payload.chat_id, { document: { file_id: "d1" } }));
      if (method === "sendPhoto") return reply(message(payload.chat_id, { photo: [{ file_id: "p1" }] }));
      if (method === "answerCallbackQuery" || method === "deleteMessage") return reply(true);
      if (method === "getFile") return reply({ file_id: payload.file_id, file_unique_id: "u1", file_size: 8, file_path: `docs/${payload.file_id}.bin` });
      return reply(true);
    });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  apiRoot = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => server?.close());
beforeEach(() => { sent = []; messageId = 100; resetBotInfoCache(); });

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
    ADMIN_TELEGRAM_USER_ID: String(OWNER_ID),
    ...extra,
  };
}

const OWNER = { id: OWNER_ID, is_bot: false, first_name: "Владелец" };
const CLIENT = { id: CLIENT_ID, is_bot: false, first_name: "Клиентка", username: "client" };
const STRANGER = { id: 999, is_bot: false, first_name: "Чужой" };

function post(db, update, env) {
  return worker.fetch(new Request("https://api.example/tg/receipt", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": SECRETS.receipt },
    body: JSON.stringify(update),
  }), env || envFor(db));
}

function messageUpdate(updateId, user, messagePart) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId, date: 1760000000,
      chat: { id: user.id, type: "private" },
      from: user, ...messagePart,
    },
  };
}

function textUpdate(updateId, user, text) {
  const update = messageUpdate(updateId, user, { text });
  if (text.startsWith("/")) {
    update.message.entities = [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }];
  }
  return update;
}

function documentUpdate(updateId, user, fileId = "doc1", fileName = "чек.pdf") {
  return messageUpdate(updateId, user, { document: { file_id: fileId, file_name: fileName, file_size: 8 } });
}

function photoUpdate(updateId, user, fileId = "ph1") {
  return messageUpdate(updateId, user, { photo: [{ file_id: fileId, width: 100, height: 100 }, { file_id: fileId, width: 800, height: 800 }] });
}

function callbackUpdate(updateId, user, data) {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb${updateId}`, from: user, data,
      chat_instance: "ci",
      message: { message_id: updateId, date: 1760000000, chat: { id: user.id, type: "private" }, from: { id: 1, is_bot: true, first_name: "bot" } },
    },
  };
}

const sends = method => sent.filter(c => c.method === method);
const lastSend = method => sends(method)[sends(method).length - 1];
const sendsTo = (method, tokenPart) => sent.filter(c => c.method === method && c.url.includes(tokenPart));

// Заказы/чеки: payment_receipts ссылается на orders и users (FK в харнессе ON).
async function seedOrder(db, { orderId = "order-1", telegramId = CLIENT_ID, status = "pending" } = {}) {
  await db.prepare("INSERT OR IGNORE INTO users (id,telegram_id) VALUES (?,?)").bind(`u-${telegramId}`, String(telegramId)).run();
  await db.prepare(
    "INSERT INTO orders (id,user_id,product_type,product_name,amount_minor,currency,provider,status) VALUES (?,?,?,?,?,?,?,'paid')"
  ).bind(orderId, `u-${telegramId}`, "package", "Старт", 49000, "RUB", "yookassa").run();
  await db.prepare(
    "INSERT INTO payment_receipts (order_id,user_id,status) VALUES (?,?,?)"
  ).bind(orderId, `u-${telegramId}`, status).run();
}

async function receiptStatus(db, orderId = "order-1") {
  const row = await db.prepare("SELECT status,sent_at FROM payment_receipts WHERE order_id=?").bind(orderId).first();
  return row;
}

async function ownerState(db) {
  const row = await db.prepare("SELECT state_json FROM bot_states WHERE bot='receipt' AND user_id=?").bind(OWNER_ID).first();
  return row ? JSON.parse(row.state_json) : null;
}

describe("receipt-бот (порт app/receipt_bot.py)", () => {
  it("/start владельца: инструкция", async () => {
    const db = createDb();
    const res = await post(db, textUpdate(4001, OWNER, "/start"));
    expect(res.status).toBe(200);
    expect(lastSend("sendMessage").payload.text).toContain("Нажми «Отправить чек»");
  });

  it("/start чужого: «Нет доступа.»", async () => {
    const db = createDb();
    await post(db, textUpdate(4002, STRANGER, "/start"));
    expect(lastSend("sendMessage").payload.text).toBe("Нет доступа.");
  });

  it("кнопка «Отправить чек»: состояние receipt_order_id записано ДО приглашения", async () => {
    const db = createDb();
    await seedOrder(db, { orderId: "order-2" });
    const res = await post(db, callbackUpdate(4010, OWNER, "receipt:send:order-2"));
    expect(res.status).toBe(200);
    const state = await ownerState(db);
    expect(state.receiptOrderId).toBe("order-2");
    expect(lastSend("sendMessage").payload.text).toContain("PDF, фото или ссылку");
    expect(sends("answerCallbackQuery").length).toBe(1);
    // Один answer без alert на успешной ветке (F-N1-12).
    expect(sends("answerCallbackQuery")[0].payload.show_alert).toBeUndefined();
  });

  it("кнопка по неизвестному заказу: alert, состояние не записано", async () => {
    const db = createDb();
    await post(db, callbackUpdate(4011, OWNER, "receipt:send:no-such"));
    const answer = sends("answerCallbackQuery")[0];
    expect(answer.payload.show_alert).toBe(true);
    expect(answer.payload.text).toContain("receipt not found");
    expect(await ownerState(db)).toBeNull();
  });

  it("кнопка по уже отправленному чеку: alert «Чек уже отправлен»", async () => {
    const db = createDb();
    await seedOrder(db, { orderId: "order-3", status: "sent" });
    await post(db, callbackUpdate(4012, OWNER, "receipt:send:order-3"));
    const answer = sends("answerCallbackQuery")[0];
    expect(answer.payload.show_alert).toBe(true);
    expect(answer.payload.text).toContain("уже отправлен");
  });

  it("кнопка от чужого: alert «Нет доступа.»", async () => {
    const db = createDb();
    await seedOrder(db, { orderId: "order-4" });
    await post(db, callbackUpdate(4013, STRANGER, "receipt:send:order-4"));
    const answer = sends("answerCallbackQuery")[0];
    expect(answer.payload.show_alert).toBe(true);
    expect(answer.payload.text).toBe("Нет доступа.");
  });

  it("полный цикл PDF: getFile токеном receipt-бота, доставка токеном основного, status=sent", async () => {
    const db = createDb();
    await seedOrder(db, { orderId: "order-5" });
    const env = envFor(db);
    await post(db, callbackUpdate(4020, OWNER, "receipt:send:order-5"), env);
    sent = [];
    const res = await post(db, documentUpdate(4021, OWNER, "doc-5", "чек-заказ5.pdf"), env);
    expect(res.status).toBe(200);
    // Скачивание — токеном receipt-бота (4000:TESTRECEIPT).
    expect(sendsTo("getFile", "4000:TESTRECEIPT").length).toBe(1);
    // Доставка клиентке — токеном ОСНОВНОГО бота, chat_id клиентки, caption.
    const delivery = sendsTo("sendDocument", "1000:TESTMAIN")[0];
    expect(delivery).toBeTruthy();
    expect(delivery.payload.chat_id).toBe(String(CLIENT_ID));
    expect(delivery.payload.caption).toBe("Ваш электронный чек.");
    // multipart-харнес отдаёт содержимое поля: клиентке ушли байты PDF.
    expect(delivery.payload.document).toBe("%PDF-1.4");
    // Статус чека — sent, sent_at проставлен.
    const row = await receiptStatus(db, "order-5");
    expect(row.status).toBe("sent");
    expect(row.sent_at).toBeTruthy();
    // Подтверждение владельцу, состояние очищено.
    expect(lastSend("sendMessage").payload.text).toContain("Чек отправлен клиентке");
    expect((await ownerState(db)).receiptOrderId).toBeUndefined();
  });

  it("фото чека: sendPhoto токеном основного бота", async () => {
    const db = createDb();
    await seedOrder(db, { orderId: "order-6" });
    const env = envFor(db);
    await post(db, callbackUpdate(4030, OWNER, "receipt:send:order-6"), env);
    sent = [];
    await post(db, photoUpdate(4031, OWNER), env);
    const delivery = sendsTo("sendPhoto", "1000:TESTMAIN")[0];
    expect(delivery).toBeTruthy();
    expect(delivery.payload.chat_id).toBe(String(CLIENT_ID));
    expect((await receiptStatus(db, "order-6")).status).toBe("sent");
  });

  it("ссылка: sendMessage «Ваш электронный чек: <url>»", async () => {
    const db = createDb();
    await seedOrder(db, { orderId: "order-7" });
    const env = envFor(db);
    await post(db, callbackUpdate(4040, OWNER, "receipt:send:order-7"), env);
    sent = [];
    await post(db, textUpdate(4041, OWNER, "https://ofd.ru/receipt/123"), env);
    const delivery = sendsTo("sendMessage", "1000:TESTMAIN")[0];
    expect(delivery.payload.chat_id).toBe(CLIENT_ID);
    expect(delivery.payload.text).toBe("Ваш электронный чек: https://ofd.ru/receipt/123");
    expect((await receiptStatus(db, "order-7")).status).toBe("sent");
  });

  it("текст не-ссылка: подсказка, заказ остаётся pending, состояние сохранено", async () => {
    const db = createDb();
    await seedOrder(db, { orderId: "order-8" });
    const env = envFor(db);
    await post(db, callbackUpdate(4050, OWNER, "receipt:send:order-8"), env);
    sent = [];
    await post(db, textUpdate(4051, OWNER, "привет, это не чек"), env);
    expect(lastSend("sendMessage").payload.text).toContain("PDF, фото или ссылку");
    expect((await receiptStatus(db, "order-8")).status).toBe("pending");
    expect((await ownerState(db)).receiptOrderId).toBe("order-8");
    // Ничего не ушло клиентке.
    expect(sendsTo("sendMessage", "1000:TESTMAIN").length).toBe(0);
  });

  it("текст без активного заказа игнорируется", async () => {
    const db = createDb();
    await seedOrder(db, { orderId: "order-9" });
    await post(db, textUpdate(4060, OWNER, "случайный текст"), envFor(db));
    expect(sends("sendMessage").length).toBe(0);
  });

  it("/cancel: состояние очищено, заказ остаётся pending", async () => {
    const db = createDb();
    await seedOrder(db, { orderId: "order-10" });
    const env = envFor(db);
    await post(db, callbackUpdate(4070, OWNER, "receipt:send:order-10"), env);
    await post(db, textUpdate(4071, OWNER, "/cancel"), env);
    expect(lastSend("sendMessage").payload.text).toContain("отменена");
    expect((await ownerState(db)).receiptOrderId).toBeUndefined();
    expect((await receiptStatus(db, "order-10")).status).toBe("pending");
  });

  it("гонка: второй клик по кнопке после отправки — alert «уже отправлен»", async () => {
    const db = createDb();
    await seedOrder(db, { orderId: "order-11" });
    const env = envFor(db);
    await post(db, callbackUpdate(4080, OWNER, "receipt:send:order-11"), env);
    await post(db, documentUpdate(4081, OWNER, "doc-11"), env);
    sent = [];
    await post(db, callbackUpdate(4082, OWNER, "receipt:send:order-11"), env);
    const answer = sends("answerCallbackQuery")[0];
    expect(answer.payload.show_alert).toBe(true);
    expect(answer.payload.text).toContain("уже отправлен");
  });

  it("сбой доставки (нет файла): заказ остаётся pending, честный текст владельцу", async () => {
    const db = createDb();
    await seedOrder(db, { orderId: "order-12" });
    // apiRoot с getFile 500 — отдельный сервер не заводим: ломаем путь через
    // file_id и stub-сервер отвечает file_path, но скачивание падает статусом.
    const env = envFor(db, { FETCH: async (url, options) => {
      if (String(url).includes("/file/bot")) return new Response("gone", { status: 404 });
      return fetch(url, options);
    } });
    await post(db, callbackUpdate(4090, OWNER, "receipt:send:order-12"), env);
    sent = [];
    await post(db, documentUpdate(4091, OWNER, "doc-12"), env);
    expect((await receiptStatus(db, "order-12")).status).toBe("pending");
    // Текст — ветка «Не удалось доставить» (состояние сохранено для повтора).
    expect(lastSend("sendMessage").payload.text).toContain("Не удалось доставить чек");
    expect((await ownerState(db)).receiptOrderId).toBe("order-12");
  });

  it("идемпотентность вебхука: повторный update_id skipped", async () => {
    const db = createDb();
    await seedOrder(db, { orderId: "order-13" });
    const env = envFor(db);
    await post(db, callbackUpdate(4100, OWNER, "receipt:send:order-13"), env);
    sent = [];
    const res = await post(db, callbackUpdate(4100, OWNER, "receipt:send:order-13"), env);
    expect((await res.json()).skipped).toBe(true);
    expect(sends("sendMessage").length).toBe(0);
  });
});
