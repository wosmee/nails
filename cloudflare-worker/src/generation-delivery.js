// Доставка AI-концептов в Telegram — общая для клиентского бота (bot-main.js)
// и сайта/очереди (index.js), чтобы «как картинка доходит до юзера» было ровно
// одно место.
//
// 02.12.2026 — генератор переехал на tooken.club /images/generations (ai.js):
// картинки приходят сразу байтами (data[0].b64_json), поэтому Photon-обход
// (i0.wp.com) 08.11 больше не нужен и удалён. Отправляем файл multipart'ом и
// держим копию в media_blobs (D1 BLOB до 2 МБ: превышение — консольный warning,
// доставка не валится).

const DEFAULT_API_ROOT = "https://api.telegram.org";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

function detectImageType(bytes) {
  if (PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return { ext: "png", mime: "image/png" };
  if (JPEG_SIGNATURE.every((b, i) => bytes[i] === b)) return { ext: "jpg", mime: "image/jpeg" };
  if (String.fromCharCode(...bytes.slice(0, 4)) === "RIFF") return { ext: "webp", mime: "image/webp" };
  return null;
}

// Отправляет картинки в Telegram multipart'ом и сохраняет копию в D1.
// Возвращает [{ fileId, blobId, sizeBytes }]. Провал сохранения копии не
// валит доставку — юзер важнее архива, но факт пишется в консоль воркера.
export async function deliverGeneratedImages({
  db, env, token, apiRoot, chatId, images, generationId = "",
  captionPrefix = "✨ AI-концепт",
}) {
  if (!token) throw new Error("main bot token is not configured");
  const fetcher = (env && env.FETCH) || fetch;
  const root = String(apiRoot || env?.TG_API_ROOT || DEFAULT_API_ROOT);
  const list = Array.isArray(images) ? images : [];
  const saved = [];
  for (let index = 0; index < list.length; index += 1) {
    const bytes = list[index] instanceof Uint8Array ? list[index] : Uint8Array.from(list[index] || []);
    const type = detectImageType(bytes);
    if (!type) throw new Error("generated image bytes are not PNG/JPEG/WebP");
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("photo", new Blob([bytes], { type: type.mime }), `nailmood-ai-${index + 1}.${type.ext}`);
    form.set("caption", `${captionPrefix} ${index + 1}/${list.length}`);
    const response = await fetcher(`${root}/bot${token}/sendPhoto`, { method: "POST", body: form });
    if (!response.ok) throw new Error(`sendPhoto failed: ${response.status} ${await response.text().catch(() => "")}`.slice(0, 600));
    const payload = await response.json().catch(() => null);
    const sizes = payload?.result?.photo;
    const fileId = Array.isArray(sizes) && sizes.length ? String(sizes[sizes.length - 1]?.file_id || "") : "";
    const entry = { fileId, blobId: 0, sizeBytes: 0 };
    if (db) {
      try {
        // D1 BLOB ограничен ~2 МБ: провайдер отдаёт 1.3–2.4 МБ, поэтому превышение
        // не валит доставку — копия просто не попадает в архив (факт в консоли).
        if (bytes.length > 2 * 1024 * 1024) {
          console.error(`generation copy skipped: ${bytes.length} bytes exceeds the 2 MB D1 blob limit (image ${index + 1})`);
        } else {
          const inserted = await db.prepare(
            "INSERT INTO media_blobs (mime_type,data,size_bytes,file_name) VALUES (?,?,?,?)"
          ).bind(type.mime, bytes, bytes.length, `ai-concept-${index + 1}.${type.ext}`).run();
          entry.blobId = Number(inserted?.meta?.last_row_id || 0);
          entry.sizeBytes = bytes.length;
        }
      } catch (error) {
        console.error("generation copy failed", index + 1, error?.message || error);
      }
    }
    saved.push(entry);
  }
  if (generationId && db) {
    try {
      await db.prepare("UPDATE generations SET output_json=? WHERE id=?")
        .bind(JSON.stringify(saved), generationId)
        .run();
    } catch (error) {
      console.error("generation output_json failed", error?.message || error);
    }
  }
  return saved;
}
