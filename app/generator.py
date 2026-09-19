from __future__ import annotations

import base64
import hashlib
import json
import os
import threading
from pathlib import Path

from dotenv import load_dotenv
from openai import OpenAI

ROOT = Path(__file__).resolve().parents[1]


class NailIdeaGenerator:
    """Turn nail references or broader moodboards into original AI nail concepts."""

    def __init__(self, client=None, model=None, vision_client=None, vision_model=None):
        load_dotenv(ROOT / ".env")
        self.model = model or os.environ.get("IMAGE_AI_MODEL")
        image_keys = [os.environ.get("IMAGE_AI_API_KEY"), os.environ.get("IMAGE_AI_API_KEY_2")]
        image_keys = list(dict.fromkeys(key for key in image_keys if key))
        image_url = os.environ.get("IMAGE_AI_BASE_URL")
        # Every image key may sit on its own gateway: *_2 overrides let the primary
        # key point at another provider while the second one keeps the old settings.
        image_urls = [image_url, os.environ.get("IMAGE_AI_BASE_URL_2") or image_url]
        image_models = [self.model, os.environ.get("IMAGE_AI_MODEL_2") or self.model]
        if isinstance(client, (list, tuple)):
            self._image_clients = list(client)
        elif client is not None:
            self._image_clients = [client]
        else:
            self._image_clients = [
                OpenAI(api_key=key, base_url=image_urls[min(index, len(image_urls) - 1)])
                for index, key in enumerate(image_keys)
            ]
        self.client = self._image_clients[0] if self._image_clients else None
        # Injected test clients always share the explicitly passed model.
        if client is not None:
            self._image_models = [self.model for _ in self._image_clients]
        else:
            self._image_models = [image_models[min(index, len(image_models) - 1)] for index in range(len(self._image_clients))]
        self._image_client_index = 0
        self._image_client_lock = threading.Lock()
        self.vision_model = vision_model or os.environ.get("AI_MODEL")
        vision_key = os.environ.get("AI_API_KEY")
        vision_url = os.environ.get("AI_BASE_URL")
        self.vision_client = vision_client or OpenAI(api_key=vision_key, base_url=vision_url)
        if not all((self.model, self._image_clients, image_url, self.vision_model, vision_key, vision_url)) and client is None:
            raise RuntimeError("Для генерации нужны IMAGE_AI_* и AI_* переменные в .env")

    def _next_image_client(self):
        with self._image_client_lock:
            index = self._image_client_index
            self._image_client_index = (index + 1) % len(self._image_clients)
            return self._image_clients[index], self._image_models[index]

    def _generate_single_image(self, prompt: str, index: int, output: Path):
        """Try to produce one variation; up to 2 retries rotate through clients."""
        last_error: Exception | None = None
        for _attempt in range(3):
            try:
                image_client, image_model = self._next_image_client()
                response = image_client.images.generate(
                    model=image_model,
                    prompt=prompt,
                    n=1,
                    size="1024x1024",
                )
                item = response.data[0]
                data = getattr(item, "b64_json", None)
                if not data:
                    raise RuntimeError("Провайдер не вернул изображение в ожидаемом формате")
                filename = output / f"idea_{index}_{hashlib.sha256(data.encode()).hexdigest()[:12]}.png"
                filename.write_bytes(base64.b64decode(data))
                return filename, None
            except Exception as error:
                last_error = error
        return None, last_error

    def generate_with_report(self, reference_paths, output_dir: Path | str, preferences: str = "") -> dict:
        """Generate three variations independently; return {"images", "failed", "errors"}.

        Each idea is attempted on its own: a failure never cancels the others.
        Raises only when no image at all could be generated.
        """
        references = [Path(path) for path in reference_paths]
        if not references:
            raise ValueError("Добавь хотя бы одно фото ногтей или мудборда")
        if len(references) > 6:
            raise ValueError("За один запрос можно использовать не больше 6 референсов")
        if any(not path.is_file() for path in references):
            raise FileNotFoundError("Один из референсов не найден")
        output = Path(output_dir)
        output.mkdir(parents=True, exist_ok=True)
        mood = self._cached_moodboard(references)
        prompt = self._prompt(mood, preferences)
        paths: list[Path] = []
        errors: list[Exception] = []
        for index in range(1, 4):
            # Same variation index on retries: the refill must be a full third
            # concept ("clearly different"), never a duplicate.
            variation_prompt = f"{prompt} Concept variation {index}: make it clearly different from the other two."
            path, error = self._generate_single_image(variation_prompt, index, output)
            if path is not None:
                paths.append(path)
            elif error is not None:
                errors.append(error)
        if not paths:
            raise errors[-1] if errors else RuntimeError("Провайдер не вернул ни одного изображения")
        return {"images": paths, "failed": len(errors), "errors": errors}

    def generate(self, reference_paths, output_dir: Path | str, preferences: str = "") -> list[Path]:
        return self.generate_with_report(reference_paths, output_dir, preferences)["images"]

    def _moodboard_cache_path(self, references: list[Path]) -> Path:
        digest = hashlib.sha256()
        for path in references:
            digest.update(path.name.encode())
            digest.update(path.read_bytes())
        cache_dir = ROOT / "data" / "moodboard_cache"
        cache_dir.mkdir(parents=True, exist_ok=True)
        return cache_dir / f"{digest.hexdigest()}.json"

    def _cached_moodboard(self, references: list[Path]) -> str:
        # Test doubles and injected clients must observe every request; persistent
        # caching is enabled only for the real configured vision client.
        if not isinstance(self.vision_client, OpenAI):
            return self.describe_moodboard(references)
        cache_path = self._moodboard_cache_path(references)
        try:
            cached = json.loads(cache_path.read_text(encoding="utf-8"))
            if isinstance(cached.get("mood"), str) and cached["mood"].strip():
                return cached["mood"]
        except (FileNotFoundError, json.JSONDecodeError, OSError):
            pass
        mood = self.describe_moodboard(references)
        cache_path.write_text(json.dumps({"mood": mood}, ensure_ascii=False), encoding="utf-8")
        return mood

    def describe_moodboard(self, references: list[Path]) -> str:
        content = [{"type": "text", "text": "Проанализируй этот мудборд для оригинального маникюра. Кратко опиши только: палитру, настроение, текстуры, степень яркости и подходящие техники. Не копируй конкретные дизайны или текст."}]
        for path in references:
            mime = "image/png" if path.suffix.lower() == ".png" else "image/webp" if path.suffix.lower() == ".webp" else "image/jpeg"
            encoded = base64.b64encode(path.read_bytes()).decode("ascii")
            content.append({"type": "image_url", "image_url": {"url": f"data:{mime};base64,{encoded}"}})
        response = self.vision_client.chat.completions.create(model=self.vision_model, messages=[{"role": "user", "content": content}], max_tokens=300)
        return response.choices[0].message.content.strip()

    @staticmethod
    def _prompt(mood: str, preferences: str) -> str:
        return (
            "Create 3 distinct original, realistic manicure concept images. Use this moodboard interpretation only as high-level inspiration: "
            f"{mood}. User preferences: {preferences or 'balanced original interpretation'}. "
            "Do not copy exact designs, logos, text, or identifiable artwork. Each image must show a clean close-up of one hand with well-formed nails, natural anatomy and coherent lighting. No text, watermark, collage, or multiple hands."
        )
