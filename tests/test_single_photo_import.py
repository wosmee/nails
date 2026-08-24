import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from app.catalog import Catalog
from app.importer import import_photo
from tests.test_importer import FakeAnalyzer


class SinglePhotoImportTests(unittest.TestCase):
    def test_import_photo_analyzes_new_upload_and_uses_unknown_folder_hints(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            photos = root / "photos"
            image = photos / "неизвестно" / "неизвестно" / "upload.jpg"
            image.parent.mkdir(parents=True)
            image.write_bytes(b"uploaded-image")
            catalog = Catalog(root / "nails.db")
            analyzer = FakeAnalyzer()

            result = import_photo(catalog, photos, image, analyzer)

            self.assertEqual(result.imported, 1)
            self.assertEqual(result.analyzed, 1)
            self.assertEqual(len(analyzer.calls), 1)
            self.assertEqual(analyzer.calls[0][1:], ("неизвестно", "неизвестно"))
            self.assertEqual(catalog.list_designs()[0]["image_path"], "photos/неизвестно/неизвестно/upload.jpg")


if __name__ == "__main__":
    unittest.main()
