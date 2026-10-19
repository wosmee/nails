"""F-N1-08: сбой воркера не должен ронять показ каталога и избранного."""

import asyncio
import unittest
from unittest.mock import MagicMock, patch

from app.bot import favorite_ids, toggle_favorite


class FavoritesFallbackTests(unittest.TestCase):
    def catalog_with_local_favorites(self, ids):
        catalog = MagicMock()
        catalog.list_favorites.return_value = [{"id": design_id} for design_id in ids]
        catalog.is_favorite.return_value = False
        catalog.toggle_favorite.return_value = True
        return catalog

    def test_favorite_ids_falls_back_to_the_local_database_when_the_worker_is_down(self):
        remote = MagicMock()
        remote.merge_local.side_effect = RuntimeError("Не удалось синхронизировать избранное")
        catalog = self.catalog_with_local_favorites([3, 7])

        with patch("app.bot.remote_favorites", return_value=remote), patch("app.bot.catalog", return_value=catalog):
            result = asyncio.run(favorite_ids(42))

        self.assertEqual(result, [3, 7])

    def test_favorite_ids_logs_the_degradation(self):
        remote = MagicMock()
        remote.merge_local.side_effect = RuntimeError("Не удалось синхронизировать избранное")
        catalog = self.catalog_with_local_favorites([])

        with patch("app.bot.remote_favorites", return_value=remote), patch("app.bot.catalog", return_value=catalog), patch("app.bot.logging") as logging_mock:
            asyncio.run(favorite_ids(42))

        logging_mock.warning.assert_called_once()

    def test_toggle_favorite_falls_back_to_the_local_database_when_the_worker_is_down(self):
        remote = MagicMock()
        remote.set_favorite.side_effect = RuntimeError("Не удалось синхронизировать избранное")
        catalog = self.catalog_with_local_favorites([])

        with patch("app.bot.remote_favorites", return_value=remote), patch("app.bot.catalog", return_value=catalog):
            result = asyncio.run(toggle_favorite(42, 9))

        self.assertTrue(result)
        catalog.toggle_favorite.assert_called_once_with(42, 9)

    def test_toggle_favorite_still_syncs_the_worker_when_it_is_alive(self):
        remote = MagicMock()
        remote.set_favorite.return_value = True
        catalog = self.catalog_with_local_favorites([])

        with patch("app.bot.remote_favorites", return_value=remote), patch("app.bot.catalog", return_value=catalog):
            result = asyncio.run(toggle_favorite(42, 9))

        self.assertTrue(result)
        remote.set_favorite.assert_called_once_with(42, 9, True)
        catalog.toggle_favorite.assert_called_once_with(42, 9)


if __name__ == "__main__":
    unittest.main()
