// T1-A: Pinterest-контур на воркере — scan/import роуты (owner-HMAC), порт
// pinterest_fetch на fetch. Провайдер Pinterest и AI мокаются через env.FETCH.
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import { parsePinterestUrl, extractImageKey, toPinItems } from "../src/pinterest.js";
import { createDb } from "./real-sql-harness.mjs";

const SECRET = "bot-secret";

function signedBotToken(telegramId, exp = Math.floor(Date.now() / 1000) + 60) {
  const encoded = Buffer.from(JSON.stringify({ telegram_id: telegramId, exp })).toString("base64");
  return `${encoded}.${createHmac("sha256", SECRET).update(encoded).digest("base64")}`;
}
const ownerAuth = { Authorization: `Bearer ${signedBotToken(99)}` };
const strangerAuth = { Authorization: `Bearer ${signedBotToken(777)}` };

const ANALYSIS = {
  is_manicure_photo: true, relevance_confidence: 0.95,
  title: "Молочный френч", description: "Нежный френч.",
  shape: "миндаль", length: "средние", colors: ["нежно-розовый"],
  style: "нежный", decor: ["чёрные точки"], materials: ["покрытие гель-лаком"],
  technique: ["глянцевое покрытие", "французский маникюр"], design_types: ["горошек"],
  confidence: { shape: 0.9, length: 0.9, colors: 0.9, style: 0.9, decor: 0.9, materials: 0.9, technique: 0.9, design_types: 0.9 },
  inferred: { technique: [], decor: [] },
};

// PNG-магия — валидные байты картинки для Blob.
const PNG_BYTES = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 2, 0, 0, 0, 3, 8, 2, 0, 0, 0]);

// Мок Pinterest-ресурсов: один пин с картинкой image_key "abc123".
const PIN = {
  id: "555000111",
  images: { orig: { url: "https://i.pinimg.com/originals/ab/c1/23/abc123def.png", width: 736, height: 736 } },
  title: "Френч", pinner: { username: "nailmaster" }, board: { id: "board-1" },
};

function pinterestFetch() {
  return async (url) => {
    const target = String(url);
    if (target.includes("BaseSearchResource")) {
      return Response.json({ resource_response: { status: "success", data: { results: [PIN] }, bookmark: "" } });
    }
    if (target.includes("pinimg.com")) {
      return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
    }
    throw new Error(`unexpected fetch: ${target}`);
  };
}

function aiFetch(responses = [ANALYSIS, { visible: {}, confidence: {} }]) {
  const queue = [...responses];
  return async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(queue.shift()) } }] }), { status: 200, headers: { "content-type": "application/json" } });
}

const envFor = (db, extra = {}) => ({
  DB: db, BOT_AUTH_SECRET: SECRET, ADMIN_TELEGRAM_USER_ID: "99",
  AI_API_KEY: "k", AI_BASE_URL: "https://fake.local/v1", AI_ANALYZER_MODEL: "analyzer-x",
  // Пул разметки — tooken.club (19.12.2026); в тестах направляем на мок-сервер,
  // поэтому TOOKEN_ANALYZER_BASE_URL = fake.local.
  TOOKEN_ANALYZER_KEY: "tooken-test-key", TOOKEN_ANALYZER_BASE_URL: "https://fake.local/v1",
  ...extra,
});

describe("pinterest helpers", () => {
  it("parsePinterestUrl: поиск и доска", () => {
    expect(parsePinterestUrl("https://ru.pinterest.com/search/pins/?q=%D0%BC%D0%B0%D0%BD%D0%B8%D0%BA%D1%8E%D1%80")).toEqual({ kind: "search", query: "маникюр" });
    expect(parsePinterestUrl("https://www.pinterest.com/nailmaster/winter-nails/")).toMatchObject({ kind: "board", username: "nailmaster", slug: "winter-nails" });
    expect(() => parsePinterestUrl("https://pinterest.com/onlyuser/")).toThrow();
  });

  it("extractImageKey: CDN-id без расширения, стабилен между размерами", () => {
    expect(extractImageKey("https://i.pinimg.com/originals/07/41/6d/07416d1e.png")).toBe("07416d1e");
    expect(extractImageKey("https://i.pinimg.com/736x/07/41/6d/07416d1e.jpg")).toBe("07416d1e");
  });

  it("toPinItems: без дубликатов по image_key", () => {
    const items = toPinItems([PIN, { ...PIN, id: "other" }]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ pin_id: "555000111", image_key: "abc123def", author: "nailmaster" });
  });
});

describe("GET /internal/catalog/pinterest/scan", () => {
  it("чужой токен → 401", async () => {
    const response = await worker.fetch(new Request("https://api.example/internal/catalog/pinterest/scan?url=https://pinterest.com/x/y", {
      headers: strangerAuth,
    }), envFor(createDb()));
    expect(response.status).toBe(401);
  });

  it("владелец: свежие пины, повторный скан — 0 fresh (журнал D1)", async () => {
    const db = createDb();
    const env = envFor(db, { FETCH: pinterestFetch() });
    const first = await worker.fetch(new Request("https://api.example/internal/catalog/pinterest/scan?url=https://pinterest.com/search/pins/?q=nails", {
      headers: ownerAuth,
    }), env);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.found).toBe(1);
    expect(firstBody.fresh).toHaveLength(1);
    // Помечаем увиденное (как это делает import).
    const { markSeen } = await import("../src/pinterest.js");
    await markSeen(db, `pin:${firstBody.fresh[0].pin_id}`, "pinterest");
    const second = await worker.fetch(new Request("https://api.example/internal/catalog/pinterest/scan?url=https://pinterest.com/search/pins/?q=nails", {
      headers: ownerAuth,
    }), envFor(db, { FETCH: pinterestFetch() }));
    const secondBody = await second.json();
    expect(secondBody.fresh).toHaveLength(0);
    expect(secondBody.skippedSeen).toBe(1);
  });
});

describe("POST /internal/catalog/pinterest/import", () => {
  const pinPayload = (db) => ({
    pins: [{
      pin_id: "555000111",
      image_url: "https://i.pinimg.com/originals/ab/c1/23/abc123def.png",
      image_key: "abc123def",
      title: "Френч", author: "nailmaster",
    }],
  });

  it("чужой токен → 401", async () => {
    const response = await worker.fetch(new Request("https://api.example/internal/catalog/pinterest/import", {
      method: "POST", headers: { ...strangerAuth, "content-type": "application/json" },
      body: JSON.stringify(pinPayload()),
    }), envFor(createDb(), { FETCH: pinterestFetch() }));
    expect(response.status).toBe(401);
  });

  it("пустое тело / не массив → 400", async () => {
    for (const body of ["{}", JSON.stringify({ pins: [] }), "null"]) {
      const response = await worker.fetch(new Request("https://api.example/internal/catalog/pinterest/import", {
        method: "POST", headers: { ...ownerAuth, "content-type": "application/json" }, body,
      }), envFor(createDb()));
      expect(response.status).toBe(400);
    }
  });

  it("владелец: карточка в D1, blob на месте, журнал увиденного заполнен (real SQL)", async () => {
    const db = createDb();
    const fetcher = vi.fn(async (url) => {
      const target = String(url);
      if (target.includes("pinimg.com")) return new Response(PNG_BYTES, { status: 200 });
      if (target.includes("fake.local")) return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(ANALYSIS) } }] }), { status: 200, headers: { "content-type": "application/json" } });
      throw new Error(`unexpected: ${target}`);
    });
    const response = await worker.fetch(new Request("https://api.example/internal/catalog/pinterest/import", {
      method: "POST", headers: { ...ownerAuth, "content-type": "application/json" },
      body: JSON.stringify(pinPayload()),
    }), envFor(db, { FETCH: fetcher }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.summary.imported).toBe(1);
    const design = await db.prepare("SELECT image_path,source_type,status,catalog_kind,title,decor FROM designs WHERE id=?").bind(body.results[0].design_id).first();
    expect(design.image_path).toMatch(/^blob:\d+$/);
    expect(design.source_type).toBe("Pinterest");
    expect(design.status).toBe("опубликован");
    expect(design.catalog_kind).toBe("общий");
    expect(JSON.parse(design.decor)).toEqual(["точки"]);
    const blobCount = await db.prepare("SELECT COUNT(*) AS n, SUM(size_bytes) AS total FROM media_blobs").first();
    expect(Number(blobCount.n)).toBe(1);
    expect(Number(blobCount.total)).toBe(PNG_BYTES.length);
    const seen = await db.prepare("SELECT COUNT(*) AS n FROM catalog_ingest_log WHERE source_id='pin:555000111'").first();
    expect(Number(seen.n)).toBe(1);
  });

  it("дубль по содержимому: второй импорт той же картинки → duplicate, без новой карточки", async () => {
    const db = createDb();
    const fetcher = async (url) => {
      const target = String(url);
      if (target.includes("pinimg.com")) return new Response(PNG_BYTES, { status: 200 });
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(ANALYSIS) } }] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const env = envFor(db, { FETCH: fetcher });
    const first = await worker.fetch(new Request("https://api.example/internal/catalog/pinterest/import", {
      method: "POST", headers: { ...ownerAuth, "content-type": "application/json" }, body: JSON.stringify(pinPayload()),
    }), env);
    const firstBody = await first.json();
    // Тот же контент под другим image_key (другой размер той же картинки).
    const second = await worker.fetch(new Request("https://api.example/internal/catalog/pinterest/import", {
      method: "POST", headers: { ...ownerAuth, "content-type": "application/json" },
      body: JSON.stringify({ pins: [{ pin_id: "", image_url: "https://i.pinimg.com/736x/ab/c1/23/otherkey.png", image_key: "otherkey" }] }),
    }), env);
    const secondBody = await second.json();
    expect(secondBody.summary.duplicate).toBe(1);
    const count = await db.prepare("SELECT COUNT(*) AS n FROM designs").first();
    expect(Number(count.n)).toBe(1);
    expect(secondBody.results[0].design_id).toBe(firstBody.results[0].design_id);
  });

  it("IrrelevantImageError → not_manicure, blob удалён, карточки нет", async () => {
    const db = createDb();
    let call = 0;
    const fetcher = async (url) => {
      const target = String(url);
      if (target.includes("pinimg.com")) return new Response(PNG_BYTES, { status: 200 });
      call += 1;
      const analysis = call === 1 ? { ...ANALYSIS, is_manicure_photo: false, relevance_confidence: 0.2 } : { visible: {}, confidence: {} };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(analysis) } }] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const response = await worker.fetch(new Request("https://api.example/internal/catalog/pinterest/import", {
      method: "POST", headers: { ...ownerAuth, "content-type": "application/json" }, body: JSON.stringify(pinPayload()),
    }), envFor(db, { FETCH: fetcher }));
    const body = await response.json();
    expect(body.summary.not_manicure).toBe(1);
    const designs = await db.prepare("SELECT COUNT(*) AS n FROM designs").first();
    expect(Number(designs.n)).toBe(0);
    const blobs = await db.prepare("SELECT COUNT(*) AS n FROM media_blobs").first();
    expect(Number(blobs.n)).toBe(0);
  });
});

describe("POST /internal/catalog/pinterest/sync", () => {
  const cardPayload = () => ({
    cards: [{
      design_id: 249,
      image_key: "old-local-249",
      mime_type: "image/png",
      data_base64: Buffer.from(PNG_BYTES).toString("base64"),
    }],
  });

  it("чужой токен → 401", async () => {
    const response = await worker.fetch(new Request("https://api.example/internal/catalog/pinterest/sync", {
      method: "POST", headers: { ...strangerAuth, "content-type": "application/json" },
      body: JSON.stringify(cardPayload()),
    }), envFor(createDb()));
    expect(response.status).toBe(401);
  });

  it("владелец: карточка мигрирует с blob и разметкой, дедуп по хэшу", async () => {
    const db = createDb();
    const fetcher = async (url) => {
      const target = String(url);
      if (target.includes("fake.local")) return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(ANALYSIS) } }] }), { status: 200, headers: { "content-type": "application/json" } });
      throw new Error(`unexpected: ${target}`);
    };
    const env = envFor(db, { FETCH: fetcher });
    const first = await worker.fetch(new Request("https://api.example/internal/catalog/pinterest/sync", {
      method: "POST", headers: { ...ownerAuth, "content-type": "application/json" }, body: JSON.stringify(cardPayload()),
    }), env);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.summary.imported).toBe(1);
    const design = await db.prepare("SELECT image_path,source_type,status FROM designs WHERE id=?").bind(firstBody.results[0].new_id).first();
    expect(design.image_path).toMatch(/^blob:\d+$/);
    expect(design.source_type).toBe("Pinterest");
    expect(design.status).toBe("опубликован");

    // Тот же контент ещё раз → duplicate.
    const second = await worker.fetch(new Request("https://api.example/internal/catalog/pinterest/sync", {
      method: "POST", headers: { ...ownerAuth, "content-type": "application/json" }, body: JSON.stringify(cardPayload()),
    }), env);
    const secondBody = await second.json();
    expect(secondBody.summary.duplicate).toBe(1);
    const count = await db.prepare("SELECT COUNT(*) AS n FROM designs").first();
    expect(Number(count.n)).toBe(1);
  });
});
