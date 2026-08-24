import json
import unittest

from app.bot import format_design


class CatalogCardFormattingTests(unittest.TestCase):
    def test_card_uses_bold_heading_and_italic_secondary_metadata(self):
        item = {
            "title": "Нюдовый френч", "description": "Спокойный вариант на каждый день.",
            "shape": "миндаль", "length": "средние", "colors": json.dumps(["молочный", "бежевый"]),
            "style": "нежный", "decor": json.dumps(["тонкие линии"]),
            "technique": json.dumps(["френч"]), "design_types": json.dumps(["французский маникюр"]),
        }
        card = format_design(item)
        self.assertIn("*Нюдовый френч*", card)
        self.assertIn("*Миндаль · Средние*", card)
        self.assertIn("_Цвета: молочный, бежевый_", card)
        self.assertIn("_Техника: френч_", card)
        self.assertIn("💅", card)
        self.assertIn("🎨", card)


if __name__ == "__main__":
    unittest.main()
