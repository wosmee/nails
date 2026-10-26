// Пул моделей AI-разметки (распределение анализа по фото, 26.10.2026):
// analyzerPoolSize / analyzeWithPool из bot-main.js. Провайдеры — перехватывающий
// fetcher (env.FETCH), фиксирующий model/baseUrl каждого запроса.
import { describe, expect, it } from "vitest";
import { analyzerPoolSize, analyzeWithPool } from "../src/bot-main.js";
import { IrrelevantImageError } from "../src/analyze.js";

const BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);

const ANALYSIS = {
  is_manicure_photo: true,
  relevance_confidence: 0.95,
  title: "Молочный френч",
  description: "Нежный молочный френч.",
  shape: "миндаль",
  length: "средние",
  colors: ["молочный"],
  style: "нежный",
  decor: [],
  materials: ["гель-лак"],
  technique: ["френч"],
  design_types: ["френч"],
  confidence: { shape: 0.9, length: 0.9, colors: 0.9, style: 0.9, decor: 0.9, materials: 0.9, technique: 0.9, design_types: 0.9 },
  inferred: { technique: [], decor: [] },
};

const aiResponse = (content = ANALYSIS) => new Response(
  JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }),
  { status: 200, headers: { "content-type": "application/json" } },
);

// fetcher-шпион: пишет {model, baseUrl} каждого запроса; handler решает ответ.
function spyFetcher(handler = () => aiResponse()) {
  const calls = [];
  const fetcher = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ model: body.model, baseUrl: url.replace(/\/chat\/completions$/, ""), maxTokens: body.max_tokens });
    return handler(calls.length, body, url);
  };
  return { calls, fetcher };
}

function envFor(extra = {}) {
  return {
    AI_API_KEY: "tooken-key", AI_BASE_URL: "https://tooken.test/v1", AI_ANALYZER_MODEL: "terra",
    TOKIFY_AI_API_KEY: "tokify-key",
    ...extra,
  };
}

describe("analyzerPoolSize — пороги «фото → число моделей»", () => {
  it("1–4 фото: одна модель", () => {
    for (const position of [1, 2, 3, 4]) expect(analyzerPoolSize(position)).toBe(1);
  });
  it("5–14 фото: две модели", () => {
    for (const position of [5, 9, 14]) expect(analyzerPoolSize(position)).toBe(2);
  });
  it("15–30 фото: три модели", () => {
    for (const position of [15, 22, 30]) expect(analyzerPoolSize(position)).toBe(3);
  });
});

describe("analyzeWithPool — назначение и распределение", () => {
  it("одно фото размечает ровно одна модель, назначение детерминированное", async () => {
    const { calls, fetcher } = spyFetcher();
    const env = envFor({ FETCH: fetcher });
    const first = await analyzeWithPool(env, { bytes: BYTES, mimeType: "image/jpeg", userId: 777, count: 0 });
    expect(first.shape).toBe("миндаль");
    // analysis + verification — обе к одной и той же модели.
    const models = new Set(calls.map(c => c.model));
    expect(models.size).toBe(1);
    // Повтор с теми же userId/count — та же модель.
    const { calls: calls2, fetcher: fetcher2 } = spyFetcher();
    await analyzeWithPool(envFor({ FETCH: fetcher2 }), { bytes: BYTES, mimeType: "image/jpeg", userId: 777, count: 0 });
    expect(new Set(calls2.map(c => c.model))).toEqual(models);
  });

  it("пакет 5–14 фото распределяется по двум моделям без дублей назначения", async () => {
    const seen = new Map(); // count -> model
    for (let count = 4; count < 14; count++) {
      const { calls, fetcher } = spyFetcher();
      await analyzeWithPool(envFor({ FETCH: fetcher }), { bytes: BYTES, mimeType: "image/jpeg", userId: 777, count });
      const models = new Set(calls.map(c => c.model));
      expect(models.size).toBe(1); // фото не анализируют несколько моделей
      seen.set(count, [...models][0]);
    }
    // Две разные модели реально задействованы на соседних фото.
    expect(new Set(seen.values()).size).toBe(2);
  });

  it("15+ фото: пул расширяется до трёх моделей", async () => {
    const seen = new Set();
    for (const count of [14, 15, 16, 17]) {
      const { calls, fetcher } = spyFetcher();
      await analyzeWithPool(envFor({ FETCH: fetcher }), { bytes: BYTES, mimeType: "image/jpeg", userId: 111, count });
      seen.add([...new Set(calls.map(c => c.model))][0]);
    }
    expect(seen.size).toBe(3);
  });

  it("reasoning-модели tokify получают расширенный бюджет 4000/1000", async () => {
    const { calls, fetcher } = spyFetcher();
    // (111+15)%3 = 0 → назначение на sol, позиция 16 → пул из трёх.
    await analyzeWithPool(envFor({ FETCH: fetcher }), { bytes: BYTES, mimeType: "image/jpeg", userId: 111, count: 15 });
    const analysisCall = calls.find(c => c.maxTokens !== 1000);
    expect(analysisCall.model).toBe("gpt-5.6-sol");
    expect(analysisCall.baseUrl).toBe("https://tokify.sale/v1");
    expect(calls.map(c => c.maxTokens)).toEqual([4000, 1000]);
  });

  it("без TOKIFY_AI_API_KEY пул — только env-анализатор (обратная совместимость)", async () => {
    const { calls, fetcher } = spyFetcher();
    await analyzeWithPool(envFor({ TOKIFY_AI_API_KEY: "", FETCH: fetcher }), { bytes: BYTES, mimeType: "image/jpeg", userId: 777, count: 20 });
    expect(new Set(calls.map(c => c.model))).toEqual(new Set(["terra"]));
    expect(new Set(calls.map(c => c.baseUrl))).toEqual(new Set(["https://tooken.test/v1"]));
  });
});

describe("analyzeWithPool — фолбэки", () => {
  it("502 назначенной модели — фото уходит следующей в пуле", async () => {
    // Первый запрос (sol) — 502, дальше — успех. (111+15)%3=0 → старт с sol.
    const spy = spyFetcher((callNo, body) =>
      body.model === "gpt-5.6-sol" && callNo <= 2
        ? new Response(JSON.stringify({ error: { message: "Upstream unavailable." } }), { status: 502 })
        : aiResponse());
    const env = envFor({ FETCH: spy.fetcher });
    const result = await analyzeWithPool(env, { bytes: BYTES, mimeType: "image/jpeg", userId: 111, count: 15 });
    expect(result.shape).toBe("миндаль");
    const models = [...new Set(spy.calls.map(c => c.model))];
    expect(models[0]).toBe("gpt-5.6-sol");
    expect(models.some(m => m !== "gpt-5.6-sol")).toBe(true);
  });

  it("все модели легли — ошибка последней, карточка не создаётся", async () => {
    const spy = spyFetcher(() => new Response(JSON.stringify({ error: { message: "Upstream unavailable." } }), { status: 502 }));
    await expect(analyzeWithPool(envFor({ FETCH: spy.fetcher }), { bytes: BYTES, mimeType: "image/jpeg", userId: 111, count: 14 }))
      .rejects.toThrow(/Vision API request failed: 502/);
    expect(spy.calls.length).toBeGreaterThan(1); // цепочка фолбэков пройдена
  });

  it("«не маникюр» — окончательный ответ, фолбэк на другие модели НЕ выполняется", async () => {
    const spy = spyFetcher(() => aiResponse({ ...ANALYSIS, is_manicure_photo: false }));
    await expect(analyzeWithPool(envFor({ FETCH: spy.fetcher }), { bytes: BYTES, mimeType: "image/jpeg", userId: 111, count: 14 }))
      .rejects.toBeInstanceOf(IrrelevantImageError);
    expect(new Set(spy.calls.map(c => c.model)).size).toBe(1);
  });

  it("пустой пул (нет ни tokify, ни env-ключей) — внятная ошибка конфигурации", async () => {
    await expect(analyzeWithPool({ FETCH: spyFetcher().fetcher }, { bytes: BYTES, mimeType: "image/jpeg", userId: 1, count: 0 }))
      .rejects.toThrow("AI_API_KEY");
  });
});
