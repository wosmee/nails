// Ревью-боты NailMood на grammY (фаза 4 миграции, docs/MIGRATION-PLAN-CF.md).
// Порт app/review_bots.py: мастер-ревью (одобрение/отклонение заявок мастеров)
// и сапорт-ревью (взять в работу / ответить и закрыть).
//
// Отличия от Python-версии — по плану миграции:
// - Роль мастера при одобрении пишется НАПРЯМУЮ в user_roles + users.role одним
//   батчем (end-to-end без /internal/user-role и remote_favorites.set_role).
// - Уведомления пользователю идут через токен основного бота (как
//   send_user_notification в review_bots.py), fetch'ом на apiRoot.
// - Видео заявок и фото обращений скачиваются токеном основного бота
//   (file_id чужого бота не работает) и перезаливаются байтами.
// - Состояние «активный ответ на обращение» (context.user_data) — bot_states
//   в D1 (урок ViTuCoin §35: не KV).
//
// Уроки, зашитые в код:
// - F-N1-12: ответ на callback ровно один — alert-ветки не глушатся answer().
// - ViTuCoin §41: editMessageText сопровождается answerCallbackQuery.
import { randomUUID } from "node:crypto";
import { InputFile } from "grammy";
import { loadState, saveState } from "./bot-state.js";
import { userRole, hasPermission, ownerIdFromEnv, ROLE_MASTER } from "./bot-roles.js";
import { supportIdentity, supportRequestText, supportKeyboard, downloadTelegramFile, SUPPORT_CATEGORY_LABELS } from "./bot-main.js";
import { supportMenuKeyboard, supportHelpText } from "./bot-ui.js";

// ---------- общие хелперы ----------

// Сообщение через бота указанного вида (для уведомлений пользователю — main).
async function sendViaBot(deps, kind, chatId, text) {
  const { env, tokenFor } = deps;
  const token = tokenFor(kind, env);
  if (!token) throw new Error(`бот ${kind} не настроен`);
  const apiRoot = String(env.TG_API_ROOT || "https://api.telegram.org");
  const fetcher = env.FETCH || fetch;
  const response = await fetcher(`${apiRoot}/bot${token}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
  if (!response.ok) throw new Error(`sendMessage(${kind}) failed: ${response.status}`);
  return response.json();
}

async function notifyUser(deps, userId, text) {
  return sendViaBot(deps, "main", userId, text);
}

function masterApplicationText(row) {
  return `🧑‍🎨 Заявка мастера #${row.id}\nОт: ${supportIdentity(row)}\nЖест: ${row.gesture}`;
}

function masterKeyboard(requestId) {
  return { inline_keyboard: [[
    { text: "✅ Подтвердить", callback_data: `master:approve:${requestId}` },
    { text: "❌ Отклонить", callback_data: `master:reject:${requestId}` },
  ]] };
}

// attachment_path из фазы 3 имеет вид "tg:<file_id>"; локальные пути старой
// схемы из D1-экспорта скачиваются тем же getFile (file_id), иначе — пропускаем.
function attachmentFileId(attachmentPath) {
  const value = String(attachmentPath || "");
  return value.startsWith("tg:") ? value.slice(3) : value;
}

async function sendAttachment(deps, ctx, { fileId, method }) {
  if (!fileId) return false;
  try {
    const { bytes } = await downloadTelegramFile(deps, fileId);
    if (method === "videoNote") await ctx.replyWithVideoNote(new InputFile(bytes, `request-${Date.now()}.mp4`));
    else await ctx.replyWithPhoto(new InputFile(bytes, `support-${Date.now()}.jpg`));
    return true;
  } catch (error) {
    console.error("Не удалось переслать вложение ревью", error?.message || error);
    return false;
  }
}

// ---------- мастер-ревью ----------

async function listMasterRequests(ctx, deps) {
  const { db, env } = deps;
  const role = await userRole(db, env, ctx.from.id);
  if (!hasPermission(role, "moderate_master_requests")) {
    await ctx.reply("У тебя нет доступа к рассмотрению заявок мастеров.");
    return;
  }
  // F2-018: лимит на выдачу заявок — backlog не должен рендериться целиком.
  const { results } = await db.prepare(
    "SELECT * FROM master_requests WHERE status='ожидает' ORDER BY created_at, id LIMIT 20"
  ).all();
  const requests = results || [];
  if (!requests.length) {
    await ctx.reply("✅ Нет заявок, ожидающих рассмотрения.");
    return;
  }
  for (const row of requests) {
    const ok = await sendAttachment(deps, ctx, { fileId: row.video_file_id, method: "videoNote" });
    if (!ok) await ctx.reply("⚠️ Видео этой заявки недоступно, но заявку можно обработать по данным ниже.");
    await ctx.reply(masterApplicationText(row), { reply_markup: masterKeyboard(row.id) });
  }
}

// review_master_request из access.py: статус + (при одобрении) роль мастера.
// Роль пишется одним батчем в user_roles и users.role — сайт и бот видят её
// сразу, HTTP-синхронизация (remote_favorites.set_role → /internal/user-role)
// исчезает как класс.
async function reviewMasterRequest(deps, requestId, approved, reviewerId) {
  const { db, env } = deps;
  const role = await userRole(db, env, reviewerId);
  if (!hasPermission(role, "moderate_master_requests")) {
    throw new Error("Проверять заявки мастеров могут только владелец или администратор");
  }
  const request = await db.prepare("SELECT * FROM master_requests WHERE id=?").bind(requestId).first();
  if (!request) throw new Error("Заявка не найдена");
  if (request.status !== "ожидает") throw new Error("Заявка уже рассмотрена");
  const status = approved ? "одобрено" : "отклонено";
  const statements = [
    db.prepare("UPDATE master_requests SET status=?, reviewed_at=datetime('now'), reviewed_by=? WHERE id=?")
      .bind(status, Number(reviewerId), requestId),
  ];
  if (approved) {
    statements.push(
      db.prepare("INSERT OR IGNORE INTO users (id,telegram_id) VALUES (?,?)")
        .bind(randomUUID(), String(request.user_id)),
      db.prepare("UPDATE users SET role='master' WHERE telegram_id=?").bind(String(request.user_id)),
      db.prepare(
        "INSERT INTO user_roles (telegram_id,role,assigned_by) VALUES (?,?,?) " +
        "ON CONFLICT(telegram_id) DO UPDATE SET role=excluded.role, assigned_at=datetime('now'), assigned_by=excluded.assigned_by"
      ).bind(Number(request.user_id), ROLE_MASTER, Number(reviewerId)),
    );
  }
  await db.batch(statements);
  return db.prepare("SELECT * FROM master_requests WHERE id=?").bind(requestId).first();
}

export function registerMasterHandlers(bot, deps) {
  bot.command("start", ctx => listMasterRequests(ctx, deps));
  bot.command("requests", ctx => listMasterRequests(ctx, deps));

  bot.callbackQuery(/^master:(approve|reject):(\d+)$/, async ctx => {
    const approved = ctx.callbackQuery.data.split(":")[1] === "approve";
    const requestId = Number(ctx.callbackQuery.data.split(":")[2]);
    let row;
    try {
      row = await reviewMasterRequest(deps, requestId, approved, ctx.from.id);
    } catch (error) {
      // F-N1-12: единственный ответ на callback — alert с причиной.
      await ctx.answerCallbackQuery({ text: String(error?.message || error), show_alert: true });
      return;
    }
    const notification = row.status === "одобрено"
      ? "✅ Твоя заявка подтверждена — теперь ты мастер."
      : "❌ Заявка мастера отклонена. Можно подать новую заявку в основном боте.";
    let result = row.status === "одобрено"
      ? `✅ Заявка #${row.id} подтверждена.`
      : `❌ Заявка #${row.id} отклонена.`;
    try {
      await notifyUser(deps, row.user_id, notification);
    } catch (error) {
      result += `\n⚠️ Уведомление заявителю не отправлено: ${String(error?.message || error).slice(0, 200)}`;
    }
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(result);
  });

  bot.on("message:text", ctx => {
    if (ctx.message.entities?.some(e => e.type === "bot_command" && e.offset === 0)) return;
    return ctx.reply("Это бот рассмотрения заявок мастеров. /requests — список заявок.");
  });
}

// ---------- сапорт-ревью ----------

// Пагинация списка обращений (как ViTuCoin §43: тип списка и номер страницы
// живут в callback_data support:page:<kind>:<page>, бот-стейт не используется —
// статусы меняются между тапами, при каждом листании данные читаются заново).
const SUPPORT_PAGE_SIZE = 3;

const SUPPORT_KINDS = {
  open: {
    title: "🆘 Открытые обращения",
    empty: "✅ Нет обращений, ожидающих ответа.",
    // Только «ожидает»: кнопка каждой строки берёт обращение в работу, взятое
    // уходит из списка (свои «в работе» — команда /my).
    sql: "SELECT * FROM bot_support_requests WHERE status='ожидает' ORDER BY created_at, id",
  },
  closed: {
    title: "📁 Мои закрытые обращения",
    empty: "✅ У тебя нет закрытых обращений.",
    sql: "SELECT * FROM bot_support_requests WHERE status='закрыто' AND reviewed_by=? ORDER BY reviewed_at DESC, id DESC",
  },
  my: {
    title: "📝 Взятые мной в работу",
    empty: "✅ Нет обращений, взятых тобой в работу.",
    sql: "SELECT * FROM bot_support_requests WHERE status='в работе' AND taken_by=? ORDER BY created_at, id",
  },
};

function supportAnnotation(row) {
  const category = SUPPORT_CATEGORY_LABELS[row.category] || "Другое";
  const preview = String(row.text || "").slice(0, 100);
  return `#${row.id} · ${category} · ${row.created_at} · ${row.status}\nот ${row.display_name || row.username || row.user_id}\n${preview}`;
}

// Кнопки-действия на жалобу страницы (open — взять, my — ответить, closed — открыть).
function supportRowButton(kind, row) {
  if (kind === "closed") return { text: `👁 #${row.id} · Открыть`, callback_data: `support:view:${row.id}` };
  if (kind === "my") return { text: `✍️ #${row.id} · Ответить`, callback_data: `support:reply:${row.id}` };
  return { text: `🟡 #${row.id} · Взять`, callback_data: `support:take:${row.id}` };
}

// Общая страница списка: права → свежий SELECT → срез → текст + клавиатура.
// edit=true — editMessageText (листание), иначе — reply (команда).
async function renderSupportPage(ctx, deps, kind, page, { edit = false } = {}) {
  const { db } = deps;
  const def = SUPPORT_KINDS[kind];
  // F2-018: без LIMIT растущий backlog тянет в D1-ответ все строки таблицы;
  // берём верхнюю страницу по стабильному порядку + отдельный счётчик.
  const { results } = await (def.sql.includes("?")
    ? db.prepare(def.sql + " LIMIT 60").bind(Number(ctx.from.id))
    : db.prepare(def.sql + " LIMIT 60")).all();
  const requests = results || [];
  const total = requests.length >= 60 ? "60+" : String(requests.length);
  if (!requests.length) {
    // Пустой список — тоже с меню: кнопки должны оставаться под рукой.
    const keyboard = { inline_keyboard: supportMenuKeyboard() };
    if (edit) await ctx.editMessageText(def.empty, { reply_markup: keyboard });
    else await ctx.reply(def.empty, { reply_markup: keyboard });
    return;
  }
  const pageCount = Math.ceil(requests.length / SUPPORT_PAGE_SIZE);
  const safePage = Math.min(Math.max(0, Number(page) || 0), pageCount - 1);
  const items = requests.slice(safePage * SUPPORT_PAGE_SIZE, safePage * SUPPORT_PAGE_SIZE + SUPPORT_PAGE_SIZE);
  const text = `${def.title} · стр. ${safePage + 1}/${pageCount}\nВсего: ${total}\n\n${items.map(supportAnnotation).join("\n\n")}`;
  const keyboard = { inline_keyboard: [
    ...items.map(row => [supportRowButton(kind, row)]),
    ...(safePage > 0 || safePage < pageCount - 1 ? [[
      ...(safePage > 0 ? [{ text: "⬅️ Назад", callback_data: `support:page:${kind}:${safePage - 1}` }] : []),
      ...(safePage < pageCount - 1 ? [{ text: "Вперед ➡️", callback_data: `support:page:${kind}:${safePage + 1}` }] : []),
    ]] : []),
    ...supportMenuKeyboard(),
  ] };
  if (edit) await ctx.editMessageText(text, { reply_markup: keyboard });
  else await ctx.reply(text, { reply_markup: keyboard });
}

async function listSupportRequests(ctx, deps) {
  const role = await userRole(deps.db, deps.env, ctx.from.id);
  if (!hasPermission(role, "moderate_support")) {
    await ctx.reply("У тебя нет доступа к обращениям поддержки.");
    return;
  }
  await renderSupportPage(ctx, deps, "open", 0);
}

// take_support_request из access.py.
async function takeSupportRequest(deps, requestId, reviewerId) {
  const { db, env } = deps;
  const role = await userRole(db, env, reviewerId);
  if (!hasPermission(role, "moderate_support")) {
    throw new Error("Рассматривать обращения могут только владелец или администратор");
  }
  const request = await db.prepare("SELECT * FROM bot_support_requests WHERE id=?").bind(requestId).first();
  if (!request) throw new Error("Обращение не найдено");
  if (request.status === "закрыто") throw new Error("Обращение уже закрыто");
  if (request.status === "в работе") throw new Error("Обращение уже взято в работу");
  await db.prepare(
    "UPDATE bot_support_requests SET status='в работе', taken_at=datetime('now'), taken_by=? WHERE id=?"
  ).bind(Number(reviewerId), requestId).run();
  return db.prepare("SELECT * FROM bot_support_requests WHERE id=?").bind(requestId).first();
}

// close_support_request из access.py: ответить может только взявший в работу.
async function closeSupportRequest(deps, requestId, replyText, reviewerId) {
  const { db, env } = deps;
  const role = await userRole(db, env, reviewerId);
  if (!hasPermission(role, "moderate_support")) {
    throw new Error("Рассматривать обращения могут только владелец или администратор");
  }
  const text = String(replyText || "").trim();
  if (!text) throw new Error("Нужен текст ответа");
  const request = await db.prepare("SELECT * FROM bot_support_requests WHERE id=?").bind(requestId).first();
  if (!request) throw new Error("Обращение не найдено");
  if (request.status === "закрыто") throw new Error("Обращение уже закрыто");
  if (Number(request.taken_by) !== Number(reviewerId)) {
    throw new Error("Ответить на обращение может только взявший его в работу модератор");
  }
  await db.prepare(
    "UPDATE bot_support_requests SET status='закрыто', reviewed_at=datetime('now'), reviewed_by=?, reply_text=? WHERE id=?"
  ).bind(Number(reviewerId), text, requestId).run();
  return db.prepare("SELECT * FROM bot_support_requests WHERE id=?").bind(requestId).first();
}

export function registerSupportHandlers(bot, deps) {
  const { db } = deps;
  const stateOf = ctx => loadState(db, "support", ctx.from.id);

  bot.command("start", ctx => listSupportRequests(ctx, deps));
  bot.command("requests", ctx => listSupportRequests(ctx, deps));
  bot.command("help", async ctx => {
    const role = await userRole(db, deps.env, ctx.from.id);
    if (!hasPermission(role, "moderate_support")) {
      await ctx.reply("У тебя нет доступа к обращениям поддержки.");
      return;
    }
    await ctx.reply(supportHelpText(), { reply_markup: { inline_keyboard: supportMenuKeyboard() } });
  });
  bot.command("closed", async ctx => {
    const role = await userRole(db, deps.env, ctx.from.id);
    if (!hasPermission(role, "moderate_support")) {
      await ctx.reply("У тебя нет доступа к обращениям поддержки.");
      return;
    }
    await renderSupportPage(ctx, deps, "closed", 0);
  });
  bot.command("my", async ctx => {
    const role = await userRole(db, deps.env, ctx.from.id);
    if (!hasPermission(role, "moderate_support")) {
      await ctx.reply("У тебя нет доступа к обращениям поддержки.");
      return;
    }
    await renderSupportPage(ctx, deps, "my", 0);
  });

  const cancelReply = async ctx => {
    const state = await stateOf(ctx);
    const requestId = state.supportReplyId;
    delete state.supportReplyId;
    await saveState(db, "support", ctx.from.id, state);
    return requestId
      ? `Ответ на обращение #${requestId} отменён. Обращение осталось в работе.`
      : "Нет активного ответа на обращение.";
  };
  bot.command("cancel", async ctx => { await ctx.reply(await cancelReply(ctx)); });
  // Та же операция с inline-кнопки меню: права проверяем на границе, как у /help.
  bot.callbackQuery("support:cancel", async ctx => {
    const role = await userRole(db, deps.env, ctx.from.id);
    if (!hasPermission(role, "moderate_support")) {
      await ctx.answerCallbackQuery({ text: "Нет доступа.", show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    await ctx.reply(await cancelReply(ctx));
  });

  bot.callbackQuery(/^support:menu:(open|my|closed|help)$/, async ctx => {
    const kind = ctx.callbackQuery.data.split(":")[2];
    const role = await userRole(db, deps.env, ctx.from.id);
    if (!hasPermission(role, "moderate_support")) {
      await ctx.answerCallbackQuery({ text: "Нет доступа.", show_alert: true });
      return;
    }
    if (kind === "help") {
      // Справка — editMessageText: навигация, новое сообщение не плодим.
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(supportHelpText(), { reply_markup: { inline_keyboard: supportMenuKeyboard() } });
      return;
    }
    await ctx.answerCallbackQuery();
    await renderSupportPage(ctx, deps, kind, 0, { edit: true });
  });

  bot.callbackQuery(/^support:(page):(open|closed|my):(\d+)$/, async ctx => {
    const kind = ctx.callbackQuery.data.split(":")[2];
    const page = Number(ctx.callbackQuery.data.split(":")[3]);
    const role = await userRole(db, deps.env, ctx.from.id);
    if (!hasPermission(role, "moderate_support")) {
      await ctx.answerCallbackQuery({ text: "Нет доступа.", show_alert: true });
      return;
    }
    // Свежий рендер: клампинг страницы внутри renderSupportPage — если список
    // опустел, откат к последней непустой странице. answerCallbackQuery до
    // editMessageText, чтобы спиннер кнопки не висел при ошибке edit.
    await ctx.answerCallbackQuery();
    await renderSupportPage(ctx, deps, kind, page, { edit: true });
    return;
  });

  bot.callbackQuery(/^support:view:(\d+)$/, async ctx => {
    const requestId = Number(ctx.callbackQuery.data.split(":")[2]);
    const role = await userRole(db, deps.env, ctx.from.id);
    if (!hasPermission(role, "moderate_support")) {
      await ctx.answerCallbackQuery({ text: "Нет доступа.", show_alert: true });
      return;
    }
    const request = await db.prepare("SELECT * FROM bot_support_requests WHERE id=?").bind(requestId).first();
    if (!request) {
      await ctx.answerCallbackQuery({ text: "Обращение не найдено.", show_alert: true });
      return;
    }
    // Полная карточка новым сообщением; для закрытых — с ответом поддержки.
    const fileId = attachmentFileId(request.attachment_path);
    if (fileId) await sendAttachment(deps, ctx, { fileId, method: "photo" });
    let text = supportRequestText(request);
    if (request.status === "закрыто" && request.reply_text) {
      text += `\n\n💬 Ответ поддержки:\n${request.reply_text}`;
    }
    await ctx.answerCallbackQuery();
    await ctx.reply(text);
    return;
  });

  bot.callbackQuery(/^support:(take|reply):(\d+)$/, async ctx => {
    const [, action, rawId] = ctx.callbackQuery.data.split(":");
    const requestId = Number(rawId);
    const role = await userRole(db, deps.env, ctx.from.id);
    if (!hasPermission(role, "moderate_support")) {
      await ctx.answerCallbackQuery({ text: "Нет доступа.", show_alert: true });
      return;
    }
    if (action === "take") {
      let row;
      try {
        row = await takeSupportRequest(deps, requestId, ctx.from.id);
      } catch (error) {
        await ctx.answerCallbackQuery({ text: String(error?.message || error), show_alert: true });
        return;
      }
      await ctx.answerCallbackQuery({ text: "Взято в работу" });
      // Кнопка могла прийти со страницы-списка или со старой одиночной карточки
      // (сообщения, висящие в чатах модераторов до пагинации). Старую карточку
      // правим как раньше; страницу — перерендериваем: взятое обращение уходит
      // из списка «открытых», а полная карточка с фото приходит новым сообщением.
      const sourceText = String(ctx.callbackQuery.message?.text || "");
      if (sourceText.includes("· стр.")) {
        const parsed = sourceText.match(/стр\. (\d+)\//);
        const page = parsed ? Number(parsed[1]) - 1 : 0;
        const fileId = attachmentFileId(row.attachment_path);
        if (fileId) await sendAttachment(deps, ctx, { fileId, method: "photo" });
        await ctx.reply(supportRequestText(row), { reply_markup: supportKeyboard(row.id, row.status) });
        await renderSupportPage(ctx, deps, "open", page, { edit: true });
        return;
      }
      await ctx.editMessageText(supportRequestText(row), { reply_markup: supportKeyboard(row.id, row.status) });
      return;
    }
    // reply: состояние активного ответа — запись ДО приглашения (урок §38).
    // Статус обращения проверяется ДО постановки состояния: «Ответить» на
    // старом сообщении уже закрытого обращения не должен ставить тупиковый
    // supportReplyId (живая приёмка 26.10: закрытая #26 перекрыла живую #27).
    // Проверка taken_by остаётся в closeSupportRequest — при ошибке текстом
    // состояние сбрасывается (см. обработчик message:text).
    const request = await db.prepare("SELECT * FROM bot_support_requests WHERE id=?").bind(requestId).first();
    if (!request) {
      await ctx.answerCallbackQuery({ text: "Обращение не найдено.", show_alert: true });
      return;
    }
    if (request.status === "закрыто") {
      await ctx.answerCallbackQuery({ text: `Обращение #${requestId} уже закрыто.`, show_alert: true });
      return;
    }
    const state = await stateOf(ctx);
    if (state.supportReplyId && Number(state.supportReplyId) !== requestId) {
      await ctx.answerCallbackQuery({
        text: `Сначала ответь на обращение #${state.supportReplyId}: отправь текст ответа одним сообщением ` +
          "или напиши /cancel, чтобы отменить.",
        show_alert: true,
      });
      return;
    }
    state.supportReplyId = requestId;
    await saveState(db, "support", ctx.from.id, state);
    await ctx.answerCallbackQuery();
    await ctx.reply("Отправь одним сообщением ответ пользователю. После отправки обращение будет закрыто.");
  });

  // Обычный текст: ответ на активное обращение (receive_support_reply).
  bot.on("message:text", async ctx => {
    if (ctx.message.entities?.some(e => e.type === "bot_command" && e.offset === 0)) return;
    const state = await stateOf(ctx);
    const requestId = state.supportReplyId;
    if (!requestId) return;
    let row;
    try {
      row = await closeSupportRequest(deps, requestId, ctx.message.text || "", ctx.from.id);
    } catch (error) {
      // Тупиковое состояние (обращение закрыто/не наше) сбрасываем, чтобы оно
      // не блокировало работу с другими обращениями; текст ошибки — в ответ.
      delete state.supportReplyId;
      await saveState(db, "support", ctx.from.id, state);
      await ctx.reply(String(error?.message || error) + "\nАктивный ответ сброшен — начни заново кнопкой на обращении.");
      return;
    }
    delete state.supportReplyId;
    await saveState(db, "support", ctx.from.id, state);
    try {
      await notifyUser(deps, row.user_id, `💬 Ответ поддержки:\n\n${row.reply_text}`);
    } catch (error) {
      await ctx.reply(`⚠️ Обращение #${row.id} закрыто, но сообщение пользователю не доставлено: ${String(error?.message || error).slice(0, 200)}`);
      return;
    }
    await ctx.reply(`✅ Ответ отправлен, обращение #${row.id} закрыто.`);
  });
}

export const _reviewInternals = { masterApplicationText, masterKeyboard, attachmentFileId };
