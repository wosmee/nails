import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from app.review_bots import master_application_text, support_request_text, notification_bot_token, telegram_error_context


class RequestsCommandGuardTests(unittest.IsolatedAsyncioTestCase):
    """F-N1-01: /requests обязан проверять права модератора, а не только /start."""

    def make_update(self, user_id):
        message = SimpleNamespace(reply_text=AsyncMock(), reply_photo=AsyncMock())
        return SimpleNamespace(
            message=message,
            effective_user=SimpleNamespace(id=user_id),
            effective_chat=SimpleNamespace(id=user_id),
        )

    def make_context(self):
        return SimpleNamespace(
            bot=SimpleNamespace(send_video_note=AsyncMock(), send_message=AsyncMock()),
            user_data={},
        )

    async def test_master_requests_refuse_non_moderator(self):
        from app.review_bots import list_master_requests

        update, context = self.make_update(777), self.make_context()
        access = Mock()
        access.has_permission.return_value = False
        with patch("app.review_bots.access", return_value=access):
            await list_master_requests(update, context)

        access.has_permission.assert_called_once_with(777, "moderate_master_requests")
        update.message.reply_text.assert_awaited_once_with("У тебя нет доступа к рассмотрению заявок мастеров.")
        access.pending_master_requests.assert_not_called()
        context.bot.send_video_note.assert_not_awaited()
        context.bot.send_message.assert_not_awaited()

    async def test_support_requests_refuse_non_moderator(self):
        from app.review_bots import list_support_requests

        update, context = self.make_update(777), self.make_context()
        access = Mock()
        access.has_permission.return_value = False
        with patch("app.review_bots.access", return_value=access):
            await list_support_requests(update, context)

        access.has_permission.assert_called_once_with(777, "moderate_support")
        update.message.reply_text.assert_awaited_once_with("У тебя нет доступа к обращениям поддержки.")
        access.pending_support_requests.assert_not_called()

    async def test_master_requests_still_work_for_moderator(self):
        from app.review_bots import list_master_requests

        update, context = self.make_update(99), self.make_context()
        access = Mock()
        access.has_permission.return_value = True
        access.pending_master_requests.return_value = []
        with patch("app.review_bots.access", return_value=access):
            await list_master_requests(update, context)

        update.message.reply_text.assert_awaited_once_with("✅ Нет заявок, ожидающих рассмотрения.")

    async def test_support_requests_still_work_for_moderator(self):
        from app.review_bots import list_support_requests

        update, context = self.make_update(99), self.make_context()
        access = Mock()
        access.has_permission.return_value = True
        access.pending_support_requests.return_value = []
        with patch("app.review_bots.access", return_value=access):
            await list_support_requests(update, context)

        update.message.reply_text.assert_awaited_once_with("✅ Нет обращений, ожидающих ответа.")

    async def test_start_commands_delegate_to_guarded_listings(self):
        from app.review_bots import master_start, support_start

        update, context = self.make_update(777), self.make_context()
        access = Mock()
        access.has_permission.return_value = False
        with patch("app.review_bots.access", return_value=access):
            await master_start(update, context)
            await support_start(update, context)

        texts = [call.args[0] for call in update.message.reply_text.await_args_list]
        self.assertEqual(texts, [
            "У тебя нет доступа к рассмотрению заявок мастеров.",
            "У тебя нет доступа к обращениям поддержки.",
        ])


class ReviewBotFormattingTests(unittest.TestCase):
    def test_user_notifications_use_main_bot_token(self):
        self.assertEqual(notification_bot_token({"TELEGRAM_BOT_TOKEN": "main-token"}), "main-token")

    def test_master_application_text_includes_verification_details(self):
        text = master_application_text({
            "id": 7,
            "user_id": 202,
            "username": "nail_artist",
            "display_name": "Анна",
            "gesture": "👌",
        })
        self.assertIn("Заявка мастера #7", text)
        self.assertIn("@nail_artist", text)
        self.assertIn("Жест: 👌", text)

    def test_support_request_text_includes_sender_and_message(self):
        text = support_request_text({
            "id": 9,
            "user_id": 303,
            "username": "client",
            "display_name": "Мария",
            "category": "catalog",
            "text": "Не открывается каталог",
        })
        self.assertIn("Обращение #9", text)
        self.assertIn("Каталог", text)
        self.assertIn("Статус: ожидает", text)
        self.assertIn("Не открывается каталог", text)

    def test_long_support_text_is_truncated_to_the_telegram_limit_with_a_marker(self):
        text = support_request_text({
            "id": 11,
            "user_id": 404,
            "username": "talkative",
            "display_name": "Мария",
            "category": "payment",
            "text": "а" * 4090,
        })
        self.assertLessEqual(len(text), 4096)
        self.assertIn("…(обрезано)", text)
        self.assertTrue(text.startswith("🆘 Обращение #11"))

    def test_short_support_text_is_kept_intact_without_a_marker(self):
        text = support_request_text({
            "id": 12,
            "user_id": 505,
            "username": "brief",
            "display_name": "Анна",
            "category": "other",
            "text": "Короткий вопрос",
        })
        self.assertIn("Короткий вопрос", text)
        self.assertNotIn("обрезано", text)

    def test_support_request_buttons_allow_claiming_work(self):
        from app.review_bots import support_keyboard

        callbacks = [button.callback_data for row in support_keyboard(9, "ожидает").inline_keyboard for button in row]
        self.assertIn("support:take:9", callbacks)

    def test_receipt_keyboard_targets_one_order(self):
        from app.receipt_bot import receipt_keyboard

        callbacks = [button.callback_data for row in receipt_keyboard("order-7").inline_keyboard for button in row]
        self.assertEqual(callbacks, ["receipt:send:order-7"])

    def test_telegram_error_context_excludes_message_text_and_identifies_update(self):
        class User:
            id = 42

        class Chat:
            id = 73

        class Update:
            effective_user = User()
            effective_chat = Chat()
            update_id = 11

        self.assertEqual(telegram_error_context(Update()), {"update_id": 11, "user_id": 42, "chat_id": 73})


if __name__ == "__main__":
    unittest.main()
