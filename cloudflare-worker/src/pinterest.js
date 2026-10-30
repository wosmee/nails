// T1-A (аудит 30.10, вариант A): Pinterest-контур каталога переносится на
// воркер — один источник истины разметки/каталога. Это порт tools/pinterest_fetch.py
// (BaseSearchResource / BoardFeedResource / BoardResource — публичные ресурсные
// эндпоинты Pinterest отдают чистый JSON) на fetch воркера.
//
// Дедуп слоя 0 — тот же, что в Python: id пина и CDN-id картинки сверяются с
// журналом увиденного (catalog_ingest_log в D1, миграция 0021) ДО скачивания.
import { randomUUID } from "node:crypto";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537";
const DEFAULT_LIMIT = 25;
// В воркере нет time.sleep: пауза между страницами выдачи — await setTimeout.
const PAUSE_MS = 1000;
const MAX_PINS_PER_SCAN = 60;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

export class PinterestError extends Error {}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function getJson(fetcher, url, params, headers) {
  const full = `${url}?${new URLSearchParams(params).toString()}`;
  const response = await fetcher(full, {
    headers: { "user-agent": UA, accept: "application/json", ...headers },
  });
  if (!response.ok) throw new PinterestError(`Pinterest ответил ${response.status}`);
  let payload;
  try { payload = await response.json(); } catch { throw new PinterestError("Pinterest вернул не-JSON (формат мог измениться)"); }
  const resource = payload?.resource_response || {};
  if (resource.status && resource.status !== "success") {
    throw new PinterestError(`Pinterest вернул ошибку ресурса: ${resource.message || resource.status}`);
  }
  return payload;
}

export function parsePinterestUrl(url) {
  const parsed = new URL(String(url).trim());
  const path = parsed.pathname.replace(/^\/+|\/+$/g, "");
  if (path.startsWith("search/")) {
    const query = parsed.searchParams.get("q") || "";
    if (!query.trim()) throw new PinterestError("В ссылке поиска нет параметра q (запроса)");
    return { kind: "search", query: query.trim() };
  }
  let parts = path.split("/").filter(Boolean);
  if (parts[0] === "board") parts = parts.slice(1);
  if (parts.length >= 2) {
    return {
      kind: "board", boardId: "", slug: parts[1], username: parts[0],
      sourceUrl: `/${parts[0]}/${parts[1]}/`,
    };
  }
  throw new PinterestError(
    `Не понял ссылку: ${url}. Нужна ссылка на поиск (pinterest.com/search/pins/?q=...) или на доску (pinterest.com/<user>/<board>/)`,
  );
}

async function searchPins(fetcher, query, limit) {
  const pins = [];
  let bookmark = "";
  while (pins.length < limit) {
    const options = { query, scope: "pins", page_size: 25 };
    if (bookmark) options.bookmarks = [bookmark];
    const payload = await getJson(
      fetcher,
      "https://www.pinterest.com/resource/BaseSearchResource/get/",
      { source_url: `/search/pins/?q=${query}`, data: JSON.stringify({ options, context: {} }) },
      { "x-pinterest-pws-handler": "www/search/[scope].js" },
    );
    const response = payload?.resource_response || {};
    bookmark = response.bookmark || "";
    const results = response?.data?.results || [];
    pins.push(...results.filter(pin => pin && typeof pin === "object").map(pin => pin.pin || pin));
    if (!results.length || !bookmark) break;
    await sleep(PAUSE_MS);
  }
  return pins.slice(0, limit);
}

async function boardPins(fetcher, boardId, sourceUrl, limit) {
  const pins = [];
  let bookmark = "";
  while (pins.length < limit) {
    const options = { board_id: boardId, page_size: 25 };
    if (bookmark) options.bookmarks = [bookmark];
    const payload = await getJson(
      fetcher,
      "https://www.pinterest.com/resource/BoardFeedResource/get/",
      { source_url: sourceUrl, data: JSON.stringify({ options, context: {} }) },
      { "x-pinterest-pws-handler": "www/[username]/[slug].js" },
    );
    const response = payload?.resource_response || {};
    if (Array.isArray(response?.data)) {
      pins.push(...response.data.filter(pin => pin && typeof pin === "object").map(pin => pin.pin || pin));
      bookmark = response.bookmark || "";
    } else break;
    if (!bookmark) break;
    await sleep(PAUSE_MS);
  }
  return pins.slice(0, limit);
}

export async function resolveBoardId(fetcher, username, slug) {
  const payload = await getJson(
    fetcher,
    "https://www.pinterest.com/resource/BoardResource/get/",
    {
      source_url: `/${username}/${slug}/`,
      data: JSON.stringify({ options: { username, slug, field_set_key: "detailed" }, context: {} }),
    },
    { "x-pinterest-pws-handler": "www/[username]/[slug].js" },
  );
  const boardId = String(payload?.resource_response?.data?.id || "");
  if (!boardId) throw new PinterestError(`Не удалось получить id доски ${username}/${slug}`);
  return boardId;
}

// extract_image_key: CDN-id картинки — последний сегмент имени файла без
// расширения; стабилен для одного изображения во всех размерах (236x/474x/736x/orig).
export function extractImageKey(imageUrl) {
  const name = String(imageUrl).replace(/\/+$/, "").split("/").pop() || "";
  const stem = name.split(".").slice(0, -1).join(".") || name;
  return stem;
}

export function toPinItems(pins) {
  const items = [];
  const seenKeys = new Set();
  for (const pin of pins) {
    const images = pin?.images || {};
    const original = images.orig || images["736x"];
    if (!original?.url) continue;
    const imageKey = extractImageKey(original.url);
    if (!imageKey || seenKeys.has(imageKey)) continue;
    seenKeys.add(imageKey);
    items.push({
      pin_id: String(pin.id || ""),
      image_url: original.url,
      image_key: imageKey,
      width: Number(original.width || 0),
      height: Number(original.height || 0),
      title: String(pin.title || pin.grid_title || ""),
      author: String(pin?.pinner?.username || ""),
      board_id: String(pin?.board?.id || ""),
    });
  }
  return items;
}

// Журнал увиденного (catalog_ingest_log в D1) — память об уже обработанных
// источниках, как seen_source_ids/mark_seen в app/catalog.py.
export async function seenSourceIds(db, kind = "pinterest") {
  const rows = await db.prepare("SELECT source_id FROM catalog_ingest_log WHERE kind=?").bind(kind).all();
  return new Set((rows.results || []).map(row => String(row.source_id)));
}

export async function markSeen(db, sourceId, kind = "pinterest", designId = null) {
  await db.prepare("INSERT OR IGNORE INTO catalog_ingest_log (source_id,kind,design_id) VALUES (?,?,?)")
    .bind(String(sourceId), kind, designId).run();
}

// Скан: какие пины по ссылке НОВЫЕ (не в журнале). Скачивания нет —
// решение, что импортировать, принимает владелец по manifest'у.
export async function scanPins(env, { url, limit = DEFAULT_LIMIT }) {
  const fetcher = env.FETCH || fetch;
  const info = parsePinterestUrl(url);
  const safeLimit = Math.min(Math.max(1, Number(limit) || DEFAULT_LIMIT), MAX_PINS_PER_SCAN);
  let pins;
  if (info.kind === "search") {
    pins = await searchPins(fetcher, info.query, safeLimit);
  } else {
    const boardId = info.boardId || await resolveBoardId(fetcher, info.username, info.slug);
    pins = await boardPins(fetcher, boardId, info.sourceUrl, safeLimit);
  }
  const items = toPinItems(pins);
  const seen = await seenSourceIds(env.DB, "pinterest");
  const fresh = items.filter(item => {
    const pinKey = `pin:${item.pin_id}`;
    const imgKey = `img:${item.image_key}`;
    return !seen.has(pinKey) && !seen.has(imgKey);
  });
  return { found: items.length, fresh, skippedSeen: items.length - fresh.length };
}

// Скачивание одной картинки пина. MIME — по расширению (как в importer.py).
export async function downloadPinImage(env, imageUrl) {
  const fetcher = env.FETCH || fetch;
  const response = await fetcher(imageUrl, { headers: { "user-agent": UA } });
  if (!response.ok) throw new PinterestError(`Картинка Pinterest не скачалась: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length) throw new PinterestError("Картинка пуста");
  if (bytes.length > MAX_IMAGE_BYTES) throw new PinterestError("Картинка больше 2 МБ");
  const ext = (String(new URL(imageUrl).pathname).split(".").pop() || "").toLowerCase();
  const mimeType = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
  return { bytes, mimeType };
}

export function newRequestId() {
  return randomUUID();
}
