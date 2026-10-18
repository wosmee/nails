from __future__ import annotations

import asyncio
import unittest
from unittest.mock import Mock, patch

from app.remote_favorites import RemoteFavorites


class PublicCatalogSyncTests(unittest.TestCase):
    def test_owner_syncs_a_full_catalog_snapshot(self):
        client = Mock()
        response = Mock()
        response.json.return_value = {"ok": True, "count": 1}
        response.raise_for_status.return_value = None
        client.request.return_value = response
        remote = RemoteFavorites("https://api.example", "secret", client=client)
        card = {"id": 7, "title": "Быстрая карточка", "status": "опубликован", "catalog_kind": "общий"}

        result = remote.sync_public_catalog(99, [card])

        self.assertEqual(result, {"ok": True, "count": 1})
        self.assertEqual(client.request.call_args.args[:2], ("POST", "https://api.example/internal/public-catalog/sync"))
        self.assertEqual(client.request.call_args.kwargs["json"], {"cards": [card]})


class EmptySnapshotGuardTests(unittest.TestCase):
    """F-N1-11: пустой локальный каталог не должен стирать витрину на сайте."""

    def setUp(self):
        self.remote = Mock()
        self.catalog = Mock()
        self.env = patch.dict("os.environ", {"ADMIN_TELEGRAM_USER_ID": "99"})
        self.env.start()
        self.addCleanup(self.env.stop)
        patches = [
            patch("app.bot.remote_favorites", return_value=self.remote),
            patch("app.bot.catalog", return_value=self.catalog),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)

    def test_empty_public_snapshot_is_not_sent_and_returns_false(self):
        from app.bot import sync_public_catalog_snapshot

        self.catalog.list_designs.return_value = []
        result = asyncio.run(sync_public_catalog_snapshot())

        self.assertFalse(result)
        self.remote.sync_public_catalog.assert_not_called()

    def test_non_empty_public_snapshot_is_sent_as_before(self):
        from app.bot import sync_public_catalog_snapshot

        self.catalog.list_designs.side_effect = [[{"id": 7}], []]
        card = {"id": 7, "title": "Карточка", "status": "опубликован", "catalog_kind": "общий"}
        self.catalog.get_design.return_value = card
        result = asyncio.run(sync_public_catalog_snapshot())

        self.assertTrue(result)
        self.remote.sync_public_catalog.assert_called_once_with(99, [card])

    def test_empty_admin_snapshot_is_not_sent(self):
        from app.bot import sync_admin_catalog_snapshot

        self.catalog.list_designs.return_value = []
        asyncio.run(sync_admin_catalog_snapshot(Mock()))

        self.remote.sync_admin_cards.assert_not_called()

    def test_non_empty_admin_snapshot_is_sent_as_before(self):
        from app.bot import sync_admin_catalog_snapshot

        self.catalog.list_designs.side_effect = [[{"id": 7}], [], [], []]
        card = {"id": 7, "title": "Карточка", "status": "опубликован", "catalog_kind": "общий"}
        self.catalog.get_design.return_value = card
        asyncio.run(sync_admin_catalog_snapshot(Mock()))

        self.remote.sync_admin_cards.assert_called_once_with(99, [card])


if __name__ == "__main__":
    unittest.main()
