import unittest
from unittest.mock import patch

from app.access import ROLE_ADMIN, ROLE_OWNER
from app.bot import menu_keyboard


class AdminWebAppMenuTests(unittest.TestCase):
    @patch("app.bot.os.environ.get", return_value="99")
    def test_owner_menu_has_the_separate_admin_webapp_for_owner_and_administrator(self, _env):
        owner_buttons = [button.text for row in menu_keyboard(ROLE_OWNER).inline_keyboard for button in row]
        admin_buttons = [button.text for row in menu_keyboard(ROLE_ADMIN).inline_keyboard for button in row]
        user_buttons = [button.text for row in menu_keyboard().inline_keyboard for button in row]
        self.assertIn("🛡 Управление", owner_buttons)
        self.assertIn("🛡 Управление", admin_buttons)
        self.assertNotIn("🛡 Управление", user_buttons)


if __name__ == "__main__":
    unittest.main()
