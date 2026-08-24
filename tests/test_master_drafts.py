import tempfile
import unittest
from pathlib import Path

from app.catalog import Catalog


class MasterDraftTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.catalog = Catalog(Path(self.temporary.name) / "nails.db")

    def tearDown(self):
        self.temporary.cleanup()

    def create_master_draft(self):
        return self.catalog.create_design(
            title="AI: Нежный дизайн",
            description="AI-описание",
            shape="миндаль",
            length="средние",
            colors=["молочный"],
            style="нежный",
            decor=[],
            technique=["френч"],
            design_types=["френч"],
            image_path="photos/мастер.jpg",
            status="черновик",
            creator_id=202,
            creator_username="@nail_artist",
            catalog_kind="мастера",
        )

    def test_master_draft_is_not_visible_until_master_publishes_it(self):
        design_id = self.create_master_draft()
        self.assertEqual(self.catalog.list_designs(catalog_kind="мастера"), [])
        self.catalog.publish_master_draft(design_id, 202)
        self.assertEqual([item["id"] for item in self.catalog.list_designs(catalog_kind="мастера")], [design_id])

    def test_only_its_creator_can_publish_or_edit_master_draft(self):
        design_id = self.create_master_draft()
        with self.assertRaises(PermissionError):
            self.catalog.publish_master_draft(design_id, 303)
        with self.assertRaises(PermissionError):
            self.catalog.update_master_draft(design_id, 303, {"description": "Чужая правка"})
        self.catalog.update_master_draft(design_id, 202, {"title": "Моё название", "description": "Моё описание"})
        card = self.catalog.get_design(design_id)
        self.assertEqual(card["title"], "Моё название")
        self.assertEqual(card["description"], "Моё описание")


if __name__ == "__main__":
    unittest.main()
