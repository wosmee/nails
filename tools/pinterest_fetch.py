"""Загрузчик фото с Pinterest для каталога NailMood.

Публичный ресурсный эндпоинт Pinterest (BaseSearchResource для поиска,
BoardFeedResource для досок) отдаёт чистый JSON — HTML не парсится.
Картинки качаются в inbox/<метка>/, рядом manifest.json.

Дедуп слоя 0: id пина и CDN-id картинки сверяются с журналом увиденного
(catalog_ingest_log) ДО скачивания.

Запуск (обычно через tools/pinterest_loader.py):
    python -m tools.pinterest_fetch --url <ссылка> --limit 30
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass, field
from pathlib import Path

import httpx

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)
DEFAULT_LIMIT = 25
PAUSE_SECONDS = 1.0  # пауза между страницами выдачи


@dataclass
class PinItem:
    pin_id: str
    image_url: str  # images.orig.url
    image_key: str  # CDN-id картинки из URL (стабилен для всех размеров)
    width: int = 0
    height: int = 0
    title: str = ""
    author: str = ""
    board_id: str = ""
    saved_path: str = ""


@dataclass
class FetchResult:
    found: int = 0
    downloaded: int = 0
    skipped_seen: int = 0
    failed: int = 0
    items: list = field(default_factory=list)


class PinterestError(RuntimeError):
    """Изменился формат ответа Pinterest или запрос не удался."""


def extract_image_key(image_url: str) -> str:
    """CDN-id картинки: последний сегмент имени файла без расширения.

    https://i.pinimg.com/originals/07/41/6d/07416d1e...f9c.png -> 07416d1e...f9c
    Стабилен для одного изображения во всех размерах (236x/474x/736x/orig).
    """
    name = image_url.rstrip("/").rsplit("/", 1)[-1]
    stem = name.rsplit(".", 1)[0]
    return stem


def _get_json(client: httpx.Client, url: str, params: dict, headers: dict) -> dict:
    response = client.get(url, params=params, headers=headers)
    if response.status_code != 200:
        raise PinterestError(f"Pinterest ответил {response.status_code}: {url}")
    try:
        payload = response.json()
    except ValueError as error:
        raise PinterestError(f"Pinterest вернул не-JSON (формат мог измениться): {url}") from error
    resource = payload.get("resource_response", {})
    if resource.get("status") not in (None, "success"):
        raise PinterestError(
            f"Pinterest вернул ошибку ресурса: {resource.get('message') or resource.get('status')}"
        )
    return payload


def search_pins(client: httpx.Client, query: str, limit: int) -> list[dict]:
    """Пины по поисковому запросу, с пагинацией через bookmark."""
    pins: list[dict] = []
    bookmark = ""
    while len(pins) < limit:
        options = {"query": query, "scope": "pins", "page_size": 25}
        if bookmark:
            options["bookmarks"] = [bookmark]
        data = json.dumps({"options": options, "context": {}})
        payload = _get_json(
            client,
            "https://www.pinterest.com/resource/BaseSearchResource/get/",
            params={
                "source_url": f"/search/pins/?q={query}",
                "data": data,
            },
            headers={
                "accept": "application/json",
                "x-pinterest-pws-handler": "www/search/[scope].js",
            },
        )
        response = payload.get("resource_response", {})
        bookmark = response.get("bookmark") or ""
        results = ((response.get("data") or {}).get("results") or [])
        pins.extend(pin.get("pin", pin) for pin in results if isinstance(pin, dict))
        if not results or not bookmark:
            break
        time.sleep(PAUSE_SECONDS)
    return pins[:limit]


def board_pins(client: httpx.Client, board_id: str, source_url: str, limit: int) -> list[dict]:
    """Пины доски по board_id, с пагинацией через bookmark."""
    pins: list[dict] = []
    bookmark = ""
    while len(pins) < limit:
        options = {"board_id": board_id, "page_size": 25}
        if bookmark:
            options["bookmarks"] = [bookmark]
        data = json.dumps({"options": options, "context": {}})
        payload = _get_json(
            client,
            "https://www.pinterest.com/resource/BoardFeedResource/get/",
            params={"source_url": source_url, "data": data},
            headers={
                "accept": "application/json",
                "x-pinterest-pws-handler": "www/[username]/[slug].js",
            },
        )
        response = payload.get("resource_response", {})
        if isinstance(response.get("data"), list):
            page = [pin.get("pin", pin) for pin in response["data"] if isinstance(pin, dict)]
            pins.extend(page)
            bookmark = response.get("bookmark") or ""
        else:
            break
        if not bookmark:
            break
        time.sleep(PAUSE_SECONDS)
    return pins[:limit]


def to_pin_items(pins: list[dict]) -> list[PinItem]:
    """Оставить пины с картинкой; url + метаданные."""
    items: list[PinItem] = []
    seen_keys: set[str] = set()
    for pin in pins:
        images = pin.get("images") or {}
        original = images.get("orig") or images.get("736x")
        if not original or not original.get("url"):
            continue
        image_url = original["url"]
        image_key = extract_image_key(image_url)
        if image_key in seen_keys:
            continue
        seen_keys.add(image_key)
        items.append(
            PinItem(
                pin_id=str(pin.get("id") or ""),
                image_url=image_url,
                image_key=image_key,
                width=int(original.get("width") or 0),
                height=int(original.get("height") or 0),
                title=str(pin.get("title") or pin.get("grid_title") or ""),
                author=str((pin.get("pinner") or {}).get("username") or ""),
                board_id=str(((pin.get("board") or {}).get("id")) or ""),
            )
        )
    return items


def parse_pinterest_url(url: str) -> dict:
    """Определить тип ссылки (поиск или доска) и параметры.

    Поиск: https://ru.pinterest.com/search/pins/?q=маникюр
    Доска: https://www.pinterest.com/<user>/<board>/ (или /board/<user>/<board>)
    """
    from urllib.parse import parse_qs, urlparse

    parsed = urlparse(url.strip())
    path = parsed.path.strip("/")
    query = parse_qs(parsed.query)
    if path.startswith("search/"):
        terms = query.get("q", [""])
        if not terms or not terms[0].strip():
            raise PinterestError("В ссылке поиска нет параметра q (запроса)")
        return {"kind": "search", "query": terms[0].strip()}
    parts = [part for part in path.split("/") if part]
    if len(parts) >= 2:
        # .../<user>/<board> или .../board/<user>/<board>
        if parts[0] == "board":
            parts = parts[1:]
        if len(parts) >= 2:
            return {
                "kind": "board",
                "board_id": "",  # резолвим через поиск/URL при загрузке
                "slug": parts[1],
                "username": parts[0],
                "source_url": f"/{parts[0]}/{parts[1]}/",
            }
    raise PinterestError(
        f"Не понял ссылку: {url}. Нужна ссылка на поиск (pinterest.com/search/pins/?q=...) "
        "или на доску (pinterest.com/<user>/<board>/)"
    )


def resolve_board_id(client: httpx.Client, username: str, slug: str) -> str:
    """board_id по username/slug через UserResource для досок."""
    data = json.dumps({"options": {"username": username, "slug": slug, "field_set_key": "detailed"}, "context": {}})
    payload = _get_json(
        client,
        "https://www.pinterest.com/resource/BoardResource/get/",
        params={"source_url": f"/{username}/{slug}/", "data": data},
        headers={
            "accept": "application/json",
            "x-pinterest-pws-handler": "www/[username]/[slug].js",
        },
    )
    response = payload.get("resource_response", {})
    board = response.get("data") or {}
    board_id = str(board.get("id") or "")
    if not board_id:
        raise PinterestError(f"Не удалось получить id доски {username}/{slug}")
    return board_id


def fetch(
    url: str,
    inbox_root: Path,
    label: str,
    seen: set[str],
    limit: int = DEFAULT_LIMIT,
) -> FetchResult:
    """Скачать новые фото из Pinterest в inbox/<label>/.

    seen — множество уже увиденных source_id (id пина + CDN-id картинки);
    фото из него не качаются. Журнал увиденного обновляет вызывающий код.
    """
    info = parse_pinterest_url(url)
    out_dir = Path(inbox_root) / label
    out_dir.mkdir(parents=True, exist_ok=True)
    with httpx.Client(
        headers={"user-agent": UA}, timeout=30, follow_redirects=True, trust_env=False
    ) as client:
        if info["kind"] == "search":
            pins = search_pins(client, info["query"], limit)
        else:
            board_id = info.get("board_id") or resolve_board_id(client, info["username"], info["slug"])
            pins = board_pins(client, board_id, info["source_url"], limit)
        items = to_pin_items(pins)

        result = FetchResult(found=len(items))
        for item in items:
            source_id = f"pin:{item.pin_id}" if item.pin_id else f"img:{item.image_key}"
            if item.pin_id:
                source_id = f"pin:{item.pin_id}"
            else:
                source_id = f"img:{item.image_key}"
            # Слой 0: отсеиваем уже виденное ДО скачивания (и по пину, и по картинке)
            if source_id in seen or f"img:{item.image_key}" in seen or (item.pin_id and f"pin:{item.pin_id}" in seen):
                result.skipped_seen += 1
                continue
            extension = Path(item.image_url).suffix or ".jpg"
            destination = out_dir / f"{item.image_key}{extension}"
            try:
                response = client.get(item.image_url)
                response.raise_for_status()
                destination.write_bytes(response.content)
            except httpx.HTTPError as error:
                result.failed += 1
                continue
            item.saved_path = str(destination)
            result.items.append(item)
            result.downloaded += 1
            time.sleep(PAUSE_SECONDS)
        _write_manifest(out_dir, result.items)
    return result


def _write_manifest(out_dir: Path, items: list[PinItem]) -> None:
    manifest = out_dir / "manifest.json"
    existing = []
    if manifest.is_file():
        try:
            existing = json.loads(manifest.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            existing = []
    existing.extend(
        {
            "pin_id": item.pin_id,
            "image_key": item.image_key,
            "title": item.title,
            "author": item.author,
            "url": item.image_url,
            "saved_path": item.saved_path,
        }
        for item in items
    )
    manifest.write_text(json.dumps(existing, ensure_ascii=False, indent=1), encoding="utf-8")


def run_fetch(url: str, inbox_root: Path, label: str, seen: set[str], limit: int) -> FetchResult:
    return fetch(url, inbox_root, label, seen, limit)
