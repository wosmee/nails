// Онбординг мастера (v2.0): имя → город → аватар → masters_profile + уведомление
// владельца. Паттерн harness'а — bot-upload.test.js (real-SQL + mock Bot API).
import { createServer } from "node:http";
import { describe, expect, it, beforeAll, afterAll, beforeEach } from "vitest";
import worker from "../src/index.js";
import { resetBotInfoCache } from "../src/bots.js";
import { createDb } from "./real-sql-harness.mjs";

const TEST_BOT_INFO = { id: 1, is_bot: true, first_name: "test", username: "nailmood_test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };
const SECRETS = { main: "s-main", master: "s-master", support: "s-support", receipt: "s-receipt" };
const OWNER_ID = 111;
const MASTER_ID = 555;
const USER_ID = 777;

const JPEG_BYTES = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x01, 0x00, 0x60, 0x00, 0x60, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x02, 0x03,
  0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  0xff, 0xd9,
]);

let apiRoot;
let server;
let sent;
let messageId = 100;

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
        // multipart (sendPhoto) — вытаскиваем текстовые поля (caption).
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
        res.setHeader("content-type", "image/jpeg");
        res.end(Buffer.from(JPEG_BYTES));
        return;
      }
      if (method === "getMe") return reply(TEST_BOT_INFO);
      if (method === "sendMessage") return reply(message(payload.chat_id, { text: payload.text }));
      if (method === "sendPhoto") return reply(message(payload.chat_id, { photo: [{ file_id: "p1" }] }));
      if (method === "answerCallbackQuery" || method === "deleteMessage" || method === "editMessageText" || method === "editMessageReplyMarkup") return reply(true);
      if (method === "getFile") return reply({ file_id: payload.file_id, file_unique_id: "u1", file_size: 41, file_path: `photos/${payload.file_id}.jpg` });
      return reply(true);
    });
    req.on("error", () => {});
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  apiRoot = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => server?.close());
beforeEach(() => { sent = []; messageId = 100; resetBotInfoCache(); });

function envFor(db) {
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
  };
}

const OWNER = { id: OWNER_ID, is_bot: false, first_name: "Владелец" };
const MASTER = { id: MASTER_ID, is_bot: false, first_name: "Мастер", username: "master_nn" };
const USER = { id: USER_ID, is_bot: false, first_name: "Тест", username: "tester" };

function post(db, update, kind = "main") {
  return worker.fetch(new Request(`https://api.example/tg/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": SECRETS[kind] },
    body: JSON.stringify(update),
  }), envFor(db));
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

function photoUpdate(updateId, user, fileId) {
  return messageUpdate(updateId, user, {
    photo: [{ file_id: fileId, width: 100, height: 100 }, { file_id: fileId, width: 800, height: 800 }],
  });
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

async function stateOf(db, userId) {
  const row = await db.prepare("SELECT state_json FROM bot_states WHERE bot='main' AND user_id=?").bind(userId).first();
  return row ? JSON.parse(row.state_json) : {};
}

describe("онбординг мастера (v2.0)", () => {
  it("кнопка «Профиль мастера» есть только у мастера (bot-ui контракт)", async () => {
    const { menuKeyboard } = await import("../src/bot-ui.js");
    const master = menuKeyboard("мастер", {}).inline_keyboard.flat();
    const user = menuKeyboard("пользователь", {}).inline_keyboard.flat();
    expect(master).toContainEqual({ text: "📋 Профиль мастера", callback_data: "master:profile" });
    expect(user.find(b => b.callback_data === "master:profile")).toBeUndefined();
    // master:apply остаётся у пользователя, у мастера его нет
    expect(user).toContainEqual({ text: "🧑‍🎨 Стать мастером", callback_data: "master:apply" });
    expect(master.find(b => b.callback_data === "master:apply")).toBeUndefined();
  });

  it("master:profile у мастера начинает онбординг; у пользователя — отказ", async () => {
    const db = createDb();
    await db.prepare("INSERT INTO user_roles (telegram_id,role) VALUES (?,?)").bind(MASTER_ID, "мастер").run();
    const ok = await post(db, callbackUpdate(6001, MASTER, "master:profile"));
    expect(ok.status).toBe(200);
    expect(lastSend("editMessageText").payload.text).toContain("Шаг 1 из 3");
    expect((await stateOf(db, MASTER_ID)).masterOnboarding).toEqual({ step: "name" });

    const denied = await post(db, callbackUpdate(6002, USER, "master:profile"));
    expect(denied.status).toBe(200);
    expect(sends("answerCallbackQuery").some(c => c.payload.text?.includes("после подтверждения"))).toBe(true);
  });

  it("полный цикл: имя → город → аватар → masters_profile + BLOB + уведомление владельца", async () => {
    const db = createDb();
    await db.prepare("INSERT INTO user_roles (telegram_id,role) VALUES (?,?)").bind(MASTER_ID, "мастер").run();
    await post(db, callbackUpdate(6010, MASTER, "master:profile"));
    sent = [];
    await post(db, textUpdate(6011, MASTER, "Анастасия"));
    sent = [];
    await post(db, textUpdate(6012, MASTER, "Нижний Новгород"));
    sent = [];
    const res = await post(db, photoUpdate(6013, MASTER, "avatar-1"));
    expect(res.status).toBe(200);
    // Профиль записан.
    const profile = await db.prepare("SELECT * FROM masters_profile WHERE user_id=?").bind(MASTER_ID).first();
    expect(profile).toBeTruthy();
    expect(profile.name).toBe("Анастасия");
    expect(profile.city).toBe("Нижний Новгород");
    expect(profile.status).toBe("ожидает");
    expect(profile.avatar_file_id).toBe("avatar-1");
    // Аватар продублирован в media_blobs (для витрины /img/:id).
    const blob = await db.prepare("SELECT id, size_bytes, length(data) AS len FROM media_blobs WHERE file_name=?").bind(`master_avatar_${MASTER_ID}.jpg`).first();
    expect(blob).toBeTruthy();
    expect(blob.len).toBe(JPEG_BYTES.length);
    expect(profile.avatar_blob_id).toBe(blob.id);
    // Состояние погашено.
    expect((await stateOf(db, MASTER_ID)).masterOnboarding).toBeUndefined();
    // Владелец получил фото с caption'ом профиля.
    const ownerPhoto = lastSend("sendPhoto");
    expect(ownerPhoto.payload.chat_id).toBe(String(OWNER_ID));
    expect(ownerPhoto.payload.caption).toContain("Анастасия");
    expect(ownerPhoto.payload.caption).toContain("Нижний Новгород");
    // Мастер получил подтверждение.
    expect(lastSend("sendMessage").payload.text).toContain("Профиль мастера сохранён");
  });

  it("валидация: короткое имя не двигает шаг; текст на шаге аватара просит фото", async () => {
    const db = createDb();
    await db.prepare("INSERT INTO user_roles (telegram_id,role) VALUES (?,?)").bind(MASTER_ID, "мастер").run();
    await post(db, callbackUpdate(6020, MASTER, "master:profile"));
    sent = [];
    await post(db, textUpdate(6021, MASTER, "Я"));
    expect(lastSend("sendMessage").payload.text).toContain("от 2 до 60 символов");
    expect((await stateOf(db, MASTER_ID)).masterOnboarding.step).toBe("name");
    // Имя принято, город короткий — шаг не двигается.
    await post(db, textUpdate(6022, MASTER, "Анастасия"));
    await post(db, textUpdate(6023, MASTER, "Я"));
    expect(lastSend("sendMessage").payload.text).toContain("города должно быть от 2");
    expect((await stateOf(db, MASTER_ID)).masterOnboarding.step).toBe("city");
    // Город принят; текст на шаге аватара — просьба отправить фото.
    await post(db, textUpdate(6024, MASTER, "Нижний Новгород"));
    await post(db, textUpdate(6025, MASTER, "не фото"));
    expect(lastSend("sendMessage").payload.text).toContain("Аватар — это фото");
    expect((await stateOf(db, MASTER_ID)).masterOnboarding.step).toBe("avatar");
    // masters_profile до сих пор пуст.
    const profile = await db.prepare("SELECT COUNT(*) AS n FROM masters_profile").first();
    expect(profile.n).toBe(0);
  });

  it("отмена онбординга гасит состояние и возвращает в меню", async () => {
    const db = createDb();
    await db.prepare("INSERT INTO user_roles (telegram_id,role) VALUES (?,?)").bind(MASTER_ID, "мастер").run();
    await post(db, callbackUpdate(6030, MASTER, "master:profile"));
    await post(db, callbackUpdate(6031, MASTER, "master:onboard:cancel"));
    expect((await stateOf(db, MASTER_ID)).masterOnboarding).toBeUndefined();
    expect(lastSend("editMessageText").payload.text).toContain("пространство идей");
  });

  it("/menu во время онбординга напоминает текущий шаг, не глотая ввод", async () => {
    const db = createDb();
    await db.prepare("INSERT INTO user_roles (telegram_id,role) VALUES (?,?)").bind(MASTER_ID, "мастер").run();
    await post(db, callbackUpdate(6040, MASTER, "master:profile"));
    await post(db, textUpdate(6041, MASTER, "Анастасия"));
    await post(db, textUpdate(6042, MASTER, "/menu"));
    expect(lastSend("sendMessage").payload.text).toContain("Шаг 2 из 3");
    expect((await stateOf(db, MASTER_ID)).masterOnboarding.step).toBe("city");
  });

  it("фото без активного онбординга не создаёт профиль", async () => {
    const db = createDb();
    await post(db, photoUpdate(6050, MASTER, "no-avatar"));
    const profile = await db.prepare("SELECT COUNT(*) AS n FROM masters_profile").first();
    expect(profile.n).toBe(0);
  });
});
