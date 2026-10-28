// Тесты src/analyze.js (фаза 3.5): mock-сервер chat/completions (паттерн
// bot-main.test.js), проверка порогов, нормализации и merge-логики из importer.py.
import { createServer } from "node:http";
import { describe, expect, it, beforeAll, afterAll, beforeEach } from "vitest";
import {
  analyzeImage, validateAnalysis, mergeVerification, normalizeLength,
  normalizeMetadataTags, normalizeStyle, IrrelevantImageError, AIQuotaError,
} from "../src/analyze.js";

const BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

const BASE_ANALYSIS = {
  is_manicure_photo: true,
  relevance_confidence: 0.95,
  title: "Молочный френч",
  description: "Нежный молочный френч на короткие ногти.",
  shape: "миндалевидная",
  length: "средняя",
  colors: ["молочный", "белый"],
  style: "нежный",
  decor: ["блестки"],
  materials: ["гель-лак"],
  technique: ["французский маникюр"],
  design_types: ["френч"],
  confidence: { shape: 0.9, length: 0.9, colors: 0.9, style: 0.9, decor: 0.9, materials: 0.9, technique: 0.9, design_types: 0.9 },
  inferred: { technique: [], decor: [] },
};

let server;
let apiRoot;
let requests;
// Очередь ответов chat/completions: объект {json} (или {status, errorText}).
let responses;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      requests.push({ url: req.url, body });
      const next = responses.length ? responses.shift() : { json: {} };
      const send = (status, payload) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(payload));
      };
      if (next.status && next.status !== 200) return send(next.status, { error: next.errorText || "failed" });
      return send(200, { choices: [{ message: { content: typeof next.json === "function" ? next.json(body) : JSON.stringify(next.json) } }] });
    });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  apiRoot = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => server?.close());
beforeEach(() => { requests = []; responses = []; });

const envFor = (extra = {}) => ({ AI_API_KEY: "k", AI_BASE_URL: `${apiRoot}/v1`, AI_ANALYZER_MODEL: "analyzer-x", AI_MODEL: "fallback-x", ...extra });

function queueAnalysis(analysis = BASE_ANALYSIS) { responses.push({ json: analysis }); }
function queueVerification(verification) { responses.push({ json: verification }); }

describe("analyzeImage", () => {
  it("счастливый путь: два запроса, model=AI_ANALYZER_MODEL, response_format json_object", async () => {
    queueAnalysis();
    queueVerification({ visible: {}, confidence: {} });
    const result = await analyzeImage(envFor(), { bytes: BYTES });
    expect(requests.length).toBe(2);
    for (const call of requests) {
      expect(call.url).toBe("/v1/chat/completions");
      expect(call.body.model).toBe("analyzer-x");
      expect(call.body.response_format).toEqual({ type: "json_object" });
      expect(call.body.messages[0].content[1].type).toBe("image_url");
    }
    expect(requests[0].body.max_tokens).toBe(700);
    expect(requests[1].body.max_tokens).toBe(350);
    // Нормализация из catalog.py/importer.py.
    expect(result.shape).toBe("миндаль");
    expect(result.length).toBe("средние");
    expect(result.style).toBe("романтический"); // алиас «нежный» → канон
    expect(result.decor).toEqual(["блёстки"]);
    expect(result.technique).toEqual(["френч"]);
    expect(result.ai_review_status).toBe("проверено AI");
    expect(result.title).toBe("Молочный френч");
  });

  it("AI_ANALYZER_MODEL не задан — используется AI_MODEL", async () => {
    queueAnalysis();
    queueVerification({});
    await analyzeImage(envFor({ AI_ANALYZER_MODEL: "" }), { bytes: BYTES });
    expect(requests[0].body.model).toBe("fallback-x");
  });

  it("verification упал (500) — основная разметка возвращается", async () => {
    queueAnalysis();
    responses.push({ status: 500 });
    const result = await analyzeImage(envFor(), { bytes: BYTES });
    expect(result.title).toBe("Молочный френч");
    expect(result.ai_review_status).toBe("проверено AI");
  });

  it("is_manicure_photo=false — IrrelevantImageError", async () => {
    queueAnalysis({ ...BASE_ANALYSIS, is_manicure_photo: false });
    queueVerification({});
    await expect(analyzeImage(envFor(), { bytes: BYTES })).rejects.toThrow(IrrelevantImageError);
  });

  it("relevance_confidence=0.5 — IrrelevantImageError", async () => {
    queueAnalysis({ ...BASE_ANALYSIS, relevance_confidence: 0.5 });
    queueVerification({});
    await expect(analyzeImage(envFor(), { bytes: BYTES })).rejects.toThrow(IrrelevantImageError);
  });

  it("429 на первом запросе — AIQuotaError", async () => {
    responses.push({ status: 429, errorText: "rate limit exceeded" });
    await expect(analyzeImage(envFor(), { bytes: BYTES })).rejects.toThrow(AIQuotaError);
  });

  it("402 — AIQuotaError", async () => {
    responses.push({ status: 402 });
    await expect(analyzeImage(envFor(), { bytes: BYTES })).rejects.toThrow(AIQuotaError);
  });

  it("500 без слов квоты — обычная ошибка с текстом провайдера", async () => {
    responses.push({ status: 500, errorText: "internal boom" });
    await expect(analyzeImage(envFor(), { bytes: BYTES })).rejects.toThrow(/Vision API request failed: 500/);
  });

  it("битый JSON в content — Error «AI вернул некорректный JSON»", async () => {
    responses.push({ json: () => "не json {{{" });
    await expect(analyzeImage(envFor(), { bytes: BYTES })).rejects.toThrow("AI вернул некорректный JSON");
  });

  it("конфигурация не задана — Error про AI_API_KEY", async () => {
    await expect(analyzeImage({ AI_BASE_URL: "", AI_API_KEY: "" }, { bytes: BYTES }))
      .rejects.toThrow("Для AI-разметки нужны AI_API_KEY, AI_BASE_URL и AI_ANALYZER_MODEL");
  });

  it("пустые байты — Error", async () => {
    await expect(analyzeImage(envFor(), { bytes: new Uint8Array(0) })).rejects.toThrow("Пустое изображение");
  });

  it("промпт содержит подсказки формы/длины и data URL изображения", async () => {
    queueAnalysis();
    queueVerification({});
    await analyzeImage(envFor(), { bytes: BYTES, shapeHint: "миндаль", lengthHint: "длинные" });
    const prompt = requests[0].body.messages[0].content[0].text;
    expect(prompt).toContain("форма=миндаль, длина=длинные");
    expect(prompt).toContain("строгий визуальный редактор");
    expect(requests[0].body.messages[0].content[1].image_url.url).toMatch(/^data:image\/jpeg;base64,/);
  });
});

describe("validateAnalysis (пороги уверенности)", () => {
  // Порог CONFIDENCE_THRESHOLD = 0.5 (понижен с 0.75 после реанализа 29.10:
  // модели систематически занижали уверенность, половина полей обнулялась).
  it("confidence decor=0.4 (ниже порога 0.5) — decor очищен, ai_review_status «нужна проверка»", () => {
    const result = validateAnalysis({ ...BASE_ANALYSIS, confidence: { ...BASE_ANALYSIS.confidence, decor: 0.4 } });
    expect(result.decor).toEqual([]);
    expect(result.ai_review_status).toBe("нужна проверка");
  });

  it("confidence decor=0.5 (ровно порог) — decor сохранён", () => {
    const result = validateAnalysis({ ...BASE_ANALYSIS, confidence: { ...BASE_ANALYSIS.confidence, decor: 0.5 } });
    expect(result.decor).toEqual(["блёстки"]);
  });

  it("confidence shape=0.4 — скалярное поле становится «неизвестно»", () => {
    const result = validateAnalysis({ ...BASE_ANALYSIS, confidence: { ...BASE_ANALYSIS.confidence, shape: 0.4 } });
    expect(result.shape).toBe("неизвестно");
  });

  it("inferred-значения исключаются из списков", () => {
    const result = validateAnalysis({
      ...BASE_ANALYSIS,
      decor: ["блёстки", "стразы"],
      inferred: { technique: [], decor: ["стразы"] },
    });
    expect(result.decor).toEqual(["блёстки"]);
  });

  it("title пустой — Error «AI вернул неверное поле title»", () => {
    expect(() => validateAnalysis({ ...BASE_ANALYSIS, title: "  " })).toThrow("AI вернул неверное поле title");
  });

  it("colors не список строк — Error", () => {
    expect(() => validateAnalysis({ ...BASE_ANALYSIS, colors: [1, 2] })).toThrow("AI вернул неверное поле colors");
  });
});

describe("mergeVerification", () => {
  it("verification technique confidence=0.4 (ниже порога) — technique очищен, статус «нужна проверка»", () => {
    const analysis = validateAnalysis(BASE_ANALYSIS);
    const merged = mergeVerification(analysis, { visible: { technique: ["френч"] }, confidence: { technique: 0.4 } });
    expect(merged.technique).toEqual([]);
    expect(merged.ai_review_status).toBe("нужна проверка");
  });

  it("visible заменяет значения decor", () => {
    const analysis = validateAnalysis(BASE_ANALYSIS);
    const merged = mergeVerification(analysis, { visible: { decor: ["стразы"] }, confidence: { decor: 0.9 } });
    expect(merged.decor).toEqual(["стразы"]);
  });

  it("пустая verification не меняет разметку", () => {
    const analysis = validateAnalysis(BASE_ANALYSIS);
    const merged = mergeVerification(analysis, {});
    expect(merged.decor).toEqual(analysis.decor);
    expect(merged.ai_review_status).toBe("проверено AI");
  });
});

describe("нормализаторы (catalog.py)", () => {
  it("normalizeLength: синонимы → канонические", () => {
    expect(normalizeLength("средняя")).toBe("средние");
    expect(normalizeLength("SHORT")).toBe("короткие");
    expect(normalizeLength("mid")).toBe("средние");
    expect(normalizeLength("что угодно")).toBe("неизвестно");
    expect(normalizeLength(null)).toBe("неизвестно");
  });

  it("normalizeMetadataTags: алиасы, дедуп, «неизвестно» отбрасывается", () => {
    expect(normalizeMetadataTags("decor", ["блестки", "глиттер", "Блёстки"])).toEqual(["блёстки"]);
    expect(normalizeMetadataTags("colors", ["черный", "неизвестно", ""])).toEqual(["чёрный"]);
    expect(normalizeMetadataTags("technique", ["французский маникюр"])).toEqual(["френч"]);
    expect(normalizeMetadataTags("colors", [1, null])).toEqual([]);
  });
});

describe("закрытые каноны списковых полей", () => {
  it("decor: хвосты из прода мапятся в канон", () => {
    expect(normalizeMetadataTags("decor", ["чёрные точки", "жемчужины", "цветок"])).toEqual(["точки", "жемчуг", "цветы"]);
  });

  it("decor: значение мимо канона дропается", () => {
    expect(normalizeMetadataTags("decor", ["стразы", "чужое значение"])).toEqual(["стразы"]);
  });

  it("decor: алиас «объемные цветы» → объёмные элементы (обратная совместимость)", () => {
    expect(normalizeMetadataTags("decor", ["объемные цветы"])).toEqual(["объёмные элементы"]);
  });

  it("design_types: горошек → маникюр в горошек", () => {
    expect(normalizeMetadataTags("design_types", ["горошек"])).toEqual(["маникюр в горошек"]);
  });

  it("technique: «глянцевое покрытие» дропается, «рисунок кистью» → ручная роспись", () => {
    expect(normalizeMetadataTags("technique", ["глянцевое покрытие", "рисунок кистью"])).toEqual(["ручная роспись"]);
  });

  it("materials: покрытие гель-лаком → гель-лак, гелевое наращивание дропается", () => {
    expect(normalizeMetadataTags("materials", ["покрытие гель-лаком", "гелевое наращивание"])).toEqual(["гель-лак"]);
  });

  it("design_types: значение вне канона дропается (готический маникюр)", () => {
    expect(normalizeMetadataTags("design_types", ["френч", "готический маникюр"])).toEqual(["френч"]);
  });
});

describe("цветовая иерархия (COLOR_BASE)", () => {
  it("оттенок дополняется базовым цветом после него", () => {
    expect(normalizeMetadataTags("colors", ["нежно-розовый", "белый"])).toEqual(["нежно-розовый", "розовый", "белый"]);
  });

  it("базовый цвет не дублируется", () => {
    expect(normalizeMetadataTags("colors", ["нежно-розовый", "розовый"])).toEqual(["нежно-розовый", "розовый"]);
  });

  it("молочный — сам базовый, не расширяется", () => {
    expect(normalizeMetadataTags("colors", ["молочный"])).toEqual(["молочный"]);
  });

  it("телесный → + нюдовый", () => {
    expect(normalizeMetadataTags("colors", ["телесный"])).toEqual(["телесный", "нюдовый"]);
  });
});

describe("normalizeStyle", () => {
  it("алиас → канон", () => {
    expect(normalizeStyle("минималистичный")).toBe("минимализм");
    expect(normalizeStyle("нежный")).toBe("романтический");
  });

  it("каноническое значение проходит как есть", () => {
    expect(normalizeStyle("элегантный")).toBe("элегантный");
  });

  it("значение вне канона → неизвестно", () => {
    expect(normalizeStyle("свежий стиль")).toBe("неизвестно");
  });

  it("пустое/нечестное значение → неизвестно", () => {
    expect(normalizeStyle("")).toBe("неизвестно");
    expect(normalizeStyle(null)).toBe("неизвестно");
  });
});

describe("validateAnalysis: style через канон", () => {
  it("style «нежный» → «романтический»", () => {
    const result = validateAnalysis(BASE_ANALYSIS);
    expect(result.style).toBe("романтический");
  });

  it("style вне канона → «неизвестно»", () => {
    const result = validateAnalysis({ ...BASE_ANALYSIS, style: "шикарный" });
    expect(result.style).toBe("неизвестно");
  });
});

describe("mergeVerification: расширенная сверка", () => {
  it("visible.style (канон) с confidence 0.9 заменяет style", () => {
    const analysis = validateAnalysis(BASE_ANALYSIS);
    const merged = mergeVerification(analysis, { visible: { style: "минимализм" }, confidence: { style: 0.9 } });
    expect(merged.style).toBe("минимализм");
  });

  it("visible.style вне канона нормализуется в «неизвестно»", () => {
    const analysis = validateAnalysis(BASE_ANALYSIS);
    const merged = mergeVerification(analysis, { visible: { style: "строгий офисный" }, confidence: { style: 0.9 } });
    expect(merged.style).toBe("неизвестно");
  });

  it("visible.colors заменяет список цветов", () => {
    const analysis = validateAnalysis(BASE_ANALYSIS);
    const merged = mergeVerification(analysis, { visible: { colors: ["чёрный"] }, confidence: { colors: 0.9 } });
    expect(merged.colors).toContain("чёрный");
    expect(merged.colors).toEqual(["чёрный"]);
  });

  it("visible.materials заменяет список материалов", () => {
    const analysis = validateAnalysis(BASE_ANALYSIS);
    const merged = mergeVerification(analysis, { visible: { materials: ["акрил"] }, confidence: { materials: 0.9 } });
    expect(merged.materials).toEqual(["акрил"]);
  });

  it("confidence.colors=0.4 (ниже порога) — colors очищен", () => {
    const analysis = validateAnalysis(BASE_ANALYSIS);
    const merged = mergeVerification(analysis, { visible: { colors: ["чёрный"] }, confidence: { colors: 0.4 } });
    expect(merged.colors).toEqual([]);
    expect(merged.ai_review_status).toBe("нужна проверка");
  });
});
