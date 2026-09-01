import asyncio
import json
import logging
import os
import re
import secrets
import uuid
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from zoneinfo import ZoneInfo

from dotenv import load_dotenv
from telegram import BotCommand, BotCommandScopeChat, InputFile, InlineKeyboardButton, InlineKeyboardMarkup, LabeledPrice, Update, WebAppInfo
from telegram.constants import ParseMode
from telegram.ext import Application, CallbackQueryHandler, CommandHandler, ContextTypes, MessageHandler, PreCheckoutQueryHandler, filters
from telegram.request import HTTPXRequest

from app.access import (
    MASTER_GESTURES,
    ROLE_ADMIN,
    ROLE_MASTER,
    ROLE_OWNER,
    ROLE_USER,
    ROLES,
    AccessControl,
)
from app.catalog import Catalog
from app.catalog_site import publish_catalog
from app.billing import GenerationLedger, PACKAGES, SUBSCRIPTIONS
from app.generator import NailIdeaGenerator
from app.importer import VisionAnalyzer, _analysis_changes, import_photo
from app.review_bots import notify_master_request, notify_support_request, telegram_error_handler
from app.remote_favorites import RemoteFavorites
from app.remote_billing import RemoteBilling
from app.technical_notifications import notify_owner_of_technical_failure

ROOT = Path(__file__).resolve().parents[1]
load_dotenv(ROOT / ".env")
DB_PATH = ROOT / "data" / "nails.db"
UPLOADS_ROOT = ROOT / "photos" / "неизвестно" / "неизвестно"
MAX_BATCH_UPLOADS = 30
MAX_GENERATION_REFERENCES = 6
MOSCOW_TIMEZONE = ZoneInfo("Europe/Moscow")
AI_PROGRESS_MESSAGES = {
    "markup": "⏳ В процессе… AI размечает фото. Бот не завис — это не больше пяти минут.",
    "generation": "⏳ В процессе… AI создаёт идеи. Бот не завис — это не больше пяти минут.",
}
GENERATIONS_ROOT = ROOT / "data" / "generations"
MOODBOARDS_ROOT = ROOT / "data" / "moodboards"
MASTER_REQUESTS_ROOT = ROOT / "data" / "master_requests"
SUPPORT_ROOT = ROOT / "data" / "support"
GENERATION_ALBUM_DEBOUNCE_SECONDS = 0.8


def _begin_operation(context: ContextTypes.DEFAULT_TYPE, key: str) -> bool:
    operations = context.application.bot_data.setdefault("active_operations", set())
    if key in operations:
        return False
    operations.add(key)
    return True


def _end_operation(context: ContextTypes.DEFAULT_TYPE, key: str) -> None:
    context.application.bot_data.setdefault("active_operations", set()).discard(key)


BILLING_GUIDE_URL = "https://telegra.ph/NailMood-Purchase-Guide-08-16"
WEB_CATALOG_URL = "https://nailmood.pages.dev/?v=20260831-filter-scroll-fix"
ADMIN_WEBAPP_URL = "https://nailmood-admin.vinogradrossii.workers.dev/?v=20260823-owner-access"
WORKER_API_URL = "https://nailmood-api.vinogradrossii.workers.dev"

FILTERS = [("shape", "Форма"), ("length", "Длина"), ("color", "Цвет"), ("style", "Стиль"), ("decor", "Декор"), ("material", "Материал / основа"), ("technique", "Техника"), ("design_type", "Вид дизайна")]
OPTION_KEYS = {"color": "colors", "material": "materials", "design_type": "design_types"}


@lru_cache(maxsize=1)
def catalog():
    return Catalog(DB_PATH)


@lru_cache(maxsize=1)
def access():
    configured_id = os.environ.get("ADMIN_TELEGRAM_USER_ID", "")
    owner_id = int(configured_id) if configured_id.isdigit() else None
    return AccessControl(DB_PATH, owner_id=owner_id)


@lru_cache(maxsize=1)
def billing():
    return GenerationLedger(DB_PATH)


async def refresh_user_menu(bot, user_id: int) -> None:
    saved_menu = access().menu_message_for(user_id)
    if saved_menu:
        try:
            await bot.edit_message_reply_markup(
                chat_id=saved_menu["chat_id"], message_id=saved_menu["message_id"], reply_markup=None
            )
        except Exception:
            logging.info("Не удалось очистить сохранённое меню пользователя %s", user_id)
        finally:
            access().clear_menu_message(user_id)
    message = await bot.send_message(user_id, menu_text(), parse_mode=ParseMode.MARKDOWN, reply_markup=menu_keyboard(user_role(user_id)))
    access().record_menu_message(user_id, message.chat_id, message.message_id)


def user_role(user_id):
    return access().role_for(user_id)


def remote_favorites():
    secret = os.environ.get("BOT_AUTH_SECRET", "")
    return RemoteFavorites(WORKER_API_URL, secret) if secret else None


def remote_billing():
    secret = os.environ.get("BOT_AUTH_SECRET", "")
    return RemoteBilling(WORKER_API_URL, secret) if secret else None


async def sync_website_role(user_id, role, actor_id=None):
    remote = remote_favorites()
    if not remote:
        return
    server_role = "master" if role == ROLE_MASTER else "user"
    try:
        await asyncio.to_thread(remote.set_role, user_id, server_role, actor_id)
    except (RuntimeError, ValueError):
        logging.exception("Не удалось синхронизировать роль пользователя %s с сайтом", user_id)


async def favorite_ids(user_id):
    remote = remote_favorites()
    if not remote:
        return [item["id"] for item in catalog().list_favorites(user_id)]
    return await asyncio.to_thread(remote.merge_local, user_id, [item["id"] for item in catalog().list_favorites(user_id)])


async def toggle_favorite(user_id, design_id):
    remote = remote_favorites()
    if not remote:
        return catalog().toggle_favorite(user_id, design_id)
    local_favorite = catalog().is_favorite(user_id, design_id)
    favorite = not local_favorite
    remote_favorite = await asyncio.to_thread(remote.set_favorite, user_id, design_id, favorite)
    if remote_favorite != local_favorite:
        catalog().toggle_favorite(user_id, design_id)
    return remote_favorite


async def sync_admin_card(owner_id: int, card: dict) -> None:
    remote = remote_favorites()
    if not remote:
        return
    await asyncio.to_thread(remote.sync_admin_card, owner_id, card)


async def remove_admin_card(owner_id: int, design_id: int) -> None:
    remote = remote_favorites()
    if not remote:
        return
    await asyncio.to_thread(remote.remove_admin_card, owner_id, design_id)


def schedule_admin_card_removal(context: ContextTypes.DEFAULT_TYPE, actor_id: int, design_id: int) -> None:
    if str(actor_id) == os.environ.get("ADMIN_TELEGRAM_USER_ID", ""):
        context.application.create_task(remove_admin_card(actor_id, design_id))


async def apply_admin_catalog_operations(owner_id: int) -> None:
    """Apply owner-approved WebApp operations locally, where photos and SQLite live."""
    remote = remote_favorites()
    if not remote:
        return
    try:
        operations = await asyncio.to_thread(remote.pending_admin_operations, owner_id)
    except RuntimeError:
        logging.exception("Не удалось получить операции админ-WebApp")
        return
    changed = False
    for operation in operations:
        try:
            design_id = int(operation["design_id"])
            if operation["action"] == "delete":
                catalog().delete_design(design_id)
                await remove_admin_card(owner_id, design_id)
            elif operation["action"] == "update":
                catalog().update_design(design_id, operation["payload"], editor_id=owner_id, reason="админ-WebApp")
            else:
                raise ValueError("unknown admin operation")
            card = catalog().get_design(design_id)
            if card:
                await sync_admin_card(owner_id, card)
            await asyncio.to_thread(remote.complete_admin_operation, owner_id, operation["id"], "applied")
            changed = True
        except Exception as error:
            logging.exception("Не удалось применить операцию админ-WebApp %s", operation.get("id"))
            try:
                await asyncio.to_thread(remote.complete_admin_operation, owner_id, operation["id"], "failed", type(error).__name__)
            except RuntimeError:
                logging.exception("Не удалось отметить ошибку операции админ-WebApp")
    if changed:
        await publish_website_catalog()


async def apply_admin_user_operations(owner_id: int, telegram_bot) -> None:
    remote = remote_favorites()
    if not remote:
        return
    try:
        operations = await asyncio.to_thread(remote.pending_admin_user_operations, owner_id)
    except RuntimeError:
        logging.exception("Не удалось получить операции пользователей админ-WebApp")
        return
    for operation in operations:
        try:
            access().assign_role(int(operation["telegram_id"]), operation["role"], owner_id)
            await sync_website_role(int(operation["telegram_id"]), operation["role"])
            await refresh_user_menu(telegram_bot, int(operation["telegram_id"]))
            await asyncio.to_thread(remote.complete_admin_user_operation, owner_id, operation["id"], "applied")
        except Exception as error:
            logging.exception("Не удалось применить операцию пользователя админ-WebApp %s", operation.get("id"))
            try:
                await asyncio.to_thread(remote.complete_admin_user_operation, owner_id, operation["id"], "failed", type(error).__name__)
            except RuntimeError:
                logging.exception("Не удалось отметить ошибку операции пользователя админ-WebApp")


async def apply_website_support_requests(owner_id: int, telegram_bot) -> None:
    remote = remote_favorites()
    if not remote:
        return
    try:
        requests = await asyncio.to_thread(remote.pending_website_support_requests, owner_id)
    except RuntimeError:
        logging.exception("Не удалось получить обращения с сайта")
        return
    category_labels = {"generation": "generation", "catalog": "catalog", "payment": "payment", "other": "other"}
    for item in requests:
        try:
            request = access().create_support_request(
                int(item["telegram_id"]), "", "", item["text"], category_labels.get(item["category"], "other")
            )
            await asyncio.to_thread(remote.complete_website_support_request, owner_id, item["id"], "applied")
            try:
                await telegram_bot.send_message(
                    int(item["telegram_id"]),
                    f"✅ Обращение #{request['id']} отправлено в поддержку. Ответ придёт сюда.",
                )
            except Exception:
                logging.exception("Не удалось уведомить пользователя об обращении с сайта %s", item.get("id"))
        except Exception as error:
            logging.exception("Не удалось импортировать обращение с сайта %s", item.get("id"))
            try:
                await asyncio.to_thread(remote.complete_website_support_request, owner_id, item["id"], "failed", type(error).__name__)
            except RuntimeError:
                logging.exception("Не удалось отметить ошибку обращения с сайта")


async def sync_admin_users_snapshot(context: ContextTypes.DEFAULT_TYPE) -> None:
    configured_id = os.environ.get("ADMIN_TELEGRAM_USER_ID", "")
    remote = remote_favorites()
    if not configured_id.isdigit() or not remote:
        return
    try:
        await asyncio.to_thread(remote.sync_admin_users, int(configured_id), access().list_users_with_roles())
    except RuntimeError:
        logging.exception("Не удалось синхронизировать пользователей для админ-WebApp")


async def admin_catalog_sync_job(context: ContextTypes.DEFAULT_TYPE) -> None:
    configured_id = os.environ.get("ADMIN_TELEGRAM_USER_ID", "")
    if configured_id.isdigit():
        await apply_admin_catalog_operations(int(configured_id))
        await apply_admin_user_operations(int(configured_id), context.bot)
        await apply_website_support_requests(int(configured_id), context.bot)
        await sync_admin_users_snapshot(context)


async def sync_admin_catalog_snapshot(context: ContextTypes.DEFAULT_TYPE) -> None:
    configured_id = os.environ.get("ADMIN_TELEGRAM_USER_ID", "")
    remote = remote_favorites()
    if not configured_id.isdigit() or not remote:
        return
    cards = [catalog().get_design(item["id"]) for status in ("опубликован", "черновик") for kind in ("общий", "мастера") for item in catalog().list_designs(status=status, catalog_kind=kind)]
    cards = [card for card in cards if card]
    try:
        for start in range(0, len(cards), 200):
            await asyncio.to_thread(remote.sync_admin_cards, int(configured_id), cards[start:start + 200])
    except RuntimeError:
        logging.exception("Не удалось синхронизировать снимок каталога для админ-WebApp")


async def sync_public_catalog_snapshot() -> bool:
    """Mirror the SQLite catalog into D1 so the public API changes immediately."""
    configured_id = os.environ.get("ADMIN_TELEGRAM_USER_ID", "")
    remote = remote_favorites()
    if not configured_id.isdigit() or not remote:
        return False
    cards = [
        card for kind in ("общий", "мастера")
        for card in (catalog().get_design(item["id"]) for item in catalog().list_designs(status="опубликован", catalog_kind=kind))
        if card
    ]
    try:
        await asyncio.to_thread(remote.sync_public_catalog, int(configured_id), cards)
        return True
    except RuntimeError:
        logging.exception("Не удалось быстро синхронизировать публичный каталог")
        return False


async def sync_public_catalog_snapshot_job(_context: ContextTypes.DEFAULT_TYPE) -> None:
    await sync_public_catalog_snapshot()


async def publish_website_catalog() -> None:
    """Rebuild the public catalog without blocking a Telegram update."""
    operation_id = uuid.uuid4().hex
    try:
        await asyncio.to_thread(publish_catalog)
    except Exception as error:
        logging.exception("Изменение сохранено, но не удалось обновить каталог сайта; операция %s", operation_id)
        await notify_owner_of_technical_failure("site_publish", operation_id, error)


def schedule_catalog_publish(context: ContextTypes.DEFAULT_TYPE) -> None:
    """Coalesce catalog updates while one Worker Assets deployment is running."""
    if context.application.bot_data.get("catalog_publish_scheduled"):
        context.application.bot_data["catalog_publish_pending"] = True
        return
    context.application.bot_data["catalog_publish_scheduled"] = True

    async def publish_until_current() -> None:
        try:
            while True:
                context.application.bot_data["catalog_publish_pending"] = False
                # D1 is the fast path. Continue updating static Assets so new
                # photos and responsive previews become available in the background.
                await sync_public_catalog_snapshot()
                await publish_website_catalog()
                if not context.application.bot_data.pop("catalog_publish_pending", False):
                    return
        finally:
            context.application.bot_data.pop("catalog_publish_scheduled", None)

    context.application.create_task(publish_until_current())


def is_admin(user_id):
    """Compatibility helper for legacy callers; means catalog-upload permission."""
    return access().has_permission(user_id, "catalog_upload")


def active_filters(context):
    return context.user_data.setdefault("filters", {})


def normalize_role(role):
    if role is True:
        from app.access import ROLE_ADMIN
        return ROLE_ADMIN
    return role if role in ROLES else ROLE_USER


def command_menu(role=ROLE_USER, is_admin=None):
    if is_admin is not None:
        role = is_admin
    role = normalize_role(role)
    commands = [
        ("menu", "главное меню"),
        ("catalog", "открыть каталог"),
        ("ideas", "сгенерировать AI-идеи"),
        ("favorites", "открыть избранное"),
        ("support", "написать в поддержку"),
    ]
    if "catalog_upload" in access_permissions(role):
        commands.append(("upload", "добавить фото в каталог"))
    if role == ROLE_OWNER:
        commands.append(("starts", "журнал первых запусков"))
        commands.append(("news", "отправить новости пользователям"))
        commands.append(("grant_package", "выдать пакет генераций"))
        commands.append(("grant_subscription", "выдать подписку"))
        commands.append(("roles", "управление ролями"))
        commands.append(("rolelist", "список текущих ролей"))
        commands.append(("removerole", "снять роль с пользователя"))
    return commands


def access_permissions(role):
    from app.access import PERMISSIONS
    return PERMISSIONS.get(role, set())


async def configure_commands(application):
    public_commands = [BotCommand(command, description) for command, description in command_menu()]
    await application.bot.set_my_commands(public_commands)
    configured_id = os.environ.get("ADMIN_TELEGRAM_USER_ID", "")
    if configured_id.isdigit():
        owner_id = int(configured_id)
        owner_commands = [BotCommand(command, description) for command, description in command_menu(ROLE_OWNER)]
        await application.bot.set_my_commands(owner_commands, scope=BotCommandScopeChat(owner_id))


def menu_keyboard(role=ROLE_USER, is_admin=None):
    if is_admin is not None:
        role = is_admin
    role = normalize_role(role)
    rows = [
        [InlineKeyboardButton("🌐 Открыть сайт", web_app=WebAppInfo(url=WEB_CATALOG_URL))],
        [InlineKeyboardButton("📚 Открыть каталог", callback_data="catalog:0")],
        [InlineKeyboardButton("🧑‍🎨 Каталог мастеров", callback_data="masters:0")],
    ]
    if role == ROLE_USER:
        rows.append([InlineKeyboardButton("🧑‍🎨 Стать мастером", callback_data="master:apply")])
    if "catalog_upload" in access_permissions(role):
        rows.append([InlineKeyboardButton("📥 Добавить фото", callback_data="upload:start:общий")])
    if "catalog_manage" in access_permissions(role):
        rows.append([InlineKeyboardButton("🔎 Поиск карточки", callback_data="card:search")])
    if role == ROLE_MASTER:
        rows.append([InlineKeyboardButton("🧑‍🎨 Добавить работу в каталог мастеров", callback_data="upload:start:мастера")])
    if role in (ROLE_OWNER, ROLE_ADMIN):
        rows.append([InlineKeyboardButton("🛡 Управление", web_app=WebAppInfo(url=ADMIN_WEBAPP_URL))])
    if role == ROLE_OWNER:
        rows.append([InlineKeyboardButton("👥 Управление ролями", callback_data="roles")])
    rows.extend([
        [InlineKeyboardButton("✨ Сгенерировать идеи", callback_data="generate:start")],
        [InlineKeyboardButton("⭐ Избранное", callback_data="favorites")],
        [InlineKeyboardButton("🆘 Поддержка / сообщить об ошибке", callback_data="support:start")],
    ])
    return InlineKeyboardMarkup(rows)


def welcome_text():
    return (
        "✨ *Добро пожаловать в NailMood* ✨\n\n"
        "💅 Идеи, которые хочется сохранить\n"
        "🎨 Палитры, формы и настроение — всё в одном месте\n\n"
        "🕒 Telegram-бот гарантированно работает ежедневно с 14:30 до 00:00 по Москве.\n"
        "Сайт доступен круглосуточно.\n\n"
        "Выбирай раздел ниже и собирай свой идеальный мудборд 🌸"
    )


def menu_text():
    return (
        "🌸 *Твоё пространство идей* 🌸\n\n"
        "🕒 Telegram-бот гарантированно работает ежедневно с 14:30 до 00:00 по Москве.\n"
        "Сайт доступен круглосуточно.\n\n"
        "Выбери, чем займёмся сегодня 💫"
    )


def news_text():
    return "📰 Новости NailMood\n\nПодписывайся, чтобы узнавать о новых идеях, обновлениях и возможностях NailMood."


def news_keyboard():
    return InlineKeyboardMarkup([[InlineKeyboardButton("📰 Подписаться на новости", url="https://t.me/nailbotnews")]])


def generation_keyboard(can_generate=False, trial_available=False):
    rows = []
    if can_generate:
        rows.append([InlineKeyboardButton("✨ Создать 3 AI-идеи", callback_data="generate:run")])
    rows.extend([
        [InlineKeyboardButton("🧹 Очистить мудборд", callback_data="generate:clear")],
        [InlineKeyboardButton("🏠 Меню", callback_data="menu")],
    ])
    return InlineKeyboardMarkup(rows)


def billing_keyboard(order_type, user_id):
    catalog = PACKAGES if order_type == "package" else SUBSCRIPTIONS
    rows = []
    discounted = access().has_discount(user_id)
    for name, plan in catalog.items():
        if not plan["stars"]:
            continue
        price = billing().price(order_type, name, discounted)
        suffix = " · скидка мастера" if discounted and price != plan["stars"] else ""
        rows.append([InlineKeyboardButton(f"{name} · {price} ⭐{suffix}", callback_data=f"billing:buy:{order_type}:{name}")])
    rows.append([InlineKeyboardButton("ℹ️ Подробнее о пакетах и подписках", url=BILLING_GUIDE_URL)])
    rows.append([InlineKeyboardButton("← К генерации", callback_data="generate:start")])
    rows.append([InlineKeyboardButton("🏠 Меню", callback_data="menu")])
    return InlineKeyboardMarkup(rows)


def upload_keyboard():
    return InlineKeyboardMarkup([
        [InlineKeyboardButton("✅ Завершить загрузку", callback_data="upload:finish")],
        [InlineKeyboardButton("🗑 Отменить загрузку", callback_data="upload:cancel")],
        [InlineKeyboardButton("🏠 Меню", callback_data="menu")],
    ])


def master_draft_keyboard(design_id):
    return InlineKeyboardMarkup([
        [InlineKeyboardButton("✅ Опубликовать", callback_data=f"mastercard:publish:{design_id}")],
        [InlineKeyboardButton("✏️ Изменить описание", callback_data=f"mastercard:edit:{design_id}")],
        [InlineKeyboardButton("🗑 Не публиковать", callback_data=f"mastercard:discard:{design_id}")],
    ])


EDITOR_FIELDS = (
    ("title", "Название", "Отправь новое название карточки."),
    ("description", "Описание", "Отправь новое описание карточки."),
    ("shape", "Форма", "Отправь форму, например: миндаль."),
    ("length", "Длина", "Отправь длину: короткие, средние или длинные."),
    ("colors", "Цвета", "Отправь цвета через запятую, например: молочный, золотой."),
    ("style", "Стиль", "Отправь стиль карточки."),
    ("decor", "Декор", "Отправь декор через запятую. Если декора нет — отправь «нет»."),
    ("materials", "Материал / основа", "Отправь материал или основу через запятую. Если их нет — отправь «нет»."),
    ("technique", "Техника", "Отправь техники через запятую. Если их нет — отправь «нет»."),
    ("design_types", "Вид дизайна", "Отправь виды дизайна через запятую. Если их нет — отправь «нет»."),
)


def editor_keyboard(design_id, step):
    field, label, _ = EDITOR_FIELDS[step]
    rows = [[InlineKeyboardButton(f"✏️ {label}", callback_data=f"card:editfield:{design_id}:{step}")]]
    navigation = []
    if step:
        navigation.append(InlineKeyboardButton("◀️ Назад", callback_data=f"card:editnext:{design_id}:{step - 1}"))
    if step + 1 < len(EDITOR_FIELDS):
        navigation.append(InlineKeyboardButton("Далее ▶️", callback_data=f"card:editnext:{design_id}:{step + 1}"))
    if navigation:
        rows.append(navigation)
    rows.append([InlineKeyboardButton("✅ Готово", callback_data=f"card:editdone:{design_id}")])
    rows.append([InlineKeyboardButton("🏠 Отмена", callback_data=f"card:editcancel:{design_id}")])
    return InlineKeyboardMarkup(rows)


def editor_value(card, field):
    value = card[field]
    if field in {"colors", "decor", "materials", "technique", "design_types"}:
        return ", ".join(json.loads(value)) or "—"
    return value or "—"


def editor_text(card, step):
    field, label, _ = EDITOR_FIELDS[step]
    return f"✏️ *Редактор карточки №{card['id']}*\n\nШаг {step + 1} из {len(EDITOR_FIELDS)}: *{label}*\nТекущее значение: _{md_escape(editor_value(card, field))}_\n\nНажми «Изменить», чтобы заменить это поле, или перейди к другому шагу."


def parse_editor_value(field, text):
    value = (text or "").strip()
    if field in {"colors", "decor", "materials", "technique", "design_types"}:
        return [] if value.casefold() in {"нет", "—", "-"} else [item.strip() for item in value.split(",") if item.strip()]
    return value


def card_management_keyboard(design_id):
    return InlineKeyboardMarkup([
        [InlineKeyboardButton("✏️ Изменить", callback_data=f"card:edit:{design_id}")],
        [InlineKeyboardButton("🗑 Удалить", callback_data=f"card:delete:{design_id}")],
        [InlineKeyboardButton("✅ Опубликовать", callback_data=f"card:publish:{design_id}")],
        [InlineKeyboardButton("🔎 Найти другую", callback_data="card:search")],
        [InlineKeyboardButton("🏠 Меню", callback_data="menu")],
    ])


def catalog_keyboard(page, total, filters, design_id, favorite, catalog_kind="общий", role=ROLE_USER):
    rows = []
    navigation = []
    prefix = "masters" if catalog_kind == "мастера" else "catalog"
    if page > 0:
        navigation.append(InlineKeyboardButton("◀️ Назад", callback_data=f"{prefix}:{page - 1}"))
    if (page + 1) < total:
        navigation.append(InlineKeyboardButton("Вперёд ▶️", callback_data=f"{prefix}:{page + 1}"))
    if navigation:
        rows.append(navigation)
    favorite_label = "💔 Убрать из избранного" if favorite else "⭐ В избранное"
    rows.append([InlineKeyboardButton(favorite_label, callback_data=f"favorite:{design_id}:{page}")])
    if role == ROLE_OWNER:
        rows.append([InlineKeyboardButton("🔄 Переанализировать", callback_data=f"reanalyze:{design_id}:{page}")])
    rows.append([InlineKeyboardButton("🔎 Фильтры" + (" •" if filters else ""), callback_data="filters")])
    rows.append([InlineKeyboardButton("🏠 Меню", callback_data="menu")])
    return InlineKeyboardMarkup(rows)


def favorites_keyboard(page, total, design_id):
    rows = []
    navigation = []
    if page > 0:
        navigation.append(InlineKeyboardButton("◀️ Назад", callback_data=f"favorites:{page - 1}"))
    if page + 1 < total:
        navigation.append(InlineKeyboardButton("Вперёд ▶️", callback_data=f"favorites:{page + 1}"))
    if navigation:
        rows.append(navigation)
    rows.append([InlineKeyboardButton("💔 Убрать из избранного", callback_data=f"favorite:{design_id}:{page}")])
    rows.append([InlineKeyboardButton("🏠 Выйти из избранного", callback_data="menu")])
    return InlineKeyboardMarkup(rows)


def filters_keyboard(filters):
    rows = []
    for key, label in FILTERS:
        selected = filters.get(key, [])
        if not isinstance(selected, list):
            selected = [selected]
        suffix = f": {', '.join(selected)}" if selected else ""
        rows.append([InlineKeyboardButton(label + suffix, callback_data=f"filtermenu:{key}")])
    if filters:
        rows.append([InlineKeyboardButton("Сбросить фильтры", callback_data="filterclear")])
    rows.append([InlineKeyboardButton("← К каталогу", callback_data="catalog:0")])
    return InlineKeyboardMarkup(rows)


def options_keyboard(field, values, selected=None, page=0):
    page_size = 8
    selected = set(selected or [])
    shown = values[page * page_size:(page + 1) * page_size]
    rows = [
        [InlineKeyboardButton(f"{'✅ ' if value in selected else ''}{value}", callback_data=f"filterset:{field}:{page * page_size + index}")]
        for index, value in enumerate(shown)
    ]
    nav = []
    if page:
        nav.append(InlineKeyboardButton("◀️", callback_data=f"filtermenu:{field}:{page - 1}"))
    if (page + 1) * page_size < len(values):
        nav.append(InlineKeyboardButton("▶️", callback_data=f"filtermenu:{field}:{page + 1}"))
    if nav:
        rows.append(nav)
    rows.append([InlineKeyboardButton("← К фильтрам", callback_data="filters")])
    return InlineKeyboardMarkup(rows)


def design_keyboard(design_id, favorite, page):
    label = "💔 Убрать из избранного" if favorite else "⭐ В избранное"
    return InlineKeyboardMarkup([
        [InlineKeyboardButton(label, callback_data=f"favorite:{design_id}:{page}")],
        [InlineKeyboardButton("← К каталогу", callback_data=f"catalog:{page}")],
    ])


_MD_SPECIALS = re.compile(r"([_*\[\]`])")


def md_escape(value) -> str:
    """Escape Markdown special characters in externally supplied text (usernames, names, user texts)."""
    return _MD_SPECIALS.sub(r"\\\1", str(value))


def format_design(item):
    def values(field):
        value = item[field]
        return md_escape(", ".join(json.loads(value)) if value.startswith("[") else value)

    title = md_escape(item["title"])
    shape_length = f"{item['shape'].title()} · {item['length'].title()}"
    card_number = item.get("id")
    number_line = f"🆔 *Карточка №{card_number}*\n" if card_number is not None else ""
    primary = f"{number_line}💅 *{title}*\n✦ *{shape_length}* ✦\n\n{md_escape(item['description'])}"
    secondary = [
        f"🎨 _Цвета: {values('colors') or '—'}_",
        f"🌷 _Стиль: {item['style'] or '—'}_",
        f"✨ _Техника: {values('technique') or '—'}_",
    ]
    if values("decor"):
        secondary.append(f"🎀 _Декор: {values('decor')}_")
    if values("design_types"):
        secondary.append(f"🪄 _Вид: {values('design_types')}_")
    if item.get("ai_review_status") == "нужна проверка":
        secondary.append("⚠️ _AI-разметке нужна ручная проверка_")
    if item.get("catalog_kind") == "мастера":
        creator = md_escape(item.get("creator_username") or "мастер без username")
        secondary.append(f"_Работа мастера: {creator}_")
    return primary + "\n\n" + "\n".join(secondary)


def trial_available(user_id: int) -> bool:
    return not billing().has_claimed_trial(user_id)


def format_first_start_log(entries: list[dict]) -> str:
    if not entries:
        return "Журнал первых запусков пока пуст."
    lines = ["👤 Первые запуски бота"]
    for entry in entries:
        username = f"@{entry['username']}" if entry["username"] else "без username"
        display_name = entry["display_name"] or "без имени"
        started_at = datetime.fromisoformat(entry["started_at"]).replace(tzinfo=timezone.utc)
        local_started_at = started_at.astimezone(MOSCOW_TIMEZONE).strftime("%Y-%m-%d %H:%M:%S")
        lines.append(f"{local_started_at} · {display_name} ({username}, ID {entry['user_id']})")
    return "\n".join(lines)


async def send_news_once(bot, user_id: int) -> bool:
    if user_id not in access().news_recipients():
        return False
    await bot.send_message(user_id, news_text(), reply_markup=news_keyboard())
    access().record_news_delivery(user_id)
    return True


async def start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    user = update.effective_user
    is_new_user = access().record_first_start(user.id, user.username or "", user.full_name or "")
    menu = await update.message.reply_text(welcome_text(), parse_mode=ParseMode.MARKDOWN, reply_markup=menu_keyboard(user_role(user.id)))
    access().record_menu_message(user.id, menu.chat_id, menu.message_id)
    if is_new_user:
        try:
            await send_news_once(context.bot, user.id)
        except Exception:
            logging.exception("Не удалось отправить новостной канал новому пользователю %s", user.id)


async def news_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if user_role(update.effective_user.id) != ROLE_OWNER:
        await update.message.reply_text("Отправлять новости может только владелец.")
        return
    sent = 0
    failed = 0
    for user_id in access().news_recipients():
        try:
            if await send_news_once(context.bot, user_id):
                sent += 1
        except Exception:
            failed += 1
            logging.exception("Не удалось отправить новостной канал пользователю %s", user_id)
    await update.message.reply_text(f"📰 Приглашение в новостной канал: отправлено {sent}, не доставлено {failed}.")


async def starts_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if user_role(update.effective_user.id) != ROLE_OWNER:
        await update.message.reply_text("Журнал первых запусков доступен только владельцу.")
        return
    await update.message.reply_text(format_first_start_log(access().list_first_starts()))


def format_role_list(users: list[dict]) -> str:
    if not users:
        return "👥 Текущие роли\n\nПользователи пока не зарегистрированы."
    grouped = {role: [] for role in ROLES}
    for user in users:
        username = f"@{user['username']}" if user["username"] else ""
        if user["display_name"] and username:
            label = f"{user['display_name']} ({username}, ID {user['user_id']})"
        elif user["display_name"] or username:
            label = f"{user['display_name'] or username}, ID {user['user_id']}"
        else:
            label = f"ID {user['user_id']}"
        grouped[user["role"]].append(f"• {label}")
    sections = [f"{role}:\n" + "\n".join(grouped[role]) for role in ROLES if grouped[role]]
    return "👥 Текущие роли\n\n" + "\n\n".join(sections)


async def role_list_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if user_role(update.effective_user.id) != ROLE_OWNER:
        await update.message.reply_text("Просматривать роли может только владелец.")
        return
    await update.message.reply_text(format_role_list(access().list_users_with_roles()))


async def menu_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    menu = await update.message.reply_text(menu_text(), parse_mode=ParseMode.MARKDOWN, reply_markup=menu_keyboard(user_role(update.effective_user.id)))
    access().record_menu_message(update.effective_user.id, menu.chat_id, menu.message_id)


async def ideas_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not await website_generation_access(update.effective_user.id):
        await update.message.reply_text("Для AI-генерации нужен активный пакет или подписка. Оформи их на сайте: " + WEB_CATALOG_URL)
        return
    context.user_data["generation_active"] = True
    context.user_data["generation_references"] = []
    context.user_data["generation_preferences"] = ""
    await update.message.reply_text(
        "Отправь от 1 до 6 фото: это могут быть ногти, палитры, одежда, интерьеры или любой мудборд вайба. "
        "Можно добавить пожелание в подписи к фото. Когда закончишь — нажми «Создать 3 AI-идеи».\n\n"
        "Пакет или подписку для генераций можно оформить только на сайте: " + WEB_CATALOG_URL,
        reply_markup=generation_keyboard(trial_available=trial_available(update.effective_user.id)),
    )


async def grant_package_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if user_role(update.effective_user.id) != ROLE_OWNER:
        await update.message.reply_text("Выдавать пакеты может только владелец.")
        return
    try:
        target_id = int(context.args[0])
        name = " ".join(context.args[1:]).strip()
        if not name:
            raise ValueError
        package_id = billing().grant_package(target_id, name, source=f"manual:{update.effective_user.id}")
    except (ValueError, IndexError):
        await update.message.reply_text("Формат: /grant_package ID_пользователя Старт\nДоступно: " + ", ".join(PACKAGES))
        return
    await update.message.reply_text(f"✅ Пользователю {target_id} выдан пакет «{name}».")
    try:
        await context.bot.send_message(target_id, f"🎁 Тебе вручную выдан пакет «{name}» — {PACKAGES[name]['generations']} генераций.")
    except Exception:
        logging.exception("Не удалось уведомить пользователя о ручной выдаче пакета")


async def grant_subscription_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if user_role(update.effective_user.id) != ROLE_OWNER:
        await update.message.reply_text("Выдавать подписки может только владелец.")
        return
    try:
        target_id = int(context.args[0])
        name = " ".join(context.args[1:]).strip()
        if not name:
            raise ValueError
        subscription_id = billing().grant_subscription(target_id, name)
    except (ValueError, IndexError):
        await update.message.reply_text("Формат: /grant_subscription ID_пользователя Start\nДоступно: " + ", ".join(SUBSCRIPTIONS))
        return
    plan = SUBSCRIPTIONS[name]
    remote = remote_billing()
    if remote:
        try:
            await asyncio.to_thread(remote.grant_manual, update.effective_user.id, target_id, f"subscription-{name.casefold()}")
        except RuntimeError:
            logging.exception("Не удалось синхронизировать ручную подписку %s с сайтом", target_id)
    await update.message.reply_text(f"✅ Пользователю {target_id} выдана подписка «{name}» на 30 дней.")
    try:
        await context.bot.send_message(target_id, f"🎁 Тебе вручную выдана подписка «{name}» на 30 дней — {plan['daily_generations']} генераций в день.")
    except Exception:
        logging.exception("Не удалось уведомить пользователя о ручной выдаче подписки")


async def roles_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if user_role(update.effective_user.id) != ROLE_OWNER:
        await update.message.reply_text("Управлять ролями может только владелец.")
        return
    await update.message.reply_text(
        "👥 Управление ролями\n\n"
        "Текущие роли: владелец, администратор, мастер, пользователь с подпиской, пользователь без подписки.\n\n"
        "Чтобы назначить роль, отправь:\n"
        "`/setrole ID_пользователя роль`\n\n"
        "Пример: `/setrole 123456789 мастер`\n\n"
        "Посмотреть текущие роли: `/rolelist`\n"
        "Снять роль и вернуть обычного пользователя: `/removerole ID_пользователя`",
        parse_mode=ParseMode.MARKDOWN,
        reply_markup=menu_keyboard(ROLE_OWNER),
    )


async def set_role_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if user_role(update.effective_user.id) != ROLE_OWNER:
        await update.message.reply_text("Управлять ролями может только владелец.")
        return
    try:
        target, role = update.message.text.split(maxsplit=2)[1:]
        target_id = int(target)
    except (ValueError, IndexError):
        await update.message.reply_text("Формат: `/setrole ID_пользователя роль`", parse_mode=ParseMode.MARKDOWN)
        return
    try:
        access().assign_role(target_id, role.strip().casefold(), update.effective_user.id)
    except ValueError:
        await update.message.reply_text("Неизвестная роль. Используй: " + ", ".join(ROLES[1:]))
        return
    await sync_website_role(target_id, role.strip().casefold(), update.effective_user.id)
    await refresh_user_menu(context.bot, target_id)
    await update.message.reply_text(f"✅ Пользователю {target_id} назначена роль: {role.strip().casefold()}.", reply_markup=menu_keyboard(ROLE_OWNER))


async def remove_role_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if user_role(update.effective_user.id) != ROLE_OWNER:
        await update.message.reply_text("Управлять ролями может только владелец.")
        return
    try:
        target_id = int(context.args[0])
    except (ValueError, IndexError):
        await update.message.reply_text("Формат: `/removerole ID_пользователя`", parse_mode=ParseMode.MARKDOWN)
        return
    try:
        access().assign_role(target_id, ROLE_USER, update.effective_user.id)
    except ValueError as error:
        await update.message.reply_text(str(error))
        return
    await sync_website_role(target_id, ROLE_USER, update.effective_user.id)
    await refresh_user_menu(context.bot, target_id)
    await update.message.reply_text(
        f"✅ Роль у пользователя {target_id} снята: теперь обычный пользователь.",
        reply_markup=menu_keyboard(ROLE_OWNER),
    )


async def begin_roles(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if user_role(update.effective_user.id) != ROLE_OWNER:
        await update.callback_query.answer("Управлять ролями может только владелец.", show_alert=True)
        return
    await _replace_with_text(
        update.callback_query,
        "👥 Управление ролями\n\n"
        "Чтобы назначить роль, отправь команду:\n"
        "`/setrole ID_пользователя роль`\n\n"
        "Роли: администратор, мастер, пользователь с подпиской, пользователь без подписки.\n\n"
        "`/rolelist` — текущие роли\n"
        "`/removerole ID_пользователя` — снять роль.",
        menu_keyboard(ROLE_OWNER),
    )


async def support_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    context.user_data.pop("support_active", None)
    await update.message.reply_text(
        "Выбери тему обращения.",
        reply_markup=support_categories_keyboard(),
    )


async def upload_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_admin(update.effective_user.id):
        await update.message.reply_text("Добавлять фото могут только владелец, администратор или мастер.", reply_markup=menu_keyboard(user_role(update.effective_user.id)))
        return
    context.user_data["upload_active"] = True
    context.user_data["upload_count"] = 0
    await update.message.reply_text(
        "Отправь до 30 фото — по одному или альбомом. Каждое новое фото сразу сохранится и будет размечено AI. "
        "Когда закончишь, нажми «Завершить загрузку».",
        reply_markup=upload_keyboard(),
    )


async def begin_master_application(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if user_role(update.effective_user.id) != ROLE_USER:
        await update.callback_query.answer("Заявка доступна пользователям без роли мастера.", show_alert=True)
        return
    gesture = secrets.choice(MASTER_GESTURES)
    context.user_data["master_application_gesture"] = gesture
    await _replace_with_text(
        update.callback_query,
        "Для проверки сними *видео-кружок* (не обычное видео): в кадре должны быть твоё рабочее место и ты, "
        f"показывающий жест {gesture}. Отправь кружок сюда — он появится в отдельном боте рассмотрения заявок.",
        InlineKeyboardMarkup([[InlineKeyboardButton("🏠 Отмена", callback_data="menu")]]),
    )


async def receive_master_video_note(update: Update, context: ContextTypes.DEFAULT_TYPE):
    gesture = context.user_data.get("master_application_gesture")
    if not gesture:
        return False
    video_note = update.message.video_note
    if not video_note:
        await update.message.reply_text("Нужен именно видео-кружок. Нажми «Стать мастером» и запиши его ещё раз.")
        return True
    user = update.effective_user
    MASTER_REQUESTS_ROOT.mkdir(parents=True, exist_ok=True)
    temporary_path = MASTER_REQUESTS_ROOT / f"incoming_{user.id}_{uuid.uuid4().hex}.mp4"
    try:
        telegram_file = await video_note.get_file()
        await telegram_file.download_to_drive(custom_path=temporary_path)
        request = access().create_master_request(user.id, user.username or "", user.full_name or "", video_note.file_id, gesture, str(temporary_path.relative_to(ROOT).as_posix()))
        final_path = MASTER_REQUESTS_ROOT / f"{request['id']}.mp4"
        temporary_path.replace(final_path)
        final_relative_path = str(final_path.relative_to(ROOT).as_posix())
        access().set_master_request_video_path(request["id"], final_relative_path)
        request["video_path"] = final_relative_path
        try:
            await notify_master_request(request)
        except Exception:
            logging.exception("Не удалось отправить заявку мастера модератору")
    except ValueError as error:
        temporary_path.unlink(missing_ok=True)
        await update.message.reply_text(str(error), reply_markup=menu_keyboard(user_role(user.id)))
        return True
    except Exception as error:
        temporary_path.unlink(missing_ok=True)
        await update.message.reply_text(f"Не удалось сохранить видео-кружок: {error}")
        return True
    context.user_data.pop("master_application_gesture", None)
    await update.message.reply_text(
        f"✅ Заявка #{request['id']} отправлена на рассмотрение. Ответ придёт после проверки.",
        reply_markup=menu_keyboard(user_role(user.id)),
    )
    return True


async def review_master_application(update: Update, context: ContextTypes.DEFAULT_TYPE, approved: bool, request_id: int):
    reviewer = update.effective_user
    try:
        request = access().review_master_request(request_id, approved, reviewer.id)
    except (PermissionError, ValueError) as error:
        await update.callback_query.answer(str(error), show_alert=True)
        return
    user_id = request["user_id"]
    if approved:
        await context.bot.send_message(user_id, "✅ Твоя заявка подтверждена — теперь ты мастер. Можно добавлять фото в общий каталог и свои работы в каталог мастеров.", reply_markup=menu_keyboard(ROLE_MASTER))
        text = f"✅ Заявка #{request_id} подтверждена."
    else:
        await context.bot.send_message(user_id, "❌ Заявка мастера отклонена. Можно подать новую заявку через «Стать мастером».", reply_markup=menu_keyboard(ROLE_USER))
        text = f"❌ Заявка #{request_id} отклонена."
    await _replace_with_text(update.callback_query, text, menu_keyboard(user_role(reviewer.id)))


def support_categories_keyboard():
    return InlineKeyboardMarkup([
        [InlineKeyboardButton("✨ Генерация", callback_data="support:category:generation")],
        [InlineKeyboardButton("📚 Каталог", callback_data="support:category:catalog")],
        [InlineKeyboardButton("💳 Оплата", callback_data="support:category:payment")],
        [InlineKeyboardButton("💬 Другое", callback_data="support:category:other")],
        [InlineKeyboardButton("🏠 Меню", callback_data="menu")],
    ])


async def begin_support(update: Update, context: ContextTypes.DEFAULT_TYPE):
    context.user_data.pop("support_active", None)
    await _replace_with_text(
        update.callback_query,
        "Выбери тему обращения.",
        support_categories_keyboard(),
    )


async def choose_support_category(update: Update, context: ContextTypes.DEFAULT_TYPE, category: str):
    context.user_data["support_active"] = category
    await _replace_with_text(
        update.callback_query,
        "Опиши проблему одним сообщением: что ты делала, что ожидала увидеть и что произошло. "
        "Обращение попадёт в отдельный бот поддержки; ответ придёт сюда.",
        InlineKeyboardMarkup([[InlineKeyboardButton("🏠 Отмена", callback_data="menu")]]),
    )


async def receive_support_message(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if context.user_data.get("card_search_active"):
        context.user_data.pop("card_search_active", None)
        if not access().has_permission(update.effective_user.id, "catalog_manage"):
            await update.message.reply_text("Искать и изменять карточки могут только администраторы и владелец.")
            return
        try:
            design_id = int((update.message.text or "").strip().lstrip("№#"))
        except ValueError:
            await update.message.reply_text("Введи номер карточки целым числом.")
            return
        card = catalog().get_design(design_id)
        if not card:
            await update.message.reply_text(f"Карточка №{design_id} не найдена.")
            return
        image = ROOT / card["image_path"]
        if image.is_file():
            with image.open("rb") as photo:
                await update.message.reply_photo(InputFile(photo, filename=image.name), caption=format_design(card), parse_mode=ParseMode.MARKDOWN, reply_markup=card_management_keyboard(design_id))
        else:
            await update.message.reply_text(format_design(card), parse_mode=ParseMode.MARKDOWN, reply_markup=card_management_keyboard(design_id))
        return
    if context.user_data.get("card_edit_field"):
        edit = context.user_data.pop("card_edit_field")
        if not access().has_permission(update.effective_user.id, "catalog_manage"):
            await update.message.reply_text("Изменять карточки могут только администраторы и владелец.")
            return
        design_id, step = edit["design_id"], edit["step"]
        if not catalog().get_design(design_id):
            await update.message.reply_text("Карточка больше не существует.")
            return
        field, label, _ = EDITOR_FIELDS[step]
        value = parse_editor_value(field, update.message.text)
        if not value and field not in {"colors", "decor", "materials", "technique", "design_types"}:
            context.user_data["card_edit_field"] = edit
            await update.message.reply_text(f"{label} не может быть пустым. Отправь новое значение.")
            return
        catalog().update_design(design_id, {field: value}, editor_id=update.effective_user.id, reason=f"пошаговое редактирование: {label}")
        card = catalog().get_design(design_id)
        context.user_data["card_edit_dirty"] = True
        if card["status"] == "опубликован":
            schedule_catalog_publish(context)
        await update.message.reply_text(f"✅ {label} обновлено.\n\n{editor_text(card, step)}", parse_mode=ParseMode.MARKDOWN, reply_markup=editor_keyboard(design_id, step))
        return
    if context.user_data.get("card_edit_id"):
        design_id = context.user_data.pop("card_edit_id")
        catalog().update_design(design_id, {"description": (update.message.text or "").strip()}, editor_id=update.effective_user.id, reason="административное редактирование карточки")
        schedule_catalog_publish(context)
        await update.message.reply_text(f"✅ Карточка №{design_id} обновлена.", reply_markup=menu_keyboard(user_role(update.effective_user.id)))
        return
    master_draft_id = context.user_data.get("editing_master_draft")
    if master_draft_id:
        if user_role(update.effective_user.id) != ROLE_MASTER:
            return
        text = (update.message.text or "").strip()
        if not text:
            await update.message.reply_text("Отправь текст описания одним сообщением.")
            return
        try:
            catalog().update_master_draft(master_draft_id, update.effective_user.id, {"description": text})
        except (PermissionError, ValueError) as error:
            await update.message.reply_text(str(error))
            return
        context.user_data.pop("editing_master_draft", None)
        card = catalog().get_design(master_draft_id)
        await update.message.reply_text("✅ Описание обновлено. Проверь карточку и опубликуй, когда будешь готова.")
        image = ROOT / card["image_path"]
        if image.is_file():
            with image.open("rb") as photo:
                await update.message.reply_photo(InputFile(photo, filename=image.name), caption=format_design(card), parse_mode=ParseMode.MARKDOWN, reply_markup=master_draft_keyboard(master_draft_id))
        else:
            await update.message.reply_text(format_design(card), parse_mode=ParseMode.MARKDOWN, reply_markup=master_draft_keyboard(master_draft_id))
        return
    category = context.user_data.get("support_active")
    if not category:
        return
    text = (update.message.text or "").strip()
    user = update.effective_user
    try:
        request = access().create_support_request(user.id, user.username or "", user.full_name or "", text, category)
    except ValueError as error:
        await update.message.reply_text(str(error), reply_markup=menu_keyboard(user_role(user.id)))
        return
    try:
        await notify_support_request(request)
    except Exception:
        logging.exception("Не удалось отправить обращение поддержки модератору")
    await update.message.reply_text(
        f"✅ Обращение #{request['id']} отправлено в поддержку. Ответ придёт сюда.",
        reply_markup=menu_keyboard(user_role(user.id)),
    )


def catalog_random_seed(context, catalog_kind):
    seeds = context.user_data.setdefault("catalog_random_seeds", {})
    return seeds.setdefault(catalog_kind, secrets.randbits(64))


async def catalog_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    context.user_data["catalog_kind"] = "общий"
    context.user_data.setdefault("catalog_random_seeds", {})["общий"] = secrets.randbits(64)
    await show_catalog(update, context, 0)


async def website_generation_access(user_id: int) -> bool:
    remote = remote_billing()
    if not remote:
        return False
    try:
        return await asyncio.to_thread(remote.available, user_id)
    except RuntimeError:
        logging.exception("Не удалось проверить AI-доступ пользователя %s на сайте", user_id)
        return False


async def begin_generation(update: Update, context: ContextTypes.DEFAULT_TYPE):
    has_access = await website_generation_access(update.effective_user.id)
    if not has_access:
        await _replace_with_text(
            update.callback_query,
            "Для AI-генерации нужен активный пакет или подписка. Оформи их на сайте: " + WEB_CATALOG_URL,
            generation_keyboard(False),
        )
        return
    context.user_data["generation_active"] = True
    context.user_data["generation_references"] = []
    context.user_data["generation_preferences"] = ""
    await _replace_with_text(
        update.callback_query,
        "Отправь от 1 до 6 фото: это могут быть ногти, палитры, одежда, интерьеры или любой мудборд вайба. "
        "Можно добавить пожелание в подписи к фото. Когда закончишь — нажми «Создать 3 AI-идеи».",
        generation_keyboard(trial_available=trial_available(update.effective_user.id)),
    )


async def show_billing(update: Update, context: ContextTypes.DEFAULT_TYPE, order_type: str):
    label = "пакет" if order_type == "package" else "подписку"
    discounted = access().has_discount(update.effective_user.id)
    note = "\nДля твоей роли применена скидка мастера." if discounted else ""
    await _replace_with_text(
        update.callback_query,
        f"Выбери {label}. Перед покупкой можно открыть подробное описание условий и сравнение вариантов.{note}",
        billing_keyboard(order_type, update.effective_user.id),
    )


async def cancel_pending_payment(update: Update, context: ContextTypes.DEFAULT_TYPE):
    pending_payment = context.user_data.pop("pending_payment", None)
    if not pending_payment:
        return
    billing().cancel_order(pending_payment["payload"], update.effective_user.id)
    try:
        await context.bot.delete_message(pending_payment["chat_id"], pending_payment["message_id"])
    except Exception:
        logging.exception("Не удалось удалить отменённый счёт")


async def create_payment_invoice(update: Update, context: ContextTypes.DEFAULT_TYPE, order_type: str, name: str):
    user_id = update.effective_user.id
    try:
        order = billing().create_order(user_id, order_type, name, access().has_discount(user_id))
    except ValueError as error:
        await update.callback_query.answer(str(error), show_alert=True)
        return
    description = "Пакет генераций для AI-идей." if order_type == "package" else "Подписка на 30 дней с ежедневным лимитом генераций."
    await update.callback_query.answer()
    invoice = await update.callback_query.message.reply_invoice(title=f"NailMood: {name}", description=description, payload=order["payload"], provider_token="", currency="XTR", prices=[LabeledPrice(name, order["stars"])])
    context.user_data["pending_payment"] = {
        "payload": order["payload"],
        "chat_id": invoice.chat_id,
        "message_id": invoice.message_id,
    }


async def pre_checkout(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.pre_checkout_query
    order = billing().order_for_payload(query.invoice_payload)
    if not order or order["user_id"] != query.from_user.id or order["status"] != "pending" or query.currency != "XTR" or query.total_amount != order["stars"]:
        await query.answer(ok=False, error_message="Заказ устарел или не совпадает с оплатой. Открой меню покупки заново.")
        return
    await query.answer(ok=True)


async def successful_payment(update: Update, context: ContextTypes.DEFAULT_TYPE):
    payment = update.message.successful_payment
    try:
        order, applied = billing().complete_order(payment.invoice_payload, payment.telegram_payment_charge_id)
    except ValueError as error:
        logging.error("Не удалось зачислить оплату %s: %s", payment.invoice_payload, error)
        await update.message.reply_text("Оплата получена, но зачисление задержалось. Напиши в поддержку и укажи код: " + payment.telegram_payment_charge_id)
        return
    if not applied:
        return
    if order["order_type"] == "package":
        text = f"✅ Оплата получена. Пакет «{order['product_name']}» активирован — доступно {PACKAGES[order['product_name']]['generations']} генераций."
    else:
        plan = SUBSCRIPTIONS[order["product_name"]]
        text = f"✅ Оплата получена. Подписка «{order['product_name']}» активирована на 30 дней — {plan['daily_generations']} генераций в день."
    await update.message.reply_text(text, reply_markup=menu_keyboard(user_role(update.effective_user.id)))


async def receive_generation_reference(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not context.user_data.get("generation_active"):
        return False
    references = context.user_data.setdefault("generation_references", [])
    if len(references) >= MAX_GENERATION_REFERENCES:
        await update.message.reply_text(f"Можно добавить не больше {MAX_GENERATION_REFERENCES} фото. Теперь нажми «Создать 3 AI-идеи».", reply_markup=generation_keyboard(billing().available(update.effective_user.id) > 0, trial_available(update.effective_user.id)))
        return True
    MOODBOARDS_ROOT.mkdir(parents=True, exist_ok=True)
    destination = MOODBOARDS_ROOT / f"{update.effective_user.id}_{uuid.uuid4().hex}.jpg"
    try:
        file = await update.message.photo[-1].get_file()
        await file.download_to_drive(custom_path=destination)
    except Exception as error:
        destination.unlink(missing_ok=True)
        await update.message.reply_text(f"Не удалось сохранить референс: {error}")
        return True
    references.append(str(destination))
    if update.message.caption:
        context.user_data["generation_preferences"] = update.message.caption
    media_group_id = getattr(update.message, "media_group_id", None)
    if media_group_id:
        album_key = f"{update.effective_user.id}:{media_group_id}"
        tasks = context.user_data.setdefault("generation_album_tasks", {})
        previous = tasks.pop(album_key, None)
        if previous:
            previous.cancel()
        tasks[album_key] = asyncio.create_task(
            _send_generation_album_confirmation(context, update.message, album_key, update.effective_user.id)
        )
        return True
    await update.message.reply_text(
        f"✅ Референс {len(references)}/{MAX_GENERATION_REFERENCES} добавлен. "
        "Добавь ещё фото или нажми «Создать 3 AI-идеи».",
        reply_markup=generation_keyboard(billing().available(update.effective_user.id) > 0, trial_available(update.effective_user.id)),
    )
    return True


async def _send_generation_album_confirmation(context, message, album_key, user_id):
    await asyncio.sleep(GENERATION_ALBUM_DEBOUNCE_SECONDS)
    tasks = context.user_data.get("generation_album_tasks", {})
    if tasks.get(album_key) is not asyncio.current_task():
        return
    tasks.pop(album_key, None)
    count = len(context.user_data.get("generation_references", []))
    await message.reply_text(
        f"✅ Добавлен альбом из {count} фото ({count}/{MAX_GENERATION_REFERENCES}). "
        "Добавь ещё фото или нажми «Создать 3 AI-идеи».",
        reply_markup=generation_keyboard(True, trial_available(user_id)),
    )


async def run_generation(update: Update, context: ContextTypes.DEFAULT_TYPE):
    user_id = update.effective_user.id
    if not _begin_operation(context, f"generation:{user_id}"):
        await update.callback_query.answer("Генерация уже выполняется.", show_alert=True)
        return
    try:
        try:
            remote = remote_billing()
            if not remote:
                raise RuntimeError("Синхронизация доступа к сайту не настроена")
            consumption_token = await asyncio.to_thread(remote.consume, user_id)
        except RuntimeError:
            await update.callback_query.answer("Нужен активный пакет или подписка. Оформи их на сайте.", show_alert=True)
            await _replace_with_text(update.callback_query, "Для AI-генерации нужен активный пакет или подписка. Оформи их на сайте: " + WEB_CATALOG_URL, generation_keyboard(False))
            return
        references = context.user_data.get("generation_references", [])
        if not references:
            await asyncio.to_thread(remote.refund, user_id, consumption_token)
            await update.callback_query.answer("Сначала добавь хотя бы одно фото мудборда.", show_alert=True)
            return
        operation_id = uuid.uuid4().hex
        try:
            await update.callback_query.answer("Генерация запущена. Это не больше пяти минут.")
            status = await _replace_with_text(update.callback_query, AI_PROGRESS_MESSAGES["generation"], generation_keyboard())
            output_dir = GENERATIONS_ROOT / str(update.effective_user.id) / uuid.uuid4().hex
            generated = await asyncio.to_thread(NailIdeaGenerator().generate_with_report, references, output_dir, context.user_data.get("generation_preferences", ""))
        except Exception as error:
            await asyncio.to_thread(remote.refund, user_id, consumption_token)
            logging.exception("AI-генерация не удалась; операция %s", operation_id)
            await notify_owner_of_technical_failure("ai_generation", operation_id, error)
            await status.edit_text(f"Генерация не удалась: {error}", reply_markup=generation_keyboard(billing().available(update.effective_user.id) > 0, trial_available(update.effective_user.id)))
            return
        context.user_data.pop("generation_active", None)
        context.user_data.pop("generation_references", None)
        context.user_data.pop("generation_preferences", None)
        images: list[Path] = generated["images"]
        failed_count: int = generated["failed"]
        # Partial refund is not supported by the billing API: a partially
        # successful generation counts as completed, the user is told honestly.
        await asyncio.to_thread(remote.complete, user_id, consumption_token)
        if failed_count:
            logging.warning("AI-генерация частично успешна (%s/%s); операция %s", len(images), len(images) + failed_count, operation_id)
            await notify_owner_of_technical_failure("ai_generation partial", operation_id, RuntimeError(f"Не удалось создать {failed_count} из 3 идей"))
        await status.edit_text(
            f"Готово: {len(images)} AI-концепта по мудборду. Это идеи для вдохновения — мастер может адаптировать их под реальную технику.",
            reply_markup=menu_keyboard(user_role(update.effective_user.id)),
        )
        total = len(images) + failed_count
        for index, image in enumerate(images, start=1):
            with image.open("rb") as photo:
                await status.chat.send_photo(InputFile(photo, filename=image.name), caption=f"✨ AI-концепт {index}/{total}")
        if failed_count:
            await status.chat.send_message(f"⚠️ Не удалось создать {failed_count} из 3 идей, остальные — выше.", reply_markup=menu_keyboard(user_role(update.effective_user.id)))
    finally:
        _end_operation(context, f"generation:{user_id}")


async def clear_generation(update: Update, context: ContextTypes.DEFAULT_TYPE):
    for filename in context.user_data.pop("generation_references", []):
        Path(filename).unlink(missing_ok=True)
    context.user_data["generation_preferences"] = ""
    await _replace_with_text(
        update.callback_query,
        "Мудборд очищен. Добавь новые фото или вернись в меню.",
        generation_keyboard(trial_available=trial_available(update.effective_user.id)),
    )


async def begin_upload(update: Update, context: ContextTypes.DEFAULT_TYPE, catalog_kind="общий"):
    if not is_admin(update.effective_user.id):
        await update.callback_query.answer("Добавлять фото могут только владелец, администратор или мастер.", show_alert=True)
        return
    if catalog_kind == "мастера" and user_role(update.effective_user.id) != ROLE_MASTER:
        await update.callback_query.answer("Публиковать в каталог мастеров могут только подтверждённые мастера.", show_alert=True)
        return
    context.user_data["upload_active"] = True
    context.user_data["upload_catalog_kind"] = catalog_kind
    context.user_data["upload_count"] = 0
    await _replace_with_text(
        update.callback_query,
        "Отправь до 30 фото — по одному или альбомом. Каждое новое фото сразу сохранится и будет размечено AI. "
        "Когда закончишь, нажми «Завершить загрузку».",
        upload_keyboard(),
    )


async def receive_photo(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if context.user_data.get("support_active"):
        await receive_support_photo(update, context)
        return
    if await receive_generation_reference(update, context):
        return
    await receive_upload(update, context)


async def receive_support_photo(update: Update, context: ContextTypes.DEFAULT_TYPE):
    category = context.user_data.get("support_active")
    if not category:
        return
    SUPPORT_ROOT.mkdir(parents=True, exist_ok=True)
    destination = SUPPORT_ROOT / f"{update.effective_user.id}_{uuid.uuid4().hex}.jpg"
    try:
        telegram_file = await update.message.photo[-1].get_file()
        await telegram_file.download_to_drive(custom_path=destination)
    except Exception as error:
        destination.unlink(missing_ok=True)
        await update.message.reply_text(f"Не удалось сохранить фотографию обращения: {error}")
        context.user_data["support_active"] = category
        return
    text = (update.message.caption or "Фото без дополнительного описания").strip()
    user = update.effective_user
    try:
        request = access().create_support_request(user.id, user.username or "", user.full_name or "", text, category, destination.relative_to(ROOT).as_posix())
        await notify_support_request(request)
    except ValueError as error:
        destination.unlink(missing_ok=True)
        await update.message.reply_text(str(error), reply_markup=menu_keyboard(user_role(user.id)))
        return
    except Exception:
        logging.exception("Не удалось отправить фото обращения поддержки модератору")
    await update.message.reply_text(f"✅ Обращение #{request['id']} с фотографией отправлено в поддержку. Ответ придёт сюда.", reply_markup=menu_keyboard(user_role(user.id)))


async def receive_upload(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not update.effective_user or not is_admin(update.effective_user.id):
        return
    if not context.user_data.get("upload_active"):
        return
    count = context.user_data.get("upload_count", 0)
    if count >= MAX_BATCH_UPLOADS:
        await update.message.reply_text(f"Лимит одного пакета — {MAX_BATCH_UPLOADS} фото. Нажми «Завершить загрузку».", reply_markup=upload_keyboard())
        return
    photo = update.message.photo[-1]
    UPLOADS_ROOT.mkdir(parents=True, exist_ok=True)
    destination = UPLOADS_ROOT / f"telegram_{update.effective_user.id}_{uuid.uuid4().hex}.jpg"
    try:
        telegram_file = await photo.get_file()
        await telegram_file.download_to_drive(custom_path=destination)
    except Exception as error:
        destination.unlink(missing_ok=True)
        await update.message.reply_text(f"Не удалось обработать фото: {error}")
        return
    operation_id = uuid.uuid4().hex
    try:
        await update.message.reply_text(AI_PROGRESS_MESSAGES["markup"])
        result = await asyncio.to_thread(
            import_photo,
            catalog(),
            ROOT / "photos",
            destination,
            VisionAnalyzer(),
            update.effective_user.id if context.user_data.get("upload_catalog_kind") == "мастера" else None,
            f"@{update.effective_user.username}" if context.user_data.get("upload_catalog_kind") == "мастера" and update.effective_user.username else "",
            context.user_data.get("upload_catalog_kind", "общий"),
        )
    except Exception as error:
        destination.unlink(missing_ok=True)
        logging.exception("AI-разметка при загрузке не удалась; операция %s", operation_id)
        await notify_owner_of_technical_failure("ai_markup", operation_id, error)
        await update.message.reply_text(f"Не удалось обработать фото: {error}")
        return
    if result.duplicates:
        await update.message.reply_text(
            "♻️ Такое же фото уже есть в каталоге — новый AI-запрос не выполнялся, копия удалена.",
            reply_markup=upload_keyboard(),
        )
        return
    context.user_data["upload_count"] = count + 1
    card = catalog().get_design_by_image_path(destination.relative_to(ROOT).as_posix())
    if context.user_data.get("upload_catalog_kind") == "мастера":
        await update.message.reply_photo(
            photo=photo.file_id,
            caption="📝 *Черновик для каталога мастеров*\n\n" + format_design(card) + "\n\nПроверь AI-описание. Можешь опубликовать его, либо нажать «Изменить описание» и отправить свой текст.",
            parse_mode=ParseMode.MARKDOWN,
            reply_markup=master_draft_keyboard(card["id"]),
        )
        return
    schedule_catalog_publish(context)
    await update.message.reply_text(
        f"✅ {count + 1}/{MAX_BATCH_UPLOADS}: добавлено и AI-размечено\n*{md_escape(card['title'])}*\n{md_escape(card['description'])}",
        parse_mode=ParseMode.MARKDOWN,
        reply_markup=upload_keyboard(),
    )


async def finish_upload(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not access().has_permission(update.effective_user.id, "catalog_upload"):
        context.user_data.pop("upload_count", None)
        context.user_data.pop("upload_active", None)
        context.user_data.pop("upload_catalog_kind", None)
        await update.callback_query.answer("Права на загрузку больше не действуют.", show_alert=True)
        return
    count = context.user_data.pop("upload_count", 0)
    context.user_data.pop("upload_active", None)
    context.user_data.pop("upload_catalog_kind", None)
    await _replace_with_text(update.callback_query, f"Готово: в каталог добавлено {count} фото. AI-разметка сохранена, повторной оплаты при просмотре не будет.", menu_keyboard(user_role(update.effective_user.id)))


async def cancel_upload(update: Update, context: ContextTypes.DEFAULT_TYPE):
    context.user_data.pop("upload_count", None)
    context.user_data.pop("upload_active", None)
    context.user_data.pop("upload_catalog_kind", None)
    await _replace_with_text(update.callback_query, "Загрузка отменена. Уже обработанные фото остаются в каталоге.", menu_keyboard(user_role(update.effective_user.id)))


async def _replace_with_text(query, text, keyboard):
    """Switch a photo card to text safely; Telegram cannot edit photo into text."""
    if query.message.photo:
        await query.message.delete()
        return await query.message.chat.send_message(text, reply_markup=keyboard)
    return await query.edit_message_text(text, reply_markup=keyboard)


async def _replace_card_message(query, image, caption, keyboard):
    """Replace a card with a newly uploaded photo and its matching caption."""
    await query.message.delete()
    with image.open("rb") as photo:
        await query.message.chat.send_photo(
            InputFile(photo, filename=image.name),
            caption=caption,
            parse_mode=ParseMode.MARKDOWN,
            reply_markup=keyboard,
        )


def reanalyze_review_keyboard(design_id, page):
    return InlineKeyboardMarkup([
        [InlineKeyboardButton("✅ Применить новую разметку", callback_data=f"reanalyze:apply:{design_id}:{page}")],
        [InlineKeyboardButton("↩️ Оставить прежнюю", callback_data=f"reanalyze:discard:{design_id}:{page}")],
        [InlineKeyboardButton("🏠 Меню", callback_data="menu")],
    ])


def _format_reanalysis_preview(current, proposed):
    fields = ("shape", "length", "colors", "style", "decor", "materials", "technique", "design_types")
    def value(card, field):
        raw = card[field]
        return ", ".join(raw) if isinstance(raw, list) else raw
    changed = [field for field in fields if value(current, field) != value(proposed, field)]
    lines = ["🔄 *Новая AI-разметка готова*", "", f"*Было:* {md_escape(current['title'])}", f"*Стало:* {md_escape(proposed['title'])}"]
    for field in changed:
        labels = {"shape": "Форма", "length": "Длина", "colors": "Цвета", "style": "Стиль", "decor": "Декор", "materials": "Материал / основа", "technique": "Техника", "design_types": "Вид"}
        lines.append(f"*{labels[field]}:* {md_escape(value(current, field) or '—')} → {md_escape(value(proposed, field) or '—')}")
    lines.extend(["", "Выбери: применить новую разметку или оставить прежнюю. Исходные данные сохранятся в журнале."])
    return "\n".join(lines)


async def begin_reanalysis(update: Update, context: ContextTypes.DEFAULT_TYPE, design_id: int, page: int):
    if user_role(update.effective_user.id) != ROLE_OWNER:
        await update.callback_query.answer("Переанализировать может только владелец.", show_alert=True)
        return
    card = catalog().get_design(design_id)
    image = ROOT / card["image_path"] if card else None
    if not card or not image.is_file():
        await update.callback_query.answer("Локальный файл карточки не найден.", show_alert=True)
        return
    parts = Path(card["image_path"]).parts
    shape_hint, length_hint = (parts[1], parts[2]) if len(parts) >= 4 else ("неизвестно", "неизвестно")
    progress = await update.callback_query.message.reply_text(AI_PROGRESS_MESSAGES["markup"])
    operation_id = uuid.uuid4().hex
    try:
        analyzed = await asyncio.to_thread(VisionAnalyzer().analyze, image, shape_hint, length_hint)
    except Exception as error:
        logging.exception("AI-переанализ не удался; операция %s", operation_id)
        await notify_owner_of_technical_failure("ai_reanalysis", operation_id, error)
        await progress.edit_text(f"Не удалось переанализировать фото: {error}")
        return
    await progress.delete()
    proposed = {key: analyzed[key] for key in ("title", "description", "shape", "length", "colors", "style", "decor", "materials", "technique", "design_types")}
    current = {**card, **{key: json.loads(card[key]) for key in ("colors", "decor", "materials", "technique", "design_types")}}
    context.user_data["reanalyze_pending"] = {"design_id": design_id, "page": page, "changes": _analysis_changes(analyzed, card["ai_image_hash"]), "catalog_kind": card.get("catalog_kind", "общий")}
    await _replace_with_text(update.callback_query, _format_reanalysis_preview(current, proposed), reanalyze_review_keyboard(design_id, page))


async def decide_reanalysis(update: Update, context: ContextTypes.DEFAULT_TYPE, apply: bool, design_id: int, page: int):
    if user_role(update.effective_user.id) != ROLE_OWNER:
        await update.callback_query.answer("Недостаточно прав.", show_alert=True)
        return
    pending = context.user_data.pop("reanalyze_pending", None)
    if not pending or pending["design_id"] != design_id:
        await update.callback_query.answer("Предпросмотр устарел — запусти переанализ заново.", show_alert=True)
        return
    if apply:
        catalog().update_design(design_id, pending["changes"], editor_id=update.effective_user.id, reason="принята AI-разметка после ручной проверки")
        schedule_catalog_publish(context)
        await update.callback_query.answer("Новая разметка применена.")
    await show_catalog(update, context, page, pending["catalog_kind"])


async def show_catalog(update, context, page, catalog_kind="общий"):
    items, total = catalog().list_designs_page(
        page=page,
        page_size=1,
        random_seed=catalog_random_seed(context, catalog_kind),
        catalog_kind=catalog_kind,
        **active_filters(context),
    )
    query = update.callback_query
    if not items:
        text = "По этим фильтрам пока ничего не найдено."
        keyboard = InlineKeyboardMarkup([[InlineKeyboardButton("🔎 Изменить фильтры", callback_data="filters")], [InlineKeyboardButton("Сбросить", callback_data="filterclear")]])
        if query:
            await _replace_with_text(query, text, keyboard)
        else:
            await update.message.reply_text(text, reply_markup=keyboard)
        return
    item = items[0]
    image = ROOT / item["image_path"]
    caption = format_design(item) + f"\n\n_{page + 1} из {total}_"
    favorite = item["id"] in await favorite_ids(update.effective_user.id)
    keyboard = catalog_keyboard(page, total, active_filters(context), item["id"], favorite, catalog_kind, user_role(update.effective_user.id))
    if query:
        if query.message.photo and image.is_file():
            await _replace_card_message(query, image, caption, keyboard)
        else:
            await query.message.delete()
            if image.is_file():
                with image.open("rb") as photo:
                    await query.message.chat.send_photo(InputFile(photo, filename=image.name), caption=caption, parse_mode=ParseMode.MARKDOWN, reply_markup=keyboard)
            else:
                await query.message.chat.send_message(caption, parse_mode=ParseMode.MARKDOWN, reply_markup=keyboard)
    else:
        if image.is_file():
            with image.open("rb") as photo:
                await update.message.reply_photo(InputFile(photo, filename=image.name), caption=caption, parse_mode=ParseMode.MARKDOWN, reply_markup=keyboard)
        else:
            await update.message.reply_text(caption, parse_mode=ParseMode.MARKDOWN, reply_markup=keyboard)


async def show_favorites(update, context, page):
    query = update.callback_query
    favorite_design_ids = set(await favorite_ids(update.effective_user.id))
    items = [item for item in catalog().list_designs(catalog_kind="общий") if item["id"] in favorite_design_ids]
    page = max(0, min(int(page), len(items) - 1)) if items else 0
    if not items:
        text = "В избранном пока ничего нет."
        keyboard = menu_keyboard(user_role(update.effective_user.id))
        if query:
            await _replace_with_text(query, text, keyboard)
        else:
            await update.message.reply_text(text, reply_markup=keyboard)
        return
    item = items[page]
    image = ROOT / item["image_path"]
    caption = format_design(item) + f"\n\n_Избранное: {page + 1} из {len(items)}_"
    keyboard = favorites_keyboard(page, len(items), item["id"])
    if query and query.message.photo and image.is_file():
        await _replace_card_message(query, image, caption, keyboard)
    elif query:
        await query.message.delete()
        if image.is_file():
            with image.open("rb") as photo:
                await query.message.chat.send_photo(InputFile(photo, filename=image.name), caption=caption, parse_mode=ParseMode.MARKDOWN, reply_markup=keyboard)
        else:
            await query.message.chat.send_message(caption, parse_mode=ParseMode.MARKDOWN, reply_markup=keyboard)
    elif image.is_file():
        with image.open("rb") as photo:
            await update.message.reply_photo(InputFile(photo, filename=image.name), caption=caption, parse_mode=ParseMode.MARKDOWN, reply_markup=keyboard)
    else:
        await update.message.reply_text(caption, parse_mode=ParseMode.MARKDOWN, reply_markup=keyboard)


async def callbacks(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    await query.answer()
    data = query.data
    if not data.startswith("billing:buy:"):
        await cancel_pending_payment(update, context)
    if data == "generate:start":
        await begin_generation(update, context)
        return
    if data == "billing:trial":
        operation = f"trial:{update.effective_user.id}"
        if not _begin_operation(context, operation):
            await query.answer("Пробный пакет уже оформляется.", show_alert=True)
            return
        try:
            if not billing().ensure_trial(update.effective_user.id):
                await query.answer("Пробный пакет уже был получен.", show_alert=True)
                return
            await query.answer("Пробный пакет активирован: 2 генерации.", show_alert=True)
            await begin_generation(update, context)
        finally:
            _end_operation(context, operation)
        return
    if data == "billing:packages":
        await show_billing(update, context, "package")
        return
    if data == "billing:subscriptions":
        await show_billing(update, context, "subscription")
        return
    if data.startswith("billing:buy:"):
        _, _, order_type, name = data.split(":", 3)
        operation = f"payment:{update.effective_user.id}:{order_type}:{name}"
        if not _begin_operation(context, operation):
            await query.answer("Счёт уже создаётся.", show_alert=True)
            return
        try:
            await create_payment_invoice(update, context, order_type, name)
        finally:
            _end_operation(context, operation)
        return
    if data == "support:start":
        await begin_support(update, context)
        return
    if data == "card:search":
        if not access().has_permission(update.effective_user.id, "catalog_manage"):
            await query.answer("Искать карточки могут только администраторы и владелец.", show_alert=True)
            return
        context.user_data["card_search_active"] = True
        await _replace_with_text(query, "Введи номер карточки, например: 17", InlineKeyboardMarkup([[InlineKeyboardButton("🏠 Отмена", callback_data="menu")]]))
        return
    if data.startswith("card:editfield:"):
        _, _, design_id, step = data.split(":")
        design_id, step = int(design_id), int(step)
        card = catalog().get_design(design_id)
        if not access().has_permission(update.effective_user.id, "catalog_manage") or not card:
            await query.answer("Карточка не найдена или недостаточно прав.", show_alert=True)
            return
        field, label, prompt = EDITOR_FIELDS[step]
        context.user_data["card_edit_field"] = {"design_id": design_id, "step": step}
        await _replace_with_text(query, f"✏️ *{label}*\n\nТекущее значение: _{editor_value(card, field)}_\n\n{prompt}", InlineKeyboardMarkup([[InlineKeyboardButton("← К редактору", callback_data=f"card:editnext:{design_id}:{step}")], [InlineKeyboardButton("🏠 Отмена", callback_data=f"card:editcancel:{design_id}")]]))
        return
    if data.startswith("card:editnext:"):
        _, _, design_id, step = data.split(":")
        design_id, step = int(design_id), int(step)
        card = catalog().get_design(design_id)
        if not access().has_permission(update.effective_user.id, "catalog_manage") or not card:
            await query.answer("Карточка не найдена или недостаточно прав.", show_alert=True)
            return
        context.user_data.pop("card_edit_field", None)
        await _replace_with_text(query, editor_text(card, step), editor_keyboard(design_id, step))
        return
    if data.startswith("card:editdone:") or data.startswith("card:editcancel:"):
        design_id = int(data.split(":")[2])
        dirty = context.user_data.pop("card_edit_dirty", False)
        context.user_data.pop("card_edit_field", None)
        card = catalog().get_design(design_id)
        if not access().has_permission(update.effective_user.id, "catalog_manage") or not card:
            await query.answer("Карточка не найдена или недостаточно прав.", show_alert=True)
            return
        if dirty and card["status"] == "опубликован":
            schedule_catalog_publish(context)
        await _replace_with_text(query, f"✅ Редактирование карточки №{design_id} завершено.", card_management_keyboard(design_id))
        return
    if data.startswith("card:edit:"):
        design_id = int(data.split(":")[2])
        if not access().has_permission(update.effective_user.id, "catalog_manage") or not catalog().get_design(design_id):
            await query.answer("Карточка не найдена или недостаточно прав.", show_alert=True)
            return
        context.user_data.pop("card_edit_field", None)
        card = catalog().get_design(design_id)
        await _replace_with_text(query, editor_text(card, 0), editor_keyboard(design_id, 0))
        return
    if data.startswith("card:delete:"):
        design_id = int(data.split(":")[2])
        operation = f"delete:{design_id}"
        if not _begin_operation(context, operation):
            await query.answer("Удаление уже выполняется.", show_alert=True)
            return
        try:
            if not access().has_permission(update.effective_user.id, "catalog_manage") or not catalog().get_design(design_id):
                await query.answer("Карточка не найдена или недостаточно прав.", show_alert=True)
                return
            if not catalog().delete_design(design_id):
                await query.answer("Карточка уже удалена.", show_alert=True)
                return
            schedule_admin_card_removal(context, update.effective_user.id, design_id)
            schedule_catalog_publish(context)
            await _replace_with_text(query, f"✅ Карточка №{design_id} удалена.", menu_keyboard(user_role(update.effective_user.id)))
        finally:
            _end_operation(context, operation)
        return
    if data.startswith("card:publish:"):
        design_id = int(data.split(":")[2])
        operation = f"publish:{design_id}"
        if not _begin_operation(context, operation):
            await query.answer("Публикация уже выполняется.", show_alert=True)
            return
        try:
            if not access().has_permission(update.effective_user.id, "catalog_manage"):
                await query.answer("Недостаточно прав.", show_alert=True)
                return
            try:
                catalog().publish_design(design_id)
            except ValueError as error:
                await query.answer(str(error), show_alert=True)
                return
            schedule_catalog_publish(context)
            await _replace_with_text(query, f"✅ Карточка №{design_id} опубликована.", menu_keyboard(user_role(update.effective_user.id)))
        finally:
            _end_operation(context, operation)
        return
    if data.startswith("support:category:"):
        await choose_support_category(update, context, data.split(":", 2)[2])
        return
    if data == "generate:run":
        await run_generation(update, context)
        return
    if data.startswith("generate:order:"):
        await query.answer("Правило фиксированное: сначала списываются генерации пакета, затем подписки.", show_alert=True)
        return
    if data == "generate:clear":
        await clear_generation(update, context)
        return
    if data == "master:apply":
        await begin_master_application(update, context)
        return
    if data.startswith("master:approve:"):
        await review_master_application(update, context, True, int(data.split(":")[2]))
        return
    if data.startswith("master:reject:"):
        await review_master_application(update, context, False, int(data.split(":")[2]))
        return
    if data.startswith("reanalyze:apply:"):
        _, _, design_id, page = data.split(":")
        await decide_reanalysis(update, context, True, int(design_id), int(page))
        return
    if data.startswith("reanalyze:discard:"):
        _, _, design_id, page = data.split(":")
        await decide_reanalysis(update, context, False, int(design_id), int(page))
        return
    if data.startswith("reanalyze:"):
        _, design_id, page = data.split(":")
        await begin_reanalysis(update, context, int(design_id), int(page))
        return
    if data.startswith("mastercard:publish:"):
        design_id = int(data.split(":")[2])
        operation = f"publish:{design_id}"
        if not _begin_operation(context, operation):
            await query.answer("Публикация уже выполняется.", show_alert=True)
            return
        try:
            try:
                catalog().publish_master_draft(design_id, update.effective_user.id)
            except (PermissionError, ValueError) as error:
                await query.answer(str(error), show_alert=True)
                return
            schedule_catalog_publish(context)
            await _replace_with_text(query, "✅ Карточка опубликована в каталоге мастеров.", menu_keyboard(ROLE_MASTER))
        finally:
            _end_operation(context, operation)
        return
    if data.startswith("mastercard:edit:"):
        design_id = int(data.split(":")[2])
        card = catalog().get_design(design_id)
        if not card or card["creator_id"] != update.effective_user.id or card["status"] != "черновик":
            await query.answer("Редактировать можно только свой черновик.", show_alert=True)
            return
        context.user_data["editing_master_draft"] = design_id
        await _replace_with_text(query, "Отправь новое описание одним текстовым сообщением. Оно заменит AI-описание; после этого карточку можно опубликовать.", InlineKeyboardMarkup([[InlineKeyboardButton("🏠 Отмена", callback_data="menu")]]))
        return
    if data.startswith("mastercard:discard:"):
        design_id = int(data.split(":")[2])
        card = catalog().get_design(design_id)
        if not card or card["creator_id"] != update.effective_user.id or card["status"] != "черновик":
            await query.answer("Удалить можно только свой черновик.", show_alert=True)
            return
        catalog().update_design(design_id, {"status": "скрыт"})
        schedule_catalog_publish(context)
        await _replace_with_text(query, "Карточка не опубликована.", menu_keyboard(ROLE_MASTER))
        return
    if data.startswith("upload:start"):
        await begin_upload(update, context, data.split(":")[2] if data.count(":") == 2 else "общий")
        return
    if data == "upload:finish":
        await finish_upload(update, context)
        return
    if data == "upload:cancel":
        await cancel_upload(update, context)
        return
    if data == "roles":
        await begin_roles(update, context)
        return
    if data == "menu":
        context.user_data.pop("support_active", None)
        await cancel_pending_payment(update, context)
        await _replace_with_text(query, menu_text(), menu_keyboard(user_role(update.effective_user.id)))
        return
    if data.startswith("catalog:"):
        context.user_data["catalog_kind"] = "общий"
        if int(data.split(":")[1]) == 0:
            context.user_data.setdefault("catalog_random_seeds", {})["общий"] = secrets.randbits(64)
        await show_catalog(update, context, int(data.split(":")[1]), "общий")
        return
    if data.startswith("masters:"):
        context.user_data["catalog_kind"] = "мастера"
        if int(data.split(":")[1]) == 0:
            context.user_data.setdefault("catalog_random_seeds", {})["мастера"] = secrets.randbits(64)
        await show_catalog(update, context, int(data.split(":")[1]), "мастера")
        return
    if data == "filters":
        await _replace_with_text(query, "Выбери независимый фильтр:", filters_keyboard(active_filters(context)))
        return
    if data == "filterclear":
        context.user_data["filters"] = {}
        await _replace_with_text(query, "Выбери независимый фильтр:", filters_keyboard(active_filters(context)))
        return
    if data.startswith("filtermenu:"):
        parts = data.split(":")
        field, page = parts[1], int(parts[2]) if len(parts) == 3 else 0
        values = catalog().filter_options()[OPTION_KEYS.get(field, field)]
        context.user_data["filter_values"] = {field: values}
        selected = active_filters(context).get(field, [])
        if not isinstance(selected, list):
            selected = [selected]
        await _replace_with_text(query, f"Выбери один или несколько: {dict(FILTERS)[field]}", options_keyboard(field, values, selected, page))
        return
    if data.startswith("filterset:"):
        _, field, index = data.split(":")
        value = context.user_data.get("filter_values", {}).get(field, [])[int(index)]
        selected = active_filters(context).setdefault(field, [])
        if not isinstance(selected, list):
            selected = active_filters(context)[field] = [selected]
        if value in selected:
            selected.remove(value)
        else:
            selected.append(value)
        if not selected:
            active_filters(context).pop(field, None)
        values = context.user_data.get("filter_values", {}).get(field, [])
        await _replace_with_text(query, f"Выбери один или несколько: {dict(FILTERS)[field]}", options_keyboard(field, values, active_filters(context).get(field, [])))
        return
    if data == "favorites":
        await show_favorites(update, context, 0)
        return
    if data.startswith("favorites:"):
        await show_favorites(update, context, int(data.split(":")[1]))
        return
    if data.startswith("favorite:"):
        _, design_id, page = data.split(":")
        await toggle_favorite(update.effective_user.id, int(design_id))
        if query.message.reply_markup and any(button.callback_data.startswith("favorites:") for row in query.message.reply_markup.inline_keyboard for button in row):
            await show_favorites(update, context, int(page))
        else:
            await show_catalog(update, context, int(page))
        return


async def post_init(application: Application) -> None:
    await configure_commands(application)
    if application.job_queue:
        application.job_queue.run_repeating(admin_catalog_sync_job, interval=15, first=10, name="admin-catalog-operations")
        application.job_queue.run_once(sync_admin_catalog_snapshot, when=0, name="admin-catalog-startup-sync")
        application.job_queue.run_once(sync_admin_users_snapshot, when=0, name="admin-users-startup-sync")
        application.job_queue.run_once(sync_public_catalog_snapshot_job, when=0, name="public-catalog-startup-sync")


def main():
    token = os.environ.get("TELEGRAM_BOT_TOKEN")
    if not token:
        raise RuntimeError("TELEGRAM_BOT_TOKEN не найден в окружении")
    proxy_url = os.environ.get("TELEGRAM_PROXY_URL")
    request_options = {"connect_timeout": 30, "read_timeout": 30, "write_timeout": 30}
    if proxy_url:
        request_options["proxy"] = proxy_url
    request = HTTPXRequest(**request_options)
    app = Application.builder().token(token).request(request).get_updates_request(request).post_init(post_init).build()
    app.add_error_handler(telegram_error_handler)
    app.add_handler(CommandHandler("start", start))
    app.add_handler(CommandHandler("starts", starts_command))
    app.add_handler(CommandHandler("news", news_command))
    app.add_handler(CommandHandler("menu", menu_command))
    app.add_handler(CommandHandler("catalog", catalog_command))
    app.add_handler(CommandHandler("ideas", ideas_command))
    app.add_handler(CommandHandler("favorites", lambda update, context: show_favorites(update, context, 0)))
    app.add_handler(CommandHandler("support", support_command))
    app.add_handler(CommandHandler("upload", upload_command))
    app.add_handler(CommandHandler("roles", roles_command))
    app.add_handler(CommandHandler("setrole", set_role_command))
    app.add_handler(CommandHandler("rolelist", role_list_command))
    app.add_handler(CommandHandler("removerole", remove_role_command))
    app.add_handler(CommandHandler("grant_package", grant_package_command))
    app.add_handler(CommandHandler("grant_subscription", grant_subscription_command))
    app.add_handler(CallbackQueryHandler(callbacks))
    app.add_handler(PreCheckoutQueryHandler(pre_checkout))
    app.add_handler(MessageHandler(filters.SUCCESSFUL_PAYMENT, successful_payment))
    app.add_handler(MessageHandler(filters.VIDEO_NOTE, receive_master_video_note))
    app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, receive_support_message))
    app.add_handler(MessageHandler(filters.PHOTO, receive_photo))
    app.run_polling(allowed_updates=Update.ALL_TYPES)


if __name__ == "__main__":
    main()
