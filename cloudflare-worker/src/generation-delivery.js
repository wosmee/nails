// Доставка AI-концептов в Telegram — общая для клиентского бота (bot-main.js)
// и сайта/очереди (index.js), чтобы «как картинка доходит до юзера» было ровно
// одно место.
//
// 08.11.2026 — что сломалось и почему так.
// Media-хост tokify перестал отдаваться ИЗ Cloudflare: заголовки приходят за
// ~150 мс (200, content-length честный), а тело рвётся «Network connection lost»
// ровно на ~40 с — и на range-запросе 1 МБ тоже. Прямой IP из CF режется 403
// (error 1003). Из Node те же ссылки качались за секунду, т.е. виноват исходящий
// канал воркера, а не провайдер (проба nailmood-gen-probe, tmp/gen-probe/).
//
// Первая попытка — отдать ссылку прямо в sendPhoto, пусть качает Telegram — НЕ
// сработала: Bot API отвечает 400 «failed to get HTTP URL content», т.е. сам
// Telegram эту ссылку тоже не берёт (у media-хоста стоит защита от hotlink).
//
// Рабочий обход: байты забираем через публичный image-CDN WordPress (Photon,
// i0.wp.com) — он качает картинку у tokify со своей стороны и отдаёт её нам
// целиком (проверено 4/4: PNG 0.4–1.7 МБ за 3–6 с из воркера). Дальше картинка
// уходит в Telegram обычным multipart'ом и остаётся копией в media_blobs.
//
// Если Photon когда-нибудь отвалится — downloadProviderImage вернёт пусто, и
// доставка честно упадёт в общий обработчик (кредит вернётся, юзер получит
// сообщение о сбое). Молча «успешно» ничего не отправится.

const DEFAULT_API_ROOT = "https://api.telegram.org";
// Публичный image-CDN, который отдаёт картинку провайдера нашему воркеру
// (прямой путь из CF не читается). Переопределяется env.IMAGE_PROXY_ROOT —
// нужен тестам и на случай смены CDN.
const DEFAULT_IMAGE_PROXY = "https://i0.wp.com";

// Медиа отдаётся с голого IP (http://185.x.x.x:4100) — этот адрес не годится ни
// из CF (403 error 1003), ни для прокси. Оставляем канонический домен провайдера.
export function normalizeGenerationMediaUrl(value) {
  try {
    const parsed = new URL(String(value || ""));
    if (parsed.port === "4100") return `https://tokify.sale${parsed.pathname}${parsed.search}`;
    return parsed.toString();
  } catch {
    return "";
  }
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

function detectImageType(bytes) {
  if (PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return { ext: "png", mime: "image/png" };
  if (JPEG_SIGNATURE.every((b, i) => bytes[i] === b)) return { ext: "jpg", mime: "image/jpeg" };
  if (String.fromCharCode(...bytes.slice(0, 4)) === "RIFF") return { ext: "webp", mime: "image/webp" };
  return null;
}

// Байты картинки провайдера через Photon. w=1536 отдаёт ~0.5–1 МБ — этого
// достаточно для концепта в чате и безопасно для D1-BLOB (лимит 2 МБ).
export async function downloadProviderImage(fetcher, url, { width = 1536, attempts = 3, proxyRoot = DEFAULT_IMAGE_PROXY } = {}) {
  const direct = normalizeGenerationMediaUrl(url);
  if (!direct) throw new Error("generated image URL is invalid");
  const bare = direct.replace(/^https?:\/\//, "");
  const root = String(proxyRoot || DEFAULT_IMAGE_PROXY).replace(/\/$/, "");
  const targets = [];
  if (width) targets.push(`${root}/${bare}?w=${width}&ssl=1`);
  targets.push(`${root}/${bare}?ssl=1`);
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    for (const target of targets) {
      try {
        const response = await fetcher(target, { headers: { "User-Agent": "nailmood-generator" } });
        if (!response.ok) throw new Error(`image proxy failed: ${response.status}`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        const type = detectImageType(bytes);
        if (!type) throw new Error("image proxy did not return an image");
        if (bytes.length > 2 * 1024 * 1024) throw new Error(`image too large for storage: ${bytes.length}`);
        return { bytes, ...type };
      } catch (error) {
        lastError = error;
      }
    }
    if (attempt < attempts - 1) await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
  }
  throw lastError || new Error("image download failed");
}

// Отправляет картинки в Telegram multipart'ом и сохраняет копию в D1.
// Возвращает [{ url, fileId, blobId, sizeBytes }]. Провал сохранения копии не
// валит доставку — юзер важнее архива, но факт пишется в консоль воркера.
export async function deliverGeneratedImages({
  db, env, token, apiRoot, chatId, urls, generationId = "",
  captionPrefix = "✨ AI-концепт",
}) {
  if (!token) throw new Error("main bot token is not configured");
  const fetcher = (env && env.FETCH) || fetch;
  const root = String(apiRoot || env?.TG_API_ROOT || DEFAULT_API_ROOT);
  const proxyRoot = env?.IMAGE_PROXY_ROOT || DEFAULT_IMAGE_PROXY;
  const list = Array.isArray(urls) ? urls : [];
  const saved = [];
  for (let index = 0; index < list.length; index += 1) {
    const url = normalizeGenerationMediaUrl(list[index]);
    const image = await downloadProviderImage(fetcher, url, { proxyRoot });
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("photo", new Blob([image.bytes], { type: image.mime }), `nailmood-ai-${index + 1}.${image.ext}`);
    form.set("caption", `${captionPrefix} ${index + 1}/${list.length}`);
    const response = await fetcher(`${root}/bot${token}/sendPhoto`, { method: "POST", body: form });
    if (!response.ok) throw new Error(`sendPhoto failed: ${response.status} ${await response.text().catch(() => "")}`.slice(0, 600));
    const payload = await response.json().catch(() => null);
    const sizes = payload?.result?.photo;
    const fileId = Array.isArray(sizes) && sizes.length ? String(sizes[sizes.length - 1]?.file_id || "") : "";
    const entry = { url, fileId, blobId: 0, sizeBytes: 0 };
    if (db) {
      try {
        const inserted = await db.prepare(
          "INSERT INTO media_blobs (mime_type,data,size_bytes,file_name) VALUES (?,?,?,?)"
        ).bind(image.mime, image.bytes, image.bytes.length, `ai-concept-${index + 1}.${image.ext}`).run();
        entry.blobId = Number(inserted?.meta?.last_row_id || 0);
        entry.sizeBytes = image.bytes.length;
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