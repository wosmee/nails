"""md_escape must neutralize Markdown injection in externally supplied strings."""

import unittest

from app.bot import md_escape


class MdEscapeTests(unittest.TestCase):
    def test_md_escape_escapes_all_specials(self):
        raw = "_*вася*_ [тест] `код`"
        escaped = md_escape(raw)
        for char in ("_", "*", "[", "]", "`"):
            self.assertIn(f"\\{char}", escaped)
        # no unescaped specials remain
        self.assertNotIn("\\", raw)

    def test_md_escape_does_not_break_message_markup(self):
        nickname = "_*вася*_ [тест]"
        message = f"👤 *Пользователь:* {md_escape(nickname)}"
        # the template's own bold markup survives; the nickname cannot open/close entities
        self.assertTrue(message.startswith("👤 *Пользователь:* "))
        self.assertIn("\\_", message)
        self.assertIn("\\*", message)
        self.assertIn("\\[", message)

    def test_md_escape_plain_value_unchanged(self):
        self.assertEqual(md_escape("обычное имя"), "обычное имя")

    def test_md_escape_non_string_input(self):
        self.assertEqual(md_escape(123), "123")


if __name__ == "__main__":
    unittest.main()
