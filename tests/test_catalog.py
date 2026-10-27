import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from app.catalog import Catalog, normalize_shape, normalize_metadata_tags


class CatalogTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.catalog = Catalog(Path(self.tmp.name) / "nails.db")

    def tearDown(self):
        self.tmp.cleanup()

    def test_database_uses_wal_journal_mode(self):
        connection = sqlite3.connect(self.catalog.database_path)
        try:
            self.assertEqual(connection.execute("PRAGMA journal_mode").fetchone()[0].lower(), "wal")
        finally:
            connection.close()

    def create_design(self, title="Черновик", **changes):
        defaults = dict(description="Описание", shape="миндаль", length="средняя", colors=["розовый"], style="минимализм", decor=[], technique=[], image_path=f"photos/{title}.jpg", status="опубликован", design_types=[])
        defaults.update(changes)
        return self.catalog.create_design(title=title, **defaults)

    def test_tag_aliases_are_canonicalized_per_metadata_dimension(self):
        self.assertEqual(normalize_metadata_tags("colors", ["Черный", "чёрный", "серебряный", "золотистый"]), ["чёрный", "серебристый", "золотой"])
        self.assertEqual(normalize_metadata_tags("decor", ["блестки", "глиттер", "звезды", "бантик", "объемные цветы"]), ["блёстки", "звёзды", "банты", "объёмные цветы"])
        self.assertEqual(normalize_metadata_tags("technique", ["французский маникюр", "роспись", "объемный декор", "3D-дизайн"]), ["френч", "ручная роспись", "объемный декор", "объёмная лепка"])
        self.assertEqual(normalize_metadata_tags("design_types", ["французский маникюр", "горох", "абстракция", "объемный дизайн"]), ["френч", "маникюр в горошек", "абстрактный дизайн", "объёмный дизайн"])

    def test_create_and_edit_design(self):
        design_id = self.create_design(status="черновик")
        self.catalog.update_design(design_id, {"title": "Исправленное название", "status": "опубликован"})
        design = self.catalog.get_design(design_id)
        self.assertEqual(design["title"], "Исправленное название")
        self.assertEqual(design["status"], "опубликован")
        self.assertEqual(json.loads(design["colors"]), ["розовый"])

    def test_design_can_be_deleted_by_id(self):
        design_id = self.create_design("Удаляемая карточка")
        self.catalog.delete_design(design_id)
        self.assertIsNone(self.catalog.get_design(design_id))

    def test_second_delete_does_not_report_a_new_operation(self):
        design_id = self.create_design("Удаляемая карточка")
        self.assertTrue(self.catalog.delete_design(design_id))
        self.assertFalse(self.catalog.delete_design(design_id))

    def test_design_can_be_published_by_id(self):
        design_id = self.create_design("Черновая карточка", status="черновик")
        self.catalog.publish_design(design_id)
        self.assertEqual(self.catalog.get_design(design_id)["status"], "опубликован")

    def test_ai_quality_metadata_and_human_correction_are_persisted_for_later_accuracy_reports(self):
        design_id = self.create_design("Нужна проверка")
        self.catalog.update_design(design_id, {"ai_confidence": {"shape": 0.4}, "ai_review_status": "нужна проверка"})
        before = self.catalog.get_design(design_id)
        self.assertEqual(json.loads(before["ai_confidence"]), {"shape": 0.4})
        self.assertEqual(before["ai_review_status"], "нужна проверка")

        self.catalog.update_design(design_id, {"shape": "овал"}, editor_id=42, reason="ручная проверка AI")
        audit = self.catalog.list_metadata_audit(design_id)
        self.assertEqual(audit[0]["editor_id"], 42)
        self.assertEqual(audit[0]["reason"], "ручная проверка AI")
    
    def test_manual_edit_is_recorded_in_audit_log(self):
        design_id = self.create_design("До правки", colors=["черный"])
        self.catalog.update_design(design_id, {"title": "После правки", "colors": ["чёрный"]}, editor_id=42, reason="ручная проверка")

        audit = self.catalog.list_metadata_audit(design_id)
        self.assertEqual(len(audit), 1)
        self.assertEqual(audit[0]["editor_id"], 42)
        self.assertEqual(audit[0]["reason"], "ручная проверка")
        self.assertEqual(json.loads(audit[0]["before_json"])["title"], "До правки")
    def test_existing_metadata_can_be_normalized_without_ai_request(self):
        design_id = self.create_design("Старые теги")
        with self.catalog._connection() as connection:
            connection.execute(
                "UPDATE designs SET shape = ?, colors = ?, decor = ?, technique = ?, design_types = ? WHERE id = ?",
                ("овальная", '["черный", "чёрный"]', '["глиттер"]', '["роспись"]', '["горох"]', design_id),
            )
            connection.commit()
        changed = self.catalog.normalize_existing_metadata()

        card = self.catalog.get_design(design_id)
        self.assertEqual(changed, 1)
        self.assertEqual(card["shape"], "овал")
        self.assertEqual(json.loads(card["colors"]), ["чёрный"])
        self.assertEqual(json.loads(card["decor"]), ["блёстки"])
        self.assertEqual(json.loads(card["technique"]), ["ручная роспись"])
        self.assertEqual(json.loads(card["design_types"]), ["маникюр в горошек"])

    def test_filter_by_shape_and_color(self):
        self.create_design("Миндаль", shape="миндаль", colors=["красный"])
        self.create_design("Квадрат", shape="квадрат", colors=["красный"])
        result = self.catalog.list_designs(shape="миндаль", color="красный")
        self.assertEqual([item["title"] for item in result], ["Миндаль"])

    def test_shape_synonyms_are_canonicalized_and_filter_as_one_shape(self):
        for title, shape in (("Миндалевидная", "миндалевидная"), ("Миндаль", "миндаль"), ("Миндальная", "миндальная"), ("Квадрат", "квадрат"), ("Квадратная", "квадратная")):
            self.create_design(title, shape=shape)

        self.assertEqual(self.catalog.filter_options()["shape"], ["квадрат", "миндаль"])
        self.assertEqual(
            {item["title"] for item in self.catalog.list_designs(shape="миндаль")},
            {"Миндалевидная", "Миндаль", "Миндальная"},
        )
        self.assertEqual(
            {item["title"] for item in self.catalog.list_designs(shape="квадрат")},
            {"Квадрат", "Квадратная"},
        )
        self.assertEqual(self.catalog.get_design(1)["shape"], "миндаль")

    def test_legacy_shape_forms_are_canonicalized_and_filter_as_one_shape(self):
        for title, shape in (
            ("Овальная", "овальная"), ("Овал", "овал"),
            ("Круглая", "круглая"), ("Круг", "круг"),
            ("Стилетто", "стилетто"), ("Стилет", "стилет"),
            ("Острый квадрат", "острый квадрат"),
            ("Балерина", "coffin"),
        ):
            self.create_design(title, shape=shape)

        self.assertEqual(
            self.catalog.filter_options()["shape"],
            ["балерина", "круг", "овал", "острый квадрат", "стилет"],
        )
        self.assertEqual(
            {item["title"] for item in self.catalog.list_designs(shape="стилет")},
            {"Стилетто", "Стилет"},
        )
        self.assertEqual(
            {item["title"] for item in self.catalog.list_designs(shape="круг")},
            {"Круглая", "Круг"},
        )

    def test_claw_shape_is_canonicalized_and_filterable(self):
        for title, shape in (("Когти", "когти"), ("Коготь", "коготь"), ("Claw", "claw"), ("Стилет", "стилет")):
            self.create_design(title, shape=shape)

        self.assertEqual(
            self.catalog.filter_options()["shape"],
            ["когти", "стилет"],
        )
        self.assertEqual(
            {item["title"] for item in self.catalog.list_designs(shape="коготь")},
            {"Когти", "Коготь", "Claw"},
        )

    def test_shape_is_canonicalized_on_update(self):
        design_id = self.create_design("Форма", shape="миндальная")
        self.catalog.update_design(design_id, {"shape": "квадратная"})
        self.assertEqual(self.catalog.get_design(design_id)["shape"], "квадрат")

    def test_new_shape_aliases_are_canonicalized(self):
        cases = {
            "гроб": "балерина",
            "coffin": "балерина",
            "sharp square": "острый квадрат",
            "остроквадратная": "острый квадрат",
            "squoval": "мягкий квадрат",
            "soft square": "мягкий квадрат",
            "мягкоквадратная": "мягкий квадрат",
        }
        for raw, expected in cases.items():
            self.assertEqual(normalize_shape(raw), expected)

    def test_length_is_normalized_to_three_categories(self):
        design_id = self.create_design("Короткий", length="короткая")
        self.assertEqual(self.catalog.get_design(design_id)["length"], "короткие")
        self.catalog.update_design(design_id, {"length": "сверхдлинные"})
        self.assertEqual(self.catalog.get_design(design_id)["length"], "неизвестно")

    def test_filter_requires_exact_metadata_for_each_selected_value(self):
        self.create_design("Точный", colors=["красный"], description="Красный глянец")
        self.create_design("Только описание", colors=["бежевый"], description="Яркий красный акцент")
        self.create_design("Не подходит", colors=["бежевый"], description="Спокойный нюд")
        result = self.catalog.list_designs(color="красный")
        self.assertEqual([item["title"] for item in result], ["Точный"])

    def test_filter_requires_all_selected_metadata_values(self):
        self.create_design("Только в описании", shape="квадрат", colors=["бежевый"], description="Красный минималистичный акцент")
        result = self.catalog.list_designs(shape="миндаль", color="красный")
        self.assertEqual(result, [])

    def test_multiple_values_in_one_section_match_any_selected_value(self):
        self.create_design("Миндаль красный", shape="миндаль", colors=["красный"])
        self.create_design("Квадрат синий", shape="квадрат", colors=["синий"])
        self.create_design("Овал зелёный", shape="овал", colors=["зелёный"])
        result = self.catalog.list_designs(shape=["миндаль", "квадрат"], color=["красный", "синий", "жёлтый"])
        self.assertEqual({item["title"] for item in result}, {"Миндаль красный", "Квадрат синий"})

    def test_multiple_values_keep_sections_independent(self):
        self.create_design("Подходит", shape="миндаль", colors=["красный"], decor=["стразы"])
        self.create_design("Без декора", shape="квадрат", colors=["синий"])
        self.create_design("Другой цвет", shape="овал", colors=["зелёный"], decor=["стразы"])
        result = self.catalog.list_designs(shape=["миндаль", "квадрат"], color=["красный", "синий"], decor=["стразы"])
        self.assertEqual([item["title"] for item in result], ["Подходит"])

    def test_filter_by_orthogonal_metadata(self):
        self.create_design("Декор", shape="овал", length="длинные", colors=["синий"], style="вечерний", decor=["стразы"], technique=["градиент"], design_types=["френч"])
        self.create_design("Другой", shape="овал", length="короткие", colors=["синий"], style="минимализм")
        result = self.catalog.list_designs(shape="овал", length="длинные", style="вечерний", decor="стразы", technique="градиент", design_type="френч")
        self.assertEqual([item["title"] for item in result], ["Декор"])

    def test_list_designs_page_returns_total_and_deterministic_slice(self):
        for index in range(5):
            self.create_design(f"Дизайн {index}", image_path=f"photos/{index}.jpg")
        page, total = self.catalog.list_designs_page(page=1, page_size=2)
        self.assertEqual(total, 5)
        self.assertEqual([item["title"] for item in page], ["Дизайн 2", "Дизайн 1"])

    def test_list_designs_page_can_use_a_stable_random_order(self):
        for index in range(8):
            self.create_design(f"Дизайн {index}", image_path=f"photos/{index}.jpg")
        first, total = self.catalog.list_designs_page(page=0, page_size=8, random_seed=11)
        repeated, repeated_total = self.catalog.list_designs_page(page=0, page_size=8, random_seed=11)
        other, _ = self.catalog.list_designs_page(page=0, page_size=8, random_seed=12)
        self.assertEqual(total, repeated_total)
        self.assertEqual([item["id"] for item in first], [item["id"] for item in repeated])
        self.assertNotEqual([item["id"] for item in first], [item["id"] for item in other])

    def test_materials_are_a_separate_filter_dimension(self):
        self.create_design("Материал", technique=["френч"], materials=["гель-лак"])
        self.create_design("Техника", technique=["омбре"], materials=["база"])
        options = self.catalog.filter_options()
        self.assertEqual(options["materials"], ["база", "гель-лак"])
        self.assertEqual([item["title"] for item in self.catalog.list_designs(material="гель-лак")], ["Материал"])

    def test_filter_options_are_unique_and_independent(self):
        self.create_design("Первый", shape="миндаль", colors=["красный", "белый"], decor=["стразы"], technique=["френч"])
        self.create_design("Второй", shape="квадрат", colors=["белый"], decor=["глиттер"], technique=["градиент"])
        options = self.catalog.filter_options()
        self.assertEqual(options["shape"], ["квадрат", "миндаль"])
        self.assertEqual(options["colors"], ["белый", "красный"])
        self.assertEqual(options["decor"], ["блёстки", "стразы"])
        self.assertEqual(options["technique"], ["градиент", "френч"])

    def test_favorites_are_per_user_and_toggle(self):
        design_id = self.create_design("Избранный")
        self.assertFalse(self.catalog.is_favorite(42, design_id))
        self.assertTrue(self.catalog.toggle_favorite(42, design_id))
        self.assertTrue(self.catalog.is_favorite(42, design_id))
        self.assertEqual(self.catalog.list_favorites(42)[0]["id"], design_id)
        self.assertFalse(self.catalog.toggle_favorite(42, design_id))
        self.assertEqual(self.catalog.list_favorites(42), [])

    def test_design_type_is_separate_from_style(self):
        design_id = self.create_design("Френч", shape="овал", length="средняя", colors=[], style="минимализм", technique=["френч"], design_types=["френч"])
        design = self.catalog.get_design(design_id)
        self.assertEqual(json.loads(design["design_types"]), ["френч"])


class CatalogIntegrityTests(unittest.TestCase):
    """F-N1-11: FK-каскады, чистка сирот и UNIQUE-индекс по image_path."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.database = Path(self.tmp.name) / "nails.db"
        self.catalog = Catalog(self.database)

    def tearDown(self):
        self.tmp.cleanup()

    def create_design(self, title="Карточка", image_path="photos/card.jpg", **changes):
        defaults = dict(description="Описание", shape="миндаль", length="средняя", colors=["розовый"], style="минимализм", decor=[], technique=[], status="опубликован", design_types=[])
        defaults.update(changes)
        return self.catalog.create_design(title=title, image_path=image_path, **defaults)

    def test_foreign_keys_are_enabled_and_favorites_cascade_with_the_design(self):
        with self.catalog._connection() as connection:
            self.assertEqual(connection.execute("PRAGMA foreign_keys").fetchone()[0], 1)
        design_id = self.create_design()
        self.catalog.toggle_favorite(42, design_id)
        self.assertTrue(self.catalog.delete_design(design_id))
        with self.catalog._connection() as connection:
            orphans = connection.execute("SELECT COUNT(*) FROM favorites WHERE design_id = ?", (design_id,)).fetchone()[0]
        self.assertEqual(orphans, 0)

    def test_orphan_favorites_are_cleaned_when_the_catalog_initializes(self):
        design_id = self.create_design()
        raw = sqlite3.connect(self.database)
        try:
            # Сирота создаётся в обход FK (как в старой схеме без PRAGMA foreign_keys).
            raw.execute("PRAGMA foreign_keys = OFF")
            raw.execute("INSERT INTO favorites (user_id, design_id) VALUES (42, ?)", (design_id + 1000,))
            raw.commit()
            self.assertEqual(raw.execute("SELECT COUNT(*) FROM favorites").fetchone()[0], 1)
        finally:
            raw.close()

        Catalog(self.database)  # повторная инициализация чистит сирот

        with self.catalog._connection() as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM favorites").fetchone()[0], 0)

    def test_image_path_is_unique(self):
        with self.catalog._connection() as connection:
            row = connection.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_designs_image_path_unique'"
            ).fetchone()
        self.assertIsNotNone(row)
        self.create_design("Первая", image_path="photos/dup.jpg")
        with self.assertRaises(sqlite3.IntegrityError):
            self.create_design("Вторая", image_path="photos/dup.jpg")

    def test_busy_timeout_is_thirty_seconds(self):
        with self.catalog._connection() as connection:
            self.assertEqual(connection.execute("PRAGMA busy_timeout").fetchone()[0], 30000)


class SharedConnectionTimeoutTests(unittest.TestCase):
    """F-N1-16: единый busy_timeout=30000 в общем хелпере app/db.py."""

    def test_sqlite_connection_sets_thirty_second_busy_timeout(self):
        from app.db import sqlite_connection

        with tempfile.TemporaryDirectory() as directory:
            with sqlite_connection(Path(directory) / "nails.db") as connection:
                self.assertEqual(connection.execute("PRAGMA busy_timeout").fetchone()[0], 30000)


if __name__ == "__main__":
    unittest.main()
