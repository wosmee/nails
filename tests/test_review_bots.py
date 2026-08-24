import unittest

from app.review_bots import master_application_text, support_request_text, notification_bot_token, telegram_error_context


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
