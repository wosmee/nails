import json
import tempfile
import unittest
from pathlib import Path

from app.bot import (AI_PROGRESS_MESSAGES, EDITOR_FIELDS, _format_reanalysis_preview, card_management_keyboard,
                     catalog_keyboard, command_menu, editor_keyboard, editor_value, filters_keyboard, format_design,
                     generation_keyboard, menu_keyboard, menu_text, news_keyboard, news_text, options_keyboard,
                     parse_editor_value, reanalyze_review_keyboard, welcome_text)
from app.catalog import Catalog


class CatalogKeyboardTests(unittest.TestCase):
    def test_admin_menu_has_card_search_and_card_actions_have_id(self):
        labels = [button.text for row in menu_keyboard(is_admin=True).inline_keyboard for button in row]
        self.assertIn("🔎 Поиск карточки", labels)
        callbacks = [button.callback_data for row in card_management_keyboard(17).inline_keyboard for button in row]
        self.assertIn("card:edit:17", callbacks)
        self.assertIn("card:delete:17", callbacks)
        self.assertIn("card:publish:17", callbacks)

    def test_step_by_step_editor_shows_each_card_field_and_navigation(self):
        keyboard = editor_keyboard(17, step=0)
        labels = [button.text for row in keyboard.inline_keyboard for button in row]
        callbacks = [button.callback_data for row in keyboard.inline_keyboard for button in row]
        self.assertIn("✏️ Название", labels)
        self.assertIn("Далее ▶️", labels)
        self.assertIn("card:editfield:17:0", callbacks)
        self.assertIn("card:editnext:17:1", callbacks)
        self.assertIn("card:editcancel:17", callbacks)

    def test_step_by_step_editor_parses_tag_lists_and_empty_marker(self):
        self.assertEqual(parse_editor_value("colors", "Молочный, золотой"), ["Молочный", "золотой"])
        self.assertEqual(parse_editor_value("decor", "нет"), [])
        self.assertEqual(parse_editor_value("title", "  Новое название  "), "Новое название")
    def test_menu_copy_has_visual_identity(self):
        self.assertIn("NailMood", welcome_text())
        self.assertIn("🌸", menu_text())

    def test_users_see_bot_hours_and_round_the_clock_website_access(self):
        for text in (welcome_text(), menu_text()):
            self.assertIn("Telegram-бот", text)
            self.assertIn("с 14:30 до 00:00", text)
            self.assertIn("по Москве", text)
            self.assertIn("Сайт доступен круглосуточно", text)

    def test_ai_progress_messages_cover_markup_and_generation(self):
        self.assertIn("размечает", AI_PROGRESS_MESSAGES["markup"])
        self.assertIn("создаёт", AI_PROGRESS_MESSAGES["generation"])

    def test_card_keyboard_keeps_navigation_and_favorite_together(self):
        keyboard = catalog_keyboard(page=1, total=3, filters={"color": "розовый"}, design_id=17, favorite=False)
        labels = [button.text for row in keyboard.inline_keyboard for button in row]
        self.assertIn("◀️ Назад", labels)
        self.assertIn("Вперёд ▶️", labels)
        self.assertIn("⭐ В избранное", labels)
        self.assertIn("🔎 Фильтры •", labels)

    def test_filter_option_buttons_toggle_and_menu_lists_all_selected(self):
        options = options_keyboard("color", ["красный", "синий"], selected=["синий"])
        option_labels = [button.text for row in options.inline_keyboard for button in row]
        self.assertIn("красный", option_labels)
        self.assertIn("✅ синий", option_labels)
        menu = filters_keyboard({"shape": ["миндаль", "квадрат"], "color": ["красный", "синий"]})
        menu_labels = [button.text for row in menu.inline_keyboard for button in row]
        self.assertIn("Форма: миндаль, квадрат", menu_labels)
        self.assertIn("Цвет: красный, синий", menu_labels)

    def test_filter_clear_button_is_present_only_when_filters_are_selected(self):
        selected = [button.callback_data for row in filters_keyboard({"shape": ["миндаль"]}).inline_keyboard for button in row]
        cleared = [button.callback_data for row in filters_keyboard({}).inline_keyboard for button in row]
        self.assertIn("filterclear", selected)
        self.assertNotIn("filterclear", cleared)
        self.assertIn("catalog:0", cleared)

    def test_generation_keyboard_hides_bot_purchase_actions_when_access_is_missing(self):
        locked = generation_keyboard(False, trial_available=False)
        unlocked = generation_keyboard(True, trial_available=False)
        locked_callbacks = [button.callback_data for row in locked.inline_keyboard for button in row]
        unlocked_callbacks = [button.callback_data for row in unlocked.inline_keyboard for button in row]
        self.assertNotIn("generate:run", locked_callbacks)
        self.assertIn("generate:run", unlocked_callbacks)
        self.assertFalse(any(callback.startswith("billing:") for callback in locked_callbacks))

        keyboard = reanalyze_review_keyboard(17, 2)
        callbacks = [button.callback_data for row in keyboard.inline_keyboard for button in row]
        self.assertIn("reanalyze:apply:17:2", callbacks)
        self.assertIn("reanalyze:discard:17:2", callbacks)
        card = {"title": "Было", "shape": "квадрат", "length": "средние", "colors": ["чёрный"], "style": "минимализм", "decor": [], "materials": [], "technique": ["френч"], "design_types": ["френч"]}
        proposed = {**card, "title": "Стало", "shape": "овал"}
        preview = _format_reanalysis_preview(card, proposed)
        self.assertIn("Было", preview)
        self.assertIn("Стало", preview)
        self.assertIn("Форма", preview)

    def test_reanalyze_action_is_available_only_to_owner(self):
        owner = catalog_keyboard(page=0, total=1, filters={}, design_id=17, favorite=False, role="владелец")
        user = catalog_keyboard(page=0, total=1, filters={}, design_id=17, favorite=False, role="пользователь без подписки")
        owner_callbacks = [button.callback_data for row in owner.inline_keyboard for button in row]
        user_callbacks = [button.callback_data for row in user.inline_keyboard for button in row]
        self.assertIn("reanalyze:17:0", owner_callbacks)
        self.assertNotIn("reanalyze:17:0", user_callbacks)

    def test_low_confidence_card_shows_owner_review_notice(self):
        card = {"title": "Дизайн", "description": "Описание", "shape": "овал", "length": "средние", "colors": "[]", "style": "нежный", "decor": "[]", "technique": "[]", "design_types": "[]", "ai_review_status": "нужна проверка"}
        self.assertIn("нужна ручная проверка", format_design(card))

    def test_main_menu_does_not_show_upload_action_to_regular_users(self):
        keyboard = menu_keyboard(is_admin=False)
        labels = [button.text for row in keyboard.inline_keyboard for button in row]
        self.assertNotIn("📥 Добавить фото", labels)

    def test_main_menu_shows_upload_action_to_admin(self):
        keyboard = menu_keyboard(is_admin=True)
        labels = [button.text for row in keyboard.inline_keyboard for button in row]
        self.assertIn("📥 Добавить фото", labels)

    def test_news_announcement_has_channel_link(self):
        self.assertIn("Новости NailMood", news_text())
        button = news_keyboard().inline_keyboard[0][0]
        self.assertEqual(button.url, "https://t.me/nailbotnews")

    def test_command_menu_lists_all_public_navigation_sections(self):
        commands = dict(command_menu(is_admin=False))
        self.assertEqual(
            commands,
            {
                "menu": "главное меню",
                "catalog": "открыть каталог",
                "ideas": "сгенерировать AI-идеи",
                "favorites": "открыть избранное",
                "support": "написать в поддержку",
            },
        )

    def test_command_menu_lists_upload_only_for_admin(self):
        commands = dict(command_menu(is_admin=True))
        self.assertIn("upload", commands)
        self.assertEqual(commands["upload"], "добавить фото в каталог")

    def test_first_start_log_formats_utc_time_in_moscow_timezone(self):
        from app.bot import format_first_start_log

        text = format_first_start_log([{
            "user_id": 202,
            "username": "nails_user",
            "display_name": "Анна",
            "started_at": "2026-08-19 12:34:56",
        }])

        self.assertIn("@nails_user", text)
        self.assertIn("Анна", text)
        self.assertIn("202", text)
        self.assertIn("2026-08-19 15:34:56", text)


class CardEditorAgainstCatalogTests(unittest.TestCase):
    """Шаг редактора обязан совпадать с колонкой каталога.

    Расхождение имён даёт два молчаливых дефекта: чтение значения падает с KeyError,
    а сохранение проходит впустую — бот отвечает «обновлено», база остаётся прежней.
    """

    SAMPLES = {
        "title": "Новое название",
        "description": "Новое описание",
        "shape": "овал",
        "length": "длинные",
        "colors": ["чёрный"],
        "style": "яркий",
        "decor": ["банты"],
        "materials": ["гель-лак"],
        "technique": ["френч"],
        "design_types": ["френч"],
    }
    LIST_FIELDS = {"colors", "decor", "materials", "technique", "design_types"}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.catalog = Catalog(Path(self.tmp.name) / "nails.db")

    def tearDown(self):
        self.tmp.cleanup()

    def create_design(self):
        return self.catalog.create_design(
            title="Дизайн", description="Описание", shape="миндаль", length="средние", colors=["розовый"],
            style="минимализм", decor=[], technique=[], image_path="photos/design.jpg", design_types=[], materials=[],
        )

    def test_editor_steps_match_catalog_columns(self):
        self.assertEqual({field for field, _, _ in EDITOR_FIELDS}, set(self.SAMPLES))

    def test_every_editor_step_shows_and_saves_its_value(self):
        design_id = self.create_design()
        for step, (field, _label, _prompt) in enumerate(EDITOR_FIELDS):
            with self.subTest(step=step, field=field):
                card = self.catalog.get_design(design_id)
                self.assertIn(field, card.keys())
                self.assertIsInstance(editor_value(card, field), str)
                value = parse_editor_value(field, ", ".join(self.SAMPLES[field]) if field in self.LIST_FIELDS else self.SAMPLES[field])
                self.catalog.update_design(design_id, {field: value}, editor_id=1, reason="тест редактора")
                stored = self.catalog.get_design(design_id)[field]
                self.assertEqual(json.loads(stored) if field in self.LIST_FIELDS else stored, self.SAMPLES[field])

    def test_reanalysis_preview_shows_only_changed_materials(self):
        card = {"title": "Дизайн", "shape": "овал", "length": "средние", "colors": ["чёрный"], "style": "яркий",
                "decor": [], "materials": ["гель-лак"], "technique": [], "design_types": []}
        self.assertNotIn("Материал / основа", _format_reanalysis_preview(card, dict(card)))
        changed = _format_reanalysis_preview(card, {**card, "materials": ["акрил"]})
        self.assertIn("Материал / основа", changed)
        self.assertIn("гель-лак → акрил", changed)


if __name__ == "__main__":
    unittest.main()
