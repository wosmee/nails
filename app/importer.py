from __future__ import annotations

import base64
import hashlib
import json
import os
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from dotenv import load_dotenv
from openai import OpenAI

from app.catalog import Catalog, normalize_length, normalize_shape
from app.fingerprint import dhash_path, find_similar

IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp"}
UNKNOWN = "неизвестно"
ROOT = Path(__file__).resolve().parents[1]

# Порог перцептивного дедупа (dHash, расстояние Хэмминга): <= порога — считаем тем же фото.
# 5–6: то же фото в другом размере/пережатое; разные дизайны обычно > 20.
FINGERPRINT_THRESHOLD = 5

SHAPE_GUIDANCE = {
    "балерина": "ровный плоский верх, прямые углы около 90 градусов, сильное сужение боков к кончику; не квадрат и не заострённый стилет",
    "острый квадрат": "ровный плоский верх, острые углы около 90 градусов, прямые почти параллельные боковые линии; ширина кончика почти равна ширине у кутикулы",
    "мягкий квадрат": "ровный плоский верх, но заметно скруглённые углы и плавный переход к бокам; боковые линии почти параллельны",
    "круг": "короткий широкий полукруглый свободный край без плоских участков, углов и выраженного сужения",
    "овал": "вытянутый эллипсовидный дугообразный край без углов, с равномерным умеренным сужением и тупым округлым кончиком",
}


@dataclass(frozen=True)
class ImportResult:
    imported: int = 0
    skipped: int = 0
    analyzed: int = 0
    rejected: int = 0
    duplicates: int = 0
    duplicates_like: list = None  # [{"path": str, "duplicate_of": design_id}] — визуальные дубли
    failed: int = 0  # фото, которые AI не смог размечать (обрезанный/битый JSON и т.п.)
    failed_paths: list = None  # относительные пути этих фото

    def __post_init__(self):
        if self.duplicates_like is None:
            object.__setattr__(self, "duplicates_like", [])
        if self.failed_paths is None:
            object.__setattr__(self, "failed_paths", [])


class IrrelevantImageError(ValueError):
    """The vision model determined that the file is not a manicure photo."""


class AIResponseError(RuntimeError):
    """The AI provider returned an unparsable response (truncated JSON etc.)."""


# Сколько раз повторять запрос при обрезанном/битом JSON; между попытками — пауза.
AI_PARSE_RETRIES = 2
AI_RETRY_PAUSE_SECONDS = 1.0


class AIQuotaError(RuntimeError):
    """The configured AI provider rejected a request because access/quota ended."""


class VisionAnalyzer:
    """OpenAI-compatible vision client; credentials only come from local .env."""

    def __init__(self):
        load_dotenv(ROOT / ".env")
        # The analyzer has its own model: the generator's moodboard step keeps AI_MODEL.
        self.model = os.environ.get("AI_ANALYZER_MODEL") or os.environ.get("AI_MODEL")
        api_key = os.environ.get("AI_API_KEY")
        base_url = os.environ.get("AI_BASE_URL")
        if not all((self.model, api_key, base_url)):
            raise RuntimeError("Для AI-разметки нужны AI_API_KEY, AI_BASE_URL и AI_ANALYZER_MODEL (или AI_MODEL) в .env")
        self.client = OpenAI(api_key=api_key, base_url=base_url)

    def analyze(self, image_path: Path, shape_hint: str, length_hint: str) -> dict:
        mime_type = "image/png" if image_path.suffix.lower() == ".png" else "image/webp" if image_path.suffix.lower() == ".webp" else "image/jpeg"
        image_data = base64.b64encode(image_path.read_bytes()).decode("ascii")
        result = self._request_analysis(image_data, mime_type, shape_hint, length_hint)
        verification = self._request_verification(image_data, mime_type, result)
        result = _merge_verification(result, verification)
        if not result["is_manicure_photo"] or result["relevance_confidence"] < 0.80:
            raise IrrelevantImageError("Фото не прошло проверку: это не уверенное фото маникюра")
        return result

    def _request_analysis(self, image_data: str, mime_type: str, shape_hint: str, length_hint: str) -> dict:
        schema = {
            "is_manicure_photo": True,
            "relevance_confidence": 0.0,
            "title": "краткое русское название",
            "description": "1–2 русских предложения",
            "shape": "только русский канонический тег формы или неизвестно",
            "length": "только короткие, средние, длинные или неизвестно",
            "colors": ["русские названия цветов"],
            "style": "русский стиль или неизвестно",
            "decor": ["русские элементы декора"],
            "materials": ["русские материалы и основы"],
            "technique": ["русские техники"],
            "design_types": ["русские узнаваемые виды дизайна"],
            "confidence": {"shape": 0.0, "length": 0.0, "colors": 0.0, "style": 0.0, "decor": 0.0, "materials": 0.0, "technique": 0.0, "design_types": 0.0},
            "inferred": {"technique": ["только предполагаемые, а не видимые значения"], "decor": ["только предполагаемые, а не видимые значения"]},
        }
        prompt = (
            "Ты — строгий визуальный редактор русскоязычного каталога дизайнов ногтей. "
            f"Папки дают лишь слабую подсказку: форма={shape_hint}, длина={length_hint}; определяй по самому фото и не копируй подсказку при противоречии. "
            "Верни только реально видимые признаки. Не описывай материалы, технику или декор, если их нельзя уверенно увидеть. "
            "Нужны только русские значения в канонической форме: цвета — чёрный (не черный), серебристый (не серебряный), золотой (не золотистый); "
            "декор — блёстки (не блестки/глиттер), звёзды (не звезды), банты (не бантик/бантики), объёмные элементы (с ё); "
            "техники (способ нанесения, а не узор и не материал) — френч (не французский маникюр), ручная роспись (не роспись/художественная роспись/рисунок кистью), градиент (не омбре, они одно и то же), однотонное покрытие, объёмная лепка (не 3d-лепка), втирка (не хромирование), стемпинг, фольгирование; глянец и мат — финиш, НЕ техника: не указывай их в technique; "
            "материалы и основы: оцени прежде всего видимый тип покрытия, а не химический состав. Учитывай толщину, характер блика, прозрачность, видимость натурального ногтя, переход у кутикулы, толщину торца, выравнивание и апекс. Не определяй материал по цвету, дизайну, форме или длине. Выбери одну категорию materials: натуральный ноготь, обычный лак, гель-лак, прозрачная база, каучуковая база, камуфлирующая база, builder gel, hard gel, акрил, полигель/акригель или неопределённо. Акрил, полигель и hard gel не утверждай по общим признакам плотного покрытия — при сомнении выбирай неопределённо. Отдельно оцени artificial_extension: есть, нет или неопределённо. Если поверх основы виден цветной гель-лак, укажи основу в materials, но не смешивай материал с technique. "
            "виды дизайна (что изображено: узор или мотив, а не способ нанесения) — френч, маникюр в горошек (не горошек), абстрактный дизайн, цветочный дизайн, геометрический дизайн (в design_types, не в technique), полосатый дизайн, объёмный дизайн, мраморный дизайн (не мраморная техника/мраморный эффект) или другой точный русский вид. "
            "Правило-граница: техника — это как выполнено покрытие (френч, градиент, роспись, лепка), вид дизайна — что нарисовано (цветы, геометрия, горошек). Материал покрытия (гель-лак, база) — только в materials, никогда в technique. "
            "Френч можно указать и в technique, и в design_types. "
            "shape: миндаль, квадрат, мягкий квадрат, острый квадрат, овал, круг, балерина, стилет, когти или неизвестно. "
            "Эталоны форм: " + "; ".join(f"{name}: {description}" for name, description in SHAPE_GUIDANCE.items()) + ". "
            "Сначала определи геометрию свободного края и боковых линий, затем выбери одну форму. "
            "Длину определяй строго по центральной продольной оси ногтя, а не по боковым линиям. "
            "Измерь в пикселях A — свободный край от дистальной границы ногтевого ложа до кончика, "
            "и B — ногтевое ложе от кутикулы до дистальной границы ложа; вычисли K=A/B. "
            "Линию улыбки используй как границу ложа только если она чётко совпадает с этой границей. "
            "Категории длины: короткие — K<0.5, средние — 0.5≤K<1.0, длинные — K≥1.0. "
            "Короткие: свободный край меньше половины ложа, едва выступает за палец, тень отсутствует или минимальна. "
            "Средние: свободный край от половины до полной длины ложа, отчётливо виден, но не длиннее ложа; тень может быть заметна. "
            "Длинные: свободный край равен ложу или длиннее, заметно выступает за подушечку, тень часто хорошо видна. "
            "Не используй миллиметры без масштаба и не делай положение относительно пальца, тень или сужение кончика основным критерием. "
            "Если кутикула, граница ложа, кончик или центральная ось не видны достаточно чётко, укажи length=неизвестно, "
            "а не угадывай. Если визуальные признаки противоречат K, выбирай категорию по K. "
            "Когти — отдельная форма: у ногтя заметно большой бугорок/арка и сильный изгиб свободного края вниз, как клюв; "
            "не называй такие ногти стилетами. Стилет — прямее, без выраженного изгиба вниз и бугорка. "
            "length: только короткие, средние, длинные или неизвестно. "
            "Если фото не является маникюром, is_manicure_photo=false. Если признак не виден уверенно, ставь неизвестно либо не добавляй его в список. "
            "Для каждого поля confidence дай число 0..1, оценивая уверенность именно в видимом результате. "
            "В inferred перечисляй лишь предположения: они не попадут в каталог. Особенно не предполагай технику или декор по одной догадке. "
            "Верни только корректный JSON без Markdown, строго с ключами и типами этого примера: "
            + json.dumps(schema, ensure_ascii=False)
        )
        last_error = None
        for _attempt in range(1 + AI_PARSE_RETRIES):
            try:
                response = self.client.chat.completions.create(
                    model=self.model,
                    messages=[{"role": "user", "content": [
                        {"type": "text", "text": prompt},
                        {"type": "image_url", "image_url": {"url": f"data:{mime_type};base64,{image_data}"}},
                    ]}],
                    max_tokens=1200,
                    response_format={"type": "json_object"},
                )
            except Exception as error:
                status = getattr(error, "status_code", None)
                text = str(error).casefold()
                quota_words = ("quota", "rate limit", "insufficient", "exhaust", "лимит", "баланс", "кредит")
                if status in {401, 402, 429} or any(word in text for word in quota_words):
                    raise AIQuotaError(
                        "Закончился лимит или доступ к AI API. Замени AI_API_KEY/баланс и перезапусти импорт."
                    ) from error
                raise
            try:
                return _validate_analysis(_load_json_content(response, label="анализ фото"))
            except AIResponseError as error:
                # Обрезанный/битый JSON — повторяем запрос; каждый ретрай дешевле
                # падения всего импорта на одном фото.
                last_error = error
                if _attempt < AI_PARSE_RETRIES:
                    time.sleep(AI_RETRY_PAUSE_SECONDS)
        raise last_error

    def _request_verification(self, image_data: str, mime_type: str, analysis: dict) -> dict:
        schema = {"visible": {"decor": [], "technique": [], "design_types": []}, "confidence": {"decor": 0.0, "technique": 0.0, "design_types": 0.0}}
        prompt = (
            "Ты — независимый проверяющий AI-разметки маникюра. Сверь ТОЛЬКО декор, технику и вид дизайна с фото. "
            "В visible оставь лишь признаки, которые действительно видны. Не угадывай материал или технику. "
            "Верни JSON без Markdown: " + json.dumps(schema, ensure_ascii=False) + ". Исходная разметка: " + json.dumps(analysis, ensure_ascii=False)
        )
        try:
            response = self.client.chat.completions.create(
                model=self.model, messages=[{"role": "user", "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": f"data:{mime_type};base64,{image_data}"}},
                ]}], max_tokens=350, response_format={"type": "json_object"},
            )
        except Exception:
            # Основная разметка остаётся полезной, если контрольный запрос временно недоступен.
            return {"visible": {}, "confidence": {}}
        try:
            parsed = _load_json_content(response, label="контрольная проверка")
        except AIResponseError:
            # Контрольный запрос необязателен: битый JSON не должен ронять основную разметку.
            return {"visible": {}, "confidence": {}}
        return parsed if isinstance(parsed, dict) else {"visible": {}, "confidence": {}}


def _strip_markdown_fences(text: str) -> str:
    """Срезает ```json ... ```-обёртку, если модель её добавила вопреки промпту."""
    stripped = text.strip()
    if not stripped.startswith("```"):
        return stripped
    lines = stripped.splitlines()
    # Первая строка — открывающий фенс (```json), последняя — закрывающий ```.
    if len(lines) >= 2 and lines[-1].strip().startswith("```"):
        return "\n".join(lines[1:-1]).strip()
    return stripped


def _load_json_content(response, label: str) -> dict:
    """Достаёт JSON из ответа модели: срезает Markdown, парсит и валидирует.

    Пустой/обрезанный (finish_reason == "length") ответ — типовая поломка
    провайдера; raise AIResponseError, чтобы вызывающий код мог повторить
    запрос или честно отказаться от фото, а не упасть сырым traceback.
    """
    try:
        choice = response.choices[0]
        finish_reason = getattr(choice, "finish_reason", None)
        content = getattr(choice.message, "content", None)
    except (AttributeError, IndexError):
        raise AIResponseError(f"AI вернул ответ без содержимого ({label})")
    if not content or not content.strip():
        raise AIResponseError(f"AI вернул пустой ответ ({label})")
    if finish_reason == "length":
        # Обрезанный JSON заведомо не распарсится; ретрай не повторит запрос,
        # но оставляет вызывающему коду единый тип ошибки вместо JSONDecodeError.
        raise AIResponseError(f"AI-ответ обрезан по лимиту токенов ({label})")
    try:
        return json.loads(_strip_markdown_fences(content))
    except json.JSONDecodeError as error:
        raise AIResponseError(f"AI вернул некорректный JSON ({label}): {error}") from error


def _merge_verification(analysis: dict, verification: dict) -> dict:
    result = dict(analysis)
    visible = verification.get("visible", {}) if isinstance(verification, dict) else {}
    confidence = verification.get("confidence", {}) if isinstance(verification, dict) else {}
    if not isinstance(visible, dict):
        visible = {}
    if not isinstance(confidence, dict):
        confidence = {}
    for field in ("decor", "technique", "design_types"):
        if field in visible:
            result[field] = _normalize_tags(visible[field])
        if field in confidence:
            try:
                result["ai_confidence"][field] = max(0.0, min(1.0, float(confidence[field])))
            except (TypeError, ValueError):
                pass
        if result["ai_confidence"].get(field, 1.0) < 0.75:
            result[field] = []
    result["ai_review_status"] = "нужна проверка" if any(value < 0.75 for value in result["ai_confidence"].values()) else "проверено AI"
    return result


def import_photo(catalog: Catalog, photos_root: Path | str, image_path: Path | str, analyzer=None, creator_id=None, creator_username="", catalog_kind="общий", source_url="", source_type="собственное фото") -> ImportResult:
    """Import exactly one already-stored photo, reusing the batch import rules."""
    root = Path(photos_root)
    image = Path(image_path)
    if not root.is_dir():
        raise FileNotFoundError(f"Папка с фотографиями не найдена: {root}")
    if not image.is_file() or image.suffix.lower() not in IMAGE_SUFFIXES:
        raise ValueError(f"Неподдерживаемый файл изображения: {image}")
    try:
        relative_path = image.relative_to(root.parent).as_posix()
    except ValueError as error:
        raise ValueError("Фото должно находиться внутри папки каталога") from error

    image_hash = _file_hash(image)
    existing = catalog.get_design_by_image_path(relative_path)
    duplicate = catalog.get_design_by_image_hash(image_hash)
    if duplicate and duplicate.get("image_path") != relative_path:
        image.unlink(missing_ok=True)
        return ImportResult(duplicates=1)
    shape, length = _folder_hints(image, root)
    if existing and existing.get("ai_image_hash") == image_hash:
        return ImportResult(skipped=1)
    if existing:
        if analyzer:
            try:
                catalog.update_design(existing["id"], _analysis_changes(analyzer.analyze(image, shape, length), image_hash))
            except IrrelevantImageError:
                return ImportResult(rejected=1)
            except AIResponseError:
                # Карточка остаётся со старой разметкой; файл не трогаем.
                return ImportResult(failed=1, failed_paths=[relative_path])
        else:
            catalog.update_design(existing["id"], {"ai_image_hash": image_hash})
        return ImportResult(analyzed=int(analyzer is not None))

    changes = {
        "title": "Новый дизайн",
        "description": "Новый дизайн: можно дополнить AI-разметкой или отредактировать вручную.",
        "shape": shape, "length": length, "colors": [], "style": UNKNOWN,
        "decor": [], "technique": [], "design_types": [],
        "image_fingerprint": dhash_path(image) or "",
    }
    if analyzer:
        try:
            changes = _analysis_changes(analyzer.analyze(image, shape, length), image_hash)
            changes["image_fingerprint"] = dhash_path(image) or ""
        except IrrelevantImageError:
            return ImportResult(rejected=1)
        except AIResponseError:
            return ImportResult(failed=1, failed_paths=[relative_path])
        analyzed = 1
    else:
        changes["ai_image_hash"] = image_hash
        analyzed = 0
    catalog.create_design(
        **changes,
        image_path=relative_path,
        status="черновик" if catalog_kind == "мастера" else "опубликован",
        creator_id=creator_id,
        creator_username=creator_username,
        catalog_kind=catalog_kind,
        source_url=source_url,
        source_type=source_type,
    )
    return ImportResult(imported=1, analyzed=analyzed)


def import_photos(catalog: Catalog, photos_root: Path | str, analyzer=None, max_total: int | None = None) -> ImportResult:
    """Create records and enrich only new or content-changed images."""
    root = Path(photos_root)
    if not root.is_dir():
        raise FileNotFoundError(f"Папка с фотографиями не найдена: {root}")

    imported = skipped = analyzed = rejected = duplicates = failed = 0
    failed_paths = []
    duplicates_like = []
    if max_total is not None:
        current_total = len(catalog.list_designs(status="опубликован", catalog_kind="общий"))
        remaining = max(0, int(max_total) - current_total)
        if remaining == 0:
            return ImportResult()
    else:
        remaining = None
    image_index = catalog.image_index(catalog_kind="общий")
    # {design_id: hex-отпечаток} для перцептивного дедупа
    candidates = {entry["id"]: hex_fp for hex_fp, entry in image_index["fingerprints"].items()}
    for image in sorted(path for path in root.rglob("*") if path.is_file() and path.suffix.lower() in IMAGE_SUFFIXES):
        if remaining is not None and imported >= remaining:
            break
        relative_path = image.relative_to(root.parent).as_posix()
        image_hash = _file_hash(image)
        existing_index = image_index["paths"].get(relative_path)
        duplicate = image_index["hashes"].get(image_hash)
        if duplicate and duplicate.get("image_path") != relative_path:
            image.unlink(missing_ok=True)
            duplicates += 1
            continue
        shape, length = _folder_hints(image, root)
        if existing_index and existing_index.get("ai_image_hash") == image_hash:
            skipped += 1
            continue
        existing = catalog.get_design_by_image_path(relative_path) if existing_index else None
        if existing:
            if analyzer:
                try:
                    changes = _analysis_changes(analyzer.analyze(image, shape, length), image_hash)
                    changes["image_fingerprint"] = dhash_path(image) or ""
                    catalog.update_design(existing["id"], changes)
                except IrrelevantImageError:
                    rejected += 1
                    continue
                except AIResponseError:
                    # Кривой ответ провайдера — не повод терять существующую карточку
                    # и не повод ронять импорт: фото остаётся, разметку повторим позже.
                    failed += 1
                    failed_paths.append(relative_path)
                    continue
            else:
                catalog.update_design(existing["id"], {"ai_image_hash": image_hash})
            analyzed += int(analyzer is not None)
            continue

        changes = {
            "title": "Новый дизайн",
            "description": "Новый дизайн: можно дополнить AI-разметкой или отредактировать вручную.",
            "shape": shape, "length": length, "colors": [], "style": UNKNOWN,
            "decor": [], "technique": [], "design_types": [],
        }
        if analyzer:
            try:
                changes = _analysis_changes(analyzer.analyze(image, shape, length), image_hash)
            except IrrelevantImageError:
                rejected += 1
                continue
            except AIResponseError:
                # Файл сохраняем (не unlink): следующий запуск повторит разметку.
                failed += 1
                failed_paths.append(relative_path)
                continue
            analyzed += 1
        else:
            changes["ai_image_hash"] = image_hash
        fingerprint = dhash_path(image) or ""
        changes["image_fingerprint"] = fingerprint
        design_id = None
        if fingerprint:
            similar_design_id = find_similar(fingerprint, candidates, threshold=FINGERPRINT_THRESHOLD)
            if similar_design_id is not None:
                # Похожее фото уже в каталоге: новый файл — визуальный дубликат.
                duplicates_like.append({"path": relative_path, "duplicate_of": similar_design_id})
                image.unlink(missing_ok=True)
                duplicates += 1
                continue
        design_id = catalog.create_design(**changes, image_path=relative_path, status="опубликован")
        if fingerprint:
            candidates[design_id] = fingerprint
        imported += 1
    return ImportResult(imported=imported, skipped=skipped, analyzed=analyzed, rejected=rejected, duplicates=duplicates, duplicates_like=duplicates_like, failed=failed, failed_paths=failed_paths)


def _analysis_changes(analysis: dict, image_hash: str) -> dict:
    # Relevance fields are validation metadata, not Catalog columns/arguments.
    catalog_fields = {
        "title", "description", "shape", "length", "colors", "style",
        "decor", "materials", "technique", "design_types", "ai_confidence", "ai_review_status",
    }
    changes = {key: analysis[key] for key in catalog_fields if key in analysis}
    return {**changes, "ai_image_hash": image_hash, "ai_analyzed_at": datetime.now(UTC).isoformat()}


def _validate_analysis(raw: dict) -> dict:
    list_fields = ("colors", "decor", "materials", "technique", "design_types")
    scalar_fields = ("shape", "length", "style")
    result = {key: _normalize_tags(raw.get(key, [])) for key in list_fields}
    relevance = raw.get("is_manicure_photo", True)
    if isinstance(relevance, str):
        relevance = relevance.strip().casefold() in {"true", "1", "yes", "да"}
    result["is_manicure_photo"] = bool(relevance)
    try:
        result["relevance_confidence"] = float(raw.get("relevance_confidence", 1.0))
    except (TypeError, ValueError):
        raise ValueError("AI вернул неверную уверенность релевантности")
    result["relevance_confidence"] = max(0.0, min(1.0, result["relevance_confidence"]))
    for key in list_fields:
        if not isinstance(result[key], list) or not all(isinstance(item, str) for item in result[key]):
            raise ValueError(f"AI вернул неверное поле {key}")
    for key in ("title", "description", *scalar_fields):
        value = raw.get(key, UNKNOWN)
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"AI вернул неверное поле {key}")
        result[key] = _normalize_value(key, value.strip())
    result["shape"] = normalize_shape(result["shape"])
    result["length"] = normalize_length(result["length"])

    confidence_raw = raw.get("confidence", {})
    if not isinstance(confidence_raw, dict):
        raise ValueError("AI вернул неверные уверенности полей")
    confidence = {}
    for field in (*scalar_fields, *list_fields):
        try:
            confidence[field] = max(0.0, min(1.0, float(confidence_raw.get(field, 1.0))))
        except (TypeError, ValueError):
            raise ValueError(f"AI вернул неверную уверенность поля {field}")
    inferred = raw.get("inferred", {})
    if not isinstance(inferred, dict):
        raise ValueError("AI вернул неверные предполагаемые признаки")
    for field in list_fields:
        inferred_values = set(_normalize_tags(inferred.get(field, [])))
        if confidence[field] < 0.75 or inferred_values:
            result[field] = [value for value in result[field] if value not in inferred_values]
        if confidence[field] < 0.75:
            result[field] = []
    for field in scalar_fields:
        if confidence[field] < 0.75:
            result[field] = UNKNOWN
    result["ai_confidence"] = confidence
    result["ai_review_status"] = "нужна проверка" if any(value < 0.75 for value in confidence.values()) else "проверено AI"
    return result


_ALIASES = {
    "almond": "миндаль", "oval": "овал", "square": "квадрат", "coffin": "балерина",
    "ballerina": "балерина", "stiletto": "стилет", "short": "короткие", "medium": "средние",
    "long": "длинные", "nude": "нюдовый", "pink": "розовый", "rose": "розовый",
    "soft minimalism": "нежный минимализм", "minimalism": "минимализм", "glitter": "блёстки",
    "sparkles": "блёстки", "french": "френч", "французский маникюр": "френч",
    "ombre": "омбре", "омбре": "омбре", "gradient": "градиент",
}


def _normalize_value(field: str, value: str) -> str:
    normalized = " ".join(value.casefold().split())
    return _ALIASES.get(normalized, value)


def _normalize_tags(values) -> list[str]:
    if not isinstance(values, list) or not all(isinstance(item, str) for item in values):
        raise ValueError("AI вернул неверный список тегов")
    result = []
    for item in values:
        item = item.strip()
        if item:
            normalized = _normalize_value("tag", item.casefold())
            if normalized not in result:
                result.append(normalized)
    return result


def _file_hash(image: Path) -> str:
    return hashlib.sha256(image.read_bytes()).hexdigest()


def _folder_hints(image: Path, root: Path) -> tuple[str, str]:
    parts = image.relative_to(root).parts
    return (parts[0], parts[1]) if len(parts) >= 3 else (UNKNOWN, UNKNOWN)
