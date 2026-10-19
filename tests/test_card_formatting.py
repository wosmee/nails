import json
import re
import unittest

from app.bot import CAPTION_LIMIT, caption_for, format_design, md_escape, truncate_caption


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


class CaptionLimitTests(unittest.TestCase):
    """F-N1-07: caption фото ограничен 1024 символами Telegram; длинное описание не должно ломать показ."""

    def design(self, description):
        return {
            "id": 5, "title": "Дизайн", "description": description,
            "shape": "миндаль", "length": "средние", "colors": json.dumps(["розовый"]),
            "style": "нежный", "decor": json.dumps([]),
            "technique": json.dumps([]), "design_types": json.dumps([]),
        }

    def test_long_description_caption_stays_within_the_telegram_limit(self):
        item = self.design("о" * 1520)
        self.assertGreater(len(format_design(item)), CAPTION_LIMIT)
        self.assertLessEqual(len(caption_for(item)), CAPTION_LIMIT)

    def test_short_description_caption_is_unchanged(self):
        item = self.design("Короткое описание")
        self.assertEqual(caption_for(item), format_design(item))

    def test_truncation_marks_the_cut_and_keeps_markdown_balanced(self):
        caption = truncate_caption("*заголовок* и " + "т" * 2000)
        self.assertLessEqual(len(caption), CAPTION_LIMIT)
        self.assertTrue(caption.endswith("…"))
        for char in ("*", "_", "`"):
            unescaped = len(re.findall(rf"(?<!\\){re.escape(char)}", caption))
            self.assertEqual(unescaped % 2, 0, f"незакрытая MARKDOWN-разметка по {char}")

    def test_truncate_keeps_text_that_already_fits(self):
        self.assertEqual(truncate_caption("коротко", CAPTION_LIMIT), "коротко")


class MarkdownEscapingTests(unittest.TestCase):
    """F-N1-09: style/shape/length подставляются в MARKDOWN и обязаны экранироваться."""

    def design(self, style, shape, length):
        return {
            "id": 6, "title": "Дизайн", "description": "Описание",
            "shape": shape, "length": length, "colors": json.dumps([]),
            "style": style, "decor": json.dumps([]),
            "technique": json.dumps([]), "design_types": json.dumps([]),
        }

    def test_style_with_markdown_injection_is_escaped_in_the_card(self):
        card = format_design(self.design("_инъекция_ *жирный*", "миндаль", "средние"))
        self.assertIn(f"_Стиль: {md_escape('_инъекция_ *жирный*')}_", card)
        self.assertIn("\\_инъекция\\_", card)
        self.assertIn("\\*жирный\\*", card)

    def test_shape_and_length_with_markdown_injection_are_escaped(self):
        card = format_design(self.design("нежный", "миндаль_ломаный", "средние*длинные"))
        self.assertIn(md_escape("миндаль_ломаный".title()), card)
        self.assertIn(md_escape("средние*длинные".title()), card)
        self.assertNotIn("*Средние*Длинные*", card)


if __name__ == "__main__":
    unittest.main()
