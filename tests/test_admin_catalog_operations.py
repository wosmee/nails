"""Фаза 5 миграции: очереди админ-WebApp удалены.

apply_admin_catalog_operations / apply_admin_user_operations / sync_admin_card /
remove_admin_card / schedule_admin_card_removal / snapshot-синки больше не
существуют: админка пишет карточки и роли напрямую в D1, а бот (после cutover)
читает ту же D1. Этот файл — страховка, что удалённые символы не вернутся
случайно и что website_support_sync_job (оставшаяся очередь обращений с сайта)
на месте до фазы 6.
"""

import unittest

import app.bot as bot_module


class AdminQueueRemovalTests(unittest.TestCase):
    def test_queue_consumers_are_gone(self):
        for name in (
            "apply_admin_catalog_operations",
            "apply_admin_user_operations",
            "sync_admin_card",
            "remove_admin_card",
            "schedule_admin_card_removal",
            "sync_admin_users_snapshot",
            "sync_admin_catalog_snapshot",
            "sync_public_catalog_snapshot",
            "admin_catalog_sync_job",
        ):
            self.assertFalse(hasattr(bot_module, name), f"{name} должен быть удалён (фаза 5)")

    def test_remote_favorites_has_no_queue_methods(self):
        from app.remote_favorites import RemoteFavorites

        for name in (
            "sync_public_catalog",
            "sync_admin_card",
            "sync_admin_cards",
            "remove_admin_card",
            "pending_admin_operations",
            "sync_admin_users",
            "pending_admin_user_operations",
            "complete_admin_user_operation",
            "complete_admin_operation",
        ):
            self.assertFalse(hasattr(RemoteFavorites, name), f"RemoteFavorites.{name} должен быть удалён (фаза 5)")

    def test_website_support_import_job_remains_until_cutover(self):
        # Обращения с сайта до cutover (фаза 6) по-прежнему импортирует бот.
        self.assertTrue(callable(getattr(bot_module, "website_support_sync_job", None)))


if __name__ == "__main__":
    unittest.main()
