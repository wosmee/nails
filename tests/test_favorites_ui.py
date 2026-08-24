import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.bot import favorites_keyboard, show_favorites


class FavoritesKeyboardTests(unittest.TestCase):
    def test_favorites_keyboard_has_navigation_remove_and_menu_exit(self):
        keyboard = favorites_keyboard(page=1, total=3, design_id=17)
        labels = [button.text for row in keyboard.inline_keyboard for button in row]
        callbacks = [button.callback_data for row in keyboard.inline_keyboard for button in row]

        self.assertIn("◀️ Назад", labels)
        self.assertIn("Вперёд ▶️", labels)
        self.assertIn("💔 Убрать из избранного", labels)
        self.assertIn("🏠 Выйти из избранного", labels)
        self.assertIn("favorites:0", callbacks)
        self.assertIn("favorites:2", callbacks)
        self.assertIn("favorite:17:1", callbacks)
        self.assertIn("menu", callbacks)

    def test_favorites_command_sends_empty_state_without_callback(self):
        message = SimpleNamespace(reply_text=AsyncMock())
        update = SimpleNamespace(callback_query=None, effective_user=SimpleNamespace(id=42), message=message)
        with patch("app.bot.favorite_ids", new=AsyncMock(return_value=[])), patch("app.bot.catalog") as catalog_mock, patch("app.bot.user_role", return_value="user"):
            catalog_mock.return_value.list_designs.return_value = []
            import asyncio
            asyncio.run(show_favorites(update, SimpleNamespace(), 0))
        message.reply_text.assert_awaited_once()
        self.assertEqual(message.reply_text.await_args.args[0], "В избранном пока ничего нет.")


if __name__ == "__main__":
    unittest.main()
