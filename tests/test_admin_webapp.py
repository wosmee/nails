import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class AdminWebAppBuildTests(unittest.TestCase):
    def test_admin_webapp_has_owner_guard_and_five_sections(self):
        page = (ROOT / "admin-webapp" / "index.html").read_text(encoding="utf-8")
        script = (ROOT / "admin-webapp" / "app.js").read_text(encoding="utf-8")
        self.assertIn('data-section="overview"', page)
        self.assertIn('data-section="catalog"', page)
        self.assertIn('data-section="masters"', page)
        self.assertIn('data-section="users"', page)
        self.assertIn('data-section="payments"', page)
        self.assertNotIn('https://t.me/NailMoodBot', page)
        self.assertIn('cardSearch', page)
        self.assertIn('deleteCard', script)
        self.assertIn('/admin/overview', script)
        self.assertIn('userSearch', page)
        self.assertIn('https://t.me/', script)
        self.assertIn('filterUsers', script)
        self.assertIn('disableVerticalSwipes', script)
        self.assertIn('Доступ запрещён', script)
        styles = (ROOT / "admin-webapp" / "styles.css").read_text(encoding="utf-8")
        self.assertIn('.denied[hidden]{display:none}', styles)


if __name__ == "__main__":
    unittest.main()
