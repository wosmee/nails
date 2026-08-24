import unittest

from app.bot import upload_keyboard


class UploadKeyboardTests(unittest.TestCase):
    def test_upload_keyboard_offers_current_batch_and_finish_actions(self):
        keyboard = upload_keyboard()
        labels = [button.text for row in keyboard.inline_keyboard for button in row]
        callbacks = [button.callback_data for row in keyboard.inline_keyboard for button in row]

        self.assertIn("✅ Завершить загрузку", labels)
        self.assertIn("🗑 Отменить загрузку", labels)
        self.assertIn("upload:finish", callbacks)
        self.assertIn("upload:cancel", callbacks)



if __name__ == "__main__":
    unittest.main()
