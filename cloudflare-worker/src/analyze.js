// Провайдер AI-разметки новых загрузок каталога (фаза 3.5 миграции ботов на CF).
// Порт app/importer.py:VisionAnalyzer + app/catalog.py:normalize_metadata_tags /
// normalize_length на fetch (OpenAI SDK в Workers не нужен, эндпоинт тот же —
// chat/completions c response_format json_object). Промпты, схемы и пороги
// скопированы из Python дословно: разметка бота и старого импортера обязана
// совпадать, иначе фильтры витрины разъедутся.
//
// Отличия от Python-версии — только транспорт:
// - байты приходят из Telegram (уже скачанные), а не читаются с диска;
// - ошибки квоты/лимита провайдера определяются по status/тексту HTTP-ответа.
import { normalizeShape } from "./bot-catalog.js";

const UNKNOWN = "неизвестно";

// Порог уверенности, ниже которого поле дропается/обнуляется. Был 0.75 (из
// Python-импортёра) — массовый реанализ 29.10 показал, что модели систематически
// занижают уверенность (materials 0/0.1 у половины карточек) и порог превращал
// разметку в пустоту. 0.5: покрытие важнее гипер-осторожности, «неизвестно»
// остаётся для реально неуверенных ответов.
const CONFIDENCE_THRESHOLD = 0.5;

export class IrrelevantImageError extends Error {
  constructor(message = "Фото не прошло проверку: это не уверенное фото маникюра") {
    super(message);
    this.name = "IrrelevantImageError";
  }
}

export class AIQuotaError extends Error {
  constructor(message = "Закончился лимит или доступ к AI API. Замени AI_API_KEY/баланс и перезапусти импорт.") {
    super(message);
    this.name = "AIQuotaError";
  }
}

// SHAPE_GUIDANCE из importer.py (эталоны форм для промпта).
const SHAPE_GUIDANCE = {
  "балерина": "ровный плоский верх, прямые углы около 90 градусов, сильное сужение боков к кончику; не квадрат и не заострённый стилет",
  "острый квадрат": "ровный плоский верх, острые углы около 90 градусов, прямые почти параллельные боковые линии; ширина кончика почти равна ширине у кутикулы",
  "мягкий квадрат": "ровный плоский верх, но заметно скруглённые углы и плавный переход к бокам; боковые линии почти параллельны",
  "круг": "короткий широкий полукруглый свободный край без плоских участков, углов и выраженного сужения",
  "овал": "вытянутый эллипсовидный дугообразный край без углов, с равномерным умеренным сужением и тупым округлым кончиком",
};

// Закрытые каноны списковых полей (whitelist): значение, не входящее в канон
// поля, в каталог не попадает. Каноны соответствуют спискам в тексте промпта.
// STYLE_CANON: скалярное поле, промпт говорит «русский стиль или неизвестно».
const STYLE_CANON = ["минимализм", "романтический", "яркий", "элегантный", "готический", "мультяшный", "геометрический", "ретро", "экстравагантный", "неизвестно"];
const STYLE_ALIASES = {
  "минималистичный": "минимализм", "нежный": "романтический", "романтичный": "романтический",
  "милый": "романтический", "игривый": "романтический", "гламурный": "яркий", "праздничный": "яркий",
  "графичный": "геометрический", "нежный романтический": "романтический", "минималистичный дизайн": "минимализм",
  "однотонный": "минимализм", "пастельный": "романтический", "нежный пастельный": "романтический",
  "эклектичный": "экстравагантный", "необычный": "экстравагантный", "абстрактный": null, // это design_types, не стиль
  "аниме": "мультяшный", "футуристичный": "экстравагантный", "swag": "яркий", "гранж": "готический",
  "контрастный": "геометрический", "классический": "элегантный",
};

// Канон decor: 14 значений.
const DECOR_CANON = ["стразы", "блёстки", "цветы", "звёзды", "банты", "точки", "полоски", "жемчуг", "объёмные элементы", "линии", "завитки", "листья", "сердца", "надписи"];

// Канон design_types: формы с «дизайн»/«маникюр», как в тексте промпта.
// «омбре» оставлено как самостоятельное значение design_types (это отдельная
// техника, переносить в «градиентный дизайн» без решения владельца нельзя).
const DESIGN_TYPES_CANON = [
  "френч", "цветной френч", "маникюр в горошек",
  "абстрактный дизайн", "цветочный дизайн", "геометрический дизайн", "полосатый дизайн",
  "объёмный дизайн", "мраморный дизайн", "мультяшный дизайн", "однотонный дизайн",
  "однотонный маникюр", "градиентный дизайн", "нюдовый дизайн", "акцентный дизайн",
  "разноцветный дизайн", "леопардовый дизайн", "кружевной дизайн", "дизайн с персонажами",
  "точечный дизайн", "анималистичный дизайн", "контурный дизайн", "контрастный дизайн",
  "клетчатый дизайн", "жемчужный дизайн", "дымчатый дизайн", "дизайн с пламенем",
  "двухцветный дизайн", "омбре",
];

// Канон technique: закрытый список техник (материалы — не техники).
const TECHNIQUE_CANON = ["френч", "ручная роспись", "градиент", "омбре", "однотонное покрытие", "объёмный декор", "объёмная лепка", "дотс", "втирка", "стемпинг", "хромирование", "мраморный эффект"];

// Канон materials: закрытый список из промпта.
const MATERIALS_CANON = ["натуральный ноготь", "обычный лак", "гель-лак", "прозрачная база", "каучуковая база", "камуфлирующая база", "builder gel", "hard gel", "акрил", "полигель/акригель", "неопределённо"];

const FIELD_CANON = {
  decor: DECOR_CANON,
  design_types: DESIGN_TYPES_CANON,
  technique: TECHNIQUE_CANON,
  materials: MATERIALS_CANON,
};

// Каноны скалярных полей (shape/length/style) — для серверной валидации правок
// из админ-мини-аппа (кнопки не дают ввести значение мимо канона, PATCH это
// подтверждает: неизвестное значение — 400, а не тихо записанная ерунда).
// SHAPE — полный список из промпта анализа (миндаль, квадрат, ... когти),
// НЕ SHAPE_GUIDANCE: в проде живут 41 «стилет», 15 «миндаль», 49 «квадрат»,
// 5 «когтей» — правка таких карточек обязана проходить (сверка прод-D1 01.11).
export const SHAPE_CANON_VALUES = ["миндаль", "квадрат", "мягкий квадрат", "острый квадрат", "овал", "круг", "балерина", "стилет", "когти", "неизвестно"];
export const LENGTH_CANON_VALUES = ["короткие", "средние", "длинные", "неизвестно"];
export const STYLE_CANON_VALUES = STYLE_CANON;

// Базовый цвет для оттенков: база добавляется в colors В ДОПОЛНЕНИЕ к оттенку.
// «молочный» и «нюдовый» — сами базовые, не расширяются.
export const COLOR_BASE = {
  "нежно-розовый": "розовый",
  "светло-розовый": "розовый",
  "молочно-розовый": "розовый",
  "ярко-розовый": "розовый",
  "молочно-белый": "белый",
  "светло-голубой": "голубой",
  "серо-лиловый": "сиреневый",
  "тёмно-синий": "синий",
  "оливковый": "зелёный",
  "малиновый": "красный",
  "тауповый": "бежевый",
  "телесный": "нюдовый",
};

// TAG_ALIASES из catalog.py (normalize_metadata_tags) + хвосты из прода.
// null — явный дроп значения (не принадлежит полю).
const TAG_ALIASES = {
  colors: { "черный": "чёрный", "серебряный": "серебристый", "золотистый": "золотой" },
  decor: {
    "блестки": "блёстки", "глиттер": "блёстки", "звезды": "звёзды", "бантик": "банты", "бантики": "банты",
    "объемные цветы": "объёмные элементы", "объёмные цветы": "объёмные элементы",
    "чёрные точки": "точки", "белый горошек": "точки", "жемчужины": "жемчуг", "жемчужина": "жемчуг",
    "цветок": "цветы", "цветочный рисунок": "цветы", "мелкие цветы": "цветы",
    "объёмные банты": "объёмные элементы", "объёмный бант": "объёмные элементы",
    "полосы": "полоски", "горизонтальные полоски": "полоски",
    "тонкие линии": "линии", "чёрные линии": "линии", "волнистые линии": "линии",
    "капли": "точки", "пятна": "точки", "рельефные узоры": "объёмные элементы", "объёмные волны": "объёмные элементы",
    "мраморные разводы": "линии", "шиммер": "блёстки", "мелкий шиммер": "блёстки", "кружево": "линии",
    "рисунки лиц": "надписи", "иллюстрации персонажей": "надписи",
    "горошек": "точки", "клетка": "полоски", "голографические вставки": "блёстки",
    "серебряные объемные линии": "линии", "пламенные узоры": "линии", "графичные линии": "линии",
    "мелкий горошек": "точки",
  },
  technique: {
    "французский маникюр": "френч", "роспись": "ручная роспись", "художественная роспись": "ручная роспись",
    "объемный декор": "объёмный декор", "3d-дизайн": "объёмный декор", "3d-декор": "объёмный декор",
    "рисунок кистью": "ручная роспись", "рисование кистью": "ручная роспись", "рисунок гель-лаком": "ручная роспись",
    "рисование тонкими линиями": "ручная роспись", "точечная роспись": "дотс", "точечная техника": "дотс",
    "точечный дизайн": "дотс", "мраморная техника": "мраморный эффект", "мраморный эффект": "мраморный эффект",
    "моделирование гелем": "объёмная лепка", "инкрустация стразами": "объёмный декор",
    "акварельная техника": "ручная роспись", "аэрография": "градиент", "полупрозрачное покрытие": "однотонное покрытие",
    "печать изображений": "стемпинг",
    // не техники — дроп
    "негативное пространство": null, "наращивание": null, "глянцевое покрытие": null,
    "матовое покрытие": null, "гель-лак": null, "покрытие гель-лаком": null,
    "геометрический дизайн": null, "объёмный дизайн": null, "полоски": null,
    "тонкие линии": null, "нейл-арт": null,
  },
  design_types: {
    "французский маникюр": "френч", "горох": "маникюр в горошек", "дизайн в горошек": "маникюр в горошек",
    "абстракция": "абстрактный дизайн", "объемный дизайн": "объёмный дизайн", "3d-дизайн": "объёмный дизайн",
    "горошек": "маникюр в горошек", "мраморный маникюр": "мраморный дизайн", "принт": "абстрактный дизайн",
    "геометрия": "геометрический дизайн", "звёздный дизайн": "абстрактный дизайн", "градиент": "градиентный дизайн",
    "бейби-бумер": "градиентный дизайн", "аниме-дизайн": "дизайн с персонажами", "арт-дизайн": "дизайн с персонажами",
    "маникюр с надписями": "абстрактный дизайн", "молочный маникюр": "однотонный маникюр",
    "черный френч": "френч", "блестящий френч": "френч", "черно-белый маникюр": "контрастный дизайн",
    "фруктовый дизайн": "дизайн с персонажами",
    "надписи на ногтях": null, "готический маникюр": null, "разные руки": null, "крест": null,
  },
  materials: {
    "покрытие гель-лаком": "гель-лак",
    "гелевое наращивание": null, "гелевое покрытие": null, "наращивание": null,
  },
};

// _ALIASES из importer.py (_normalize_value).
const VALUE_ALIASES = {
  "almond": "миндаль", "oval": "овал", "square": "квадрат", "coffin": "балерина",
  "ballerina": "балерина", "stiletto": "стилет", "short": "короткие", "medium": "средние",
  "long": "длинные", "nude": "нюдовый", "pink": "розовый", "rose": "розовый",
  "soft minimalism": "нежный минимализм", "minimalism": "минимализм", "glitter": "блёстки",
  "sparkles": "блёстки", "french": "френч", "французский маникюр": "френч",
  "ombre": "омбре", "омбре": "омбре", "gradient": "градиент",
};

// normalize_length из catalog.py.
export function normalizeLength(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (["короткая", "короткие", "короткий", "короткое", "short"].includes(normalized)) return "короткие";
  if (["средняя", "средние", "средний", "среднее", "medium", "mid"].includes(normalized)) return "средние";
  if (["длинная", "длинные", "длинный", "длинное", "long"].includes(normalized)) return "длинные";
  return UNKNOWN;
}

// normalize_metadata_tags из catalog.py + закрытые каноны: алиасы применяются,
// затем значение, промапленное в null или не входящее в канон поля, дропается.
// Для colors канона нет (открытый список): после алиасов к оттенкам добавляются
// их базовые цвета. «неизвестно» и пустые отбрасываются, дедуп с сохранением
// порядка, базовый цвет вставляется после оттенка.
export function normalizeMetadataTags(field, values) {
  const aliases = TAG_ALIASES[field] || {};
  const canon = FIELD_CANON[field];
  const result = [];
  for (const value of values || []) {
    if (typeof value !== "string") continue;
    const key = value.trim().toLowerCase().split(/\s+/).filter(Boolean).join(" ");
    if (!key) continue;
    let canonical = aliases[key] !== undefined ? aliases[key] : key;
    if (canonical === null) continue;
    if (!canonical || canonical === UNKNOWN) continue;
    if (canon && !canon.includes(canonical)) continue;
    if (!result.includes(canonical)) result.push(canonical);
    if (field === "colors") {
      const base = COLOR_BASE[canonical];
      if (base && !result.includes(base)) result.push(base);
    }
  }
  return result;
}

// Скалярный style: алиас → канон; всё вне канона — «неизвестно».
export function normalizeStyle(value) {
  const normalized = String(value ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean).join(" ");
  if (!normalized) return UNKNOWN;
  const canonical = STYLE_ALIASES[normalized] !== undefined ? STYLE_ALIASES[normalized] : normalized;
  if (canonical === null) return UNKNOWN;
  return STYLE_CANON.includes(canonical) ? canonical : UNKNOWN;
}

// _normalize_value из importer.py.
function normalizeValue(value) {
  const normalized = value.trim().toLowerCase().split(/\s+/).filter(Boolean).join(" ");
  return Object.prototype.hasOwnProperty.call(VALUE_ALIASES, normalized) ? VALUE_ALIASES[normalized] : value;
}

function clampConfidence(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 1;
  return Math.max(0, Math.min(1, parsed));
}

const LIST_FIELDS = ["colors", "decor", "materials", "technique", "design_types"];
const SCALAR_FIELDS = ["shape", "length", "style"];

// _validate_analysis из importer.py.
export function validateAnalysis(raw) {
  if (!raw || typeof raw !== "object") throw new Error("AI вернул некорректный JSON");
  const result = {};
  for (const field of LIST_FIELDS) result[field] = normalizeMetadataTags(field, Array.isArray(raw[field]) ? raw[field] : []);
  let relevance = raw.is_manicure_photo !== undefined ? raw.is_manicure_photo : true;
  if (typeof relevance === "string") relevance = ["true", "1", "yes", "да"].includes(relevance.trim().toLowerCase());
  result.is_manicure_photo = Boolean(relevance);
  const relevanceConfidence = Number(raw.relevance_confidence !== undefined ? raw.relevance_confidence : 1.0);
  if (!Number.isFinite(relevanceConfidence)) throw new Error("AI вернул неверную уверенность релевантности");
  result.relevance_confidence = Math.max(0, Math.min(1, relevanceConfidence));
  for (const field of LIST_FIELDS) {
    if (!Array.isArray(raw[field] || []) || !(raw[field] || []).every(item => typeof item === "string")) {
      throw new Error(`AI вернул неверное поле ${field}`);
    }
  }
  for (const key of ["title", "description", ...SCALAR_FIELDS]) {
    const value = raw[key] !== undefined ? raw[key] : UNKNOWN;
    if (typeof value !== "string" || !value.trim()) throw new Error(`AI вернул неверное поле ${key}`);
    result[key] = normalizeValue(value.trim());
  }
  result.shape = normalizeShape(result.shape);
  result.length = normalizeLength(result.length);
  result.style = normalizeStyle(result.style);

  const confidenceRaw = raw.confidence !== undefined ? raw.confidence : {};
  if (!confidenceRaw || typeof confidenceRaw !== "object" || Array.isArray(confidenceRaw)) throw new Error("AI вернул неверные уверенности полей");
  const confidence = {};
  for (const field of [...SCALAR_FIELDS, ...LIST_FIELDS]) {
    confidence[field] = clampConfidence(confidenceRaw[field] !== undefined ? confidenceRaw[field] : 1.0);
  }
  const inferred = raw.inferred !== undefined ? raw.inferred : {};
  if (!inferred || typeof inferred !== "object" || Array.isArray(inferred)) throw new Error("AI вернул неверные предполагаемые признаки");
  for (const field of LIST_FIELDS) {
    const inferredValues = new Set(normalizeMetadataTags(field, Array.isArray(inferred[field]) ? inferred[field] : []));
    if (confidence[field] < CONFIDENCE_THRESHOLD || inferredValues.size) {
      result[field] = result[field].filter(value => !inferredValues.has(value));
    }
    if (confidence[field] < CONFIDENCE_THRESHOLD) result[field] = [];
  }
  for (const field of SCALAR_FIELDS) {
    if (confidence[field] < CONFIDENCE_THRESHOLD) result[field] = UNKNOWN;
  }
  result.ai_confidence = confidence;
  result.ai_review_status = Object.values(confidence).some(value => value < CONFIDENCE_THRESHOLD) ? "нужна проверка" : "проверено AI";
  return result;
}

// _merge_verification из importer.py.
export function mergeVerification(analysis, verification) {
  const result = { ...analysis, ai_confidence: { ...(analysis.ai_confidence || {}) } };
  const visible = verification && typeof verification.visible === "object" && verification.visible ? verification.visible : {};
  const confidence = verification && typeof verification.confidence === "object" && verification.confidence ? verification.confidence : {};
  for (const field of ["decor", "technique", "design_types", "colors", "materials", "style"]) {
    if (field === "style") {
      if (typeof visible.style === "string" && visible.style.trim()) result.style = normalizeStyle(visible.style);
    } else if (field in visible) {
      result[field] = normalizeMetadataTags(field, Array.isArray(visible[field]) ? visible[field] : []);
    }
    if (field in confidence) {
      const parsed = Number(confidence[field]);
      if (Number.isFinite(parsed)) result.ai_confidence[field] = Math.max(0, Math.min(1, parsed));
    }
    const current = result.ai_confidence[field] !== undefined ? result.ai_confidence[field] : 1;
    if (current < CONFIDENCE_THRESHOLD) result[field] = field === "style" ? UNKNOWN : [];
  }
  result.ai_review_status = Object.values(result.ai_confidence).some(value => value < CONFIDENCE_THRESHOLD) ? "нужна проверка" : "проверено AI";
  return result;
}

function bytesToDataUrl(bytes, mimeType) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 0x8000));
  return `data:${mimeType};base64,${btoa(binary)}`;
}

function analysisPrompt(shapeHint, lengthHint) {
  const schema = {
    is_manicure_photo: true,
    relevance_confidence: 0.0,
    title: "краткое русское название",
    description: "1–2 русских предложения",
    shape: "только русский канонический тег формы или неизвестно",
    length: "только короткие, средние, длинные или неизвестно",
    colors: ["русские названия цветов"],
    style: "русский стиль или неизвестно",
    decor: ["русские элементы декора"],
    materials: ["русские материалы и основы"],
    technique: ["русские техники"],
    design_types: ["русские узнаваемые виды дизайна"],
    confidence: { shape: 0.0, length: 0.0, colors: 0.0, style: 0.0, decor: 0.0, materials: 0.0, technique: 0.0, design_types: 0.0 },
    inferred: { technique: ["только предполагаемые, а не видимые значения"], decor: ["только предполагаемые, а не видимые значения"] },
  };
  return (
    "Ты — строгий визуальный редактор русскоязычного каталога дизайнов ногтей. " +
    `Папки дают лишь слабую подсказку: форма=${shapeHint}, длина=${lengthHint}; определяй по самому фото и не копируй подсказку при противоречии. ` +
    "Верни только реально видимые признаки. Не описывай материалы, технику или декор, если их нельзя уверенно увидеть. " +
    "Нужны только русские значения в канонической форме: цвета — чёрный (не черный), серебристый (не серебряный), золотой (не золотистый); " +
    "декор — только из списка: стразы, блёстки (не блестки/глиттер), цветы, звёзды (не звезды), банты (не бантик/бантики), точки, полоски, жемчуг (не жемчужины), объёмные элементы (с ё), линии, завитки, листья, сердца, надписи; " +
    "техники — только из списка: френч (не французский маникюр), ручная роспись (не роспись/художественная роспись), градиент, омбре, однотонное покрытие, объёмный декор, объёмная лепка, дотс, втирка, стемпинг, хромирование, мраморный эффект; " +
    "материалы и основы: оцени прежде всего видимый тип покрытия, а не химический состав. Учитывай толщину, характер блика, прозрачность, видимость натурального ногтя, переход у кутикулы, толщину торца, выравнивание и апекс. Не определяй материал по цвету, дизайну, форме или длине. Выбери одну категорию materials: натуральный ноготь, обычный лак, гель-лак, прозрачная база, каучуковая база, камуфлирующая база, builder gel, hard gel, акрил, полигель/акригель или неопределённо. Акрил, полигель и hard gel не утверждай по общим признакам плотного покрытия — при сомнении выбирай неопределённо. Отдельно оцени artificial_extension: есть, нет или неопределённо. Если поверх основы виден цветной гель-лак, укажи основу в materials, но не смешивай материал с technique. " +
    "виды дизайна — френч, маникюр в горошек, абстрактный дизайн, цветочный дизайн, геометрический дизайн, полосатый дизайн, объёмный дизайн или другой точный русский вид. " +
    "style — только из списка: " + STYLE_CANON.slice(0, -1).join(", ") + " или неизвестно. Не выдумывай другой стиль; при сомнении — неизвестно. " +
    "Френч можно указать и в technique, и в design_types. " +
    "shape: миндаль, квадрат, мягкий квадрат, острый квадрат, овал, круг, балерина, стилет, когти или неизвестно. " +
    "Эталоны форм: " + Object.entries(SHAPE_GUIDANCE).map(([name, description]) => `${name}: ${description}`).join("; ") + ". " +
    "Сначала определи геометрию свободного края и боковых линий, затем выбери одну форму. " +
    "Длину оцени по пропорции ногтя к пальцу на фото, а не только по свободному краю. " +
    "Короткие — естественная короткая длина: свободный край едва выступает за кончик пальца или почти не выступает; " +
    "вся ногтевая пластина вместе со свободным краем короче или сравнима с шириной пальца; типичный «короткий маникюр» " +
    "выглядит аккуратно и близко к натуральному. " +
    "Средние — свободный край заметно выступает за кончик пальца, но ноготь в целом короче длины фаланги; самый частый «салонный» вариант. " +
    "Длинные — ноготь заметно удлинён: свободный край сравним с длиной ногтевого ложа или длиннее, " +
    "кончики явно выходят за пределы пальца на значительное расстояние. " +
    "Не используй миллиметры без масштаба. Не завышай длину: короткий маникюр с выраженным дизайном не становится средним, " +
    "а неуверенность — не повод повышать категорию. " +
    "Если кутикула, граница ложа или кончики не видны совсем, укажи length=неизвестно, а не угадывай. " +
    "Когти — отдельная форма: у ногтя заметно большой бугорок/арка и сильный изгиб свободного края вниз, как клюв; " +
    "не называй такие ногти стилетами. Стилет — прямее, без выраженного изгиба вниз и бугорка. " +
    "length: только короткие, средние, длинные или неизвестно. " +
    "Если фото не является маникюром, is_manicure_photo=false. Если признак не виден уверенно, ставь неизвестно либо не добавляй его в список. " +
    "Для каждого поля confidence дай число 0..1, оценивая уверенность именно в видимом результате. " +
    "В inferred перечисляй лишь предположения: они не попадут в каталог. Особенно не предполагай технику или декор по одной догадке. " +
    "Верни только корректный JSON без Markdown, строго с ключами и типами этого примера: " +
    JSON.stringify(schema)
  );
}

function verificationPrompt(analysis) {
  const schema = {
    visible: { decor: [], technique: [], design_types: [], style: "", colors: [], materials: [] },
    confidence: { decor: 0.0, technique: 0.0, design_types: 0.0, style: 0.0, colors: 0.0, materials: 0.0 },
  };
  return (
    "Ты — независимый проверяющий AI-разметки маникюра. " +
    "Сверь с фото: декор, технику, вид дизайна, стиль, цвета и материалы. " +
    "В visible оставь лишь признаки, которые действительно видны. Не угадывай материал или технику. " +
    "style — строка из списка: " + STYLE_CANON.slice(0, -1).join(", ") + " или неизвестно. " +
    "Верни JSON без Markdown: " + JSON.stringify(schema) + ". Исходная разметка: " + JSON.stringify(analysis)
  );
}

const QUOTA_WORDS = ["quota", "rate limit", "insufficient", "exhaust", "лимит", "баланс", "кредит"];

async function chatCompletion(fetcher, baseUrl, apiKey, model, { prompt, dataUrl, maxTokens }) {
  const response = await fetcher(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      response_format: { type: "json_object" },
      messages: [{
        role: "user",
        content: [
          { type: "text", text: prompt },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      }],
    }),
  });
  if (!response.ok) {
    const text = String(await response.text().catch(() => "")).toLowerCase();
    if ([401, 402, 429].includes(response.status) || QUOTA_WORDS.some(word => text.includes(word))) throw new AIQuotaError();
    throw new Error(`Vision API request failed: ${response.status} ${text.slice(0, 300)}`);
  }
  const content = (await response.json())?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("AI вернул некорректный JSON");
  try {
    return JSON.parse(content);
  } catch {
    throw new Error("AI вернул некорректный JSON");
  }
}

// VisionAnalyzer.analyze из importer.py: два запроса (analysis + verification),
// merge, порог релевантности. Возвращает объект со всеми ключами разметки.
// options.model/baseUrl/apiKey переопределяют env на один вызов (пул моделей
// Tokify); maxTokens/verifMaxTokens — бюджет ответа: reasoning-модели тратят
// часть бюджета на внутренние рассуждения, боевые 700/350 им мало (finish=length
// с пустым content), им нужен больший запас.
export async function analyzeImage(env, options) {
  const { bytes, mimeType = "image/jpeg", shapeHint = UNKNOWN, lengthHint = UNKNOWN } = options || {};
  const fetcher = options?.fetcher || env?.FETCH || fetch;
  const baseUrl = String(options?.baseUrl || env?.AI_BASE_URL || "").trim();
  const apiKey = String(options?.apiKey || env?.AI_API_KEY || "").trim();
  const model = String(options?.model || env?.AI_ANALYZER_MODEL || env?.AI_MODEL || "").trim();
  const maxTokens = Number(options?.maxTokens || env?.AI_ANALYZER_MAX_TOKENS || 700) || 700;
  const verifMaxTokens = Number(options?.verifMaxTokens || env?.AI_ANALYZER_VERIF_TOKENS || 350) || 350;
  if (!baseUrl || !apiKey || !model) throw new Error("Для AI-разметки нужны AI_API_KEY, AI_BASE_URL и AI_ANALYZER_MODEL (или AI_MODEL)");
  if (!bytes || !bytes.length) throw new Error("Пустое изображение");

  const dataUrl = bytesToDataUrl(bytes, mimeType);
  const raw = await chatCompletion(fetcher, baseUrl, apiKey, model, {
    prompt: analysisPrompt(shapeHint, lengthHint), dataUrl, maxTokens,
  });
  const analysis = validateAnalysis(raw);

  // Контрольный запрос: любой сбой не ломает основную разметку (как в Python).
  let verification = { visible: {}, confidence: {} };
  try {
    const parsed = await chatCompletion(fetcher, baseUrl, apiKey, model, {
      prompt: verificationPrompt(analysis), dataUrl, maxTokens: verifMaxTokens,
    });
    if (parsed && typeof parsed === "object") verification = parsed;
  } catch {
    verification = { visible: {}, confidence: {} };
  }

  const merged = mergeVerification(analysis, verification);
  if (!merged.is_manicure_photo || merged.relevance_confidence < 0.80) throw new IrrelevantImageError();
  return merged;
}
