import json
import unittest
from unittest.mock import patch

from app.remote_favorites import RemoteFavorites


class Response:
    def __init__(self, data):
        self.data = data

    def json(self):
        return self.data

    def raise_for_status(self):
        return None

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


class Client:
    def __init__(self, requests):
        self.requests = requests

    def request(self, method, url, headers, json=None):
        self.requests.append((method, url, json))
        return Response({"designIds": [7]} if method == "GET" else {"designId": 3, "favorite": True})


class RemoteFavoritesTests(unittest.TestCase):
    def test_merge_preserves_site_ids_and_uploads_missing_bot_ids(self):
        requests = []
        favorites = RemoteFavorites("https://api.example", "secret", client=Client(requests))
        self.assertEqual(favorites.merge_local(42, [3, 7]), [3, 7])
        self.assertEqual(requests, [
            ("GET", "https://api.example/me/favorites", None),
            ("POST", "https://api.example/me/favorites/3", None),
        ])

    def test_set_favorite_does_not_invert_an_already_matching_server_state(self):
        requests = []
        favorites = RemoteFavorites("https://api.example", "secret", client=Client(requests))
        self.assertTrue(favorites.set_favorite(42, 7, True))
        self.assertEqual(requests, [("GET", "https://api.example/me/favorites", None)])

    def test_syncs_master_role_as_an_explicit_target_through_the_signed_internal_endpoint(self):
        requests = []
        remote = RemoteFavorites("https://api.example", "secret", client=Client(requests))

        remote.set_role(42, "master", actor_id=101)

        self.assertEqual(requests, [("POST", "https://api.example/internal/user-role", {"telegram_id": 42, "role": "master"})])


if __name__ == "__main__":
    unittest.main()
