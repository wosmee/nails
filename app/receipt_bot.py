"""Private owner bot that sends fiscal receipts through the main NailMood bot."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import time
from pathlib import Path

import httpx
from dotenv import load_dotenv
from telegram import Bot, InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.ext import Application, CallbackQueryHandler, CommandHandler, ContextTypes, MessageHandler, filters

from app.review_bots import telegram_request, telegram_error_handler

ROOT = Path(__file__).resolve().parents[1]
load_dotenv(ROOT / ".env")
WORKER_API_URL = "https://nailmood-api.vinogradrossii.workers.dev"


def owner_id() -> int | None:
    value = os.environ.get("ADMIN_TELEGRAM_USER_ID", "")
    return int(value) if value.isdigit() else None


def receipt_keyboard(order_id: str) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup([[InlineKeyboardButton("Отправить чек", callback_data=f"receipt:send:{order_id}")]])


class ReceiptApi:
    def __init__(self):
        self.secret = os.environ.get("BOT_AUTH_SECRET", "")
        self.client = httpx.Client(trust_env=False, timeout=15)

    def _headers(self) -> dict[str, str]:
        subject = owner_id()
        if subject is None or not self.secret:
            raise RuntimeError("Не настроены ADMIN_TELEGRAM_USER_ID или BOT_AUTH_SECRET")
        payload = base64.b64encode(json.dumps({"telegram_id": subject, "exp": int(time.time()) + 60}, separators=(",", ":")).encode()).decode()
        signature = base64.b64encode(hmac.new(self.secret.encode(), payload.encode(), hashlib.sha256).digest()).decode()
        return {"Authorization": f"Bearer {payload}.{signature}"}

    def recipient(self, order_id: str) -> int:
        response = self.client.get(f"{WORKER_API_URL}/internal/receipts/{order_id}", headers=self._headers())
        response.raise_for_status()
        data = response.json()
        if data.get("status") != "pending":
            raise RuntimeError("Чек уже отправлен или недоступен")
        return int(data["telegram_id"])

    def mark_sent(self, order_id: str) -> None:
        response = self.client.post(f"{WORKER_API_URL}/internal/receipts/{order_id}", headers=self._headers())
        response.raise_for_status()


async def require_owner(update: Update) -> bool:
    if update.effective_user and update.effective_user.id == owner_id():
        return True
    if update.effective_message:
        await update.effective_message.reply_text("Нет доступа.")
    return False


async def receipt_start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not await require_owner(update):
        return
    await update.message.reply_text("Здесь появятся подтверждённые оплаты. Нажми «Отправить чек», затем пришли PDF, фото или ссылку.")


async def receipt_callbacks(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    # Безусловный answer() первым вызовом глушил бы alert-текст ошибок (F-N1-12).
    if not await require_owner(update):
        return
    try:
        _, action, order_id = query.data.split(":", 2)
    except ValueError:
        await query.answer("Некорректный заказ.", show_alert=True)
        return
    if action != "send":
        await query.answer("Неизвестное действие.", show_alert=True)
        return
    await query.answer()
    context.user_data["receipt_order_id"] = order_id
    await query.message.reply_text("Пришли чек одним сообщением: PDF, фото или ссылку. Отмена: /cancel")


async def cancel_receipt(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not await require_owner(update):
        return
    context.user_data.pop("receipt_order_id", None)
    await update.message.reply_text("Отправка чека отменена.")


async def receive_receipt(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not await require_owner(update):
        return
    order_id = context.user_data.get("receipt_order_id")
    if not order_id:
        return
    try:
        recipient = await asyncio.to_thread(ReceiptApi().recipient, order_id)
        main_token = os.environ.get("TELEGRAM_BOT_TOKEN", "")
        if not main_token:
            raise RuntimeError("TELEGRAM_BOT_TOKEN не найден")
        async with Bot(token=main_token, request=telegram_request()) as main_bot:
            if update.message.document:
                source = await update.message.document.get_file()
                data = await source.download_as_bytearray()
                await main_bot.send_document(recipient, document=bytes(data), filename=update.message.document.file_name or "receipt.pdf", caption="Ваш электронный чек.")
            elif update.message.photo:
                source = await update.message.photo[-1].get_file()
                data = await source.download_as_bytearray()
                await main_bot.send_photo(recipient, photo=bytes(data), caption="Ваш электронный чек.")
            elif update.message.text and update.message.text.startswith(("https://", "http://")):
                await main_bot.send_message(recipient, f"Ваш электронный чек: {update.message.text}")
            else:
                await update.message.reply_text("Пришли PDF, фото или ссылку, начинающуюся с https://.")
                return
    except Exception:
        await update.message.reply_text("Не удалось доставить чек. Заказ остался ожидающим, попробуй ещё раз.")
        return
    # Доставка успешна — mark_sent отдельно (F-N1-13): если статус не обновится,
    # владелец увидит честный текст и не будет слать чек клиентке второй раз вслепую.
    try:
        await asyncio.to_thread(ReceiptApi().mark_sent, order_id)
    except Exception:
        logging.exception("Чек %s доставлен, но mark_sent не прошёл", order_id)
        await update.message.reply_text("⚠️ Чек доставлен клиентке, но статус заказа не обновился. НЕ отправляй повторно — проверь заказ в панели и отметь вручную при необходимости.")
        return
    context.user_data.pop("receipt_order_id", None)
    await update.message.reply_text("Чек отправлен клиентке от имени основного NailMood-бота.")


def main():
    token = os.environ.get("RECEIPT_BOT_TOKEN")
    if not token:
        raise RuntimeError("RECEIPT_BOT_TOKEN не найден в окружении")
    request = telegram_request()
    app = Application.builder().token(token).request(request).get_updates_request(request).build()
    app.add_error_handler(telegram_error_handler)
    app.add_handler(CommandHandler("start", receipt_start))
    app.add_handler(CommandHandler("cancel", cancel_receipt))
    app.add_handler(CallbackQueryHandler(receipt_callbacks, pattern=r"^receipt:send:"))
    app.add_handler(MessageHandler(filters.Document.ALL | filters.PHOTO | (filters.TEXT & ~filters.COMMAND), receive_receipt))
    app.run_polling(allowed_updates=Update.ALL_TYPES)


if __name__ == "__main__":
    main()
