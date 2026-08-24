import tempfile
import unittest
from pathlib import Path

from app.catalog import Catalog


class MasterCatalogTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.catalog = Catalog(Path(self.temporary.name) / "nails.db")

    def tearDown(self):
        self.temporary.cleanup()

    def create_design(self, title, **changes):
        values = dict(
            description="Описание", shape="миндаль", length="средние", colors=["розовый"],
            style="минимализм", decor=[], technique=[], image_path=f"photos/{title}.jpg",
            status="опубликован", design_types=[], creator_id=None, creator_username="",
            catalog_kind="общий",
        )
        values.update(changes)
        return self.catalog.create_design(title=title, **values)

    def test_master_catalog_contains_only_master_publications(self):
        self.create_design("Обычная карточка")
        master_id = self.create_design(
            "Работа мастера", creator_id=202, creator_username="nail_artist", catalog_kind="мастера"
        )
        items = self.catalog.list_designs(catalog_kind="мастера")
        self.assertEqual([item["id"] for item in items], [master_id])
        self.assertEqual(items[0]["creator_username"], "nail_artist")

    def test_design_knows_its_creator_and_catalog_kind_after_creation(self):
        design_id = self.create_design(
            "Работа", creator_id=202, creator_username="@nail_artist", catalog_kind="мастера"
        )
        design = self.catalog.get_design(design_id)
        self.assertEqual(design["creator_id"], 202)
        self.assertEqual(design["creator_username"], "@nail_artist")
        self.assertEqual(design["catalog_kind"], "мастера")


if __name__ == "__main__":
    unittest.main()
