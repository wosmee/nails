import asyncio
import unittest
from unittest.mock import AsyncMock, patch

from app.bot import apply_admin_catalog_operations


class AdminCatalogOperationsTests(unittest.TestCase):
    def test_owner_operations_update_and_delete_local_cards_then_mark_complete(self):
        remote = unittest.mock.Mock()
        remote.pending_admin_operations.return_value = [
            {"id": "update-1", "design_id": 4, "action": "update", "payload": {"title": "Новое"}},
            {"id": "delete-1", "design_id": 5, "action": "delete", "payload": {}},
        ]
        catalog = unittest.mock.Mock()
        catalog.get_design.side_effect = [{"id": 4, "title": "Новое"}, None]
        with patch("app.bot.remote_favorites", return_value=remote), patch("app.bot.catalog", return_value=catalog), patch("app.bot.sync_admin_card"), patch("app.bot.remove_admin_card", new=AsyncMock()) as remove, patch("app.bot.publish_website_catalog"):
            asyncio.run(apply_admin_catalog_operations(99))
        catalog.update_design.assert_called_once_with(4, {"title": "Новое"}, editor_id=99, reason="админ-WebApp")
        catalog.delete_design.assert_called_once_with(5)
        remove.assert_awaited_once_with(99, 5)
        self.assertEqual(remote.complete_admin_operation.call_count, 2)

    def test_remove_admin_card_removes_stale_webapp_snapshot(self):
        remote = unittest.mock.Mock()
        with patch("app.bot.remote_favorites", return_value=remote):
            asyncio.run(__import__("app.bot", fromlist=["remove_admin_card"]).remove_admin_card(99, 17))
        remote.remove_admin_card.assert_called_once_with(99, 17)

    def test_user_operations_sync_website_role_signed_by_owner(self):
        """F-N1-03: set_role обязан вызываться с actor_id владельца, иначе воркер отвечает 401."""
        from app.bot import apply_admin_user_operations

        remote = unittest.mock.Mock()
        remote.pending_admin_user_operations.return_value = [
            {"id": "op-1", "telegram_id": "202", "role": "мастер"},
        ]
        with patch("app.bot.remote_favorites", return_value=remote), patch("app.bot.access"), patch("app.bot.refresh_user_menu", new=AsyncMock()):
            asyncio.run(apply_admin_user_operations(99, unittest.mock.Mock()))

        remote.set_role.assert_called_once_with(202, "master", 99)
        remote.complete_admin_user_operation.assert_called_once_with(99, "op-1", "applied")

    def test_bot_deletion_schedules_admin_snapshot_removal_for_owner(self):
        from app.bot import schedule_admin_card_removal

        application = unittest.mock.Mock()
        application.create_task.side_effect = lambda coroutine: coroutine.close()
        context = unittest.mock.Mock(application=application)
        with patch.dict("os.environ", {"ADMIN_TELEGRAM_USER_ID": "99"}):
            schedule_admin_card_removal(context, 99, 17)
        application.create_task.assert_called_once()


if __name__ == "__main__":
    unittest.main()
