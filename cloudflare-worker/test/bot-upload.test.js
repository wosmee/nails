// Фаза 3.5 миграции: загрузка фото в каталог (/upload, mastercard:*) и роут
// /img/:id (media_blobs). Реальный SQL-харнес + mock Bot API и AI-провайдера
// (паттерн bot-main.test.js). api.telegram.org из среды недостижим.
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

// Валидный минимальный JPEG 2x2 (jpegMetadata в ai.js не используется
// анализатором, но байты должны быть непустые).
const JPEG_BYTES = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x01, 0x00, 0x60, 0x00, 0x60, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x02, 0x03,
  0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  0xff, 0xd9,
]);

const ANALYSIS = {
  is_manicure_photo: true,
  relevance_confidence: 0.95,
  title: "Молочный френч",
  description: "Нежный молочный френч.",
  shape: "миндаль",
  length: "средние",
  colors: ["молочный"],
  style: "нежный",
  decor: [],
  materials: ["гель-лак"],
  technique: ["френч"],
  design_types: ["френч"],
  confidence: { shape: 0.9, length: 0.9, colors: 0.9, style: 0.9, decor: 0.9, materials: 0.9, technique: 0.9, design_types: 0.9 },
  inferred: { technique: [], decor: [] },
};

let apiRoot;
let server;
let sent;
let messageId = 100;
// Управление ответом AI-анализатора: { analysis } или { irrelevant: true }.
let aiMode;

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
      if (method === "answerCallbackQuery" || method === "deleteMessage" || method === "editMessageReplyMarkup") return reply(true);
      if (method === "getFile") return reply({ file_id: payload.file_id, file_unique_id: "u1", file_size: 41, file_path: `photos/${payload.file_id}.jpg` });
      // AI-анализатор (analyze.js): ответ без Telegram-обёртки.
      if (req.url.endsWith("/chat/completions")) {
        const content = aiMode.irrelevant
          ? JSON.stringify({ ...ANALYSIS, is_manicure_photo: false })
          : JSON.stringify(aiMode.analysis || ANALYSIS);
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      }
      return reply(true);
    });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  apiRoot = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => server?.close());
beforeEach(() => { sent = []; messageId = 100; aiMode = {}; resetBotInfoCache(); });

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
    AI_API_KEY: "analyzer-key", AI_BASE_URL: `${apiRoot}/ai`, AI_ANALYZER_MODEL: "analyzer",
    // Пул разметки — tooken.club, gpt-6-luna (19.12.2026); в тестах
    // TOOKEN_ANALYZER_BASE_URL направляет пул на тот же мок-сервер.
    TOOKEN_ANALYZER_KEY: "tooken-test-key", TOOKEN_ANALYZER_BASE_URL: `${apiRoot}/ai`,
    ...extra,
  };
}

const OWNER = { id: OWNER_ID, is_bot: false, first_name: "Владелец" };
const MASTER = { id: MASTER_ID, is_bot: false, first_name: "Мастер", username: "master_nn" };
const USER = { id: USER_ID, is_bot: false, first_name: "Тест", username: "tester" };

function post(db, update, env, kind = "main") {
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

function photoUpdate(updateId, user, fileId, caption = undefined) {
  return messageUpdate(updateId, user, {
    photo: [{ file_id: fileId, width: 100, height: 100 }, { file_id: fileId, width: 800, height: 800 }],
    caption,
  });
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

async function seedMasterRole(db, telegramId = MASTER_ID) {
  await db.prepare("INSERT INTO user_roles (telegram_id,role) VALUES (?,?)").bind(telegramId, "мастер").run();
}

async function seedDraft(db, { id, creatorId = MASTER_ID, status = "черновик", catalogKind = "мастера", imagePath = `blob:${900 + id}` } = {}) {
  await db.prepare(
    "INSERT INTO designs (id,title,description,shape,length,status,catalog_kind,creator_id,creator_username,image_path) VALUES (?,?,'AI-описание','миндаль','средние',?,?,?,?,?)"
  ).bind(id, `Черновик ${id}`, status, catalogKind, creatorId, "@master_nn", imagePath).run();
}

async function stateOf(db, userId) {
  const row = await db.prepare("SELECT state_json FROM bot_states WHERE bot='main' AND user_id=?").bind(userId).first();
  return row ? JSON.parse(row.state_json) : {};
}

describe("/upload — общий каталог (фаза 3.5)", () => {
  it("/upload владельца: состояние uploadActive, приглашение с клавиатурой", async () => {
    const db = createDb();
    const res = await post(db, textUpdate(5001, OWNER, "/upload"));
    expect(res.status).toBe(200);
    expect(lastSend("sendMessage").payload.text).toContain("Отправь до 30 фото");
    const buttons = lastSend("sendMessage").payload.reply_markup.inline_keyboard.flat();
    expect(buttons.map(b => b.callback_data)).toContain("upload:finish");
    const state = await stateOf(db, OWNER_ID);
    expect(state.uploadActive).toBe(true);
    expect(state.uploadKind).toBe("общий");
    expect(state.uploadCount).toBe(0);
  });

  it("/upload обычного пользователя: отказ с меню", async () => {
    const db = createDb();
    await post(db, textUpdate(5002, USER, "/upload"));
    expect(lastSend("sendMessage").payload.text).toContain("Добавлять фото могут только");
    expect((await stateOf(db, USER_ID)).uploadActive).toBeUndefined();
  });

  it("фото при отправке: blob + строка очереди (released=0), AI-запросов нет, карточки нет", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, textUpdate(5010, OWNER, "/upload"), env);
    sent = [];
    const res = await post(db, photoUpdate(5011, OWNER, "ph-upload-1"), env);
    expect(res.status).toBe(200);
    // Blob записан, байты совпадают по длине.
    const blob = await db.prepare("SELECT id,mime_type,size_bytes,length(data) AS len FROM media_blobs").first();
    expect(blob).toBeTruthy();
    expect(blob.mime_type).toBe("image/jpeg");
    expect(blob.len).toBe(JPEG_BYTES.length);
    // Очередь: строка queued, НЕ отпущена (разметка стартует по кнопке).
    const queued = await db.prepare("SELECT * FROM markup_queue").first();
    expect(queued).toBeTruthy();
    expect(queued.status).toBe("queued");
    expect(queued.released).toBe(0);
    expect(queued.blob_id).toBe(blob.id);
    expect(queued.image_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(queued.position).toBe(1);
    expect(queued.chat_id).toBe(OWNER_ID);
    // AI-провайдер НЕ дёргался: разметка только после «Завершить загрузку».
    expect(sent.filter(c => c.url.includes("/chat/completions")).length).toBe(0);
    expect((await db.prepare("SELECT COUNT(*) AS c FROM designs").first()).c).toBe(0);
    // Юзер получил подтверждение сохранения с номером фото в пакете.
    expect(lastSend("sendMessage").payload.text).toContain("Завершить загрузку");
    expect(lastSend("sendMessage").payload.text).toContain("Фото 1/30");
    // Счётчик пакета увеличен.
    expect((await stateOf(db, OWNER_ID)).uploadCount).toBe(1);
  });

  it("upload:finish отпускает очередь; минутный крон размечает и создаёт карточку", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, textUpdate(5015, OWNER, "/upload"), env);
    await post(db, photoUpdate(5016, OWNER, "ph-queued"), env);
    sent = [];
    await post(db, callbackUpdate(5017, OWNER, "upload:finish"), env);
    // Кнопка: очередь отпущена, строка остаётся queued до крона.
    expect((await db.prepare("SELECT released FROM markup_queue").first()).released).toBe(1);
    expect((await db.prepare("SELECT status FROM markup_queue").first()).status).toBe("queued");
    expect((await stateOf(db, OWNER_ID)).uploadActive).toBeUndefined();
    expect(lastSend("editMessageText").payload.text).toContain("очереди разметки");
    // Крон: claim → AI → карточка → done.
    await worker.scheduled({ cron: "* * * * *" }, env, { waitUntil() {} });
    const row = await db.prepare("SELECT status,last_error FROM markup_queue").first();
    expect(row.status).toBe("done");
    const blob = await db.prepare("SELECT id FROM media_blobs").first();
    const card = await db.prepare("SELECT * FROM designs WHERE image_path=?").bind(`blob:${blob.id}`).first();
    expect(card).toBeTruthy();
    expect(card.status).toBe("опубликован");
    expect(card.title).toBe("Молочный френч");
    expect(card.ai_image_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(card.ai_review_status).toBe("проверено AI");
    expect(card.creator_id).toBeNull(); // общий каталог — без creator
    // Прогресс-сообщение отредактировано в результат разметки.
    expect(sends("editMessageText").some(c => String(c.payload.text).includes("размечено и добавлено"))).toBe(true);
    expect(lastSend("editMessageText").payload.text).toContain("Молочный френч");
  });

  it("до upload:finish крон очередь НЕ трогает (released=0)", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, textUpdate(5018, OWNER, "/upload"), env);
    await post(db, photoUpdate(5019, OWNER, "ph-wait"), env);
    sent = [];
    await worker.scheduled({ cron: "* * * * *" }, env, { waitUntil() {} });
    expect(sent.filter(c => c.url.includes("/chat/completions")).length).toBe(0);
    const row = await db.prepare("SELECT status FROM markup_queue").first();
    expect(row.status).toBe("queued");
  });

  it("AI: «не маникюр» — после крона blob удалён, карточки нет, статус skipped", async () => {
    const db = createDb();
    aiMode.irrelevant = true;
    const env = envFor(db);
    await post(db, textUpdate(5020, OWNER, "/upload"), env);
    await post(db, photoUpdate(5021, OWNER, "ph-bad"), env);
    await post(db, callbackUpdate(5022, OWNER, "upload:finish"), env);
    await worker.scheduled({ cron: "* * * * *" }, env, { waitUntil() {} });
    expect((await db.prepare("SELECT status FROM markup_queue").first()).status).toBe("skipped");
    expect((await db.prepare("SELECT COUNT(*) AS c FROM media_blobs").first()).c).toBe(0);
    expect((await db.prepare("SELECT COUNT(*) AS c FROM designs").first()).c).toBe(0);
    expect(sends("editMessageText").some(c => String(c.payload.text).includes("не распознал маникюр"))).toBe(true);
  });

  it("дубликат по ai_image_hash: копия не анализируется, blob не создаётся", async () => {
    const db = createDb();
    const env = envFor(db);
    await db.prepare("INSERT INTO designs (id,title,description,ai_image_hash,image_path,status) VALUES (1,'Существующий','',?,'photos/old.jpg','опубликован')")
      .bind(await hashOf(JPEG_BYTES)).run();
    await post(db, textUpdate(5030, OWNER, "/upload"), env);
    sent = [];
    await post(db, photoUpdate(5031, OWNER, "ph-dup"), env);
    expect((await db.prepare("SELECT COUNT(*) AS c FROM media_blobs").first()).c).toBe(0);
    expect(sent.filter(c => c.url.includes("/chat/completions")).length).toBe(0);
    expect(lastSend("sendMessage").payload.text).toContain("Такое же фото уже есть");
  });

  it("upload:finish без фото: сообщение «новых фото не было», состояние очищено", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, textUpdate(5040, OWNER, "/upload"), env);
    sent = [];
    await post(db, callbackUpdate(5042, OWNER, "upload:finish"), env);
    const edit = sends("editMessageText")[0];
    expect(edit.payload.text.toLowerCase()).toContain("новых фото для разметки не было");
    const state = await stateOf(db, OWNER_ID);
    expect(state.uploadActive).toBeUndefined();
    expect(state.uploadCount).toBeUndefined();
  });

  it("upload:cancel: не размеченные фото вычищены из очереди и blob, состояние очищено", async () => {
    const db = createDb();
    const env = envFor(db);
    await post(db, textUpdate(5050, OWNER, "/upload"), env);
    await post(db, photoUpdate(5051, OWNER, "ph-c1"), env);
    await post(db, callbackUpdate(5052, OWNER, "upload:cancel"), env);
    expect((await db.prepare("SELECT COUNT(*) AS c FROM designs").first()).c).toBe(0);
    expect((await db.prepare("SELECT COUNT(*) AS c FROM media_blobs").first()).c).toBe(0);
    expect((await db.prepare("SELECT status FROM markup_queue").first()).status).toBe("skipped");
    expect((await stateOf(db, OWNER_ID)).uploadActive).toBeUndefined();
    expect(sends("editMessageText").some(c => String(c.payload.text).includes("Загрузка отменена"))).toBe(true);
  });

  it("фото без активной загрузки игнорируется (поддержка/генерация не задеты)", async () => {
    const db = createDb();
    await post(db, photoUpdate(5060, OWNER, "ph-idle"), envFor(db));
    expect((await db.prepare("SELECT COUNT(*) AS c FROM media_blobs").first()).c).toBe(0);
    expect(sends("sendMessage").length).toBe(0);
  });
});

describe("upload:start из меню и каталог мастеров (фаза 3.5)", () => {
  it("upload:start:мастера от мастера: черновик с кнопками публикации", async () => {
    const db = createDb();
    await seedMasterRole(db);
    const env = envFor(db);
    await post(db, callbackUpdate(5100, MASTER, "upload:start:мастера"), env);
    const state = await stateOf(db, MASTER_ID);
    expect(state.uploadKind).toBe("мастера");
    sent = [];
    await post(db, photoUpdate(5101, MASTER, "ph-master"), env);
    // Фото ушло в очередь: карточки ещё нет (AI — после «Завершить загрузку»).
    expect((await db.prepare("SELECT COUNT(*) AS c FROM designs").first()).c).toBe(0);
    const queued = await db.prepare("SELECT * FROM markup_queue").first();
    expect(queued.catalog_kind).toBe("мастера");
    expect(queued.username).toBe("master_nn");
    sent = [];
    await post(db, callbackUpdate(5102, MASTER, "upload:finish"), env);
    await worker.scheduled({ cron: "* * * * *" }, env, { waitUntil() {} });
    // Черновик: status=черновик, creator_id и @username записаны.
    const card = await db.prepare("SELECT * FROM designs WHERE catalog_kind='мастера'").first();
    expect(card.status).toBe("черновик");
    expect(card.creator_id).toBe(MASTER_ID);
    expect(card.creator_username).toBe("@master_nn");
    // Фото черновика с caption «Черновик для каталога мастеров» и кнопками.
    const photo = sends("sendPhoto")[0];
    expect(photo).toBeTruthy();
    expect(String(photo.payload.caption)).toContain("Черновик для каталога мастеров");
    const buttons = JSON.parse(photo.payload.reply_markup).inline_keyboard.flat();
    expect(buttons.map(b => b.callback_data)).toContain(`mastercard:publish:${card.id}`);
    // Прогресс-сообщение удалено (фото в текст не редактируется).
    expect(sends("deleteMessage").length).toBeGreaterThan(0);
  });

  it("upload:start:мастера от администратора без роли мастера: alert про подтверждённых мастеров", async () => {
    const db = createDb();
    // catalog_upload есть у администратора, но «мастера» — только у ROLE_MASTER
    // (порядок проверок из begin_upload в bot.py).
    await db.prepare("INSERT INTO user_roles (telegram_id,role) VALUES (?,?)").bind(USER_ID, "администратор").run();
    await post(db, callbackUpdate(5110, USER, "upload:start:мастера"), envFor(db));
    const answer = sends("answerCallbackQuery")[0];
    expect(answer.payload.show_alert).toBe(true);
    expect(answer.payload.text).toContain("только подтверждённые мастера");
  });

  it("upload:start:общий от пользователя без прав: alert", async () => {
    const db = createDb();
    await post(db, callbackUpdate(5111, USER, "upload:start:общий"), envFor(db));
    const answer = sends("answerCallbackQuery")[0];
    expect(answer.payload.show_alert).toBe(true);
    expect(answer.payload.text).toContain("Добавлять фото могут только");
  });
});

describe("mastercard:* (фаза 3.5)", () => {
  it("publish: черновик публикуется", async () => {
    const db = createDb();
    await seedMasterRole(db);
    await seedDraft(db, { id: 60 });
    const env = envFor(db);
    await post(db, callbackUpdate(5200, MASTER, "mastercard:publish:60"), env);
    expect((await db.prepare("SELECT status FROM designs WHERE id=60").first()).status).toBe("опубликован");
    expect(sends("editMessageText").some(c => String(c.payload.text).includes("Карточка опубликована"))).toBe(true);
  });

  it("publish чужого черновика: alert, статус не меняется", async () => {
    const db = createDb();
    await seedMasterRole(db, 666);
    await seedDraft(db, { id: 61, creatorId: 666 });
    await post(db, callbackUpdate(5201, MASTER, "mastercard:publish:61"), envFor(db));
    const answer = sends("answerCallbackQuery")[0];
    expect(answer.payload.show_alert).toBe(true);
    expect(answer.payload.text).toContain("только его мастер");
    expect((await db.prepare("SELECT status FROM designs WHERE id=61").first()).status).toBe("черновик");
  });

  it("publish опубликованной карточки: alert «Черновик мастера не найден»", async () => {
    const db = createDb();
    await seedMasterRole(db);
    await seedDraft(db, { id: 62, status: "опубликован" });
    await post(db, callbackUpdate(5202, MASTER, "mastercard:publish:62"), envFor(db));
    expect(sends("answerCallbackQuery")[0].payload.text).toContain("Черновик мастера не найден");
  });

  it("edit → текст: описание заменено, состояние editingMasterDraft очищено", async () => {
    const db = createDb();
    await seedMasterRole(db);
    await seedDraft(db, { id: 63 });
    const env = envFor(db);
    await post(db, callbackUpdate(5210, MASTER, "mastercard:edit:63"), env);
    expect((await stateOf(db, MASTER_ID)).editingMasterDraft).toBe(63);
    await post(db, textUpdate(5211, MASTER, "Мой собственный текст описания"), env);
    const card = await db.prepare("SELECT description FROM designs WHERE id=63").first();
    expect(card.description).toBe("Мой собственный текст описания");
    expect((await stateOf(db, MASTER_ID)).editingMasterDraft).toBeUndefined();
    expect(sends("sendMessage").some(c => String(c.payload.text).includes("Описание обновлено"))).toBe(true);
  });

  it("edit: пустой текст — подсказка, описание не меняется", async () => {
    const db = createDb();
    await seedMasterRole(db);
    await seedDraft(db, { id: 64 });
    const env = envFor(db);
    await post(db, callbackUpdate(5220, MASTER, "mastercard:edit:64"), env);
    await post(db, textUpdate(5221, MASTER, "   "), env);
    expect((await db.prepare("SELECT description FROM designs WHERE id=64").first()).description).toBe("AI-описание");
    expect(lastSend("sendMessage").payload.text).toContain("одним сообщением");
    expect((await stateOf(db, MASTER_ID)).editingMasterDraft).toBe(64);
  });

  it("discard: статус «скрыт»", async () => {
    const db = createDb();
    await seedMasterRole(db);
    await seedDraft(db, { id: 65 });
    await post(db, callbackUpdate(5230, MASTER, "mastercard:discard:65"), envFor(db));
    expect((await db.prepare("SELECT status FROM designs WHERE id=65").first()).status).toBe("скрыт");
    expect(sends("editMessageText").some(c => String(c.payload.text).includes("не опубликована"))).toBe(true);
  });

  it("card:/reanalyze: по-прежнему отвод в админку", async () => {
    const db = createDb();
    await post(db, callbackUpdate(5240, OWNER, "card:search"), envFor(db));
    expect(sends("answerCallbackQuery")[0].payload.text).toContain("Управление карточками");
  });
});

describe("роут /img/:id и витрина (фаза 3.5)", () => {
  it("/img/:id отдаёт байты blob с content-type и кэш-заголовками", async () => {
    const db = createDb();
    await db.prepare("INSERT INTO media_blobs (mime_type,data,size_bytes,file_name) VALUES ('image/jpeg',?,?,?)")
      .bind(JPEG_BYTES, JPEG_BYTES.length, "x.jpg").run();
    const blob = await db.prepare("SELECT id FROM media_blobs").first();
    const res = await worker.fetch(new Request(`https://api.example/img/${blob.id}`), { DB: db });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("cache-control")).toContain("immutable");
    const body = new Uint8Array(await res.arrayBuffer());
    expect(body.length).toBe(JPEG_BYTES.length);
    expect(body[0]).toBe(0xff);
  });

  it("/img/ неизвестного id → 404", async () => {
    const db = createDb();
    const res = await worker.fetch(new Request("https://api.example/img/999999"), { DB: db });
    expect(res.status).toBe(404);
  });

  it("/catalog: blob-карточка получает относительный /img URL (same-origin прокси), webp-карточка — прежний путь", async () => {
    const db = createDb();
    await db.prepare("INSERT INTO media_blobs (mime_type,data,size_bytes) VALUES ('image/jpeg',?,?)").bind(JPEG_BYTES, JPEG_BYTES.length).run();
    const blob = await db.prepare("SELECT id FROM media_blobs").first();
    await db.prepare("INSERT INTO designs (id,title,description,colors,status,image_path) VALUES (1,'Старая','','[]','опубликован','photos/1.jpg')").run();
    await db.prepare("INSERT INTO designs (id,title,description,colors,status,image_path) VALUES (2,'Новая','','[]','опубликован',?)").bind(`blob:${blob.id}`).run();
    const res = await worker.fetch(new Request("https://api.example/catalog"), { DB: db });
    const body = await res.json();
    const byId = Object.fromEntries(body.designs.map(d => [d.id, d]));
    expect(byId[1].image).toBe("images/1.webp");
    expect(byId[1].thumbnailSrcset).toContain("320w");
    expect(byId[2].image).toBe(`/img/${blob.id}`);
    expect(byId[2].thumbnail).toBe(`/img/${blob.id}`);
    expect(byId[2].thumbnailSrcset).toBe("");
  });
});

async function hashOf(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

describe("очередь разметки: ретрай на перегрузку провайдера и лимит одновременности (21.12.2026)", () => {
  async function seedReleasedRow(db, overrides = {}) {
    await db.prepare("INSERT INTO media_blobs (mime_type,data,size_bytes,file_name) VALUES ('image/jpeg',?,?,'q.jpg')")
      .bind(JPEG_BYTES, JPEG_BYTES.length).run();
    const blob = await db.prepare("SELECT id FROM media_blobs ORDER BY id DESC").first();
    await db.prepare(
      "INSERT INTO markup_queue (blob_id,catalog_kind,user_id,username,chat_id,message_id,position,image_hash,released) VALUES (?,?,?,?,?,?,?,?,'1')"
    ).bind(blob.id, "общий", OWNER_ID, "owner", OWNER_ID, 3000 + (overrides.position || 1), overrides.position || 1, "h" + (overrides.position || 1)).run();
    return db.prepare("SELECT id FROM markup_queue ORDER BY id DESC").first();
  }

  it("429 от провайдера: attempts+1, строка возвращается в queued, юзеру — уведомление", async () => {
    const db = createDb();
    const env = envFor(db, {
      FETCH: async (url) => {
        if (String(url).includes("/chat/completions")) {
          return new Response(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "queue_full" } }), { status: 429 });
        }
        return Response.json({ ok: true, result: { message_id: 1 } });
      },
    });
    await seedReleasedRow(db);
    await worker.scheduled({ cron: "* * * * *" }, env, { waitUntil() {} });
    const row = await db.prepare("SELECT status,attempts FROM markup_queue").first();
    expect(row.status).toBe("queued");
    expect(row.attempts).toBe(1);
    expect(sends("editMessageText").some(c => String(c.payload.text).includes("Провайдер AI перегружен"))).toBe(true);
    // Повтор на следующем тике при живом провайдере доводит до done.
    aiMode.analysis = ANALYSIS;
    await worker.scheduled({ cron: "* * * * *" }, envFor(db), { waitUntil() {} });
    expect((await db.prepare("SELECT status FROM markup_queue").first()).status).toBe("done");
    expect((await db.prepare("SELECT COUNT(*) AS c FROM designs").first()).c).toBe(1);
  });

  it("устойчивый провал: после max_attempts строка failed, blob удалён", async () => {
    const db = createDb();
    const env = envFor(db, {
      FETCH: async (url) => {
        if (String(url).includes("/chat/completions")) return new Response("boom", { status: 502 });
        return Response.json({ ok: true, result: { message_id: 1 } });
      },
    });
    await seedReleasedRow(db);
    // max_attempts=3: тик1 → attempts=1 (queued), тик2 → attempts=2 (queued),
    // тик3 → attempts=3 → dead → failed.
    for (let i = 0; i < 3; i += 1) {
      await worker.scheduled({ cron: "* * * * *" }, env, { waitUntil() {} });
      // Свип stuck-running вернёт строки в queued между тиками (в тестах
      // started_at не двигается — эмулируем искусственно).
      if (i < 2) await db.prepare("UPDATE markup_queue SET status='queued'").run();
    }
    const row = await db.prepare("SELECT status,attempts FROM markup_queue").first();
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(3);
    expect((await db.prepare("SELECT COUNT(*) AS c FROM media_blobs").first()).c).toBe(0);
    expect(sends("editMessageText").some(c => String(c.payload.text).includes("Не удалось обработать фото"))).toBe(true);
  });

  it("AI_MARKUP_CONCURRENCY ограничивает батч тика", async () => {
    const db = createDb();
    for (let i = 1; i <= 5; i += 1) await seedReleasedRow(db, { position: i });
    const env = envFor(db, { AI_MARKUP_CONCURRENCY: "2" });
    sent = [];
    await worker.scheduled({ cron: "* * * * *" }, env, { waitUntil() {} });
    // За тик обрабатывается ровно AI_MARKUP_CONCURRENCY строк (проверка
    // лимита батча); строки берутся по очереди created_at.
    // 2 строки × 2 вызова (analysis + verification) — не больше.
    expect(sent.filter(c => c.url.includes("/chat/completions")).length).toBeLessThanOrEqual(4);
    // Заявлено ровно AI_MARKUP_CONCURRENCY строк (второй из пяти одинаковых
    // JPEG — дедуп → skipped, это тоже завершённая обработка).
    const claimed = await db.prepare("SELECT COUNT(*) AS c FROM markup_queue WHERE status IN ('done','skipped')").first();
    expect(claimed.c).toBe(2);
    const stillQueued = await db.prepare("SELECT COUNT(*) AS c FROM markup_queue WHERE status='queued'").first();
    expect(stillQueued.c).toBe(3);
  });
});

describe("фоторежимы взаимоисключающие (баг 26.10.2026: любое фото → референс)", () => {
  async function seedOwnerEntitlement(db) {
    await db.prepare("INSERT OR IGNORE INTO users (id,telegram_id) VALUES ('u-111','111')").run();
    await db.prepare(
      "INSERT INTO entitlements (id,user_id,product_type,product_name,generations_total,generations_remaining,source) VALUES ('ent-owner','u-111','package','Старт',5,5,'manual')"
    ).run();
  }

  it("легаси-залипание (generationActive И uploadActive): фото уходит в загрузку, состояние лечится", async () => {
    const db = createDb();
    const env = envFor(db);
    await db.prepare("INSERT INTO bot_states (bot,user_id,state_json,updated_at) VALUES ('main',?,?,'2026-10-26 08:24:53')")
      .bind(OWNER_ID, JSON.stringify({ generationActive: true, uploadActive: true, uploadKind: "общий", uploadCount: 0 })).run();
    await post(db, photoUpdate(6001, OWNER, "ph-stuck"), env);
    // Фото ушло в загрузку каталога, а не в референсы генерации.
    expect(await db.prepare("SELECT COUNT(*) AS n FROM bot_media WHERE kind='generation_ref'").first()).toEqual({ n: 0 });
    // Фото сохранено в очередь разметки (карточка появится после разметки).
    expect(await db.prepare("SELECT COUNT(*) AS n FROM designs").first()).toEqual({ n: 0 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM markup_queue").first()).toEqual({ n: 1 });
    // Состояние вылечено: generationActive погашен, uploadActive остался.
    const state = await stateOf(db, OWNER_ID);
    expect(state.generationActive).toBe(false);
    expect(state.uploadActive).toBe(true);
  });

  it("/upload после generate:start гасит generationActive, фото — в каталог", async () => {
    const db = createDb();
    await seedOwnerEntitlement(db);
    const env = envFor(db);
    await post(db, callbackUpdate(6010, OWNER, "generate:start"), env);
    expect((await stateOf(db, OWNER_ID)).generationActive).toBe(true);
    await post(db, textUpdate(6011, OWNER, "/upload"), env);
    const state = await stateOf(db, OWNER_ID);
    expect(state.generationActive).toBe(false);
    expect(state.uploadActive).toBe(true);
    sent = [];
    await post(db, photoUpdate(6012, OWNER, "ph-after-upload"), env);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM bot_media WHERE kind='generation_ref'").first()).toEqual({ n: 0 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM markup_queue").first()).toEqual({ n: 1 });
  });

  it("generate:start после /upload гасит загрузку, фото — в референсы", async () => {
    const db = createDb();
    await seedOwnerEntitlement(db);
    const env = envFor(db);
    await post(db, textUpdate(6020, OWNER, "/upload"), env);
    await post(db, callbackUpdate(6021, OWNER, "generate:start"), env);
    const state = await stateOf(db, OWNER_ID);
    expect(state.uploadActive).toBeUndefined();
    expect(state.generationActive).toBe(true);
    sent = [];
    await post(db, photoUpdate(6022, OWNER, "ph-after-gen"), env);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM bot_media WHERE kind='generation_ref'").first()).toEqual({ n: 1 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM designs").first()).toEqual({ n: 0 });
    expect(sends("sendMessage").some(c => String(c.payload.text).includes("Референс 1/6"))).toBe(true);
  });

  it("«🏠 Меню» гасит оба режима: следующее фото игнорируется", async () => {
    const db = createDb();
    await seedOwnerEntitlement(db);
    const env = envFor(db);
    await post(db, callbackUpdate(6030, OWNER, "generate:start"), env);
    await post(db, callbackUpdate(6031, OWNER, "menu"), env);
    const state = await stateOf(db, OWNER_ID);
    expect(state.generationActive).toBe(false);
    sent = [];
    await post(db, photoUpdate(6032, OWNER, "ph-idle-2"), env);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM bot_media WHERE kind='generation_ref'").first()).toEqual({ n: 0 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM designs").first()).toEqual({ n: 0 });
    expect(sends("sendMessage").length).toBe(0);
  });

  it("/start гасит залипшую генерацию", async () => {
    const db = createDb();
    const env = envFor(db);
    await db.prepare("INSERT INTO bot_states (bot,user_id,state_json,updated_at) VALUES ('main',?,?,'2026-10-26 08:24:53')")
      .bind(USER_ID, JSON.stringify({ generationActive: true })).run();
    await post(db, textUpdate(6040, USER, "/start"), env);
    expect((await stateOf(db, USER_ID)).generationActive).toBe(false);
    sent = [];
    await post(db, photoUpdate(6041, USER, "ph-after-start"), env);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM bot_media WHERE kind='generation_ref'").first()).toEqual({ n: 0 });
  });
});
