"""Safe operational alerts for failures that need an owner's attention."""
from __future__ import annotations

import logging
import os

from app.review_bots import send_user_notification


def technical_failure_text(operation: str, operation_id: str, error: Exception) -> str:
    """Build a diagnostic alert without including exception text or user data."""
    return (
        "⚠️ Техническая ошибка NailMood\n"
        f"Операция: {operation}\n"
        f"ID операции: {operation_id}\n"
        f"Тип ошибки: {type(error).__name__}"
    )


async def notify_owner_of_technical_failure(operation: str, operation_id: str, error: Exception) -> None:
    """Alert the configured owner without allowing alert delivery to break the workflow."""
    owner_id = os.environ.get("ADMIN_TELEGRAM_USER_ID", "")
    if not owner_id.isdigit():
        logging.error("Не настроено техническое уведомление владельца для операции %s", operation_id)
        return
    try:
        await send_user_notification(int(owner_id), technical_failure_text(operation, operation_id, error))
    except Exception:
        logging.exception("Не удалось отправить техническое уведомление владельцу для операции %s", operation_id)