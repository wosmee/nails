import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from app.billing import GenerationLedger, PACKAGES, SUBSCRIPTIONS
from app import bot


class BillingTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.ledger = GenerationLedger(Path(self.temp.name) / "nails.db")
        self.now = datetime(2026, 8, 16, 12, tzinfo=timezone.utc)

    def tearDown(self):
        self.temp.cleanup()

    def test_catalog_prices_match_agreed_tariffs(self):
        self.assertEqual(PACKAGES["Старт"], {"generations": 5, "stars": 35, "master_stars": 20})
        self.assertEqual(SUBSCRIPTIONS["Premium"]["daily_generations"], 11)
        self.assertEqual(SUBSCRIPTIONS["Premium"]["stars"], 259)
        self.assertEqual(SUBSCRIPTIONS["Pro"]["master_stars"], 149)

    def test_package_expires_after_72_hours(self):
        self.ledger.grant_package(7, "Любитель", now=self.now)
        self.assertEqual(self.ledger.available(7, now=self.now + timedelta(hours=71)), 10)
        self.assertEqual(self.ledger.available(7, now=self.now + timedelta(hours=72)), 0)

    def test_trial_package_is_granted_only_once_after_explicit_claim(self):
        self.assertEqual(self.ledger.available(7, now=self.now), 0)
        self.assertTrue(self.ledger.ensure_trial(7, now=self.now))
        self.assertFalse(self.ledger.ensure_trial(7, now=self.now))
        self.assertEqual(self.ledger.available(7, now=self.now), 2)

    def test_pending_orders_can_be_cancelled(self):
        order = self.ledger.create_order(7, "package", "Старт")

        self.assertTrue(self.ledger.cancel_order(order["payload"], 7))
        self.assertEqual(self.ledger.order_for_payload(order["payload"])["status"], "cancelled")
        self.assertFalse(self.ledger.cancel_order(order["payload"], 7))
        with self.assertRaises(ValueError):
            self.ledger.complete_order(order["payload"], "charge-1", now=self.now)

    def test_package_is_always_consumed_before_subscription(self):
        self.ledger.grant_package(7, "Старт", now=self.now)
        self.ledger.grant_subscription(7, "Start", now=self.now)
        first = self.ledger.consume(7, now=self.now)
        self.assertEqual(self.ledger.source_for(first), "package")
        for index in range(1, 5):
            token = self.ledger.consume(7, now=self.now + timedelta(seconds=index))
            self.assertEqual(self.ledger.source_for(token), "package")
        subscription_token = self.ledger.consume(7, now=self.now + timedelta(seconds=5))
        self.assertEqual(self.ledger.source_for(subscription_token), "subscription")

    def test_daily_subscription_allowance_expires_after_packages_are_exhausted(self):
        self.ledger.grant_package(7, "Старт", now=self.now)
        self.ledger.grant_subscription(7, "Start", now=self.now)
        for index in range(5):
            token = self.ledger.consume(7, now=self.now + timedelta(seconds=index))
            self.assertEqual(self.ledger.source_for(token), "package")
        for index in range(5, 10):
            token = self.ledger.consume(7, now=self.now + timedelta(seconds=index))
            self.assertEqual(self.ledger.source_for(token), "subscription")
        self.assertEqual(self.ledger.available(7, now=self.now), 0)
        self.assertEqual(self.ledger.available(7, now=self.now + timedelta(days=1)), 5)

    def test_failed_generation_refund_restores_consumed_entitlement(self):
        self.ledger.grant_package(7, "Старт", now=self.now)
        token = self.ledger.consume(7, now=self.now)
        self.ledger.refund_consumption(token, now=self.now)
        self.assertEqual(self.ledger.available(7, now=self.now), 5)

    def test_generation_requests_cannot_be_started_more_than_once_per_second(self):
        self.ledger.grant_package(7, "Старт", now=self.now)
        self.ledger.consume(7, now=self.now)
        with self.assertRaises(ValueError):
            self.ledger.consume(7, now=self.now + timedelta(milliseconds=500))

    def test_subscription_refund_is_allowed_once_with_no_usage_and_rounds_down(self):
        self.ledger.grant_subscription(7, "Start", now=self.now)
        self.assertEqual(self.ledger.refund_subscription(7, now=self.now + timedelta(hours=23)), 134)
        with self.assertRaises(ValueError):
            self.ledger.refund_subscription(7, now=self.now + timedelta(hours=23))

    def test_subscription_refund_is_blocked_after_usage_or_24_hours(self):
        self.ledger.grant_subscription(7, "Pro", now=self.now)
        self.ledger.consume(7, now=self.now)
        with self.assertRaises(ValueError):
            self.ledger.refund_subscription(7, now=self.now + timedelta(hours=1))

    def test_discounted_price_and_paid_order_are_idempotent(self):
        self.assertEqual(self.ledger.price("package", "Старт", discounted=False), 35)
        self.assertEqual(self.ledger.price("package", "Старт", discounted=True), 20)
        order = self.ledger.create_order(7, "package", "Старт", discounted=True)
        completed, applied = self.ledger.complete_order(order["payload"], "charge-1", now=self.now)
        self.assertTrue(applied)
        self.assertEqual(completed["stars"], 20)
        self.assertEqual(self.ledger.available(7, now=self.now), 5)
        _, applied_again = self.ledger.complete_order(order["payload"], "charge-1", now=self.now)
        self.assertFalse(applied_again)
        self.assertEqual(self.ledger.available(7, now=self.now), 5)

    def test_order_rejects_unknown_or_free_product(self):
        with self.assertRaises(ValueError):
            self.ledger.create_order(7, "package", "Нет такого")

    def test_purchase_keyboard_links_to_the_guide(self):
        with patch.object(bot, "access") as mocked_access:
            mocked_access.return_value.has_discount.return_value = False
            keyboard = bot.billing_keyboard("package", 7)

        guide_buttons = [button for row in keyboard.inline_keyboard for button in row if button.url == bot.BILLING_GUIDE_URL]
        self.assertEqual(len(guide_buttons), 1)
        self.assertEqual(guide_buttons[0].text, "ℹ️ Подробнее о пакетах и подписках")

    def test_generation_keyboard_offers_access_options_and_trial_once(self):
        keyboard = bot.generation_keyboard(can_generate=False, trial_available=True)
        labels = [button.text for row in keyboard.inline_keyboard for button in row]

        self.assertIn("📦 Купить пакет", labels)
        self.assertIn("📅 Купить подписку", labels)
        self.assertIn("🎁 Пробный пакет · 2 генерации", labels)
        self.assertNotIn("✨ Создать 3 AI-идеи", labels)


if __name__ == "__main__":
    unittest.main()