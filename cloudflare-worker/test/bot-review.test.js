// Фаза 4 миграции: ревью-боты (src/bot-review.js) на реальном SQL-харнесе и
// моке Bot API (локальный http-сервер через TG_API_ROOT, паттерн фаз 2–3).
// api.telegram.org из среды недостижим — всё только через mock.
import { createServer } from "node:http";
import { describe, expect, it, beforeAll, afterAll, beforeEach } from "vitest";
import worker from "../src/index.js";
import { resetBotInfoCache } from "../src/bots.js";
import { createDb } from "./real-sql-harness.mjs";

const TEST_BOT_INFO = { id: 1, is_bot: true, first_name: "test", username: "nailmood_test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };
const SECRETS = { main: "s-main", master: "s-master", support: "s-support", receipt: "s-receipt" };
const OWNER_ID = 111;
const USER_ID = 777;
const ADMIN2_ID = 888; // второй модератор (администратор) для проверок taken_by

let apiRoot;
let server;
let sent;
let messageId = 100;

const JPEG_BYTES = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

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
        // multipart (InputFile): вытаскиваем текстовые поля (паттерн фазы 3,
        // grammY web-сборка пишет content-disposition без пробелов).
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
        res.end(Buffer.from(JPEG_BYTES));
        return;
      }
      if (method === "getMe") return reply(TEST_BOT_INFO);
      if (method === "sendMessage") return reply(message(payload.chat_id, { text: payload.text }));
      if (method === "editMessageText") return reply(message(payload.chat_id, { text: payload.text }));
      if (method === "sendPhoto") return reply(message(payload.chat_id, { photo: [{ file_id: "p1" }] }));
      if (method === "sendVideoNote") return reply(message(payload.chat_id, { video_note: { file_id: "v1" } }));
      if (method === "answerCallbackQuery" || method === "deleteMessage") return reply(true);
      if (method === "getFile") return reply({ file_id: payload.file_id, file_unique_id: "u1", file_size: 10, file_path: `f/${payload.file_id}.bin` });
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
    ADMIN_TELEGRAM_USER_ID: String(OWNER_ID),
    ...extra,
  };
}

const OWNER = { id: OWNER_ID, is_bot: false, first_name: "Владелец" };
const USER = { id: USER_ID, is_bot: false, first_name: "Тест", username: "tester" };
const ADMIN2 = { id: ADMIN2_ID, is_bot: false, first_name: "Админ" };

function post(db, kind, update, env) {
  return worker.fetch(new Request(`https://api.example/tg/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": SECRETS[kind] },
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

function callbackUpdate(updateId, user, data, messageExtra = {}) {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb${updateId}`, from: user, data,
      chat_instance: "ci",
      message: { message_id: updateId, date: 1760000000, chat: { id: user.id, type: "private" }, from: { id: 1, is_bot: true, first_name: "bot" }, ...messageExtra },
    },
  };
}

const sends = method => sent.filter(c => c.method === method);
const lastSend = method => sends(method)[sends(method).length - 1];
// Вызовы, ушедшие конкретному боту (по токену в URL).
const sendsTo = (method, tokenPart) => sent.filter(c => c.method === method && c.url.includes(tokenPart));

async function seedMasterRequest(db, { id, userId = USER_ID, status = "ожидает", videoFileId = "vid1" } = {}) {
  await db.prepare(
    "INSERT INTO master_requests (id,user_id,username,display_name,video_file_id,gesture,status,video_path) VALUES (?,?,?,'Тест',?,?,?,'')"
  ).bind(id, userId, "tester", videoFileId, "👍", status).run();
  return db.prepare("SELECT * FROM master_requests WHERE id=?").bind(id).first();
}

async function seedSupportRequest(db, { id, userId = USER_ID, status = "ожидает", text = "не работает фильтр", category = "catalog", attachmentPath = "", takenBy = null, reviewedBy = null, reviewedAt = null, replyText = "" } = {}) {
  await db.prepare(
    "INSERT INTO bot_support_requests (id,user_id,username,display_name,text,category,status,attachment_path,taken_by,reviewed_by,reviewed_at,reply_text) VALUES (?,?,?,'Тест',?,?,?,?,?,?,?,?)"
  ).bind(id, userId, "tester", text, category, status, attachmentPath, takenBy, reviewedBy, reviewedAt, replyText).run();
  return db.prepare("SELECT * FROM bot_support_requests WHERE id=?").bind(id).first();
}

async function seedAdminRole(db, telegramId, role = "администратор") {
  await db.prepare("INSERT INTO user_roles (telegram_id,role) VALUES (?,?)").bind(telegramId, role).run();
}

// ---------- мастер-ревью ----------

describe("мастер-ревью бот (фаза 4)", () => {
  it("/requests владельца: видео + текст + кнопки подтверждения", async () => {
    const db = createDb();
    const row = await seedMasterRequest(db, { id: 1 });
    const res = await post(db, "master", textUpdate(2001, OWNER, "/requests"));
    const resText = await res.text();
    expect(res.status, resText).toBe(200);
    // Видео перезалито байтами через токен мастер-бота (multipart).
    expect(sendsTo("sendVideoNote", "2000:TESTMASTER").length).toBe(1);
    const msg = sendsTo("sendMessage", "2000:TESTMASTER")[0];
    expect(msg.payload.text).toContain(`Заявка мастера #${row.id}`);
    expect(msg.payload.text).toContain("Жест: 👍");
    expect(msg.payload.reply_markup.inline_keyboard[0].map(b => b.callback_data))
      .toEqual([`master:approve:${row.id}`, `master:reject:${row.id}`]);
  });

  it("обычный пользователь: нет доступа к заявкам", async () => {
    const db = createDb();
    await seedMasterRequest(db, { id: 2 });
    await post(db, "master", textUpdate(2005, USER, "/requests"));
    expect(lastSend("sendMessage").payload.text).toContain("нет доступа");
    expect(sends("sendVideoNote").length).toBe(0);
  });

  it("пустой список: «Нет заявок»", async () => {
    const db = createDb();
    await post(db, "master", textUpdate(2008, OWNER, "/start"));
    expect(lastSend("sendMessage").payload.text).toContain("Нет заявок, ожидающих рассмотрения");
  });

  it("одобрение: роль master в user_roles И users.role, уведомление через основной бот (end-to-end без /internal)", async () => {
    const db = createDb();
    await seedMasterRequest(db, { id: 3 });
    const res = await post(db, "master", callbackUpdate(2010, OWNER, "master:approve:3"));
    expect(res.status).toBe(200);
    // Статус заявки.
    const row = await db.prepare("SELECT * FROM master_requests WHERE id=3").first();
    expect(row.status).toBe("одобрено");
    expect(row.reviewed_by).toBe(OWNER_ID);
    expect(row.reviewed_at).toBeTruthy();
    // Роль мастера — обе таблицы напрямую (приёмка плана фазы 4).
    const roleRow = await db.prepare("SELECT role FROM user_roles WHERE telegram_id=?").bind(USER_ID).first();
    expect(roleRow.role).toBe("мастер");
    const siteRow = await db.prepare("SELECT role FROM users WHERE telegram_id=?").bind(String(USER_ID)).first();
    expect(siteRow.role).toBe("master");
    // Уведомление пользователю ушло токеном ОСНОВНОГО бота.
    const notify = sendsTo("sendMessage", "1000:TESTMAIN")[0];
    expect(notify).toBeTruthy();
    expect(notify.payload.chat_id).toBe(USER_ID);
    expect(notify.payload.text).toContain("теперь ты мастер");
    // Ответ на callback + правка сообщения модератора.
    expect(sends("answerCallbackQuery").length).toBe(1);
    expect(lastSend("editMessageText").payload.text).toContain("Заявка #3 подтверждена");
  });

  it("отклонение: статус, роль НЕ выдаётся, уведомление об отказе", async () => {
    const db = createDb();
    await seedMasterRequest(db, { id: 4 });
    await post(db, "master", callbackUpdate(2020, OWNER, "master:reject:4"));
    const row = await db.prepare("SELECT * FROM master_requests WHERE id=4").first();
    expect(row.status).toBe("отклонено");
    expect(await db.prepare("SELECT 1 FROM user_roles WHERE telegram_id=?").bind(USER_ID).first()).toBeFalsy();
    const notify = sendsTo("sendMessage", "1000:TESTMAIN")[0];
    expect(notify.payload.text).toContain("отклонена");
    expect(lastSend("editMessageText").payload.text).toContain("Заявка #4 отклонена");
  });

  it("повторное рассмотрение: alert «Заявка уже рассмотрена», статус не меняется", async () => {
    const db = createDb();
    await seedMasterRequest(db, { id: 5, status: "одобрено" });
    await post(db, "master", callbackUpdate(2030, OWNER, "master:approve:5"));
    const answer = sends("answerCallbackQuery")[0];
    expect(answer.payload.show_alert).toBe(true);
    expect(answer.payload.text).toContain("уже рассмотрена");
    expect(sends("editMessageText").length).toBe(0);
  });

  it("одобрение пользователем без права: alert, заявка не тронута", async () => {
    const db = createDb();
    await seedMasterRequest(db, { id: 6 });
    await post(db, "master", callbackUpdate(2040, USER, "master:approve:6"));
    const answer = sends("answerCallbackQuery")[0];
    expect(answer.payload.show_alert).toBe(true);
    expect(answer.payload.text).toContain("только владелец или администратор");
    const row = await db.prepare("SELECT status FROM master_requests WHERE id=6").first();
    expect(row.status).toBe("ожидает");
  });

  it("администратор (не владелец) тоже может одобрить", async () => {
    const db = createDb();
    await seedMasterRequest(db, { id: 7 });
    await seedAdminRole(db, ADMIN2_ID);
    await post(db, "master", callbackUpdate(2050, ADMIN2, "master:approve:7"));
    const row = await db.prepare("SELECT status,reviewed_by FROM master_requests WHERE id=7").first();
    expect(row.status).toBe("одобрено");
    expect(row.reviewed_by).toBe(ADMIN2_ID);
  });

  it("недоступное видео: заявка всё равно показана текстом с предупреждением", async () => {
    const db = createDb();
    await seedMasterRequest(db, { id: 8, videoFileId: "" });
    await post(db, "master", textUpdate(2060, OWNER, "/requests"));
    const texts = sendsTo("sendMessage", "2000:TESTMASTER").map(c => c.payload.text);
    expect(texts.some(t => t.includes("Видео этой заявки недоступно"))).toBe(true);
    expect(texts.some(t => t.includes("Заявка мастера #8"))).toBe(true);
  });
});

// ---------- сапорт-ревью ----------

describe("сапорт-ревью бот (фаза 4)", () => {
  it("/requests владельца: страница-список с пагинацией и кнопками «Взять»", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 11, attachmentPath: "tg:ph-abc" });
    const res = await post(db, "support", textUpdate(3001, OWNER, "/requests"));
    expect(res.status).toBe(200);
    const msg = sendsTo("sendMessage", "3000:TESTSUPPORT")[0];
    expect(msg.payload.text).toContain("Открытые обращения");
    expect(msg.payload.text).toContain("Всего: 1");
    expect(msg.payload.text).toContain("#11");
    expect(msg.payload.reply_markup.inline_keyboard[0][0].callback_data).toBe("support:take:11");
  });

  it("в работе: /my список моих, кнопка «Ответить»", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 12, status: "в работе", takenBy: OWNER_ID });
    await post(db, "support", textUpdate(3005, OWNER, "/my"));
    const msg = lastSend("sendMessage");
    expect(msg.payload.text).toContain("в работе");
    expect(msg.payload.reply_markup.inline_keyboard[0][0].callback_data).toBe("support:reply:12");
  });

  it("обычный пользователь: нет доступа", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 13 });
    await post(db, "support", textUpdate(3008, USER, "/requests"));
    expect(lastSend("sendMessage").payload.text).toContain("нет доступа");
  });

  it("take: статус «в работе», taken_by, сообщение отредактировано", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 14 });
    await post(db, "support", callbackUpdate(3010, OWNER, "support:take:14"));
    const row = await db.prepare("SELECT * FROM bot_support_requests WHERE id=14").first();
    expect(row.status).toBe("в работе");
    expect(row.taken_by).toBe(OWNER_ID);
    expect(row.taken_at).toBeTruthy();
    const edit = lastSend("editMessageText");
    expect(edit.payload.text).toContain("Статус: в работе");
    expect(edit.payload.reply_markup.inline_keyboard[0][0].callback_data).toBe("support:reply:14");
  });

  it("повторный take: alert «уже взято в работу»", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 15, status: "в работе" });
    await post(db, "support", callbackUpdate(3020, OWNER, "support:take:15"));
    const answer = sends("answerCallbackQuery")[0];
    expect(answer.payload.show_alert).toBe(true);
    expect(answer.payload.text).toContain("уже взято в работу");
  });

  it("полный цикл ответа: reply → приглашение → текст → закрыто + уведомление пользователю", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 16 });
    const env = envFor(db);
    await post(db, "support", callbackUpdate(3030, OWNER, "support:take:16"), env);
    sent = [];
    await post(db, "support", callbackUpdate(3031, OWNER, "support:reply:16"), env);
    // Состояние записано ДО приглашения (урок §38: гонка клика).
    const state = await db.prepare("SELECT state_json FROM bot_states WHERE bot='support' AND user_id=?").bind(OWNER_ID).first();
    expect(JSON.parse(state.state_json).supportReplyId).toBe(16);
    expect(lastSend("sendMessage").payload.text).toContain("Отправь одним сообщением ответ");
    sent = [];
    await post(db, "support", textUpdate(3032, OWNER, "Починили фильтр, попробуй ещё раз"), env);
    const row = await db.prepare("SELECT * FROM bot_support_requests WHERE id=16").first();
    expect(row.status).toBe("закрыто");
    expect(row.reply_text).toBe("Починили фильтр, попробуй ещё раз");
    expect(row.reviewed_by).toBe(OWNER_ID);
    // Пользователь уведомлён через основной бот.
    const notify = sendsTo("sendMessage", "1000:TESTMAIN")[0];
    expect(notify.payload.chat_id).toBe(USER_ID);
    expect(notify.payload.text).toContain("Починили фильтр");
    // Подтверждение модератору, состояние очищено.
    expect(lastSend("sendMessage").payload.text).toContain("обращение #16 закрыто");
    const stateAfter = await db.prepare("SELECT state_json FROM bot_states WHERE bot='support' AND user_id=?").bind(OWNER_ID).first();
    expect(JSON.parse(stateAfter.state_json).supportReplyId).toBeUndefined();
  });

  it("текст без активного ответа игнорируется (обращение не закрывается)", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 17, status: "в работе" });
    await post(db, "support", textUpdate(3040, OWNER, "просто заметка"));
    const row = await db.prepare("SELECT status FROM bot_support_requests WHERE id=17").first();
    expect(row.status).toBe("в работе");
    expect(sends("sendMessage").length).toBe(0);
  });

  it("/cancel: ответ отменён, обращение осталось в работе", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 18, status: "в работе" });
    const env = envFor(db);
    await post(db, "support", callbackUpdate(3050, OWNER, "support:reply:18"), env);
    await post(db, "support", textUpdate(3051, OWNER, "/cancel"), env);
    expect(lastSend("sendMessage").payload.text).toContain("отменён");
    const row = await db.prepare("SELECT status FROM bot_support_requests WHERE id=18").first();
    expect(row.status).toBe("в работе");
    const state = await db.prepare("SELECT state_json FROM bot_states WHERE bot='support' AND user_id=?").bind(OWNER_ID).first();
    expect(JSON.parse(state.state_json).supportReplyId).toBeUndefined();
    // Текст после отмены не закрывает обращение.
    sent = [];
    await post(db, "support", textUpdate(3052, OWNER, "случайный текст"), env);
    expect((await db.prepare("SELECT status FROM bot_support_requests WHERE id=18").first()).status).toBe("в работе");
    expect(sends("sendMessage").length).toBe(0);
  });

  it("второй активный ответ блокируется alert'ом с id текущего", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 19, status: "в работе" });
    await seedSupportRequest(db, { id: 20, status: "в работе" });
    const env = envFor(db);
    await post(db, "support", callbackUpdate(3060, OWNER, "support:reply:19"), env);
    sent = [];
    await post(db, "support", callbackUpdate(3061, OWNER, "support:reply:20"), env);
    const answer = sends("answerCallbackQuery")[0];
    expect(answer.payload.show_alert).toBe(true);
    expect(answer.payload.text).toContain("#19");
    const state = await db.prepare("SELECT state_json FROM bot_states WHERE bot='support' AND user_id=?").bind(OWNER_ID).first();
    expect(JSON.parse(state.state_json).supportReplyId).toBe(19);
  });

  it("ответить может только взявший в работу: другой модератор получает ошибку, статус не меняется", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 21 });
    await seedAdminRole(db, ADMIN2_ID);
    const env = envFor(db);
    // Владелец берёт в работу; второй админ пробует ответить напрямую.
    await post(db, "support", callbackUpdate(3070, OWNER, "support:take:21"), env);
    await post(db, "support", callbackUpdate(3071, ADMIN2, "support:reply:21"), env);
    await post(db, "support", textUpdate(3072, ADMIN2, "мой ответ"), env);
    expect(sendsTo("sendMessage", "3000:TESTSUPPORT").some(c => String(c.payload.text).includes("только взявший его в работу"))).toBe(true);
    const row = await db.prepare("SELECT status FROM bot_support_requests WHERE id=21").first();
    expect(row.status).toBe("в работе");
  });

  it("пустой ответ: «Нужен текст ответа», обращение не закрыто", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 22 });
    const env = envFor(db);
    await post(db, "support", callbackUpdate(3080, OWNER, "support:take:22"), env);
    await post(db, "support", callbackUpdate(3081, OWNER, "support:reply:22"), env);
    await post(db, "support", textUpdate(3082, OWNER, "   "), env);
    expect(sendsTo("sendMessage", "3000:TESTSUPPORT").some(c => String(c.payload.text).includes("Нужен текст ответа"))).toBe(true);
    const row = await db.prepare("SELECT status FROM bot_support_requests WHERE id=22").first();
    expect(row.status).toBe("в работе");
  });

  // Регрессия живой приёмки 26.10 (баг 1): «Ответить и закрыть» на старом
  // сообщении УЖЕ закрытого обращения не должен ставить тупиковый
  // supportReplyId, который затем блокирует ответ на живое обращение.
  it("reply на уже закрытое обращение: alert, состояние не ставится, другое обращение доступно", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 26, status: "закрыто", takenBy: OWNER_ID });
    await seedSupportRequest(db, { id: 27, status: "в работе", takenBy: OWNER_ID });
    const env = envFor(db);
    // Нажатие «Ответить и закрыть» на старом сообщении закрытой #26.
    await post(db, "support", callbackUpdate(3090, OWNER, "support:reply:26"), env);
    const answer = sends("answerCallbackQuery").find(c => c.payload.show_alert);
    expect(answer?.payload.text).toContain("уже закрыто");
    // Состоя НЕ перезаписано — ответ на живую #27 доступен сразу.
    await post(db, "support", callbackUpdate(3091, OWNER, "support:reply:27"), env);
    await post(db, "support", textUpdate(3092, OWNER, "ответ на 27"), env);
    expect(sendsTo("sendMessage", "3000:TESTSUPPORT").some(c => String(c.payload.text).includes("обращение #27 закрыто"))).toBe(true);
    expect((await db.prepare("SELECT status FROM bot_support_requests WHERE id=27").first()).status).toBe("закрыто");
  });

  // Регрессия бага 1, вторая половина: тупиковое состояние (если всё же
  // случилось) сбрасывается при ошибке закрытия и не блокирует работу.
  it("текст в тупиковое закрытое обращение: ошибка + сброс состояния, живое обращение после этого доступно", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 30, status: "закрыто", takenBy: OWNER_ID });
    await seedSupportRequest(db, { id: 31, status: "в работе", takenBy: OWNER_ID });
    const env = envFor(db);
    // Сымитированное тупиковое состояние (мог поставить старый код).
    await db.prepare(
      "INSERT INTO bot_states (bot,user_id,state_json) VALUES ('support',?,'{\"supportReplyId\":30}') ON CONFLICT(bot,user_id) DO UPDATE SET state_json=excluded.state_json"
    ).bind(OWNER_ID).run();
    await post(db, "support", textUpdate(3100, OWNER, "запоздалый ответ"), env);
    expect(sendsTo("sendMessage", "3000:TESTSUPPORT").some(c => String(c.payload.text).includes("уже закрыто"))).toBe(true);
    expect(sendsTo("sendMessage", "3000:TESTSUPPORT").some(c => String(c.payload.text).includes("сброшен"))).toBe(true);
    // Состояние сброшено — берём живую #31 и отвечаем без /cancel.
    await post(db, "support", callbackUpdate(3101, OWNER, "support:reply:31"), env);
    await post(db, "support", textUpdate(3102, OWNER, "ответ на 31"), env);
    expect((await db.prepare("SELECT status FROM bot_support_requests WHERE id=31").first()).status).toBe("закрыто");
  });

  it("инлайн-меню содержит /cancel и отменяет начатый ответ по кнопке", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 39, status: "в работе" });
    const env = envFor(db);
    const list = await post(db, "support", textUpdate(3055, OWNER, "/requests"), env);
    expect(list.status).toBe(200);
    expect(keyboardButtons(sendsTo("sendMessage", "3000:TESTSUPPORT")[0])).toContain("support:cancel");
    await post(db, "support", callbackUpdate(3056, OWNER, "support:reply:39"), env);
    await post(db, "support", callbackUpdate(3057, OWNER, "support:cancel"), env);
    expect(lastSend("sendMessage").payload.text).toContain("отменён");
    const state = await db.prepare("SELECT state_json FROM bot_states WHERE bot='support' AND user_id=?").bind(OWNER_ID).first();
    expect(JSON.parse(state.state_json).supportReplyId).toBeUndefined();
  });

  // ---------- пагинация (2026-10-28) ----------

  async function seedMany(db, count, extra = {}) {
    for (let i = 1; i <= count; i++) {
      await seedSupportRequest(db, { id: 40 + i, text: `жалоба номер ${i}`, ...extra });
    }
  }

  function keyboardButtons(msg) {
    return msg.payload.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
  }

  it("7 обращений: 3 страницы (3+3+1), навигация и клампинг callback_data", async () => {
    const db = createDb();
    await seedMany(db, 7);
    const res = await post(db, "support", textUpdate(3110, OWNER, "/requests"));
    expect(res.status).toBe(200);
    const first = sendsTo("sendMessage", "3000:TESTSUPPORT")[0];
    expect(first.payload.text).toContain("стр. 1/3");
    expect(first.payload.text).toContain("Всего: 7");
    // Ровно 3 кнопки-действия на первой странице.
    const firstButtons = keyboardButtons(first);
    expect(firstButtons.filter(b => b.startsWith("support:take:")).length).toBe(3);
    // На первой странице нет «Назад», есть «Вперед» → support:page:open:1.
    expect(firstButtons).not.toContain("support:page:open:-1");
    expect(firstButtons).toContain("support:page:open:1");
    // Листание: editMessageText, страница 2/3.
    await post(db, "support", callbackUpdate(3111, OWNER, "support:page:open:1"));
    const second = lastSend("editMessageText");
    expect(second.payload.text).toContain("стр. 2/3");
    const secondButtons = keyboardButtons(second);
    expect(secondButtons).toContain("support:page:open:0");
    expect(secondButtons).toContain("support:page:open:2");
    // Последняя страница: нет «Вперед» (стр. 3/3, одна аннотация).
    await post(db, "support", callbackUpdate(3112, OWNER, "support:page:open:2"));
    const third = lastSend("editMessageText");
    expect(third.payload.text).toContain("стр. 3/3");
    expect(keyboardButtons(third)).not.toContain("support:page:open:3");
    expect(sends("answerCallbackQuery").length).toBe(2);
  });

  it("клампинг: страница опустела — откат к последней непустой", async () => {
    const db = createDb();
    // 4 обращения → 2 страницы; после взятия одного на стр. 2 (одна жалоба)
    // список ужимается до 1 страницы — откат к стр. 1.
    await seedMany(db, 4);
    const env = envFor(db);
    await post(db, "support", textUpdate(3115, OWNER, "/requests"), env);
    await post(db, "support", callbackUpdate(3116, OWNER, "support:page:open:1"), env);
    await post(db, "support", callbackUpdate(3117, OWNER, "support:take:44", {
      text: "🆘 Открытые обращения · стр. 2/2\nВсего: 4\n\n#44 · Каталог",
    }), env);
    const row = await db.prepare("SELECT status,taken_by FROM bot_support_requests WHERE id=44").first();
    expect(row.status).toBe("в работе");
    expect(row.taken_by).toBe(OWNER_ID);
    // Страница после take перерендерена с клампингом (3 осталось → 1 страница).
    const edits = sends("editMessageText");
    const pageEdit = edits[edits.length - 1];
    expect(pageEdit.payload.text).toContain("стр. 1/1");
    expect(pageEdit.payload.text).not.toContain("#44");
  });

  it("take со страницы: фото + полная карточка новым сообщением, страница перерендерена", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 45, attachmentPath: "tg:ph-xyz" });
    const env = envFor(db);
    await post(db, "support", textUpdate(3120, OWNER, "/requests"), env);
    const pageText = lastSend("sendMessage").payload.text;
    sent = [];
    await post(db, "support", callbackUpdate(3121, OWNER, "support:take:45", { text: pageText }), env);
    // Фото перезалито байтами через токен сапорт-бота.
    expect(sendsTo("sendPhoto", "3000:TESTSUPPORT").length).toBe(1);
    // Полная карточка — новым сообщением с кнопкой «Ответить и закрыть».
    const card = sendsTo("sendMessage", "3000:TESTSUPPORT")[0];
    expect(card.payload.text).toContain("Обращение #45");
    expect(card.payload.reply_markup.inline_keyboard[0][0].callback_data).toBe("support:reply:45");
    // Страница перерендерена: обращение уходит из «открытых».
    const edit = lastSend("editMessageText");
    expect(edit.payload.text).toContain("Нет обращений, ожидающих ответа");
  });

  it("старый take с одиночной карточки (регресс): edit карточки, как раньше", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 46 });
    await post(db, "support", callbackUpdate(3125, OWNER, "support:take:46"));
    const row = await db.prepare("SELECT status,taken_by,taken_at FROM bot_support_requests WHERE id=46").first();
    expect(row.status).toBe("в работе");
    expect(row.taken_by).toBe(OWNER_ID);
    expect(row.taken_at).toBeTruthy();
    const edit = lastSend("editMessageText");
    expect(edit.payload.text).toContain("Статус: в работе");
    expect(edit.payload.reply_markup.inline_keyboard[0][0].callback_data).toBe("support:reply:46");
  });

  it("/closed: только мои закрытые (reviewed_by), карточка view с ответом", async () => {
    const db = createDb();
    // Моя закрытая с ответом; чужая закрытая (ADMIN2) не видна.
    await seedSupportRequest(db, {
      id: 50, text: "не пришёл платёж", category: "payment", status: "закрыто",
      takenBy: OWNER_ID, reviewedBy: OWNER_ID, reviewedAt: "2026-10-20 10:00:00", replyText: "Вернули деньги, проверь",
    });
    await seedSupportRequest(db, {
      id: 51, text: "вторая", status: "закрыто",
      takenBy: ADMIN2_ID, reviewedBy: ADMIN2_ID, reviewedAt: "2026-10-21 10:00:00", replyText: "чужой ответ",
    });
    const env = envFor(db);
    await post(db, "support", textUpdate(3130, OWNER, "/closed"), env);
    const msg = lastSend("sendMessage");
    expect(msg.payload.text).toContain("Всего: 1");
    expect(msg.payload.text).toContain("#50");
    expect(msg.payload.text).not.toContain("#51");
    // Открыть закрытую: полная карточка + ответ поддержки.
    await post(db, "support", callbackUpdate(3131, OWNER, "support:view:50"), env);
    const card = sendsTo("sendMessage", "3000:TESTSUPPORT").slice(-1)[0];
    expect(card.payload.text).toContain("не пришёл платёж");
    expect(card.payload.text).toContain("Вернули деньги");
    expect(sends("answerCallbackQuery").length).toBe(1);
  });

  it("/my: только мои взятые в работу, кнопка «Ответить»", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 52, status: "в работе", takenBy: OWNER_ID });
    await seedSupportRequest(db, { id: 53, status: "в работе", takenBy: ADMIN2_ID });
    const env = envFor(db);
    await post(db, "support", textUpdate(3135, OWNER, "/my"), env);
    const msg = lastSend("sendMessage");
    expect(msg.payload.text).toContain("Всего: 1");
    expect(msg.payload.text).toContain("#52");
    expect(msg.payload.text).not.toContain("#53");
    expect(keyboardButtons(msg)).toContain("support:reply:52");
  });

  it("пустой список /my: текст + меню (кнопки остаются под рукой)", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 54 });
    await post(db, "support", textUpdate(3140, OWNER, "/my"));
    const msg = lastSend("sendMessage");
    expect(msg.payload.text).toContain("Нет обращений, взятых тобой в работу");
    expect(keyboardButtons(msg)).toContain("support:menu:open");
  });

  // ---------- меню команд (задача Todoist «Ногти», 01.11.2026) ----------

  it("страница-список несёт подвал-меню с кнопками разделов", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 60 });
    const res = await post(db, "support", textUpdate(3150, OWNER, "/requests"));
    expect(res.status).toBe(200);
    const msg = sendsTo("sendMessage", "3000:TESTSUPPORT")[0];
    const buttons = keyboardButtons(msg);
    expect(buttons).toContain("support:menu:open");
    expect(buttons).toContain("support:menu:my");
    expect(buttons).toContain("support:menu:closed");
    expect(buttons).toContain("support:menu:help");
  });

  it("пустой список тоже с меню (кнопки не пропадают)", async () => {
    const db = createDb();
    await post(db, "support", textUpdate(3151, OWNER, "/closed"));
    const msg = lastSend("sendMessage");
    expect(msg.payload.text).toContain("нет закрытых обращений");
    expect(keyboardButtons(msg)).toContain("support:menu:open");
    expect(keyboardButtons(msg)).toContain("support:menu:help");
  });

  it("кнопка меню «Мои в работе» рендерит страницу через editMessageText", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 61, status: "в работе", takenBy: OWNER_ID });
    const res = await post(db, "support", callbackUpdate(3152, OWNER, "support:menu:my"));
    expect(res.status).toBe(200);
    expect(sends("answerCallbackQuery").length).toBe(1);
    const edit = lastSend("editMessageText");
    expect(edit.payload.text).toContain("Взятые мной в работу");
    expect(keyboardButtons(edit)).toContain("support:reply:61");
    expect(keyboardButtons(edit)).toContain("support:menu:open");
  });

  it("кнопка «Справка» — editMessageText со шпаргалкой команд", async () => {
    const db = createDb();
    const res = await post(db, "support", callbackUpdate(3153, OWNER, "support:menu:help"));
    expect(res.status).toBe(200);
    const edit = lastSend("editMessageText");
    expect(edit.payload.text).toContain("/requests");
    expect(edit.payload.text).toContain("/cancel");
    expect(edit.payload.text).toContain("взявший");
    expect(keyboardButtons(edit)).toContain("support:menu:open");
  });

  it("команда /help отправляет ту же справку", async () => {
    const db = createDb();
    const res = await post(db, "support", textUpdate(3154, OWNER, "/help"));
    expect(res.status).toBe(200);
    const msg = sendsTo("sendMessage", "3000:TESTSUPPORT")[0];
    expect(msg.payload.text).toContain("/requests");
    expect(keyboardButtons(msg)).toContain("support:menu:closed");
  });

  it("кнопка меню без прав: alert, экран не меняется", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 62 });
    await post(db, "support", callbackUpdate(3155, USER, "support:menu:open"));
    const answer = sends("answerCallbackQuery")[0];
    expect(answer.payload.show_alert).toBe(true);
    expect(answer.payload.text).toContain("Нет доступа");
    expect(sends("editMessageText").length).toBe(0);
  });

  it("модератор без прав на /help получает отказ", async () => {
    const db = createDb();
    await post(db, "support", textUpdate(3156, USER, "/help"));
    expect(lastSend("sendMessage").payload.text).toContain("нет доступа");
  });

  it("view без фото: только текст карточки", async () => {
    const db = createDb();
    await seedSupportRequest(db, { id: 55, status: "закрыто", takenBy: OWNER_ID });
    await post(db, "support", callbackUpdate(3145, OWNER, "support:view:55"));
    expect(sends("sendPhoto").length).toBe(0);
    const card = lastSend("sendMessage");
    expect(card.payload.text).toContain("Обращение #55");
  });
});
