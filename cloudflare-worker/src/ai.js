// Провайдер-слой AI-генераций NailMood. Вынесен из index.js на фазе 3 миграции
// ботов на CF (docs/MIGRATION-PLAN-CF.md): клиентский бот и сайт (/me/generations)
// используют ОДИН код валидации референсов, резервирования entitlement и вызова
// vision/image провайдеров. Поведение не изменено — чистое перемещение.
import { randomUUID } from "node:crypto";

const REFERENCE_LIMITS = Object.freeze({ maxReferences: 6, maxBytes: 2 * 1024 * 1024, maxWidth: 8192, maxHeight: 8192, maxPixels: 25_000_000 });

function decodeBase64(data) {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 !== 0) throw new Error("Reference image has invalid base64 data");
  const binary = atob(data);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function readU32(bytes, offset, littleEndian = false) {
  if (offset + 4 > bytes.length) throw new Error("Reference image metadata is truncated");
  return littleEndian
    ? bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)
    : bytes[offset] * 0x1000000 + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3];
}

function pngMetadata(bytes) {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 24 || !signature.every((value, index) => bytes[index] === value)) throw new Error("Reference image has invalid PNG signature");
  if (readU32(bytes, 8) !== 13 || String.fromCharCode(...bytes.slice(12, 16)) !== "IHDR") throw new Error("Reference image has invalid PNG header");
  return { format: "png", width: readU32(bytes, 16), height: readU32(bytes, 20) };
}

function jpegMetadata(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error("Reference image has invalid JPEG signature");
  for (let offset = 2; offset + 9 < bytes.length;) {
    if (bytes[offset] !== 0xff) throw new Error("Reference image has invalid JPEG structure");
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker >= 0xd0 && marker <= 0xd7) continue;
    if (offset + 2 > bytes.length) break;
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) throw new Error("Reference image has invalid JPEG structure");
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { format: "jpeg", width: (bytes[offset + 5] << 8) | bytes[offset + 6], height: (bytes[offset + 3] << 8) | bytes[offset + 4] };
    }
    offset += length;
  }
  throw new Error("Reference image has no JPEG dimensions");
}

function webpMetadata(bytes) {
  if (bytes.length < 30 || String.fromCharCode(...bytes.slice(0, 4)) !== "RIFF" || String.fromCharCode(...bytes.slice(8, 12)) !== "WEBP") throw new Error("Reference image has invalid WebP signature");
  const kind = String.fromCharCode(...bytes.slice(12, 16));
  if (kind === "VP8X") return { format: "webp", width: 1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16), height: 1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16) };
  if (kind === "VP8 " && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) return { format: "webp", width: ((bytes[26] | (bytes[27] << 8)) & 0x3fff), height: ((bytes[28] | (bytes[29] << 8)) & 0x3fff) };
  if (kind === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) { const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24); return { format: "webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }; }
  throw new Error("Reference image has unsupported WebP header");
}

export function validateReferenceImages(references) {
  if (!Array.isArray(references) || !references.length) throw new Error("At least one reference image is required");
  if (references.length > REFERENCE_LIMITS.maxReferences) throw new Error("At most six reference images are allowed");
  return references.map((file) => {
    const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]*={0,2})$/.exec(String(file?.dataUrl || ""));
    if (!match) throw new Error("References must be JPEG, PNG, or WebP data URLs");
    const bytes = decodeBase64(match[2]);
    if (!bytes.length || bytes.length > REFERENCE_LIMITS.maxBytes) throw new Error("Reference image exceeds 2 MB");
    const metadata = match[1] === "png" ? pngMetadata(bytes) : match[1] === "jpeg" ? jpegMetadata(bytes) : webpMetadata(bytes);
    if (String(file?.type || "").toLowerCase() !== `image/${metadata.format}`) throw new Error("Reference image MIME type does not match its actual format");
    const pixels = metadata.width * metadata.height;
    if (!Number.isSafeInteger(pixels) || metadata.width < 1 || metadata.height < 1 || metadata.width > REFERENCE_LIMITS.maxWidth || metadata.height > REFERENCE_LIMITS.maxHeight || pixels > REFERENCE_LIMITS.maxPixels) throw new Error("Reference image is too large or has too many pixels");
    return { ...metadata, bytes: bytes.length, pixels };
  });
}

export function todayUTC() {
  // YYYY-MM-DD in UTC, matching SQLite date('now'). Used for the daily
  // subscription allowance so resets land on the same calendar day everywhere.
  return new Date().toISOString().slice(0, 10);
}

// Top a user's active subscriptions up to their per-day generation allowance.
// Subscriptions grant `daily_generations` each UTC day; any balance left unused
// at the next refill is forfeited (the offer states the daily portion does not
// roll over). Packages, trial and manual one-shot grants have a NULL
// daily_generations and are left untouched.
export async function refillDailyAllowances(db, userId) {
  await db.prepare(`
    UPDATE entitlements
    SET generations_remaining = daily_generations,
        allowance_date = date('now')
    WHERE user_id = ?
      AND product_type = 'subscription'
      AND daily_generations IS NOT NULL
      AND (allowance_date IS NULL OR allowance_date < date('now'))
      AND (expires_at IS NULL OR expires_at > datetime('now'))
  `).bind(userId).run();
}

export async function generationRequest(db, user, references, preferences = "") {
  validateReferenceImages(references);
  // Top up any subscription that has a fresh daily allowance before reserving a
  // generation, so "N per day" is enforced at request time and does not depend
  // on the nightly cron having already run.
  await refillDailyAllowances(db, user.id);

  const entitlement = await db.prepare("SELECT id,product_type FROM entitlements WHERE user_id=? AND generations_remaining>0 AND (expires_at IS NULL OR expires_at>datetime('now')) ORDER BY CASE product_type WHEN 'package' THEN 0 WHEN 'trial' THEN 0 ELSE 1 END, created_at LIMIT 1").bind(user.id).first();
  if (!entitlement) throw new Error("No active generation access");
  const reserved = await db.prepare("UPDATE entitlements SET generations_remaining=generations_remaining-1 WHERE id=? AND generations_remaining>0").bind(entitlement.id).run();
  if (!reserved.meta?.changes) throw new Error("No active generation access");
  const id = randomUUID();
  await db.prepare("INSERT INTO generations (id,user_id,entitlement_id,status,input_json) VALUES (?,?,?,'queued',?)").bind(id, user.id, entitlement.id, JSON.stringify({ references, preferences })).run();
  return { id, entitlementId: entitlement.id };
}

// 26.10.2026: токифи отдаёт флапающий апстрим и как 400 "Upstream error:
// the request could not be completed. Please retry." — это транзиентная
// ошибка провайдера, поэтому текст 400-х ответов тоже участвует в ретраях.
// 08.11.2026: «Network connection lost» убивал генерации на проде (tail
// nailmood-api), хотя тот же код в Node зелёный. workerd обрывает соединение
// при ЧТЕНИИ тела длинных ответов tokify (37–60 с на вызов): fetch() уже
// вернулся, падает response.json() — а чтение тела было ВНЕ ретраев
// fetchWithTransientRetries. Здесь один цикл покрывает и сетевой обрыв, и
// транзиентный статус, и обрыв при чтении тела. Возвращает
// { ok, status, json?, text? }; тело читается ровно один раз (F: response.text()
// съедает тело — повторно json() звать нельзя, урок §48).
async function fetchJsonWithTransientRetries(fetcher, url, options, attempts = 3) {
  let lastError = null;
  let lastResult = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetcher(url, options);
      const text = await response.text();
      if (response.ok) {
        let json = null;
        try { json = JSON.parse(text); } catch { /* не-JSON при 200 — вернём как есть */ }
        return { ok: true, status: response.status, json, text };
      }
      const transient = response.status === 429 || response.status >= 500 || (response.status === 400 && /upstream|retry/i.test(text));
      lastResult = { ok: false, status: response.status, text };
      if (!transient || attempt === attempts - 1) return lastResult;
    } catch (error) {
      lastError = error;
      if (attempt === attempts - 1) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
  }
  if (lastResult) return lastResult;
  throw lastError || new Error("fetchJsonWithTransientRetries failed");
}

// 02.12.2026 (решение владельца): единственный генератор — tooken.club
// gpt-image-2.5-sunburst через /images/generations. Прежний конвейер tokify
// (chat/completions -> markdown-ссылка -> Photon-обход из generation-delivery.js)
// выведен из эксплуатации: tooken возвращает PNG СРАЗУ БАЙТАМИ (data[0].b64_json,
// живая проба 02.12: 200 за ~30-66 с, b64 ~2-2.3 МБ декодированных, параметр
// size провайдер игнорирует). История Photon-обхода 08.11 не актуальна: провайдерский
// медиа-хост из воркера больше не читается вовсе.

export async function generateImages(env, references, preferences) {
  const fetcher = env.FETCH || fetch;
  const secret = (value) => typeof value === "string" ? value.trim() : "";
  const visionKey = secret(env.AI_API_KEY);
  const visionBaseUrl = secret(env.AI_BASE_URL);
  const visionModel = secret(env.AI_MODEL);
  // 02.12.2026: конфиг генератора — IMAGE_AI_API_KEY/BASE_URL/MODEL (tooken).
  // Прежняя ротация по двум ключам и tokify-конвейер больше не читаются кодом.
  const imageKey = secret(env.IMAGE_AI_API_KEY);
  const imageBaseUrl = secret(env.IMAGE_AI_BASE_URL);
  const imageModel = secret(env.IMAGE_AI_MODEL);
  if (![visionKey, visionBaseUrl, visionModel, imageKey, imageBaseUrl, imageModel].every(Boolean)) throw new Error("AI generation is not configured");
  const vision = await fetchJsonWithTransientRetries(fetcher, `${visionBaseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${visionKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: visionModel,
      max_tokens: 300,
      messages: [{ role: "user", content: [{ type: "text", text: "Проанализируй мудборд для оригинального маникюра. Кратко опиши только палитру, настроение, текстуры, яркость и подходящие техники. Не копируй конкретный дизайн или текст." }, ...references.map(reference => ({ type: "image_url", image_url: { url: reference.dataUrl } }))] }],
    }),
  });
  if (!vision.ok) throw new Error(`Vision API request failed: ${vision.status} ${String(vision.text || "").slice(0, 500)}`);
  const mood = vision.json?.choices?.[0]?.message?.content?.trim();
  if (!mood) throw new Error("Vision API returned no moodboard analysis");
  const prompt = `Create an original, realistic manicure concept image. Use this moodboard interpretation only as high-level inspiration: ${mood}. User preferences: ${typeof preferences === "string" && preferences.trim() ? preferences.trim() : "balanced original interpretation"}. Do not copy exact designs, logos, text, or identifiable artwork. Show a clean close-up of one hand with well-formed nails, natural anatomy and coherent lighting. No text, watermark, collage, or multiple hands.`;
  // Вариации ПОСЛЕДОВАТЕЛЬНО (транзиентные 4xx/5xx у шлюза ловятся реже, а
  // fetchJsonWithTransientRetries ретраит каждый вызов). Возвращаем Uint8Array:
  // байты уже в ответе, deliverGeneratedImages отправляет их multipart'ом и
  // копирует в media_blobs (граница 2 МБ — там, см. comments).
  const images = [];
  for (let index = 1; index <= 3; index += 1) {
    const response = await fetchJsonWithTransientRetries(fetcher, `${imageBaseUrl.replace(/\/$/, "")}/images/generations`, {
      method: "POST",
      headers: { Authorization: `Bearer ${imageKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: imageModel,
        prompt: `${prompt} Variation ${index}: make it clearly distinct from the other two.`,
      }),
    });
    if (!response.ok) throw new Error(`Image API request failed: ${response.status} ${String(response.text || "").slice(0, 500)}`);
    const b64 = response.json?.data?.[0]?.b64_json;
    if (!b64) throw new Error("Image API returned no image");
    images.push(decodeBase64(String(b64)));
  }
  return images;
}

export async function refundGeneration(db, generation) {
  // F-005 (same pattern as the refund route): the credit return is gated by
  // changes() from the status flip, and the flip itself only matches an
  // in-flight generation — a repeated call (or one racing the cron that
  // expires stuck generations) changes 0 rows and cannot refund twice.
  await db.batch([
    db.prepare("UPDATE generations SET status='failed',completed_at=datetime('now') WHERE id=? AND status IN ('queued','running')").bind(generation.id),
    db.prepare("UPDATE entitlements SET generations_remaining=generations_remaining+1 WHERE id=? AND changes()=1").bind(generation.entitlementId),
  ]);
}

