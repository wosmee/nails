import unittest

from app.bot import menu_keyboard


class MenuKeyboardTests(unittest.TestCase):
    def test_menu_offers_support(self):
        keyboard = menu_keyboard()
        labels = [button.text for row in keyboard.inline_keyboard for button in row]
        callbacks = [button.callback_data for row in keyboard.inline_keyboard for button in row]

        self.assertIn("🆘 Поддержка / сообщить об ошибке", labels)
        self.assertIn("support:start", callbacks)


if __name__ == "__main__":
    unittest.main()
