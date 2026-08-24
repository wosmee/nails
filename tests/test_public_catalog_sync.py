from __future__ import annotations

import unittest
from unittest.mock import Mock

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


if __name__ == "__main__":
    unittest.main()
