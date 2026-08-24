import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app.access import ROLE_ADMIN, ROLE_MASTER, ROLE_OWNER, ROLE_USER, AccessControl
from app.bot import command_menu, format_role_list, menu_keyboard


class RoleUiTests(unittest.TestCase):
    def labels(self, role):
        return [button.text for row in menu_keyboard(role).inline_keyboard for button in row]

    def test_owner_sees_role_management_and_upload(self):
        labels = self.labels(ROLE_OWNER)
        self.assertIn("👥 Управление ролями", labels)
        self.assertIn("📥 Добавить фото", labels)

    def test_admin_sees_upload_but_not_role_management(self):
        labels = self.labels(ROLE_ADMIN)
        self.assertIn("📥 Добавить фото", labels)
        self.assertNotIn("👥 Управление ролями", labels)

    def test_master_sees_upload_but_not_role_management(self):
        labels = self.labels(ROLE_MASTER)
        self.assertIn("📥 Добавить фото", labels)
        self.assertNotIn("👥 Управление ролями", labels)

    def test_regular_user_does_not_see_privileged_actions(self):
        labels = self.labels(ROLE_USER)
        self.assertNotIn("📥 Добавить фото", labels)
        self.assertNotIn("👥 Управление ролями", labels)

    def test_removing_role_replaces_saved_menu_without_privileges(self):
        from app.bot import refresh_user_menu

        async def scenario():
            with tempfile.TemporaryDirectory() as directory:
                access = AccessControl(Path(directory) / "nails.db", owner_id=101)
                access.assign_role(202, ROLE_ADMIN, assigned_by=101)
                access.record_menu_message(202, 300, 400)

                class Bot:
                    def __init__(self):
                        self.edits = []
                        self.messages = []

                    async def edit_message_reply_markup(self, **kwargs):
                        self.edits.append(kwargs)

                    async def send_message(self, chat_id, text, **kwargs):
                        self.messages.append({"chat_id": chat_id, "text": text, **kwargs})
                        return type("Message", (), {"chat_id": chat_id, "message_id": 401})()

                bot = Bot()
                access.assign_role(202, ROLE_USER, assigned_by=101)
                with patch("app.bot.access", return_value=access):
                    await refresh_user_menu(bot, 202)
                return bot

        bot = asyncio.run(scenario())
        self.assertEqual(bot.edits, [{"chat_id": 300, "message_id": 400, "reply_markup": None}])
        self.assertEqual(
            [button.text for row in bot.messages[0]["reply_markup"].inline_keyboard for button in row],
            ["🌐 Открыть сайт", "📚 Открыть каталог", "🧑‍🎨 Каталог мастеров", "🧑‍🎨 Стать мастером", "✨ Сгенерировать идеи", "⭐ Избранное", "🆘 Поддержка / сообщить об ошибке"],
        )

    def test_owner_command_menu_contains_roles_command(self):
        commands = dict(command_menu(ROLE_OWNER))
        self.assertEqual(commands["roles"], "управление ролями")
        self.assertEqual(commands["rolelist"], "список текущих ролей")
        self.assertEqual(commands["removerole"], "снять роль с пользователя")

    def test_formats_current_roles_with_known_names(self):
        text = format_role_list([
            {"user_id": 101, "role": ROLE_OWNER, "username": "", "display_name": ""},
            {"user_id": 202, "role": ROLE_MASTER, "username": "nails_user", "display_name": "Анна"},
        ])

        self.assertEqual(
            text,
            "👥 Текущие роли\n\n"
            "владелец:\n"
            "• ID 101\n\n"
            "мастер:\n"
            "• Анна (@nails_user, ID 202)",
        )


if __name__ == "__main__":
    unittest.main()
