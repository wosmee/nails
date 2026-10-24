// Receipt-бот NailMood на grammY — порт app/receipt_bot.py (фаза 3.5/4+ миграции,
// docs/MIGRATION-PLAN-CF.md §6.11). Приватный бот владельца: после подтверждённой
// оплаты вебхук ЮKassa шлёт уведомление с кнопкой «Отправить чек»
// (receipt:send:<order_id>, sendReceiptNotification в index.js); владелец жмёт
// кнопку, присылает PDF/фото/ссылку — бот доставляет чек клиентке токеном
// ОСНОВНОГО бота и отмечает заказ отправленным.
//
// Отличия от Python-версии — по плану миграции:
// - recipient/mark_sent идут НАПРЯМУЮ в D1 (бот и API теперь один воркер,
//   HTTP+HMAC слой /internal/receipts исчезает как класс; те же SQL-запросы и
//   тот же changes()-гард, что у роутов).
// - Состояние receipt_order_id — bot_states в D1 (урок ViTuCoin §35: не KV),
//   запись ДО приглашения прислать чек (урок §38: гонка быстрого клика).
// - Файл чека скачивается токеном receipt-бота (file_id принадлежит ему),
//   перезаливается клиентке байтами через токен основного бота.
//
// Уроки, зашитые в код:
// - F-N1-12: ответ на callback ровно один — alert-ветки не глушатся answer().
// - F-N1-13: доставка и mark_sent — отдельные шаги; если статус не обновился,
//   владелец видит честный текст и не шлёт чек второй раз вслепую.
import { loadState, saveState } from "./bot-state.js";
import { ownerIdFromEnv } from "./bot-roles.js";

const BOT = "receipt";

// Аналог ReceiptApi.recipient: статус чека и telegram_id клиентки одним запросом.
async function receiptRecipient(db, orderId) {
  const row = await db.prepare(
    "SELECT payment_receipts.status, users.telegram_id FROM payment_receipts " +
    "JOIN users ON users.id=payment_receipts.user_id WHERE payment_receipts.order_id=?"
  ).bind(orderId).first();
  if (!row) throw new Error("receipt not found");
  if (row.status !== "pending") throw new Error("Чек уже отправлен или недоступен");
  return Number(row.telegram_id);
}

// Аналог ReceiptApi.mark_sent (POST /internal/receipts/:id): status-gated
// UPDATE — повторная отметка невозможна.
async function markReceiptSent(db, orderId) {
  const updated = await db.prepare(
    "UPDATE payment_receipts SET status='sent',sent_at=datetime('now') WHERE order_id=? AND status='pending'"
  ).bind(orderId).run();
  return Number(updated.meta?.changes || 0) > 0;
}

// Файл чека принадлежит receipt-боту — getFile его токеном, не основным.
async function downloadReceiptFile(deps, fileId) {
  const { env, tokenFor } = deps;
  const token = tokenFor(BOT, env);
  if (!token) throw new Error("RECEIPT_BOT_TOKEN не задан");
  const apiRoot = String(env.TG_API_ROOT || "https://api.telegram.org");
  const fetcher = env.FETCH || fetch;
  const info = await fetcher(`${apiRoot}/bot${token}/getFile`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ file_id: fileId }),
  });
  if (!info.ok) throw new Error(`getFile failed: ${info.status}`);
  const filePath = (await info.json())?.result?.file_path;
  if (!filePath) throw new Error("getFile returned no path");
  const response = await fetcher(`${apiRoot}/file/bot${token}/${filePath}`);
  if (!response.ok) throw new Error(`file download failed: ${response.status}`);
  return { bytes: new Uint8Array(await response.arrayBuffer()), filePath };
}

// Доставка клиентке — токеном основного бота (send_document/send_photo/
// send_message из receipt_bot.py). Метод и поле — как у Bot API.
async function deliverToClient(deps, { chatId, method, field, fileName, bytes, text }) {
  const { env, tokenFor } = deps;
  const token = tokenFor("main", env);
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN не найден");
  const apiRoot = String(env.TG_API_ROOT || "https://api.telegram.org");
  const fetcher = env.FETCH || fetch;
  let response;
  if (method === "sendMessage") {
    response = await fetcher(`${apiRoot}/bot${token}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
  } else {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set(field, new Blob([bytes]), fileName);
    form.set("caption", "Ваш электронный чек.");
    response = await fetcher(`${apiRoot}/bot${token}/${method}`, { method: "POST", body: form });
  }
  if (!response.ok) throw new Error(`${method}(main) failed: ${response.status}`);
  return response.json();
}

export function registerReceiptHandlers(bot, deps) {
  const { db, env } = deps;
  const ownerId = ownerIdFromEnv(env);

  // require_owner из receipt_bot.py: бот приватный, единственный пользователь —
  // владелец (ADMIN_TELEGRAM_USER_ID).
  const isOwner = ctx => ctx.from?.id !== undefined && ctx.from.id === ownerId;

  const stateOf = ctx => loadState(db, BOT, ctx.from.id);

  bot.command("start", async ctx => {
    if (!isOwner(ctx)) { await ctx.reply("Нет доступа."); return; }
    await ctx.reply("Здесь появятся подтверждённые оплаты. Нажми «Отправить чек», затем пришли PDF, фото или ссылку.");
  });

  bot.command("cancel", async ctx => {
    if (!isOwner(ctx)) { await ctx.reply("Нет доступа."); return; }
    const state = await stateOf(ctx);
    delete state.receiptOrderId;
    await saveState(db, BOT, ctx.from.id, state);
    await ctx.reply("Отправка чека отменена.");
  });

  bot.callbackQuery(/^receipt:send:(.+)$/, async ctx => {
    // F-N1-12: сначала проверки, answer — один раз и только на своей ветке.
    if (!isOwner(ctx)) {
      await ctx.answerCallbackQuery({ text: "Нет доступа.", show_alert: true });
      return;
    }
    const orderId = ctx.match[1];
    try {
      await receiptRecipient(db, orderId);
    } catch (error) {
      await ctx.answerCallbackQuery({ text: String(error?.message || error), show_alert: true });
      return;
    }
    // Состояние — ДО приглашения (урок §38: быстрый клик/отправка не должны
    // попасть в окно без receipt_order_id).
    const state = await stateOf(ctx);
    state.receiptOrderId = orderId;
    await saveState(db, BOT, ctx.from.id, state);
    await ctx.answerCallbackQuery();
    await ctx.reply("Пришли чек одним сообщением: PDF, фото или ссылку. Отмена: /cancel");
  });

  // Приём чека: document → photo → текстовая ссылка (порядок веток из
  // receive_receipt в receipt_bot.py; текст без http(s) — подсказка).
  async function receiveReceipt(ctx) {
    if (!isOwner(ctx)) { await ctx.reply("Нет доступа."); return; }
    const state = await stateOf(ctx);
    const orderId = state.receiptOrderId;
    if (!orderId) return; // вне диалога чека текст игнорируется (как в Python)
    let recipient;
    try {
      recipient = await receiptRecipient(db, orderId);
    } catch (error) {
      delete state.receiptOrderId;
      await saveState(db, BOT, ctx.from.id, state);
      await ctx.reply(String(error?.message || error));
      return;
    }
    try {
      const document = ctx.message.document;
      const photo = ctx.message.photo?.[ctx.message.photo.length - 1];
      const text = String(ctx.message.text || "");
      if (document) {
        const { bytes } = await downloadReceiptFile(deps, document.file_id);
        await deliverToClient(deps, {
          chatId: recipient, method: "sendDocument", field: "document",
          fileName: document.file_name || "receipt.pdf", bytes,
        });
      } else if (photo) {
        const { bytes } = await downloadReceiptFile(deps, photo.file_id);
        await deliverToClient(deps, { chatId: recipient, method: "sendPhoto", field: "photo", fileName: "receipt.jpg", bytes });
      } else if (/^https?:\/\//.test(text)) {
        await deliverToClient(deps, { chatId: recipient, method: "sendMessage", text: `Ваш электронный чек: ${text}` });
      } else {
        await ctx.reply("Пришли PDF, фото или ссылку, начинающуюся с https://.");
        return;
      }
    } catch (error) {
      console.error("receipt delivery failed", error?.message || error);
      await ctx.reply("Не удалось доставить чек. Заказ остался ожидающим, попробуй ещё раз.");
      return;
    }
    // Доставка успешна — mark_sent отдельно (F-N1-13).
    const marked = await markReceiptSent(db, orderId);
    delete state.receiptOrderId;
    await saveState(db, BOT, ctx.from.id, state);
    if (!marked) {
      await ctx.reply("⚠️ Чек доставлен клиентке, но статус заказа не обновился. НЕ отправляй повторно — проверь заказ в панели и отметь вручную при необходимости.");
      return;
    }
    await ctx.reply("Чек отправлен клиентке от имени основного NailMood-бота.");
  }

  bot.on("message:document", ctx => receiveReceipt(ctx));
  bot.on("message:photo", ctx => receiveReceipt(ctx));
  bot.on("message:text", ctx => {
    if (ctx.message.entities?.some(e => e.type === "bot_command" && e.offset === 0)) return;
    return receiveReceipt(ctx);
  });
}

export const _receiptInternals = { receiptRecipient, markReceiptSent };
