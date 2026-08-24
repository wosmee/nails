import asyncio
import unittest

from app.technical_notifications import technical_failure_text


class TechnicalNotificationTests(unittest.TestCase):
    def test_failure_text_has_operation_id_without_error_contents(self):
        text = technical_failure_text(
            "ai_generation",
            "f3da02a36a1243c98a4b4d20d4b14620",
            RuntimeError("sk-secret-token and C:/photos/customer.jpg"),
        )

        self.assertIn("ai_generation", text)
        self.assertIn("f3da02a36a1243c98a4b4d20d4b14620", text)
        self.assertIn("RuntimeError", text)
        self.assertNotIn("sk-secret-token", text)
        self.assertNotIn("customer.jpg", text)


if __name__ == "__main__":
    unittest.main()