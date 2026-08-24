import tempfile
import unittest
from pathlib import Path

from app.access import AccessControl


class SupportRequestStorageTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.access = AccessControl(Path(self.temporary.name) / "nails.db", owner_id=101)

    def tearDown(self):
        self.temporary.cleanup()

    def test_support_request_is_stored_and_can_be_closed_with_reply(self):
        request = self.access.create_support_request(
            user_id=202,
            username="nail_client",
            display_name="Анна",
            text="Не открывается каталог",
            category="catalog",
        )

        self.assertEqual(request["category"], "catalog")
        self.assertEqual(request["status"], "ожидает")
        self.assertEqual(self.access.pending_support_requests()[0]["id"], request["id"])
        working = self.access.take_support_request(request["id"], reviewed_by=101)
        self.assertEqual(working["status"], "в работе")
        closed = self.access.close_support_request(request["id"], "Каталог уже работает", reviewed_by=101)

        self.assertEqual(closed["status"], "закрыто")
        self.assertEqual(closed["reply_text"], "Каталог уже работает")
        self.assertEqual(self.access.pending_support_requests(), [])

    def test_support_request_can_store_photo_attachment(self):
        request = self.access.create_support_request(
            user_id=202,
            username="nail_client",
            display_name="Анна",
            text="На экране ошибка",
            category="generation",
            attachment_path="data/support/202_photo.jpg",
        )

        self.assertEqual(request["attachment_path"], "data/support/202_photo.jpg")
        self.assertEqual(self.access.pending_support_requests()[0]["attachment_path"], "data/support/202_photo.jpg")


if __name__ == "__main__":
    unittest.main()
