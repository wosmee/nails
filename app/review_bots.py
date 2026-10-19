"""Separate moderator bots for master applications and support requests."""

import os
import asyncio
import logging
from pathlib import Path

from app.remote_favorites import RemoteFavorites

from dotenv import load_dotenv
from telegram import Bot, InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.error import BadRequest
from telegram.ext import Application, CallbackQueryHandler, CommandHandler, ContextTypes, MessageHandler, filters
from telegram.request import HTTPXRequest

from app.access import AccessControl

ROOT = Path(__file__).resolve().parents[1]
load_dotenv(ROOT / ".env")
DB_PATH = ROOT / "data" / "nails.db"


def access():
    configured_id = os.environ.get("ADMIN_TELEGRAM_USER_ID", "")
    owner_id = int(configured_id) if configured_id.isdigit() else None
    return AccessControl(DB_PATH, owner_id=owner_id)


def notification_bot_token(environment=None):
    """Return the main bot token used for user-facing notifications."""
    values = environment if environment is not None else os.environ
    return values.get("TELEGRAM_BOT_TOKEN")


def telegram_request():
    proxy_url = os.environ.get("TELEGRAM_PROXY_URL")
    options = {"connect_timeout": 30, "read_timeout": 30, "write_timeout": 30}
    if proxy_url:
        options["proxy"] = proxy_url
    return HTTPXRequest(**options)


async def send_user_notification(user_id, text, reply_markup=None):
    """Send through the main bot, not the moderator bot."""
    token = notification_bot_token()
    if not token:
        raise RuntimeError("TELEGRAM_BOT_TOKEN не найден в окружении")
    request = telegram_request()
    async with Bot(token=token, request=request) as bot:
        return await bot.send_message(user_id, text, reply_markup=reply_markup)


async def send_reviewer_notification(token_env, text, reply_markup=None, video_path=None, video_file_id=None, photo_path=None):
    """Immediately notify the administrator in the relevant review bot."""
    configured_id = os.environ.get("ADMIN_TELEGRAM_USER_ID", "")
    token = os.environ.get(token_env)
    if not configured_id.isdigit():
        raise RuntimeError("ADMIN_TELEGRAM_USER_ID не найден или некорректен")
    if not token:
        raise RuntimeError(f"{token_env} не найден в окружении")
    request = telegram_request()
    async with Bot(token=token, request=request) as bot:
        if video_path and Path(video_path).is_file():
            with Path(video_path).open("rb") as video:
                await bot.send_video_note(chat_id=int(configured_id), video_note=video)
        elif video_file_id:
            await bot.send_video_note(chat_id=int(configured_id), video_note=video_file_id)
        if photo_path and Path(photo_path).is_file():
            with Path(photo_path).open("rb") as photo:
                await bot.send_photo(chat_id=int(configured_id), photo=photo)
        return await bot.send_message(int(configured_id), text, reply_markup=reply_markup)


async def notify_master_request(item):
    return await send_reviewer_notification(
        "MASTER_REVIEW_BOT_TOKEN",
        master_application_text(item),
        master_keyboard(item["id"]),
        video_path=str(ROOT / item.get("video_path", "")) if item.get("video_path") else None,
        video_file_id=item.get("video_file_id"),
    )


async def notify_support_request(item):
    return await send_reviewer_notification(
        "SUPPORT_REVIEW_BOT_TOKEN", support_request_text(item), support_keyboard(item["id"], item.get("status", "ожидает")),
        photo_path=str(ROOT / item["attachment_path"]) if item.get("attachment_path") else None,
    )


def identity(item):
    username = f"@{item['username']}" if item.get("username") else "без username"
    return f"{item.get('display_name') or 'Без имени'} ({username}, ID {item['user_id']})"


def master_application_text(item):
    return f"🧑‍🎨 Заявка мастера #{item['id']}\nОт: {identity(item)}\nЖест: {item['gesture']}"


SUPPORT_TEXT_LIMIT = 4096
TRUNCATION_MARKER = "…(обрезано)"


def support_request_text(item):
    categories = {
        "generation": "Генерация",
        "catalog": "Каталог",
        "payment": "Оплата",
        "other": "Другое",
    }
    category = categories.get(item.get("category"), "Другое")
    status = item.get("status", "ожидает")
    header = f"🆘 Обращение #{item['id']}\nТема: {category}\nСтатус: {status}\nОт: {identity(item)}\n\n"
    text = item["text"]
    budget = SUPPORT_TEXT_LIMIT - len(header) - len(TRUNCATION_MARKER)
    if len(header) + len(text) > SUPPORT_TEXT_LIMIT:
        text = text[:max(0, budget)] + TRUNCATION_MARKER
    return header + text


def master_keyboard(request_id):
    return InlineKeyboardMarkup([[ 
        InlineKeyboardButton("✅ Подтвердить", callback_data=f"master:approve:{request_id}"),
        InlineKeyboardButton("❌ Отклонить", callback_data=f"master:reject:{request_id}"),
    ]])


def support_keyboard(request_id, status="ожидает"):
    if status == "ожидает":
        return InlineKeyboardMarkup([[InlineKeyboardButton("🟡 Взять в работу", callback_data=f"support:take:{request_id}")]])
    return InlineKeyboardMarkup([[InlineKeyboardButton("✍️ Ответить и закрыть", callback_data=f"support:reply:{request_id}")]])


async def master_start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await list_master_requests(update, context)


async def list_master_requests(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not access().has_permission(update.effective_user.id, "moderate_master_requests"):
        await update.message.reply_text("У тебя нет доступа к рассмотрению заявок мастеров.")
        return
    requests = access().pending_master_requests()
    if not requests:
        await update.message.reply_text("✅ Нет заявок, ожидающих рассмотрения.")
        return
    for item in requests:
        video_path = ROOT / item.get("video_path", "")
        if video_path.is_file():
            with video_path.open("rb") as video:
                await context.bot.send_video_note(chat_id=update.effective_chat.id, video_note=video)
        else:
            try:
                await context.bot.send_video_note(chat_id=update.effective_chat.id, video_note=item["video_file_id"])
            except BadRequest:
                await update.message.reply_text("⚠️ Видео этой заявки недоступно, но заявку можно обработать по данным ниже.")
        await context.bot.send_message(update.effective_chat.id, master_application_text(item), reply_markup=master_keyboard(item["id"]))


async def master_callbacks(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    # Безусловный answer() здесь глушил бы alert-текст ошибок (F-N1-12):
    # Telegram принимает только первый ответ на callback.
    try:
        _, decision, raw_id = query.data.split(":")
        item = access().review_master_request(int(raw_id), decision == "approve", update.effective_user.id)
    except (PermissionError, ValueError) as error:
        await query.answer(str(error), show_alert=True)
        return
    if item["status"] == "одобрено":
        secret = os.environ.get("BOT_AUTH_SECRET", "")
        if secret:
            try:
                remote = RemoteFavorites("https://nailmood-api.vinogradrossii.workers.dev", secret)
                owner = os.environ.get("ADMIN_TELEGRAM_USER_ID", "")
                if not owner.isdigit():
                    raise RuntimeError("ADMIN_TELEGRAM_USER_ID не найден или некорректен")
                await asyncio.to_thread(remote.set_role, item["user_id"], "master", int(owner))
            except RuntimeError:
                logging.exception("Не удалось синхронизировать роль мастера %s с сайтом", item["user_id"])
        notification = "✅ Твоя заявка подтверждена — теперь ты мастер."
        result = f"✅ Заявка #{item['id']} подтверждена."
    else:
        notification = "❌ Заявка мастера отклонена. Можно подать новую заявку в основном боте."
        result = f"❌ Заявка #{item['id']} отклонена."
    try:
        await send_user_notification(item["user_id"], notification)
    except (BadRequest, RuntimeError) as error:
        result += f"\n⚠️ Уведомление заявителю не отправлено: {error}"
    await query.answer()
    await query.edit_message_text(result)


async def support_start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await list_support_requests(update, context)


async def list_support_requests(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not access().has_permission(update.effective_user.id, "moderate_support"):
        await update.message.reply_text("У тебя нет доступа к обращениям поддержки.")
        return
    requests = access().pending_support_requests()
    if not requests:
        await update.message.reply_text("✅ Нет обращений, ожидающих ответа.")
        return
    for item in requests:
        photo_path = ROOT / item.get("attachment_path", "")
        if photo_path.is_file():
            with photo_path.open("rb") as photo:
                await update.message.reply_photo(photo=photo)
        await update.message.reply_text(support_request_text(item), reply_markup=support_keyboard(item["id"], item["status"]))


async def support_callbacks(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    # Безусловный answer() глушил бы alert-текст ошибок (F-N1-12).
    try:
        _, action, raw_id = query.data.split(":")
        request_id = int(raw_id)
    except (IndexError, ValueError):
        await query.answer("Некорректное обращение.", show_alert=True)
        return
    if not access().has_permission(update.effective_user.id, "moderate_support"):
        await query.answer("Нет доступа.", show_alert=True)
        return
    if action == "take":
        try:
            item = access().take_support_request(request_id, update.effective_user.id)
        except (PermissionError, ValueError) as error:
            await query.answer(str(error), show_alert=True)
            return
        await query.answer()
        await query.edit_message_text(
            support_request_text(item), reply_markup=support_keyboard(item["id"], item["status"])
        )
        return
    if action != "reply":
        await query.answer("Неизвестное действие.", show_alert=True)
        return
    active_reply_id = context.user_data.get("support_reply_id")
    if active_reply_id and active_reply_id != request_id:
        await query.answer(
            f"Сначала ответь на обращение #{active_reply_id}: отправь текст ответа одним сообщением "
            "или напиши /cancel, чтобы отменить.",
            show_alert=True,
        )
        return
    context.user_data["support_reply_id"] = request_id
    await query.answer()
    await query.message.reply_text("Отправь одним сообщением ответ пользователю. После отправки обращение будет закрыто.")


async def receive_support_reply(update: Update, context: ContextTypes.DEFAULT_TYPE):
    request_id = context.user_data.get("support_reply_id")
    if not request_id:
        return
    try:
        item = access().close_support_request(request_id, update.message.text or "", update.effective_user.id)
    except (PermissionError, ValueError) as error:
        await update.message.reply_text(str(error))
        return
    context.user_data.pop("support_reply_id", None)
    try:
        await send_user_notification(item["user_id"], f"💬 Ответ поддержки:\n\n{item['reply_text']}")
    except (BadRequest, RuntimeError) as error:
        await update.message.reply_text(
            f"⚠️ Обращение #{item['id']} закрыто, но сообщение пользователю не доставлено: {error}"
        )
        return
    await update.message.reply_text(f"✅ Ответ отправлен, обращение #{item['id']} закрыто.")


def telegram_error_context(update: Update | None) -> dict[str, int | None]:
    """Return safe identifiers for exception logs without message content."""
    return {
        "update_id": getattr(update, "update_id", None),
        "user_id": getattr(getattr(update, "effective_user", None), "id", None),
        "chat_id": getattr(getattr(update, "effective_chat", None), "id", None),
    }


async def telegram_error_handler(update: object, context: ContextTypes.DEFAULT_TYPE) -> None:
    """Log framework exceptions so transient Telegram failures are observable."""
    details = telegram_error_context(update if isinstance(update, Update) else None)
    logging.exception("Unhandled Telegram update: %s", details, exc_info=context.error)


def build_application(token_env, setup):
    token = os.environ.get(token_env)
    if not token:
        raise RuntimeError(f"{token_env} не найден в окружении")
    request = telegram_request()
    app = Application.builder().token(token).request(request).get_updates_request(request).build()
    app.add_error_handler(telegram_error_handler)
    setup(app)
    return app


def run_master_bot():
    def setup(app):
        app.add_handler(CommandHandler("start", master_start))
        app.add_handler(CommandHandler("requests", list_master_requests))
        app.add_handler(CallbackQueryHandler(master_callbacks, pattern=r"^master:(approve|reject):"))
    build_application("MASTER_REVIEW_BOT_TOKEN", setup).run_polling(allowed_updates=Update.ALL_TYPES)


async def cancel_support_reply(update: Update, context: ContextTypes.DEFAULT_TYPE):
    request_id = context.user_data.pop("support_reply_id", None)
    if request_id:
        await update.message.reply_text(f"Ответ на обращение #{request_id} отменён. Обращение осталось в работе.")
    else:
        await update.message.reply_text("Нет активного ответа на обращение.")


def run_support_bot():
    def setup(app):
        app.add_handler(CommandHandler("cancel", cancel_support_reply))
        app.add_handler(CommandHandler("start", support_start))
        app.add_handler(CommandHandler("requests", list_support_requests))
        app.add_handler(CallbackQueryHandler(support_callbacks, pattern=r"^support:(take|reply):"))
        app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, receive_support_reply))
    build_application("SUPPORT_REVIEW_BOT_TOKEN", setup).run_polling(allowed_updates=Update.ALL_TYPES)
