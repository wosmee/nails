import asyncio
import base64
import threading
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock, patch

from app import bot
from app.generator import NailIdeaGenerator


class FakeImages:
    def generate(self, **kwargs):
        self.kwargs = kwargs
        image = type("Image", (), {"b64_json": base64.b64encode(b"generated").decode(), "url": None})()
        return type("Response", (), {"data": [image, image, image]})()


class FakeVisionCompletions:
    def create(self, **kwargs):
        self.kwargs = kwargs
        message = type("Message", (), {"content": "пастельная палитра, нежный минимализм"})()
        choice = type("Choice", (), {"message": message})()
        return type("Response", (), {"choices": [choice]})()


class FakeClient:
    def __init__(self):
        self.images = FakeImages()


class CountingImages:
    def __init__(self, name):
        self.name = name
        self.calls = 0

    def generate(self, **kwargs):
        self.calls += 1
        image = type("Image", (), {"b64_json": base64.b64encode(self.name.encode()).decode(), "url": None})()
        return type("Response", (), {"data": [image]})()


class CountingClient:
    def __init__(self, name):
        self.images = CountingImages(name)


class FakeVisionClient:
    def __init__(self):
        self.chat = type("Chat", (), {"completions": FakeVisionCompletions()})()


class FlakyImages:
    """Fail the first N generate() calls, then succeed."""

    def __init__(self, failures):
        self.failures = failures
        self.calls = 0

    def generate(self, **kwargs):
        self.calls += 1
        if self.calls <= self.failures:
            raise RuntimeError("provider outage")
        image = type("Image", (), {"b64_json": base64.b64encode(b"recovered").decode(), "url": None})()
        return type("Response", (), {"data": [image]})()


class FlakyClient:
    def __init__(self, failures):
        self.images = FlakyImages(failures)


class GeneratorTests(unittest.TestCase):
    def test_generates_three_distinct_concepts_from_moodboard_files(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            references = []
            for name in ("mood-1.jpg", "mood-2.jpg"):
                path = root / name
                path.write_bytes(b"reference")
                references.append(path)
            output = root / "output"
            generator = NailIdeaGenerator(client=FakeClient(), model="gpt-image-2", vision_client=FakeVisionClient(), vision_model="vision")

            generated = generator.generate(references, output, "форма миндаль, средняя длина")

            self.assertEqual(len(generated), 3)
            self.assertTrue(all(path.is_file() for path in generated))
            self.assertIn("3 distinct", generator.client.images.kwargs["prompt"])
            self.assertIn("пастельная палитра", generator.client.images.kwargs["prompt"])
            self.assertEqual(len(generator.vision_client.chat.completions.kwargs["messages"][0]["content"]), 3)

    def test_image_generation_rotates_between_configured_clients(self):
        first = CountingClient("first")
        second = CountingClient("second")
        with patch.dict("os.environ", {"IMAGE_AI_API_KEY_2": "second-key"}, clear=False):
            generator = NailIdeaGenerator(
                client=[first, second], model="gpt-image-2",
                vision_client=FakeVisionClient(), vision_model="vision",
            )
            with TemporaryDirectory() as directory:
                reference = Path(directory) / "mood.jpg"
                reference.write_bytes(b"reference")
                generator.generate([reference], Path(directory) / "output")
        self.assertEqual(first.images.calls, 2)
        self.assertEqual(second.images.calls, 1)

    def _references(self, root: Path):
        reference = root / "mood.jpg"
        reference.write_bytes(b"reference")
        return [reference]

    def test_partial_failure_returns_successes_without_exception(self):
        class VariationFailImages:
            def __init__(self):
                self.prompts = []

            def generate(self, **kwargs):
                self.prompts.append(kwargs["prompt"])
                if "Concept variation 2:" in kwargs["prompt"]:
                    raise RuntimeError("provider outage")
                image = type("Image", (), {"b64_json": base64.b64encode(b"ok").decode(), "url": None})()
                return type("Response", (), {"data": [image]})()

        broken_images = VariationFailImages()
        generator = NailIdeaGenerator(
            client=type("C", (), {"images": broken_images})(), model="gpt-image-2",
            vision_client=FakeVisionClient(), vision_model="vision",
        )
        with TemporaryDirectory() as directory:
            root = Path(directory)
            generated = generator.generate_with_report(self._references(root), root / "output")
            self.assertEqual(len(generated["images"]), 2)
            self.assertTrue(all(path.is_file() for path in generated["images"]))
        self.assertEqual(generated["failed"], 1)
        self.assertEqual(len(generated["errors"]), 1)
        # The refill keeps the same variation index: it stays a full third concept.
        self.assertEqual(sum("Concept variation 2:" in prompt for prompt in broken_images.prompts), 3)

    def test_total_failure_raises(self):
        class BrokenImages:
            def generate(self, **kwargs):
                raise RuntimeError("provider down")

        broken = NailIdeaGenerator(
            client=type("BrokenClient", (), {"images": BrokenImages()})(), model="gpt-image-2",
            vision_client=FakeVisionClient(), vision_model="vision",
        )
        with TemporaryDirectory() as directory:
            with self.assertRaises(RuntimeError):
                broken.generate_with_report(self._references(Path(directory)), Path(directory) / "output")

    def test_retry_after_failure_uses_a_different_client(self):
        first = CountingClient("first")
        second = FlakyClient(0)
        generator = NailIdeaGenerator(
            client=[FlakyClient(3), second], model="gpt-image-2",
            vision_client=FakeVisionClient(), vision_model="vision",
        )
        with TemporaryDirectory() as directory:
            generated = generator.generate_with_report(self._references(Path(directory)), Path(directory) / "output")
        self.assertEqual(generated["failed"], 0)
        self.assertGreaterEqual(second.images.calls, 1)


class GenerationReferenceTests(unittest.IsolatedAsyncioTestCase):
    async def test_album_references_send_one_confirmation_for_all_photos(self):
        class DownloadedFile:
            async def download_to_drive(self, custom_path):
                Path(custom_path).write_bytes(b"reference")

        class Photo:
            async def get_file(self):
                return DownloadedFile()

        class Message:
            caption = None
            media_group_id = "album-1"

            def __init__(self):
                self.photo = [Photo()]
                self.replies = []

            async def reply_text(self, *args, **kwargs):
                self.replies.append((args, kwargs))

        class Update:
            effective_user = type("User", (), {"id": 123})()

            def __init__(self, message):
                self.message = message

        class Context:
            user_data = {"generation_active": True}

        with TemporaryDirectory() as directory, patch.object(bot, "MOODBOARDS_ROOT", Path(directory)), patch.object(bot, "website_generation_access", new=AsyncMock(return_value=True)):
            messages = [Message() for _ in range(4)]
            for message in messages:
                await bot.receive_generation_reference(Update(message), Context())
            await asyncio.sleep(bot.GENERATION_ALBUM_DEBOUNCE_SECONDS + 0.1)

        self.assertEqual(sum(len(message.replies) for message in messages), 1)
        reply = messages[-1].replies[0][0][0]
        self.assertIn("4/6", reply)

    async def test_saves_photo_after_awaiting_telegram_get_file(self):
        class DownloadedFile:
            async def download_to_drive(self, custom_path):
                Path(custom_path).write_bytes(b"reference")

        class Photo:
            async def get_file(self):
                return DownloadedFile()

        class Message:
            photo = [Photo()]
            caption = None

            async def reply_text(self, *args, **kwargs):
                self.reply = (args, kwargs)

        class Update:
            effective_user = type("User", (), {"id": 123})()
            message = Message()

        class Context:
            user_data = {"generation_active": True}

        with TemporaryDirectory() as directory, patch.object(bot, "MOODBOARDS_ROOT", Path(directory)), patch.object(bot, "website_generation_access", new=AsyncMock(return_value=True)):
            handled = await bot.receive_generation_reference(Update(), Context())

        self.assertTrue(handled)
        self.assertEqual(len(Context.user_data["generation_references"]), 1)


class DownloadImageGuardTests(unittest.TestCase):
    """F-N1-15: URL от провайдера — только https, чтение с лимитом 20 МБ."""

    def test_non_https_scheme_is_rejected(self):
        from app.generator import _download_image

        for url in ("http://evil.example/image.png", "file:///etc/passwd", "ftp://host/x"):
            with self.assertRaises(RuntimeError):
                _download_image(url)

    def test_oversized_response_is_rejected(self):
        from app import generator
        from app.generator import _DOWNLOAD_MAX_BYTES, _download_image

        class FakeResponse:
            def __init__(self, data):
                self.data = data

            def read(self, size=-1):
                return self.data[:size] if size and size > 0 else self.data

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        with patch.object(generator, "urlopen", return_value=FakeResponse(b"x" * (_DOWNLOAD_MAX_BYTES + 1))):
            with self.assertRaises(RuntimeError):
                _download_image("https://provider.example/image.png")

        with patch.object(generator, "urlopen", return_value=FakeResponse(b"png-bytes")):
            self.assertEqual(_download_image("https://provider.example/image.png"), b"png-bytes")


if __name__ == "__main__":
    unittest.main()
