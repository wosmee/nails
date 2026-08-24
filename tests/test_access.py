import tempfile
import unittest
from pathlib import Path

from app.access import (
    ROLE_ADMIN,
    ROLE_MASTER,
    ROLE_OWNER,
    ROLE_SUBSCRIBER,
    ROLE_USER,
    AccessControl,
)


class AccessControlTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.access = AccessControl(Path(self.temporary.name) / "nails.db", owner_id=101)

    def tearDown(self):
        self.temporary.cleanup()

    def test_owner_is_bootstrapped_and_can_manage_roles(self):
        self.assertEqual(self.access.role_for(101), ROLE_OWNER)
        self.assertTrue(self.access.has_permission(101, "manage_roles"))

    def test_only_owner_can_assign_roles(self):
        self.access.assign_role(202, ROLE_ADMIN, assigned_by=101)
        self.assertEqual(self.access.role_for(202), ROLE_ADMIN)
        with self.assertRaises(PermissionError):
            self.access.assign_role(303, ROLE_MASTER, assigned_by=202)

    def test_owner_role_cannot_be_changed(self):
        with self.assertRaises(ValueError):
            self.access.assign_role(101, ROLE_USER, assigned_by=101)

    def test_lists_known_users_with_current_roles(self):
        self.access.record_first_start(202, "nails_user", "Анна")
        self.access.assign_role(303, ROLE_ADMIN, assigned_by=101)

        roles = self.access.list_users_with_roles()

        self.assertEqual(
            [(entry["user_id"], entry["role"], entry["username"], entry["display_name"]) for entry in roles],
            [
                (101, ROLE_OWNER, "", ""),
                (303, ROLE_ADMIN, "", ""),
                (202, ROLE_USER, "nails_user", "Анна"),
            ],
        )

    def test_role_list_uses_username_from_known_request_without_start(self):
        self.access.create_support_request(202, "nails_user", "Анна", "Нужна помощь")

        roles = self.access.list_users_with_roles()

        self.assertEqual(
            [(entry["user_id"], entry["username"], entry["display_name"]) for entry in roles],
            [(101, "", ""), (202, "nails_user", "Анна")],
        )

    def test_news_recipients_are_excluded_after_successful_delivery(self):
        self.access.record_first_start(202, "nails_user", "Анна")
        self.access.record_first_start(303, "other_user", "Ольга")

        self.assertEqual(self.access.news_recipients(), [202, 303])
        self.access.record_news_delivery(202)

        self.assertEqual(self.access.news_recipients(), [303])

    def test_privileges_match_agreed_roles(self):
        self.access.assign_role(202, ROLE_ADMIN, assigned_by=101)
        self.access.assign_role(303, ROLE_MASTER, assigned_by=101)
        self.access.assign_role(404, ROLE_SUBSCRIBER, assigned_by=101)
        self.assertTrue(self.access.has_permission(202, "catalog_upload"))
        self.assertTrue(self.access.has_permission(202, "moderate_master_requests"))
        self.assertTrue(self.access.has_permission(202, "moderate_support"))
        self.assertTrue(self.access.has_permission(303, "catalog_upload"))
        self.assertFalse(self.access.has_permission(303, "moderate_support"))
        self.assertTrue(self.access.has_discount(202))
        self.assertTrue(self.access.has_discount(303))
        self.assertFalse(self.access.has_discount(404))
        self.assertEqual(self.access.role_for(505), ROLE_USER)

    def test_support_request_can_only_be_closed_by_its_current_assignee(self):
        self.access.assign_role(202, ROLE_ADMIN, assigned_by=101)
        self.access.assign_role(303, ROLE_ADMIN, assigned_by=101)
        request = self.access.create_support_request(404, "client", "Клиент", "Нужна помощь")
        self.access.take_support_request(request["id"], reviewed_by=202)

        with self.assertRaises(PermissionError):
            self.access.close_support_request(request["id"], "Готово", reviewed_by=303)

        closed = self.access.close_support_request(request["id"], "Готово", reviewed_by=202)
        self.assertEqual(closed["status"], "закрыто")

    def test_removed_role_immediately_loses_upload_permission(self):
        self.access.assign_role(202, ROLE_MASTER, assigned_by=101)
        self.assertTrue(self.access.has_permission(202, "catalog_upload"))

        self.access.assign_role(202, ROLE_USER, assigned_by=101)

        self.assertFalse(self.access.has_permission(202, "catalog_upload"))

    def test_support_moderators_include_owner_and_administrators(self):
        self.access.assign_role(202, ROLE_ADMIN, assigned_by=101)
        self.access.assign_role(303, ROLE_MASTER, assigned_by=101)
        self.assertEqual(self.access.user_ids_with_permission("moderate_support"), [101, 202])

    def test_records_a_user_only_on_their_first_start(self):
        self.assertTrue(self.access.record_first_start(202, "nails_user", "Анна"))
        self.assertFalse(self.access.record_first_start(202, "renamed_user", "Анна П."))

        starts = self.access.list_first_starts()

        self.assertEqual(len(starts), 1)
        self.assertEqual(starts[0]["user_id"], 202)
        self.assertEqual(starts[0]["username"], "nails_user")
        self.assertEqual(starts[0]["display_name"], "Анна")


if __name__ == "__main__":
    unittest.main()
