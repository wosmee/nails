from __future__ import annotations

import asyncio
import os
import subprocess
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from app.catalog_site import publish_catalog
from app.bot import publish_website_catalog, receive_upload


class CatalogSitePublishTests(unittest.TestCase):
    def test_rebuilds_catalog_then_deploys_worker_assets(self):
        runner = Mock(return_value=subprocess.CompletedProcess([], 0, stdout="ok", stderr=""))

        publish_catalog(Path("E:/nails"), runner=runner)

        python = str(Path("E:/nails") / ".venv311" / "Scripts" / "python.exe")
        root = Path("E:/nails")
        self.assertEqual(
            runner.call_args_list,
            [
                (([python, "web-catalog/build_catalog.py"],), {"cwd": root, "capture_output": True, "text": True, "check": True}),
                ((["npx.cmd" if os.name == "nt" else "npx", "wrangler", "deploy", "--config", "wrangler-site.toml"],), {"cwd": root / "web-catalog", "capture_output": True, "text": True, "check": True}),
            ],
        )

    def test_bot_publishes_catalog_off_the_event_loop(self):
        with patch("app.bot.publish_catalog", return_value="deployed") as publish, patch("app.bot.asyncio.to_thread", new=AsyncMock()) as to_thread:
            asyncio.run(publish_website_catalog())

        to_thread.assert_awaited_once_with(publish)

    def test_failed_catalog_publish_notifies_owner_with_operation_id(self):
        failure = RuntimeError("deployment failed")
        with patch("app.bot.publish_catalog", side_effect=failure), patch("app.bot.notify_owner_of_technical_failure", new=AsyncMock()) as notify:
            asyncio.run(publish_website_catalog())

        operation, operation_id, error = notify.await_args.args
        self.assertEqual(operation, "site_publish")
        self.assertEqual(error, failure)
        self.assertRegex(operation_id, r"^[0-9a-f]{32}$")

    def test_successful_catalog_change_schedules_background_publish(self):
        from app.bot import schedule_catalog_publish

        def close(coroutine):
            coroutine.close()

        application = type("Application", (), {"bot_data": {}, "create_task": Mock(side_effect=close)})()
        context = type("Context", (), {"application": application})()
        schedule_catalog_publish(context)

        application.create_task.assert_called_once()
        self.assertTrue(application.bot_data["catalog_publish_scheduled"])

    def test_retries_cloudflare_deploy_once_and_succeeds(self):
        build_ok = subprocess.CompletedProcess([], 0, stdout="built", stderr="")
        deploy_failed = subprocess.CalledProcessError(1, ["wrangler"], output="partial", stderr="CF error 8000066")
        deploy_ok = subprocess.CompletedProcess([], 0, stdout="deployed", stderr="")

        runner = Mock(side_effect=[build_ok, deploy_failed, deploy_ok])

        result = publish_catalog(Path("E:/nails"), runner=runner)

        self.assertEqual(result, "deployed")
        self.assertEqual(runner.call_count, 3)

    def test_deploy_error_message_carries_cloudflare_details_after_final_attempt(self):
        build_ok = subprocess.CompletedProcess([], 0, stdout="built", stderr="")
        deploy_failed = subprocess.CalledProcessError(1, ["wrangler"], output="", stderr="A hanging asynchronous signal occurred.")

        runner = Mock(side_effect=[build_ok, deploy_failed, deploy_failed])

        with self.assertRaisesRegex(RuntimeError, "hanging asynchronous signal"):
            publish_catalog(Path("E:/nails"), runner=runner)

        self.assertEqual(runner.call_count, 3)


class MasterWorkSiteSyncTests(unittest.TestCase):
    @staticmethod
    def make_update(data):
        query = SimpleNamespace(answer=AsyncMock(), data=data, message=SimpleNamespace(reply_markup=None))
        return SimpleNamespace(callback_query=query, effective_user=SimpleNamespace(id=202, username="master"))

    @staticmethod
    def make_context(user_data=None):
        return SimpleNamespace(user_data=user_data or {}, bot_data={}, application=SimpleNamespace(create_task=Mock()))

    def test_discarding_master_work_schedules_site_publish(self):
        from app.bot import callbacks

        update = self.make_update("mastercard:discard:9")
        context = self.make_context()
        card = {"id": 9, "creator_id": 202, "status": "черновик"}
        with (
            patch("app.bot.catalog") as catalog,
            patch("app.bot.schedule_catalog_publish") as schedule,
            patch("app.bot._replace_with_text", new=AsyncMock()),
            patch("app.bot.user_role", return_value="мастер"),
            patch("app.bot.menu_keyboard"),
        ):
            catalog.return_value.get_design.return_value = card
            asyncio.run(callbacks(update, context))

        schedule.assert_called_once_with(context)

    def test_finishing_step_editing_with_changes_schedules_site_publish(self):
        from app.bot import callbacks

        update = self.make_update("card:editdone:9")
        context = self.make_context({"card_edit_field": {"design_id": 9, "step": 0}, "card_edit_dirty": True})
        with (
            patch("app.bot.access") as access,
            patch("app.bot.catalog") as catalog,
            patch("app.bot.schedule_catalog_publish") as schedule,
            patch("app.bot._replace_with_text", new=AsyncMock()),
            patch("app.bot.user_role", return_value="владелец"),
        ):
            access.return_value.has_permission.return_value = True
            catalog.return_value.get_design.return_value = {"id": 9, "status": "опубликован"}
            asyncio.run(callbacks(update, context))

        schedule.assert_called_once_with(context)
        self.assertNotIn("card_edit_dirty", context.user_data)

    def test_finishing_step_editing_without_changes_skips_site_publish(self):
        from app.bot import callbacks

        update = self.make_update("card:editdone:9")
        context = self.make_context({})
        with (
            patch("app.bot.access") as access,
            patch("app.bot.catalog") as catalog,
            patch("app.bot.schedule_catalog_publish") as schedule,
            patch("app.bot._replace_with_text", new=AsyncMock()),
            patch("app.bot.user_role", return_value="владелец"),
        ):
            access.return_value.has_permission.return_value = True
            catalog.return_value.get_design.return_value = {"id": 9, "status": "опубликован"}
            asyncio.run(callbacks(update, context))

        schedule.assert_not_called()

    def test_uploaded_public_card_schedules_site_publish(self):
        class TelegramFile:
            async def download_to_drive(self, custom_path):
                Path(custom_path).write_bytes(b"photo")

        photo = SimpleNamespace(file_id="photo-id", get_file=AsyncMock(return_value=TelegramFile()))
        message = SimpleNamespace(photo=[photo], reply_text=AsyncMock())
        update = SimpleNamespace(effective_user=SimpleNamespace(id=42, username="owner"), message=message)
        context = SimpleNamespace(user_data={"upload_active": True, "upload_catalog_kind": "общий", "upload_count": 0})
        card = {"id": 9, "title": "Тест", "description": "Описание"}
        result = SimpleNamespace(duplicates=0, rejected=0, failed=0)

        with (
            patch("app.bot.is_admin", return_value=True),
            patch("app.bot.import_photo", return_value=result),
            patch("app.bot.catalog") as catalog,
            patch("app.bot.VisionAnalyzer"),
            patch("app.bot.schedule_catalog_publish") as schedule,
        ):
            catalog.return_value.get_design_by_image_path.return_value = card
            asyncio.run(receive_upload(update, context))

        schedule.assert_called_once_with(context)

    def test_ai_rejected_upload_explains_itself_removes_the_file_and_keeps_the_counter(self):
        import tempfile

        downloaded: list[Path] = []

        class TelegramFile:
            async def download_to_drive(self, custom_path):
                Path(custom_path).write_bytes(b"not-a-manicure")
                downloaded.append(Path(custom_path))

        photo = SimpleNamespace(file_id="photo-id", get_file=AsyncMock(return_value=TelegramFile()))
        message = SimpleNamespace(photo=[photo], reply_text=AsyncMock(), reply_photo=AsyncMock())
        update = SimpleNamespace(effective_user=SimpleNamespace(id=42, username="owner"), message=message)
        context = SimpleNamespace(user_data={"upload_active": True, "upload_catalog_kind": "общий", "upload_count": 3})
        result = SimpleNamespace(duplicates=0, rejected=1, failed=0)

        with tempfile.TemporaryDirectory() as uploads:
            with (
                patch("app.bot.is_admin", return_value=True),
                patch("app.bot.import_photo", return_value=result),
                patch("app.bot.catalog") as catalog,
                patch("app.bot.VisionAnalyzer"),
                patch("app.bot.UPLOADS_ROOT", Path(uploads)),
                patch("app.bot.schedule_catalog_publish") as schedule,
            ):
                asyncio.run(receive_upload(update, context))

            schedule.assert_not_called()
            catalog.return_value.get_design_by_image_path.assert_not_called()
            self.assertEqual(context.user_data["upload_count"], 3)
            # первый reply_text — «⏳ В процессе…», второй — объяснение отклонения
            self.assertEqual(message.reply_text.await_count, 2)
            self.assertIn("AI не распознал маникюр", message.reply_text.await_args.args[0])
            self.assertEqual(len(downloaded), 1)
            self.assertFalse(downloaded[0].exists())


if __name__ == "__main__":
    unittest.main()
