// Реанализ каталога (28.10.2026): POST /internal/catalog/reanalyze — авторизация
// владельца (HMAC-токен), multipart с designId+image, перезапись designs
// канонической разметкой. IrrelevantImageError → 422 без записи.
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";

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

// fetch воркера перехватывает исходящий HTTP через env.FETCH: подменяем его
// «API провайдера» ответом-заглушкой (как analyze.test.js / bot-main.test.js).
function fakeProviderFetch(responses) {
  return async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(responses.shift()) } }] }), { status: 200, headers: { "content-type": "application/json" } });
}

function dbMock({ designRow = null, runChanges = 1 } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        sql,
        bind(...args) { calls.push({ sql: String(sql), args }); return this; },
        async first() { return sql.includes("FROM designs WHERE id=?") ? designRow : null; },
        async all() { return { results: [] }; },
        async run() { return { success: true, meta: { changes: runChanges } }; },
      };
    },
    async batch(statements) { return statements.map(() => ({ success: true, meta: { changes: 1 } })); },
  };
}

const multipartBody = (designId) => {
  const form = new FormData();
  form.append("designId", String(designId));
  form.append("image", new Blob([Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])], { type: "image/jpeg" }), "photo.jpg");
  return form;
};

const envFor = (db, extra = {}) => ({
  DB: db, BOT_AUTH_SECRET: SECRET, ADMIN_TELEGRAM_USER_ID: "99",
  AI_API_KEY: "k", AI_BASE_URL: "https://fake.local/v1", AI_ANALYZER_MODEL: "analyzer-x",
  // Пул разметки — только tokify (04.11); в тестах направляем на мок.
  TOOKEN_ANALYZER_KEY: "tooken-test-key", TOOKEN_ANALYZER_BASE_URL: "https://fake.local/v1",
  FETCH: fakeProviderFetch([ANALYSIS, { visible: {}, confidence: {} }]),
  ...extra,
});

describe("POST /internal/catalog/reanalyze", () => {
  it("чужой токен → 401, разметка не вызывается", async () => {
    const db = dbMock();
    const response = await worker.fetch(new Request("https://api.example/internal/catalog/reanalyze", {
      method: "POST", headers: strangerAuth, body: multipartBody(7),
    }), envFor(db));
    expect(response.status).toBe(401);
    expect(db.calls.filter(c => c.sql.includes("UPDATE designs")).length).toBe(0);
  });

  it("не multipart → 400", async () => {
    const response = await worker.fetch(new Request("https://api.example/internal/catalog/reanalyze", {
      method: "POST", headers: { ...ownerAuth, "content-type": "application/json" },
      body: JSON.stringify({ designId: 7 }),
    }), envFor(dbMock()));
    expect(response.status).toBe(400);
  });

  it("карточки нет → 404", async () => {
    const response = await worker.fetch(new Request("https://api.example/internal/catalog/reanalyze", {
      method: "POST", headers: ownerAuth, body: multipartBody(404),
    }), envFor(dbMock({ designRow: null })));
    expect(response.status).toBe(404);
  });

  it("IrrelevantImageError → 422, UPDATE не выполняется", async () => {
    const db = dbMock({ designRow: { id: 7, image_path: "photos/x.jpg" } });
    const env = envFor(db, { FETCH: fakeProviderFetch([{ ...ANALYSIS, is_manicure_photo: false }, {}]) });
    const response = await worker.fetch(new Request("https://api.example/internal/catalog/reanalyze", {
      method: "POST", headers: ownerAuth, body: multipartBody(7),
    }), env);
    expect(response.status).toBe(422);
    expect(db.calls.filter(c => c.sql.includes("UPDATE designs")).length).toBe(0);
  });

  it("успех: UPDATE designs с канонической разметкой (style/decor/materials/technique/design_types)", async () => {
    const db = dbMock({ designRow: { id: 7, image_path: "photos/x.jpg" } });
    const response = await worker.fetch(new Request("https://api.example/internal/catalog/reanalyze", {
      method: "POST", headers: ownerAuth, body: multipartBody(7),
    }), envFor(db));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(body.style).toBe("романтический");
    expect(body.decor).toEqual(["точки"]);
    expect(body.materials).toEqual(["гель-лак"]);
    expect(body.technique).toEqual(["френч"]);
    expect(body.technique).not.toContain("глянцевое покрытие");
    const update = db.calls.find(c => c.sql.includes("UPDATE designs"));
    expect(update).toBeTruthy();
    // bind-порядок из роута: title=0, description=1, shape=2, length=3, colors=4, style=5,
    // decor=6, materials=7, technique=8, design_types=9, ai_analyzed_at=10, ...
    expect(JSON.parse(update.args[4])).toEqual(["нежно-розовый", "розовый"]);
    expect(update.args[5]).toBe("романтический");
    expect(JSON.parse(update.args[9])).toEqual(["маникюр в горошек"]);
    expect(typeof update.args[10]).toBe("string"); // ai_analyzed_at ISO
  });

  // F2-007: без лимита размера и rate-limit роут гонит произвольные байты
  // в base64 к AI-провайдеру — биллинг-дыра даже при owner-HMAC.
  it("картинка больше 2 МБ → 413, провайдер не вызывается", async () => {
    const db = dbMock({ designRow: { id: 7, image_path: "photos/x.jpg" } });
    const fetcher = vi.fn();
    const big = new Uint8Array(2 * 1024 * 1024 + 1);
    const form = new FormData();
    form.append("designId", "7");
    form.append("image", new Blob([big], { type: "image/jpeg" }), "big.jpg");
    const response = await worker.fetch(new Request("https://api.example/internal/catalog/reanalyze", {
      method: "POST", headers: ownerAuth, body: form,
    }), envFor(db, { FETCH: fetcher }));
    expect(response.status).toBe(413);
    expect(fetcher).not.toHaveBeenCalled();
    expect(db.calls.filter(c => c.sql.includes("UPDATE designs")).length).toBe(0);
  });

  it("rate-limit reanalyze 10/час: 11-й запрос в окне → 429", async () => {
    // rate-limit живёт в отдельном dbMock: batches для request_rate_limits
    // возвращают changes по счётчику вызовов — 10 пропусков, дальше 0.
    let counter = 0;
    const db = dbMock({ designRow: { id: 7, image_path: "photos/x.jpg" } });
    db.batch = async (statements) => {
      counter += 1;
      return statements.map(() => ({ success: true, meta: { changes: counter > 10 ? 0 : 1 } }));
    };
    let lastStatus = 200;
    let servedCount = 0;
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await worker.fetch(new Request("https://api.example/internal/catalog/reanalyze", {
        method: "POST", headers: ownerAuth, body: multipartBody(7),
      }), envFor(db));
      lastStatus = response.status;
      if (lastStatus === 429) break;
      servedCount += 1;
    }
    expect(lastStatus).toBe(429);
    expect(servedCount).toBe(10);
    expect(db.calls.filter(c => c.sql.includes("UPDATE designs")).length).toBe(10);
    const limitBatches = db.calls.flatMap(c => Array.isArray(c.batch) ? c.batch : [c])
      .filter(s => String(s.sql).includes("INSERT INTO request_rate_limits"));
    expect(limitBatches.length).toBe(11);
    expect(limitBatches.every(s => s.args.includes("reanalyze"))).toBe(true);
    expect(limitBatches.every(s => s.args.at(-1) === 10)).toBe(true);
  });
});
