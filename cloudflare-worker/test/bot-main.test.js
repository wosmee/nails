// Фаза 3 миграции: клиентский бот (src/bot-main.js) на реальном SQL-харнесе и
// моке Bot API (локальный http-сервер через TG_API_ROOT, паттерн фазы 2) +
// мок AI-провайдеров через тот же сервер (AI_BASE_URL/IMAGE_AI_BASE_URL).
// api.telegram.org из среды недостижим — всё только через mock.
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { describe, expect, it, beforeAll, afterAll, beforeEach } from "vitest";
import worker from "../src/index.js";
import { resetBotInfoCache } from "../src/bots.js";
import { createDb } from "./real-sql-harness.mjs";

const TEST_BOT_INFO = { id: 1, is_bot: true, first_name: "test", username: "nailmood_test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };
const SECRETS = { main: "s-main", master: "s-master", support: "s-support", receipt: "s-receipt" };
const OWNER_ID = 111;
const USER_ID = 777;

// Валидный минимальный JPEG 2x2 (проходит jpegMetadata в ai.js).
const JPEG_BYTES = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x01, 0x00, 0x60, 0x00, 0x60, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x02, 0x03,
  0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  0xff, 0xd9,
]);
const PNG_BYTES = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 2, 0, 0, 0, 3]);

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
        // multipart/form-data (sendPhoto с InputFile): вытаскиваем текстовые поля.
        payload = { __multipart: true, rawBytes: raw.length };
        const text = raw.toString("utf8");
        // grammY (web-сборка) пишет заголовки полей без пробелов и в нижнем
        // регистре: content-disposition:form-data;name="x".
        const fieldRe = /content-disposition:\s*form-data;\s*name="([^"]+)"[^]*?\r\n\r\n([\s\S]*?)\r\n--/gi;
        let match;
        while ((match = fieldRe.exec(text)) !== null) payload[match[1]] = match[2];
        payload.__files = (text.match(/filename="/g) || []).length;
      }
      sent.push({ method, url: req.url, payload });
      const reply = (result, status = 200, extra = {}) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: status === 200, result, ...extra }));
      };
      const message = (chatId, extra = {}) => ({
        message_id: ++messageId, chat: { id: chatId, type: "private" }, date: 1760000000, ...extra,
      });
      // Файлы Telegram: /file/bot<token>/<path>
      if (req.method === "GET" && parts[1] === "file") {
        res.setHeader("content-type", "application/octet-stream");
        res.end(req.url.endsWith(".mp4") ? Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]) : Buffer.from(JPEG_BYTES));
        return;
      }
      if (method === "getMe") return reply(TEST_BOT_INFO);
      if (method === "sendMessage") return reply(message(payload.chat_id, { text: payload.text }));
      if (method === "editMessageText") return reply(message(payload.chat_id, { text: payload.text }));
      if (method === "sendPhoto") return reply(message(payload.chat_id, { photo: [{ file_id: "p1" }] }));
      if (method === "sendVideoNote") return reply(message(payload.chat_id, { video_note: { file_id: "v1" } }));
      if (method === "deleteMessage" || method === "answerCallbackQuery" || method === "editMessageReplyMarkup" || method === "setWebhook") return reply(true);
      if (method === "getWebhookInfo") return reply({ url: "", has_custom_certificate: false, pending_update_count: 0 });
      if (method === "getFile") {
        const isVideo = String(payload.file_id || "").startsWith("vid");
        return reply({ file_id: payload.file_id, file_unique_id: "u1", file_size: 10, file_path: `photos/${payload.file_id}${isVideo ? ".mp4" : ".jpg"}` });
      }
      // AI-провайдеры (ai.js): ОТВЕТ БЕЗ Telegram-обёртки {ok,result} —
      // провайдер-слой читает payload.choices / payload.data напрямую.
      if (req.url.includes("/broken")) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ error: "broken" }));
      }
      if (req.url.endsWith("/chat/completions")) {
        // Vision-модель — текст мудборда (chat/completions остаётся за vision).
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ choices: [{ message: { content: "нежный молочный вайб" } }] }));
      }
      if (req.url.endsWith("/images/generations")) {
        // 02.12.2026: image-модель — tooken /images/generations, PNG байтами.
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ data: [{ b64_json: Buffer.from(PNG_BYTES).toString("base64") }] }));
      }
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
    AI_API_KEY: "vision-key", AI_BASE_URL: `${apiRoot}/ai`, AI_MODEL: "vision",
    IMAGE_AI_API_KEY: "image-key", IMAGE_AI_BASE_URL: `${apiRoot}/ai`, IMAGE_AI_MODEL: "image",
    ...extra,
  };
}

function signedInitData(telegramId, botToken) {
  const params = new URLSearchParams({ user: JSON.stringify({ id: telegramId }), auth_date: String(Math.floor(Date.now() / 1000)) });
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const checkString = [...params.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${key}=${value}`).join("\n");
  params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
  return params.toString();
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

function photoUpdate(updateId, user, fileId, caption = undefined) {
  return messageUpdate(updateId, user, {
    photo: [{ file_id: fileId, width: 100, height: 100 }, { file_id: fileId, width: 800, height: 800 }],
    caption,
  });
}

function videoNoteUpdate(updateId, user, fileId = "vid1") {
  return messageUpdate(updateId, user, { video_note: { file_id: fileId, length: 10, duration: 5, thumbnail: {} } });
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

const OWNER = { id: OWNER_ID, is_bot: false, first_name: "Владелец" };
const USER = { id: USER_ID, is_bot: false, first_name: "Тест", username: "tester" };

function post(db, update, env, headers = { "X-Telegram-Bot-Api-Secret-Token": SECRETS.main }) {
  return worker.fetch(new Request("https://api.example/tg/main", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(update),
  }), env || envFor(db));
}

const sends = method => sent.filter(c => c.method === method);
const lastSend = method => sends(method)[sends(method).length - 1];

async function seedDesign(db, { id, title = `Дизайн ${id}`, status = "опубликован", catalogKind = "общий", colors = '["молочный"]', shape = "миндаль", length = "средние" } = {}) {
  await db.prepare(
    "INSERT INTO designs (id,title,description,shape,length,colors,style,status,catalog_kind,image_path) VALUES (?,?,?,?,?,?,?,?,?,?)"
  ).bind(id, title, "Описание", shape, length, colors, "классика", status, catalogKind, `photos/${id}.jpg`).run();
}

async function seedEntitlement(db, userId = "u-777", telegramId = USER_ID, remaining = 5) {
  await db.prepare("INSERT OR IGNORE INTO users (id,telegram_id) VALUES (?,?)").bind(userId, String(telegramId)).run();
  await db.prepare(
    "INSERT INTO entitlements (id,user_id,product_type,product_name,generations_total,generations_remaining,source) VALUES (?,?, 'package','Старт',?,?,'manual')"
  ).bind(`ent-${remaining}`, userId, remaining, remaining).run();
}

describe("клиентский бот (фаза 3)", () => {
  it("/start: приветствие, запись меню, новости новому пользователю", async () => {
    const db = createDb();
    const res = await post(db, textUpdate(1001, USER, "/start"));
    const resText = await res.text();
    expect(res.status, resText).toBe(200);
    const welcome = sends("sendMessage").find(c => String(c.payload.text).includes("Добро пожаловать в NailMood"));
    expect(welcome).toBeTruthy();
    expect(welcome.payload.reply_markup.inline_keyboard.flat().some(b => b.callback_data === "catalog:0")).toBe(true);
    // Новый пользователь: user_starts + приглашение в новостной канал + news_deliveries.
    const start = await db.prepare("SELECT * FROM user_starts WHERE user_id=?").bind(USER_ID).first();
    expect(start).toBeTruthy();
    expect(start.username).toBe("tester");
    expect(sends("sendMessage").some(c => String(c.payload.text).includes("Новости NailMood"))).toBe(true);
    expect(await db.prepare("SELECT 1 FROM news_deliveries WHERE user_id=?").bind(USER_ID).first()).toBeTruthy();
    // Меню записано для refresh_user_menu.
    expect(await db.prepare("SELECT 1 FROM bot_menu_messages WHERE user_id=?").bind(USER_ID).first()).toBeTruthy();
  });

  it("/start повторно: без повторных новостей", async () => {
    const db = createDb();
    await post(db, textUpdate(1010, USER, "/start"));
    sent = [];
    await post(db, textUpdate(1011, USER, "/start"));
    expect(sends("sendMessage").some(c => String(c.payload.text).includes("Новости NailMood"))).toBe(false);
  });

  it("/menu: текст меню и запись сообщения меню", async () => {
    const db = createDb();
    await post(db, textUpdate(1020, USER, "/menu"));
    const menu = lastSend("sendMessage");
    expect(menu.payload.text).toContain("Твоё пространство идей");
    expect(await db.prepare("SELECT 1 FROM bot_menu_messages WHERE user_id=?").bind(USER_ID).first()).toBeTruthy();
  });

  it("каталог: /catalog показывает карточку фото-URL с Pages и счётчиком", async () => {
    const db = createDb();
    await seedDesign(db, { id: 1 });
    await seedDesign(db, { id: 2 });
    await post(db, textUpdate(1030, USER, "/catalog"));
    const photo = lastSend("sendPhoto");
    // Порядок карточек seeded-случайный — проверяем не конкретную, а механику.
    expect(photo.payload.photo).toMatch(/^https:\/\/nailmood\.pages\.dev\/images\/[12]\.webp$/);
    expect(photo.payload.caption).toMatch(/1 из 2_$/);
    expect(photo.payload.parse_mode).toBe("Markdown");
    const buttons = photo.payload.reply_markup.inline_keyboard.flat();
    expect(buttons.some(b => b.callback_data === "catalog:1")).toBe(true);
    expect(buttons.some(b => b.callback_data === "filters")).toBe(true);
  });

  it("каталог: пагинация catalog:1 показывает вторую страницу с навигацией", async () => {
    const db = createDb();
    await seedDesign(db, { id: 1 });
    await seedDesign(db, { id: 2 });
    const env = envFor(db);
    // Один «вход» в каталог фиксирует сид; page 0 и page 1 — разные карточки.
    await post(db, callbackUpdate(1039, USER, "catalog:0"), env);
    const first = lastSend("sendPhoto");
    await post(db, callbackUpdate(1040, USER, "catalog:1"), env);
    const photo = lastSend("sendPhoto");
    expect(photo.payload.caption).toMatch(/2 из 2_$/);
    expect(photo.payload.photo).not.toBe(first.payload.photo);
    const buttons = photo.payload.reply_markup.inline_keyboard.flat();
    expect(buttons.some(b => b.callback_data === "catalog:0")).toBe(true);
    expect(buttons.some(b => b.callback_data === "catalog:2")).toBe(false);
  });

  it("каталог: пустая выдача предлагает фильтры", async () => {
    const db = createDb();
    await post(db, textUpdate(1050, USER, "/catalog"));
    const msg = lastSend("sendMessage");
    expect(msg.payload.text).toContain("ничего не найдено");
    expect(msg.payload.reply_markup.inline_keyboard.flat().some(b => b.callback_data === "filterclear")).toBe(true);
  });

  it("фильтры: выбор значения сохраняется в bot_states и применяется к выдаче", async () => {
    const db = createDb();
    await seedDesign(db, { id: 1, colors: '["молочный"]' });
    await seedDesign(db, { id: 2, colors: '["красный"]' });
    const env = envFor(db);
    await post(db, callbackUpdate(1060, USER, "filtermenu:color"), env);
    const options = lastSend("editMessageText");
    expect(options.payload.text).toContain("Выбери один или несколько: Цвет");
    // Индекс «красный» в отсортированном списке [красный, молочный] = 0.
    await post(db, callbackUpdate(1061, USER, "filterset:color:0"), env);
    const stateRow = await db.prepare("SELECT state_json FROM bot_states WHERE bot='main' AND user_id=?").bind(USER_ID).first();
    expect(JSON.parse(stateRow.state_json).filters).toEqual({ color: ["красный"] });
    await post(db, callbackUpdate(1062, USER, "catalog:0"), env);
    const photo = lastSend("sendPhoto");
    expect(photo.payload.caption).toContain("Дизайн 2");
    expect(photo.payload.caption).toMatch(/1 из 1_$/);
  });

  it("каталог: favorite-toggle на странице 0 НЕ перетасовывает выдачу (баг приёмки 20.10)", async () => {
    const db = createDb();
    await seedDesign(db, { id: 1 });
    await seedDesign(db, { id: 2 });
    await seedDesign(db, { id: 3 });
    const env = envFor(db);
    await post(db, callbackUpdate(1075, USER, "catalog:0"), env);
    const before = lastSend("sendPhoto").payload.photo;
    await post(db, callbackUpdate(1076, USER, "favorite:1:0"), env);
    const after = lastSend("sendPhoto").payload.photo;
    expect(after).toBe(before); // та же карточка, сид не менялся
    // А явный вход в каталог сид обновляет — порядок может смениться, но это не падает.
    await post(db, callbackUpdate(1077, USER, "catalog:0"), env);
    expect(lastSend("sendPhoto").payload.caption).toMatch(/1 из 3_$/);
  });

  it("фильтры: повторный клик по значению снимает его", async () => {
    const db = createDb();
    await seedDesign(db, { id: 1, colors: '["красный"]' });
    const env = envFor(db);
    await post(db, callbackUpdate(1070, USER, "filterset:color:0"), env);
    await post(db, callbackUpdate(1071, USER, "filterset:color:0"), env);
    const stateRow = await db.prepare("SELECT state_json FROM bot_states WHERE bot='main' AND user_id=?").bind(USER_ID).first();
    expect(JSON.parse(stateRow.state_json).filters || {}).toEqual({});
  });

  it("избранное: favorite-toggle пишет favorites напрямую и перерисовывает карточку", async () => {
    const db = createDb();
    await seedDesign(db, { id: 1 });
    const env = envFor(db);
    await post(db, callbackUpdate(1080, USER, "favorite:1:0"), env);
    const fav = await db.prepare("SELECT f.design_id FROM favorites f JOIN users u ON u.id=f.user_id WHERE u.telegram_id=?").bind(String(USER_ID)).all();
    expect(fav.results.map(r => r.design_id)).toEqual([1]);
    const photo = lastSend("sendPhoto");
    expect(photo.payload.reply_markup.inline_keyboard.flat().some(b => b.text === "💔 Убрать из избранного")).toBe(true);
    // Повторный клик убирает.
    await post(db, callbackUpdate(1081, USER, "favorite:1:0"), env);
    const after = await db.prepare("SELECT COUNT(*) AS n FROM favorites").first();
    expect(after.n).toBe(0);
  });

  it("избранное: /favorites показывает список и пустое состояние", async () => {
    const db = createDb();
    await seedDesign(db, { id: 1 });
    const env = envFor(db);
    await post(db, callbackUpdate(1090, USER, "favorite:1:0"), env);
    sent = [];
    await post(db, textUpdate(1091, USER, "/favorites"), env);
    const photo = lastSend("sendPhoto");
    expect(photo.payload.caption).toContain("Избранное: 1 из 1");
    expect(photo.payload.reply_markup.inline_keyboard.flat().some(b => b.text === "🏠 Выйти из избранного")).toBe(true);
    // Убираем и проверяем пустое состояние.
    await post(db, callbackUpdate(1092, USER, "favorite:1:0"), env);
    await post(db, callbackUpdate(1093, USER, "favorites"), env);
    expect(lastSend("editMessageText").payload.text).toContain("В избранном пока ничего нет");
  });

  it("поддержка: категория → текст → bot_support_requests + уведомление сапорт-боту", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, callbackUpdate(1100, USER, "support:start"), env);
    expect(lastSend("editMessageText").payload.text).toContain("Выбери тему обращения");
    await post(db, callbackUpdate(1101, USER, "support:category:payment"), env);
    expect(lastSend("editMessageText").payload.text).toContain("Опиши проблему одним сообщением");
    await post(db, textUpdate(1102, USER, "не проходит оплата картой"), env);
    const row = await db.prepare("SELECT * FROM bot_support_requests WHERE user_id=?").bind(USER_ID).first();
    expect(row).toBeTruthy();
    expect(row.category).toBe("payment");
    expect(row.text).toBe("не проходит оплата картой");
    expect(row.username).toBe("tester");
    // Ответ пользователю идёт ДО уведомления модератору — lastSend это уже
    // уведомление сапорт-боту; ищем сообщение в чат пользователя.
    const userReply = sends("sendMessage").find(c => c.payload.chat_id === USER_ID);
    expect(userReply.payload.text).toContain(`Обращение #${row.id} отправлено`);
    // Уведомление ушло токеном сапорт-бота владельцу.
    const notify = sends("sendMessage").find(c => c.url.includes("3000:TESTSUPPORT"));
    expect(notify).toBeTruthy();
    expect(notify.payload.chat_id).toBe(OWNER_ID);
    expect(notify.payload.text).toContain("🆘 Обращение");
    expect(notify.payload.text).toContain("Оплата");
    expect(notify.payload.reply_markup.inline_keyboard[0][0].callback_data).toBe(`support:take:${row.id}`);
  });

  it("поддержка: текст без выбранной категории игнорируется", async () => {
    const db = createDb();
    await post(db, textUpdate(1110, USER, "просто текст"));
    expect(sends("sendMessage").length).toBe(0);
  });

  it("поддержка: категория гаснет после отправки — следующий текст и фото НЕ в поддержку (баг приёмки 20.10)", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, callbackUpdate(1112, USER, "support:category:other"), env);
    await post(db, textUpdate(1113, USER, "первое обращение"), env);
    const firstRow = await db.prepare("SELECT id,text FROM bot_support_requests WHERE user_id=?").bind(USER_ID).first();
    expect(firstRow.text).toBe("первое обращение");
    const stateAfterText = await db.prepare("SELECT state_json FROM bot_states WHERE bot='main' AND user_id=?").bind(USER_ID).first();
    expect(JSON.parse(stateAfterText.state_json).supportCategory).toBeUndefined();
    // Следующий обычный текст уже не создаёт обращение.
    await post(db, textUpdate(1114, USER, "просто болтаю"), env);
    const countText = await db.prepare("SELECT COUNT(*) AS n FROM bot_support_requests WHERE user_id=?").bind(USER_ID).first();
    expect(countText.n).toBe(1);
    // И фото без активной поддержки не уходит ни в поддержку, ни в референсы (нет generation_active).
    await post(db, photoUpdate(1115, USER, "ph-x", "какая-то фотка"), env);
    const countAll = await db.prepare("SELECT COUNT(*) AS n FROM bot_support_requests WHERE user_id=?").bind(USER_ID).first();
    expect(countAll.n).toBe(1);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM bot_media WHERE user_id=?").bind(USER_ID).first()).toEqual({ n: 0 });
  });

  it("поддержка: фото-обращение тоже гасит категорию", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, callbackUpdate(1116, USER, "support:category:catalog"), env);
    await post(db, photoUpdate(1117, USER, "ph-sup", "сломалась карточка"), env);
    const row = await db.prepare("SELECT text,attachment_path FROM bot_support_requests WHERE user_id=?").bind(USER_ID).first();
    expect(row.text).toBe("сломалась карточка");
    expect(row.attachment_path.startsWith("tg:")).toBe(true);
    const state = await db.prepare("SELECT state_json FROM bot_states WHERE bot='main' AND user_id=?").bind(USER_ID).first();
    expect(JSON.parse(state.state_json).supportCategory).toBeUndefined();
  });

  it("заявка мастера: кружок → master_requests + видео и кнопки мастер-боту", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, callbackUpdate(1120, USER, "master:apply"), env);
    const prompt = lastSend("editMessageText");
    expect(prompt.payload.text).toContain("видео-кружок");
    const gesture = (prompt.payload.text.match(/жест (\S+)\./) || [])[1];
    expect(["👍", "✌️", "👌", "🫰", "🤘"]).toContain(gesture);
    await post(db, videoNoteUpdate(1121, USER, "vid123"), env);
    const row = await db.prepare("SELECT * FROM master_requests WHERE user_id=?").bind(USER_ID).first();
    expect(row).toBeTruthy();
    expect(row.gesture).toBe(gesture);
    expect(row.video_file_id).toBe("vid123");
    expect(lastSend("sendMessage").payload.text).toContain(`Заявка #${row.id} отправлена`);
    // Мастер-бот получил видео (multipart) и сообщение с кнопками.
    expect(sends("sendVideoNote").some(c => c.url.includes("2000:TESTMASTER"))).toBe(true);
    const masterNotify = sends("sendMessage").find(c => c.url.includes("2000:TESTMASTER"));
    expect(masterNotify.payload.reply_markup.inline_keyboard[0].map(b => b.callback_data))
      .toEqual([`master:approve:${row.id}`, `master:reject:${row.id}`]);
    // Состояние жеста очищено.
    const stateRow = await db.prepare("SELECT state_json FROM bot_states WHERE bot='main' AND user_id=?").bind(USER_ID).first();
    expect(JSON.parse(stateRow.state_json).masterGesture).toBeUndefined();
  });

  it("заявка мастера: повторная заявка при ожидающей отклоняется", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, callbackUpdate(1130, USER, "master:apply"), env);
    await post(db, videoNoteUpdate(1131, USER, "vid1"), env);
    sent = [];
    await post(db, callbackUpdate(1132, USER, "master:apply"), env);
    await post(db, videoNoteUpdate(1133, USER, "vid2"), env);
    expect(lastSend("sendMessage").payload.text).toContain("Заявка уже ожидает проверки");
    const count = await db.prepare("SELECT COUNT(*) AS n FROM master_requests").first();
    expect(count.n).toBe(1);
  });

  it("заявка мастера: кружок без активной заявки игнорируется", async () => {
    const db = createDb();
    await post(db, videoNoteUpdate(1140, USER, "vid9"));
    expect(sends("sendMessage").length).toBe(0);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM master_requests").first()).toEqual({ n: 0 });
  });

  it("генерация: фото-референсы копятся в bot_media, подпись становится пожеланием", async () => {
    const db = createDb();
    await seedEntitlement(db);
    const env = envFor(db);
    await post(db, callbackUpdate(1150, USER, "generate:start"), env);
    expect(lastSend("editMessageText").payload.text).toContain("Отправь от 1 до 6 фото");
    await post(db, photoUpdate(1151, USER, "ph1", "хочу молочный"), env);
    expect(lastSend("sendMessage").payload.text).toContain("Референс 1/6 добавлен");
    expect(lastSend("sendMessage").payload.reply_markup.inline_keyboard.flat().some(b => b.callback_data === "generate:run")).toBe(true);
    await post(db, photoUpdate(1152, USER, "ph2"), env);
    expect(lastSend("sendMessage").payload.text).toContain("Референс 2/6");
    const refs = await db.prepare("SELECT file_id FROM bot_media WHERE kind='generation_ref' ORDER BY id").all();
    expect(refs.results.map(r => r.file_id)).toEqual(["ph1", "ph2"]);
    const stateRow = await db.prepare("SELECT state_json FROM bot_states WHERE bot='main' AND user_id=?").bind(USER_ID).first();
    expect(JSON.parse(stateRow.state_json).generationPreferences).toBe("хочу молочный");
  });

  it("генерация: без доступа — отказ со ссылкой на сайт", async () => {
    const db = createDb();
    await post(db, callbackUpdate(1160, USER, "generate:start"));
    expect(lastSend("editMessageText").payload.text).toContain("нужен активный пакет или подписка");
    expect(lastSend("editMessageText").payload.text).toContain("nailmood.pages.dev");
  });

  it("генерация: run списывает entitlement, шлёт 3 фото и чистит состояние", async () => {
    const db = createDb();
    await seedEntitlement(db);
    const env = envFor(db);
    await post(db, callbackUpdate(1170, USER, "generate:start"), env);
    await post(db, photoUpdate(1171, USER, "ph1", "вайб"), env);
    sent = [];
    const res = await post(db, callbackUpdate(1172, USER, "generate:run"), env);
    expect(res.status).toBe(200);
    // Прогресс-сообщение, затем 3 AI-фото и финальный текст.
    expect(sends("sendMessage").some(c => String(c.payload.text || "").includes("AI создаёт идеи") || String(c.payload.caption || "").includes("AI создаёт идеи")) ||
      sends("editMessageText").some(c => String(c.payload.text).includes("AI создаёт идеи"))).toBe(true);
    const photos = sends("sendPhoto");
    expect(photos.length).toBe(3);
    expect(photos[0].payload.caption).toContain("AI-концепт 1/3");
    // 08.11.2026: картинка провайдера приходит байтами через image-CDN (Photon),
// в Telegram уходит файлом; копия ложится в media_blobs и output_json.
    expect(photos[0].payload.photo).not.toMatch(/^https?:/);
    expect(photos[0].payload.__files).toBe(1);
    const copies = await db.prepare("SELECT COUNT(*) AS n FROM media_blobs").first();
    expect(copies.n).toBe(3);
    const genRow = await db.prepare("SELECT output_json FROM generations").first();
    expect(JSON.parse(genRow.output_json)).toHaveLength(3);
    expect(JSON.parse(genRow.output_json)[0]).toMatchObject({ fileId: "p1" });
    expect(JSON.parse(genRow.output_json)[0].blobId).toBeGreaterThan(0);
    expect(JSON.parse(genRow.output_json)[0].sizeBytes).toBe(PNG_BYTES.length);
    const finalEdit = sends("editMessageText").find(c => String(c.payload.text).includes("Готово: 3 AI-концепта"));
    expect(finalEdit).toBeTruthy();
    // Entitlement списан, генерация succeeded, референсы удалены, состояние сброшено.
    const ent = await db.prepare("SELECT generations_remaining FROM entitlements").first();
    expect(ent.generations_remaining).toBe(4);
    const gen = await db.prepare("SELECT status FROM generations").first();
    expect(gen.status).toBe("succeeded");
    expect(await db.prepare("SELECT COUNT(*) AS n FROM bot_media WHERE kind='generation_ref'").first()).toEqual({ n: 0 });
    const stateRow = await db.prepare("SELECT state_json FROM bot_states WHERE bot='main' AND user_id=?").bind(USER_ID).first();
    expect(JSON.parse(stateRow.state_json).generationActive).toBe(false);
  });

  it("генерация: run без референсов — alert, ничего не списано", async () => {
    const db = createDb();
    await seedEntitlement(db);
    const env = envFor(db);
    await post(db, callbackUpdate(1180, USER, "generate:start"), env);
    await post(db, callbackUpdate(1181, USER, "generate:run"), env);
    const alert = sends("answerCallbackQuery").find(c => String(c.payload.text).includes("хотя бы одно фото"));
    expect(alert).toBeTruthy();
    expect(await db.prepare("SELECT COUNT(*) AS n FROM generations").first()).toEqual({ n: 0 });
    const ent = await db.prepare("SELECT generations_remaining FROM entitlements").first();
    expect(ent.generations_remaining).toBe(5);
  });

  it("генерация: сбой провайдера возвращает кредит (refund)", async () => {
    const db = createDb();
    await seedEntitlement(db);
    // Ломный image-провайдер: отдельный сервер не поднимаем — 500 из /broken
    // на IMAGE_AI_BASE_URL/AI_BASE_URL (обе модели ходят в chat/completions).
    const env = envFor(db, { IMAGE_AI_BASE_URL: `${apiRoot}/broken`, AI_BASE_URL: `${apiRoot}/broken` });
    await post(db, callbackUpdate(1190, USER, "generate:start"), env);
    await post(db, photoUpdate(1191, USER, "ph1"), env);
    sent = [];
    await post(db, callbackUpdate(1192, USER, "generate:run"), env);
    const failed = sends("editMessageText").find(c => String(c.payload.text).includes("Генерация не удалась"));
    expect(failed).toBeTruthy();
    const gen = await db.prepare("SELECT status FROM generations").first();
    expect(gen.status).toBe("failed");
    const ent = await db.prepare("SELECT generations_remaining FROM entitlements").first();
    expect(ent.generations_remaining).toBe(5);
  });

  it("генерация: вторая попытка в пределах минуты блокируется rate-limit", async () => {
    const db = createDb();
    await seedEntitlement(db);
    const env = envFor(db);
    await post(db, callbackUpdate(1200, USER, "generate:start"), env);
    await post(db, photoUpdate(1201, USER, "ph1"), env);
    await post(db, callbackUpdate(1202, USER, "generate:run"), env);
    sent = [];
    // После успеха состояние сброшено — заново запускаем сбор, добавляем фото
    // и пробуем run в пределах минутного окна rate-limit.
    await post(db, callbackUpdate(1203, USER, "generate:start"), env);
    await post(db, photoUpdate(1204, USER, "ph2"), env);
    await post(db, callbackUpdate(1205, USER, "generate:run"), env);
    const alert = sends("answerCallbackQuery").find(c => String(c.payload.text).includes("Слишком много попыток"));
    expect(alert).toBeTruthy();
    const count = await db.prepare("SELECT COUNT(*) AS n FROM generations").first();
    expect(count.n).toBe(1);
  });

  it("owner: /rolelist, /setrole, /removerole с синхронизацией users.role", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, textUpdate(1210, OWNER, "/rolelist"), env);
    expect(lastSend("sendMessage").payload.text).toContain("Текущие роли");
    await post(db, textUpdate(1211, OWNER, `/setrole ${USER_ID} мастер`), env);
    expect(lastSend("sendMessage").payload.text).toContain("назначена роль: мастер");
    const roleRow = await db.prepare("SELECT role FROM user_roles WHERE telegram_id=?").bind(USER_ID).first();
    expect(roleRow.role).toBe("мастер");
    // users.role синхронизирован (sync_website_role → прямая запись).
    const websiteRole = await db.prepare("SELECT role FROM users WHERE telegram_id=?").bind(String(USER_ID)).first();
    expect(websiteRole.role).toBe("master");
    await post(db, textUpdate(1212, OWNER, `/removerole ${USER_ID}`), env);
    expect(lastSend("sendMessage").payload.text).toContain("снята");
    expect((await db.prepare("SELECT role FROM user_roles WHERE telegram_id=?").bind(USER_ID).first()).role).toBe("пользователь");
  });

  it("owner-команды недоступны обычному пользователю", async () => {
    const db = createDb();
    await post(db, textUpdate(1220, USER, "/setrole 5 мастер"));
    expect(lastSend("sendMessage").payload.text).toContain("только владельцу");
    expect(await db.prepare("SELECT COUNT(*) AS n FROM user_roles").first()).toEqual({ n: 0 });
  });

  it("owner: /setrole с неизвестной ролью отвечает списком", async () => {
    const db = createDb();
    await post(db, textUpdate(1230, OWNER, `/setrole ${USER_ID} император`));
    expect(lastSend("sendMessage").payload.text).toContain("Неизвестная роль");
  });

  it("owner: /grant_package выдаёт entitlement и уведомляет пользователя", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, textUpdate(1240, OWNER, `/grant_package ${USER_ID} Старт`), env);
    expect(lastSend("sendMessage").payload.text).toContain("выдан пакет «Старт»");
    const ent = await db.prepare("SELECT e.* FROM entitlements e JOIN users u ON u.id=e.user_id WHERE u.telegram_id=?").bind(String(USER_ID)).first();
    expect(ent).toBeTruthy();
    expect(ent.product_name).toBe("Старт");
    expect(ent.generations_remaining).toBe(5);
    expect(ent.source).toBe("manual");
    const notify = sends("sendMessage").find(c => c.payload.chat_id === USER_ID);
    expect(String(notify.payload.text)).toContain("🎁 Тебе вручную выдан пакет");
  });

  it("owner: /grant_subscription — дневной лимит подписки", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, textUpdate(1250, OWNER, `/grant_subscription ${USER_ID} Pro`), env);
    expect(lastSend("sendMessage").payload.text).toContain("выдана подписка «Pro»");
    const ent = await db.prepare("SELECT e.* FROM entitlements e JOIN users u ON u.id=e.user_id WHERE u.telegram_id=?").bind(String(USER_ID)).first();
    expect(ent.product_type).toBe("subscription");
    expect(ent.daily_generations).toBe(8);
    expect(ent.generations_remaining).toBe(8);
  });

  it("owner: /grant_package с неверным именем — справка формата", async () => {
    const db = createDb();
    // 10.12.2026: в подсказке короткая команда, длинная осталась алиасом.
    await post(db, textUpdate(1260, OWNER, `/grant_package ${USER_ID} Премиум`));
    expect(lastSend("sendMessage").payload.text).toContain("Формат: /pkg");
    expect(await db.prepare("SELECT COUNT(*) AS n FROM entitlements").first()).toEqual({ n: 0 });
  });

  it("owner: короткие /pkg и /sub работают наравне с длинными алиасами", async () => {
    const pkgDb = createDb();
    await post(pkgDb, textUpdate(1261, OWNER, `/pkg ${USER_ID} Старт`), envFor(pkgDb));
    expect(lastSend("sendMessage").payload.text).toContain("выдан пакет «Старт»");
    expect((await pkgDb.prepare("SELECT product_name FROM entitlements").first()).product_name).toBe("Старт");

    const subDb = createDb();
    resetBotInfoCache(); // кэш bot-инстанса ключуется по токену, а не по БД
    await post(subDb, textUpdate(1262, OWNER, `/sub ${USER_ID} Pro`), envFor(subDb));
    expect(lastSend("sendMessage").payload.text).toContain("выдана подписка «Pro»");
    expect((await subDb.prepare("SELECT daily_generations FROM entitlements").first()).daily_generations).toBe(8);
  });

  it("owner: /sub при активной подписке отказывает и не создаёт вторую (19.12)", async () => {
    const db = createDb();
    const env = envFor(db);
    // Первая подписка — выдаётся как обычно.
    await post(db, textUpdate(1263, OWNER, `/sub ${USER_ID} Pro`), env);
    expect(lastSend("sendMessage").payload.text).toContain("выдана подписка «Pro»");
    resetBotInfoCache();
    // Вторая — отказ: у пользователя уже есть живая подписка.
    await post(db, textUpdate(1264, OWNER, `/sub ${USER_ID} Start`), env);
    expect(lastSend("sendMessage").payload.text).toContain("уже есть активная подписка");
    const subs = await db.prepare(
      "SELECT COUNT(*) AS n FROM entitlements WHERE product_type='subscription'"
    ).first();
    expect(subs).toEqual({ n: 1 });
    // Пакет при живой подписке по-прежнему выдаётся (ограничение только на подписки).
    resetBotInfoCache();
    await post(db, textUpdate(1265, OWNER, `/pkg ${USER_ID} Старт`), env);
    expect(lastSend("sendMessage").payload.text).toContain("выдан пакет «Старт»");
  });

  it("owner: /news рассылает только недоставленным и считает", async () => {
    const db = createDb();
    const env = envFor(db);
    await db.prepare("INSERT INTO user_starts (user_id,username,display_name) VALUES (?,?,?)").bind(USER_ID, "tester", "Тест").run();
    await db.prepare("INSERT INTO user_starts (user_id,username,display_name) VALUES (?,?,?)").bind(888, "", "Второй").run();
    await db.prepare("INSERT INTO news_deliveries (user_id) VALUES (?)").bind(USER_ID).run();
    await post(db, textUpdate(1270, OWNER, "/news"), env);
    expect(lastSend("sendMessage").payload.text).toContain("отправлено 1, не доставлено 0");
    expect(await db.prepare("SELECT 1 FROM news_deliveries WHERE user_id=888").first()).toBeTruthy();
  });

  it("owner: /news с текстом — broadcast всем пользователям, приглашения не трогает", async () => {
    const db = createDb();
    const env = envFor(db);
    await db.prepare("INSERT INTO user_starts (user_id,username,display_name) VALUES (?,?,?)").bind(USER_ID, "tester", "Тест").run();
    await db.prepare("INSERT INTO user_starts (user_id,username,display_name) VALUES (?,?,?)").bind(888, "", "Второй").run();
    // 888 уже получил приглашение — но broadcast идёт ВСЕМ, независимо от news_deliveries.
    await db.prepare("INSERT INTO news_deliveries (user_id) VALUES (?)").bind(888).run();
    await post(db, textUpdate(1275, OWNER, "/news Скидка 20% на выходные"), env);
    const broadcasts = sends("sendMessage").filter(c => c.payload.chat_id === USER_ID || c.payload.chat_id === 888);
    expect(broadcasts.length).toBe(2);
    for (const b of broadcasts) expect(b.payload.text).toBe("📢 Скидка 20% на выходные");
    expect(lastSend("sendMessage").payload.text).toContain("доставлено 2, не доставлено 0");
    // news_deliveries не изменился broadcast'ом (888 был и остался, USER_ID НЕ добавлен).
    expect(await db.prepare("SELECT COUNT(*) AS n FROM news_deliveries").first()).toEqual({ n: 1 });
  });

  it("owner: /starts — журнал первых запусков в московском времени", async () => {
    const db = createDb();
    const env = envFor(db);
    await db.prepare("INSERT INTO user_starts (user_id,username,display_name,started_at) VALUES (?,?,?,?)").bind(USER_ID, "tester", "Тест", "2026-10-19 21:30:00").run();
    await post(db, textUpdate(1280, OWNER, "/starts"), env);
    const text = lastSend("sendMessage").payload.text;
    expect(text).toContain("2026-10-20 00:30:00");
    expect(text).toContain("@tester");
  });

  it("меню владельца отличается от меню пользователя", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, textUpdate(1290, OWNER, "/start"), env);
    // /start шлёт меню И новости (последним) — ищем сообщение именно с меню.
    const ownerMenu = sends("sendMessage").find(c => String(c.payload.text).includes("Добро пожаловать"));
    const ownerButtons = ownerMenu.payload.reply_markup.inline_keyboard.flat();
    // 20.12.2026: кнопка «Управление ролями» убрана — роли правятся в админке.
    expect(ownerButtons.some(b => b.callback_data === "roles")).toBe(false);
    expect(ownerButtons.some(b => b.callback_data === "master:apply")).toBe(false);
    await post(db, textUpdate(1291, USER, "/start"), env);
    const userMenu = sends("sendMessage").filter(c => String(c.payload.text).includes("Добро пожаловать")).pop();
    const userButtons = userMenu.payload.reply_markup.inline_keyboard.flat();
    expect(userButtons.some(b => b.callback_data === "roles")).toBe(false);
    expect(userButtons.some(b => b.callback_data === "master:apply")).toBe(true);
  });

  it("кнопки управления карточками (card:/reanalyze:) отвечают внятным alert", async () => {
    const db = createDb();
    await post(db, callbackUpdate(1300, OWNER, "card:search"));
    expect(lastSend("answerCallbackQuery").payload.text).toContain("Управление карточками");
    await post(db, callbackUpdate(1301, OWNER, "reanalyze:1:0"));
    expect(lastSend("answerCallbackQuery").payload.text).toContain("Управление карточками");
  });

  it("состояние диалога переживает изоляты (D1, не память)", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, callbackUpdate(1310, USER, "support:category:catalog"), env);
    // Новый «изолят»: сбрасываем кэш botInfo — обработчики читают состояние из D1.
    resetBotInfoCache();
    await post(db, textUpdate(1311, USER, "карточка не открывается"), env);
    const row = await db.prepare("SELECT category,text FROM bot_support_requests WHERE user_id=?").bind(USER_ID).first();
    expect(row).toEqual({ category: "catalog", text: "карточка не открывается" });
  });

  it("сайт: initData тест-бота принимается в TG_TEST_MODE (баг приёмки 20.10)", async () => {
    const db = createDb();
    const env = envFor(db);
    const initData = signedInitData(USER_ID, "1000:TESTMAIN");
    const request = new Request("https://api.example/me/favorites", { headers: { "X-Telegram-Init-Data": initData } });
    const res = await worker.fetch(request, env);
    expect(res.status).toBe(200);
    expect((await res.json()).designIds).toEqual([]);
    // Прод-токен по-прежнему принимается.
    const prodRequest = new Request("https://api.example/me/favorites", {
      headers: { "X-Telegram-Init-Data": signedInitData(USER_ID, "9999:PROD") },
    });
    const prodRes = await worker.fetch(prodRequest, { ...env, TELEGRAM_BOT_TOKEN: "9999:PROD" });
    expect(prodRes.status).toBe(200);
    // Без тест-режима initData тест-бота отвергается (fail-closed после cutover).
    const prodOnly = await worker.fetch(new Request("https://api.example/me/favorites", {
      headers: { "X-Telegram-Init-Data": signedInitData(USER_ID + 1, "1000:TESTMAIN") },
    }), { ...env, TG_TEST_MODE: "false", TELEGRAM_BOT_TOKEN: "9999:PROD" });
    expect(prodOnly.status).toBe(401);
  });

  it("ошибка обработчика не роняет вебхук в 500", async () => {
    const db = createDb();
    // Битый designs.colors не должен уронить ответ: фильтр по цвету с битым JSON.
    await db.prepare("INSERT INTO designs (id,title,description,colors,status) VALUES (1,'x','', '{broken','опубликован')").run();
    const res = await post(db, textUpdate(1320, USER, "/catalog"));
    expect(res.status).toBe(200);
  });
});
