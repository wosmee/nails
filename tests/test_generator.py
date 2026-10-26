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


# tokify-протокол (26.10.2026): картинка — chat/completions, ссылка на PNG в content.
IMAGE_URL = "https://cdn.example/generated.png"


class FakeChatCompletions:
    def __init__(self, name="generated"):
        self.name = name
        self.calls = 0
        self.prompts = []

    def create(self, **kwargs):
        self.calls += 1
        content = kwargs["messages"][0]["content"]
        # Vision-запрос приходит списком контент-блоков, image-запрос — строкой.
        if isinstance(content, list):
            content = next((block.get("text", "") for block in content if isinstance(block, dict) and block.get("type") == "text"), "")
        prompt = content
        if "Проанализируй" in prompt:
            message = type("Message", (), {"content": "пастельная палитра, нежный минимализм"})()
            return type("Response", (), {"choices": [type("Choice", (), {"message": message})()]})()
        self.prompts.append(prompt)
        if isinstance(self.name, Exception) or (isinstance(self.name, str) and self.name == "raise"):
            raise RuntimeError("provider outage")
        message = type("Message", (), {"content": f"Готово (2048x2048px):\n\n![image]({IMAGE_URL})"})()
        return type("Response", (), {"choices": [type("Choice", (), {"message": message})()]})()


class FakeImageClient:
    """Один клиент: chat.completions обслуживает и vision, и image-запросы."""

    def __init__(self, name="generated", failures=0):
        self._completions = FakeChatCompletions(name)
        self._failures = failures
        self.chat = type("Chat", (), {"completions": self._completions})()

    @property
    def calls(self):
        return self._completions.calls

    @property
    def prompts(self):
        return self._completions.prompts


class FlakyImageClient(FakeImageClient):
    """Fail the first N image calls, then succeed."""

    def __init__(self, failures):
        super().__init__("flaky")
        self._failures = failures

    @property
    def chat(self):
        return self._chat_proxy

    def __init__inner(self):
        pass


class FakeVisionClient:
    def __init__(self):
        self.chat = type("Chat", (), {"completions": FakeChatCompletions("vision")})()


class GeneratorTests(unittest.TestCase):
    def _generated_bytes(self):
        # Уникальные байты на клиента, чтобы имена файлов различались.
        return b"generated"

    def test_generates_three_distinct_concepts_from_moodboard_files(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            references = []
            for name in ("mood-1.jpg", "mood-2.jpg"):
                path = root / name
                path.write_bytes(b"reference")
                references.append(path)
            output = root / "output"
            generator = NailIdeaGenerator(client=FakeImageClient(), model="qwen-image-3.0-pro", vision_client=FakeVisionClient(), vision_model="vision")

            with patch("app.generator._download_image", return_value=b"generated"):
                generated = generator.generate(references, output, "форма миндаль, средняя длина")

            self.assertEqual(len(generated), 3)
            self.assertTrue(all(path.is_file() for path in generated))
            prompts = generator.client.prompts
            self.assertEqual(len(prompts), 3)
            self.assertIn("moodboard interpretation", prompts[0])
            self.assertIn("пастельная палитра", prompts[0])
            self.assertIn("Concept variation 1", prompts[0])

    def test_image_generation_uses_one_configured_client(self):
        # Ротация двух ключей заморожена: даже с IMAGE_AI_API_KEY_2 в окружении
        # остаётся один клиент — все три вариации уходят в него.
        first = FakeImageClient()
        with patch.dict("os.environ", {"IMAGE_AI_API_KEY_2": "second-key"}, clear=False):
            generator = NailIdeaGenerator(
                client=first, model="qwen-image-3.0-pro",
                vision_client=FakeVisionClient(), vision_model="vision",
            )
            with TemporaryDirectory() as directory, patch("app.generator._download_image", return_value=b"generated"):
                reference = Path(directory) / "mood.jpg"
                reference.write_bytes(b"reference")
                generator.generate([reference], Path(directory) / "output")
        self.assertEqual(first.calls, 3)
        self.assertEqual(len(generator._image_clients), 1)

    def _references(self, root: Path):
        reference = root / "mood.jpg"
        reference.write_bytes(b"reference")
        return [reference]

    def test_partial_failure_returns_successes_without_exception(self):
        class VariationFailCompletions(FakeChatCompletions):
            def create(self, **kwargs):
                content = kwargs["messages"][0]["content"]
                if isinstance(content, list):
                    return super().create(**kwargs)
                if "Concept variation 2" in content:
                    self.prompts.append(content)
                    raise RuntimeError("provider outage")
                return super().create(**kwargs)

        completions = VariationFailCompletions("ok")
        broken_client = type("C", (), {"chat": type("Chat", (), {"completions": completions})()})()
        generator = NailIdeaGenerator(
            client=broken_client, model="qwen-image-3.0-pro",
            vision_client=FakeVisionClient(), vision_model="vision",
        )
        with TemporaryDirectory() as directory, patch("app.generator._download_image", return_value=b"generated"):
            root = Path(directory)
            generated = generator.generate_with_report(self._references(root), root / "output")
            self.assertEqual(len(generated["images"]), 2)
            self.assertTrue(all(path.is_file() for path in generated["images"]))
        self.assertEqual(generated["failed"], 1)
        self.assertEqual(len(generated["errors"]), 1)
        # The refill keeps the same variation index: it stays a full third concept.
        self.assertEqual(sum("Concept variation 2" in prompt for prompt in completions.prompts), 3)

    def test_total_failure_raises(self):
        class BrokenCompletions:
            def create(self, **kwargs):
                prompt = kwargs["messages"][0]["content"]
                if "Проанализируй" in prompt:
                    message = type("Message", (), {"content": "молочная палитра"})()
                    return type("Response", (), {"choices": [type("Choice", (), {"message": message})()]})()
                raise RuntimeError("provider down")

        broken = NailIdeaGenerator(
            client=type("C", (), {"chat": type("Chat", (), {"completions": BrokenCompletions()})()})(), model="qwen-image-3.0-pro",
            vision_client=FakeVisionClient(), vision_model="vision",
        )
        with TemporaryDirectory() as directory:
            with self.assertRaises(RuntimeError):
                broken.generate_with_report(self._references(Path(directory)), Path(directory) / "output")

    def test_content_without_image_link_is_rejected(self):
        # Ответ без ссылки на картинку — внятная ошибка, а не тихий пустой файл.
        from app.generator import _extract_image_url

        with self.assertRaises(RuntimeError):
            _extract_image_url("Извините, не смогу создать изображение")
        self.assertEqual(_extract_image_url(f"Готово:\n\n![image]({IMAGE_URL})"), IMAGE_URL)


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

            def __init__(self):
                self.reply = None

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
