import tempfile
import unittest
from pathlib import Path

from app.access import AccessControl, ROLE_ADMIN, ROLE_MASTER, ROLE_USER


class MasterVerificationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.access = AccessControl(Path(self.temporary.name) / "nails.db", owner_id=101)

    def tearDown(self):
        self.temporary.cleanup()

    def test_request_uses_one_of_allowed_gestures_and_exposes_pending_request(self):
        request = self.access.create_master_request(
            user_id=202,
            username="nail_artist",
            display_name="Анна",
            video_file_id="video-note-1",
            gesture="👍",
        )
        self.assertEqual(request["status"], "ожидает")
        self.assertIn(request["gesture"], {"👍", "✌️", "👌", "🫰", "🤘"})
        self.assertEqual(self.access.pending_master_requests()[0]["id"], request["id"])

    def test_request_rejects_unapproved_gesture_and_duplicate_pending_request(self):
        with self.assertRaises(ValueError):
            self.access.create_master_request(202, "nail_artist", "Анна", "video-note-1", "👋")
        self.access.create_master_request(202, "nail_artist", "Анна", "video-note-1", "👌")
        with self.assertRaises(ValueError):
            self.access.create_master_request(202, "nail_artist", "Анна", "video-note-2", "🤘")

    def test_administrator_can_approve_request_and_user_becomes_master(self):
        self.access.assign_role(303, ROLE_ADMIN, assigned_by=101)
        request = self.access.create_master_request(202, "nail_artist", "Анна", "video-note-1", "✌️")
        approved = self.access.review_master_request(request["id"], approved=True, reviewed_by=303)
        self.assertEqual(approved["status"], "одобрено")
        self.assertEqual(self.access.role_for(202), ROLE_MASTER)
        self.assertEqual(approved["reviewed_by"], 303)

    def test_administrator_can_reject_without_changing_user_role(self):
        self.access.assign_role(303, ROLE_ADMIN, assigned_by=101)
        request = self.access.create_master_request(202, "", "Анна", "video-note-1", "🫰")
        rejected = self.access.review_master_request(request["id"], approved=False, reviewed_by=303)
        self.assertEqual(rejected["status"], "отклонено")
        self.assertEqual(self.access.role_for(202), ROLE_USER)


if __name__ == "__main__":
    unittest.main()
