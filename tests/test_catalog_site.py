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

    def test_uploaded_public_card_schedules_site_publish(self):
        class TelegramFile:
            async def download_to_drive(self, custom_path):
                Path(custom_path).write_bytes(b"photo")

        photo = SimpleNamespace(file_id="photo-id", get_file=AsyncMock(return_value=TelegramFile()))
        message = SimpleNamespace(photo=[photo], reply_text=AsyncMock())
        update = SimpleNamespace(effective_user=SimpleNamespace(id=42, username="owner"), message=message)
        context = SimpleNamespace(user_data={"upload_active": True, "upload_catalog_kind": "общий", "upload_count": 0})
        card = {"id": 9, "title": "Тест", "description": "Описание"}
        result = SimpleNamespace(duplicates=0)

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


if __name__ == "__main__":
    unittest.main()
