import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from app.catalog import Catalog
from app.importer import AIQuotaError, IrrelevantImageError, SHAPE_GUIDANCE, _analysis_changes, _merge_verification, _validate_analysis, import_photos


class FakeAnalyzer:
    def __init__(self):
        self.calls = []

    def analyze(self, image_path, shape_hint, length_hint):
        self.calls.append((image_path, shape_hint, length_hint))
        return {
            "title": "Нежный розовый дизайн",
            "description": "Розовое покрытие с минималистичным декором.",
            "shape": "миндаль",
            "length": "средние",
            "colors": ["розовый"],
            "style": "нежный",
            "decor": ["блёстки"],
            "technique": ["однотонное покрытие"],
            "design_types": [],
        }


class PhotoImportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.photos = self.root / "photos"
        self.catalog = Catalog(self.root / "nails.db")

    def tearDown(self):
        self.tmp.cleanup()

    def write_photo(self, relative_path, content=b"image"):
        path = self.photos / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        return path

    def test_import_creates_published_cards_with_folder_hints_and_relative_path(self):
        self.write_photo(Path("миндаль") / "средние" / "one.jpg")

        result = import_photos(self.catalog, self.photos)

        self.assertEqual(result.imported, 1)
        self.assertEqual(result.skipped, 0)
        card = self.catalog.list_designs()[0]
        self.assertEqual(card["title"], "Новый дизайн")
        self.assertEqual(card["shape"], "миндаль")
        self.assertEqual(card["length"], "средние")
        self.assertEqual(card["image_path"], "photos/миндаль/средние/one.jpg")
        self.assertEqual(card["source_type"], "собственное фото")
        self.assertEqual(card["status"], "опубликован")

    def test_import_analyzes_new_photo_and_persists_result(self):
        self.write_photo(Path("миндаль") / "средние" / "one.jpg")
        analyzer = FakeAnalyzer()

        result = import_photos(self.catalog, self.photos, analyzer=analyzer)

        self.assertEqual(result.analyzed, 1)
        self.assertEqual(len(analyzer.calls), 1)
        card = self.catalog.list_designs()[0]
        self.assertEqual(card["title"], "Нежный розовый дизайн")
        self.assertEqual(card["ai_image_hash"], self.catalog.image_hash("photos/миндаль/средние/one.jpg"))
        self.assertTrue(card["ai_analyzed_at"])

    def test_unchanged_photo_uses_cached_analysis_without_new_ai_request(self):
        self.write_photo(Path("квадрат") / "короткие" / "one.jpg")
        analyzer = FakeAnalyzer()
        import_photos(self.catalog, self.photos, analyzer=analyzer)

        result = import_photos(self.catalog, self.photos, analyzer=analyzer)

        self.assertEqual(result.imported, 0)
        self.assertEqual(result.analyzed, 0)
        self.assertEqual(result.skipped, 1)
        self.assertEqual(len(analyzer.calls), 1)

    def test_changed_photo_is_reanalyzed(self):
        image = self.write_photo(Path("квадрат") / "короткие" / "one.jpg", b"first")
        analyzer = FakeAnalyzer()
        import_photos(self.catalog, self.photos, analyzer=analyzer)
        image.write_bytes(b"changed")

        result = import_photos(self.catalog, self.photos, analyzer=analyzer)

        self.assertEqual(result.imported, 0)
        self.assertEqual(result.analyzed, 1)
        self.assertEqual(len(analyzer.calls), 2)

    def test_import_is_idempotent_for_unchanged_photo_paths(self):
        self.write_photo(Path("квадрат") / "короткие" / "one.jpg")
        first = import_photos(self.catalog, self.photos)
        second = import_photos(self.catalog, self.photos)
        self.assertEqual(first.imported, 1)
        self.assertEqual(second.imported, 0)
        self.assertEqual(second.skipped, 1)
        self.assertEqual(len(self.catalog.list_designs()), 1)

    def test_publish_all_drafts_makes_existing_imports_visible_in_catalog(self):
        self.catalog.create_design("Старый импорт", "Создан до отмены модерации.", "квадрат", "короткие", [], "неизвестно", [], [], "photos/квадрат/короткие/one.jpg", status="черновик")
        published = self.catalog.publish_all_drafts()
        self.assertEqual(published, 1)
        self.assertEqual(len(self.catalog.list_designs()), 1)
        self.assertEqual(len(self.catalog.list_designs(status="черновик")), 0)

    def test_import_uses_unknown_hints_when_photo_is_outside_expected_folders(self):
        self.write_photo("loose.jpg")
        import_photos(self.catalog, self.photos)
        card = self.catalog.list_designs()[0]
        self.assertEqual(card["shape"], "неизвестно")
        self.assertEqual(card["length"], "неизвестно")

    def test_quota_error_is_a_distinct_provider_error(self):
        self.assertTrue(issubclass(AIQuotaError, RuntimeError))

    def test_shape_guidance_contains_visual_contrasts_for_five_reference_shapes(self):
        for shape in ("балерина", "острый квадрат", "мягкий квадрат", "круг", "овал"):
            self.assertIn(shape, SHAPE_GUIDANCE)
        self.assertIn("сужение", SHAPE_GUIDANCE["балерина"])
        self.assertIn("90", SHAPE_GUIDANCE["острый квадрат"])
        self.assertIn("скруг", SHAPE_GUIDANCE["мягкий квадрат"])
        self.assertIn("полукруг", SHAPE_GUIDANCE["круг"])
        self.assertIn("эллипс", SHAPE_GUIDANCE["овал"])

    def test_analysis_normalizes_common_aliases_and_deduplicates_tags(self):
        result = _validate_analysis({
            "is_manicure_photo": True,
            "relevance_confidence": 0.95,
            "title": "  Французский дизайн  ",
            "description": "Описание.",
            "shape": "almond",
            "length": "medium",
            "colors": ["nude", "нюдовый", "Розовый", "розовый"],
            "style": "soft minimalism",
            "decor": ["glitter", "блёстки", ""],
            "technique": ["French", "французский маникюр"],
            "design_types": ["ombre", "омбре"],
        })
        self.assertEqual(result["shape"], "миндаль")
        self.assertEqual(result["length"], "средние")
        self.assertEqual(result["colors"], ["нюдовый", "розовый"])
        self.assertEqual(result["style"], "нежный минимализм")
        self.assertEqual(result["decor"], ["блёстки"])
        self.assertEqual(result["technique"], ["френч"])
        self.assertEqual(result["design_types"], ["омбре"])

    def test_analysis_requires_per_field_confidence_and_keeps_only_visible_metadata(self):
        result = _validate_analysis({
            "is_manicure_photo": True, "relevance_confidence": 0.95,
            "title": "Нежный дизайн", "description": "Видны розовые линии.",
            "shape": "миндаль", "length": "средние", "colors": ["розовый"],
            "style": "нежный", "decor": ["стразы"], "technique": ["френч"], "design_types": ["френч"],
            "confidence": {"shape": 0.91, "length": 0.42, "colors": 0.87, "style": 0.65, "decor": 0.93, "technique": 0.31, "design_types": 0.94},
            "inferred": {"technique": ["френч"]},
        })

        self.assertEqual(result["shape"], "миндаль")
        self.assertEqual(result["length"], "неизвестно")
        self.assertEqual(result["colors"], ["розовый"])
        self.assertEqual(result["decor"], ["стразы"])
        self.assertEqual(result["technique"], [])
        self.assertEqual(result["design_types"], ["френч"])
        self.assertEqual(result["ai_confidence"]["length"], 0.42)
        self.assertEqual(result["ai_review_status"], "нужна проверка")

    def test_analysis_changes_persist_quality_metadata_without_filtering_fields(self):
        analysis = _validate_analysis({
            "is_manicure_photo": True, "relevance_confidence": 0.95,
            "title": "Дизайн", "description": "Описание.", "shape": "овал", "length": "длинные",
            "colors": ["красный"], "style": "яркий", "decor": [], "technique": [], "design_types": [],
            "confidence": {"shape": 0.93, "length": 0.91, "colors": 0.95, "style": 0.92, "decor": 1, "technique": 1, "design_types": 1},
            "inferred": {},
        })
        changes = _analysis_changes(analysis, "hash")
        self.assertEqual(changes["ai_review_status"], "проверено AI")
        self.assertIn("ai_confidence", changes)
        self.assertNotIn("inferred", changes)

    def test_verification_removes_not_visible_tags_and_marks_card_for_review(self):
        initial = _validate_analysis({
            "is_manicure_photo": True, "relevance_confidence": 0.95, "title": "Дизайн", "description": "Описание.",
            "shape": "овал", "length": "длинные", "colors": ["красный"], "style": "яркий", "decor": ["стразы"], "technique": ["френч"], "design_types": ["френч"],
            "confidence": {field: 0.95 for field in ("shape", "length", "colors", "style", "decor", "technique", "design_types")}, "inferred": {},
        })
        verified = _merge_verification(initial, {"visible": {"decor": [], "technique": [], "design_types": ["френч"]}, "confidence": {"decor": 0.2, "technique": 0.3, "design_types": 0.9}})
        self.assertEqual(verified["decor"], [])
        self.assertEqual(verified["technique"], [])
        self.assertEqual(verified["design_types"], ["френч"])
        self.assertEqual(verified["ai_review_status"], "нужна проверка")

    def test_exact_duplicate_photo_is_deleted_and_not_analyzed_or_imported(self):
        self.write_photo(Path("квадрат") / "короткие" / "one.jpg", b"same")
        analyzer = FakeAnalyzer()

        first_result = import_photos(self.catalog, self.photos, analyzer=analyzer)
        duplicate = self.write_photo(Path("миндаль") / "средние" / "copy.jpg", b"same")
        second_result = import_photos(self.catalog, self.photos, analyzer=analyzer)

        self.assertEqual(first_result.imported, 1)
        self.assertEqual(second_result.imported, 0)
        self.assertEqual(second_result.duplicates, 1)
        self.assertFalse(duplicate.exists())
        self.assertEqual(len(analyzer.calls), 1)
        self.assertEqual(len(self.catalog.list_designs(status="опубликован", catalog_kind="общий")), 1)


if __name__ == "__main__":
    unittest.main()
