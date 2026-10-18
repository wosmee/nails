"""Stars-биллинг снят: доступ к генерациям проверяется на сайте (F-024/F-025/F-N1-04)."""

import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from app import bot
from app.bot import callbacks, generation_keyboard, grant_package_command


def make_callback_update(data):
    query = SimpleNamespace(
        answer=AsyncMock(),
        data=data,
        edit_message_text=AsyncMock(),
        message=SimpleNamespace(photo=None, reply_markup=None, reply_invoice=AsyncMock(), delete=AsyncMock()),
    )
    return SimpleNamespace(callback_query=query, effective_user=SimpleNamespace(id=42, username="owner"), message=None)


class GenerationGateTests(unittest.TestCase):
    def test_keyboard_shows_generate_button_when_remote_access_granted(self):
        callbacks = [button.callback_data for row in generation_keyboard(True).inline_keyboard for button in row]
        self.assertIn("generate:run", callbacks)

    def test_keyboard_hides_generate_button_when_remote_access_denied(self):
        callbacks = [button.callback_data for row in generation_keyboard(False).inline_keyboard for button in row]
        self.assertNotIn("generate:run", callbacks)

    def test_reference_flow_gate_follows_remote_availability(self):
        with patch("app.bot.remote_billing", return_value=Mock(available=Mock(return_value=True))):
            self.assertTrue(asyncio.run(bot.website_generation_access(42)))

    def test_reference_flow_gate_is_closed_when_worker_fails(self):
        failing = Mock(available=Mock(side_effect=RuntimeError("worker down")))
        with patch("app.bot.remote_billing", return_value=failing):
            self.assertFalse(asyncio.run(bot.website_generation_access(42)))

    def test_reference_flow_gate_is_closed_without_secret(self):
        with patch("app.bot.remote_billing", return_value=None):
            self.assertFalse(asyncio.run(bot.website_generation_access(42)))


class StarsCallbacksRemovedTests(unittest.TestCase):
    def test_billing_buy_callback_no_longer_creates_invoice(self):
        update = make_callback_update("billing:buy:package:Старт")
        context = SimpleNamespace(user_data={}, bot_data={}, application=SimpleNamespace(create_task=Mock()), bot=Mock())
        with patch("app.bot.begin_generation", new=AsyncMock()) as begin_generation:
            asyncio.run(callbacks(update, context))

        update.callback_query.message.reply_invoice.assert_not_awaited()
        begin_generation.assert_not_awaited()
        update.callback_query.answer.assert_awaited_once_with()

    def test_billing_trial_callback_no_longer_grants_local_trial(self):
        update = make_callback_update("billing:trial")
        context = SimpleNamespace(user_data={}, bot_data={}, application=SimpleNamespace(create_task=Mock()), bot=Mock())
        with patch("app.bot.begin_generation", new=AsyncMock()) as begin_generation, patch("app.bot.billing") as billing:
            asyncio.run(callbacks(update, context))

        billing.return_value.ensure_trial.assert_not_called()
        begin_generation.assert_not_awaited()


class GrantPackageCommandTests(unittest.IsolatedAsyncioTestCase):
    def make_update(self):
        return SimpleNamespace(
            message=SimpleNamespace(reply_text=AsyncMock()),
            effective_user=SimpleNamespace(id=99),
        )

    def make_context(self, args):
        return SimpleNamespace(args=args, bot=SimpleNamespace(send_message=AsyncMock()))

    async def test_owner_grant_goes_through_website_grant_manual(self):
        update, context = self.make_update(), self.make_context(["202", "Любитель"])
        remote = Mock()
        with patch("app.bot.user_role", return_value="владелец"), patch("app.bot.remote_billing", return_value=remote):
            await grant_package_command(update, context)

        remote.grant_manual.assert_called_once_with(99, 202, "package-fan")
        self.assertIn("выдан пакет «Любитель»", update.message.reply_text.await_args.args[0])
        context.bot.send_message.assert_awaited_once()

    async def test_starter_package_maps_to_worker_product_id(self):
        update, context = self.make_update(), self.make_context(["202", "Старт"])
        remote = Mock()
        with patch("app.bot.user_role", return_value="владелец"), patch("app.bot.remote_billing", return_value=remote):
            await grant_package_command(update, context)

        remote.grant_manual.assert_called_once_with(99, 202, "package-starter")

    async def test_unknown_package_name_shows_format_hint(self):
        update, context = self.make_update(), self.make_context(["202", "Пробный"])
        remote = Mock()
        with patch("app.bot.user_role", return_value="владелец"), patch("app.bot.remote_billing", return_value=remote):
            await grant_package_command(update, context)

        remote.grant_manual.assert_not_called()
        hint = update.message.reply_text.await_args.args[0]
        self.assertIn("Формат:", hint)
        self.assertIn("Старт", hint)
        self.assertIn("Любитель", hint)

    async def test_worker_failure_is_reported_and_notified_user_is_not_spammed(self):
        update, context = self.make_update(), self.make_context(["202", "Старт"])
        remote = Mock(grant_manual=Mock(side_effect=RuntimeError("worker down")))
        with patch("app.bot.user_role", return_value="владелец"), patch("app.bot.remote_billing", return_value=remote):
            await grant_package_command(update, context)

        self.assertIn("сайт недоступен", update.message.reply_text.await_args.args[0])
        context.bot.send_message.assert_not_awaited()

    async def test_non_owner_is_refused(self):
        update, context = self.make_update(), self.make_context(["202", "Старт"])
        with patch("app.bot.user_role", return_value="пользователь без подписки"):
            await grant_package_command(update, context)

        self.assertEqual(update.message.reply_text.await_args.args[0], "Выдавать пакеты может только владелец.")


if __name__ == "__main__":
    unittest.main()
