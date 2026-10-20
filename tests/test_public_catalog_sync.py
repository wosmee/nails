from __future__ import annotations

import unittest

from app.remote_favorites import RemoteFavorites


class PublicCatalogSyncRemovalTests(unittest.TestCase):
    """Фаза 5 миграции: витрина читает designs из D1 напрямую.

    /internal/public-catalog/sync удалён из воркера, поэтому и клиент
    синхронизации снимков удалён. Прежние тесты (пустой снимок не стирает
    витрину, F-N1-11) проверяли защиту механизма, которого больше нет:
    рассинхрон невозможен структурно — второй копии каталога не существует.
    """

    def test_sync_methods_are_gone(self):
        for name in ("sync_public_catalog", "sync_admin_cards"):
            self.assertFalse(hasattr(RemoteFavorites, name), f"RemoteFavorites.{name} должен быть удалён (фаза 5)")

    def test_favorite_methods_remain(self):
        # Избранное остаётся на воркере до cutover (фаза 6).
        for name in ("list_ids", "toggle", "merge_local", "set_favorite", "set_role"):
            self.assertTrue(callable(getattr(RemoteFavorites, name)), f"RemoteFavorites.{name} неожиданно удалён")


if __name__ == "__main__":
    unittest.main()
