// Слой запросов каталога дизайнов к D1 — порт app/catalog.py (Python) на прямые
// SQL-запросы. Все значения фильтров привязываются через bind (?), конкатенация
// значений в SQL запрещена (защита от инъекций).

export const LENGTHS = ["короткие", "средние", "длинные"];

const SHAPE_ALIASES = {
  "миндалевидная": "миндаль",
  "миндальная": "миндаль",
  "миндаль": "миндаль",
  "almond": "миндаль",
  "овальная": "овал",
  "овальное": "овал",
  "овал": "овал",
  "круглая": "круг",
  "круглые": "круг",
  "круг": "круг",
  "round": "круг",
  "балерина": "балерина",
  "гроб": "балерина",
  "coffin": "балерина",
  "ballerina": "балерина",
  "стилетто": "стилет",
  "стилет": "стилет",
  "stiletto": "стилет",
  "коготь": "когти",
  "когти": "когти",
  "claw": "когти",
  "claws": "когти",
  "квадратная": "квадрат",
  "квадрат": "квадрат",
  "square": "квадрат",
  "острый квадрат": "острый квадрат",
  "остроквадратная": "острый квадрат",
  "sharp square": "острый квадрат",
  "мягкий квадрат": "мягкий квадрат",
  "мягкоквадратная": "мягкий квадрат",
  "soft square": "мягкий квадрат",
  "squoval": "мягкий квадрат",
};

export function normalizeShape(value) {
  const normalized = String(value ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean).join(" ");
  return Object.prototype.hasOwnProperty.call(SHAPE_ALIASES, normalized)
    ? SHAPE_ALIASES[normalized]
    : normalized || "неизвестно";
}

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Детерминированный shuffle (Fisher-Yates с конца); входной массив не мутируется.
export function seededShuffle(items, seed) {
  const result = [...items];
  const rnd = mulberry32(Number(seed) | 0);
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export async function designById(db, id) {
  return db.prepare("SELECT * FROM designs WHERE id = ?").bind(id).first();
}

// Уникальные непустые значения фильтра; строка оборачивается в список.
function selectedValues(value, normalizer) {
  if (value === undefined || value === null) return [];
  const values = Array.isArray(value) ? value : [value];
  const result = [];
  for (const selected of values) {
    if (typeof selected !== "string" || !selected) continue;
    const canonical = normalizer ? normalizer(selected) : selected;
    if (canonical && !result.includes(canonical)) result.push(canonical);
  }
  return result;
}

const SCALAR_FILTERS = [
  { field: "shape", key: "shape", normalizer: normalizeShape },
  { field: "length", key: "length", normalizer: null },
  { field: "style", key: "style", normalizer: null },
];
const LIST_FILTERS = [
  { field: "colors", key: "color" },
  { field: "decor", key: "decor" },
  { field: "materials", key: "material" },
  { field: "technique", key: "technique" },
  { field: "design_types", key: "design_type" },
];

async function filteredDesigns(db, { catalogKind, status, filters }) {
  const clauses = ["status = ?"];
  const parameters = [status];
  if (catalogKind !== null && catalogKind !== undefined) {
    clauses.push("catalog_kind = ?");
    parameters.push(catalogKind);
  }
  for (const { field, key, normalizer } of SCALAR_FILTERS) {
    const values = selectedValues(filters[key], normalizer);
    if (values.length) {
      clauses.push(`${field} IN (${values.map(() => "?").join(",")})`);
      parameters.push(...values);
    }
  }
  for (const { field, key } of LIST_FILTERS) {
    const values = selectedValues(filters[key], null);
    if (values.length) {
      clauses.push(
        `EXISTS (SELECT 1 FROM json_each(designs.${field}) WHERE json_each.value IN (${values.map(() => "?").join(",")}))`
      );
      parameters.push(...values);
    }
  }
  const sql = `SELECT * FROM designs WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id DESC`;
  const { results } = await db.prepare(sql).bind(...parameters).all();
  return results;
}

// Одна страница (page_size = 1 карточка). total — число ВСЕХ отфильтрованных.
export async function designPage(db, { catalogKind = "общий", status = "опубликован", page = 0, filters = {}, seed = null } = {}) {
  let items = await filteredDesigns(db, { catalogKind, status, filters });
  if (seed !== null && seed !== undefined) items = seededShuffle(items, seed);
  const index = Math.max(0, Math.trunc(Number(page) || 0));
  return { items: items.slice(index, index + 1), total: items.length };
}

export async function filterOptions(db) {
  const options = { shape: new Set(), length: new Set(), style: new Set(), colors: new Set(), decor: new Set(), materials: new Set(), technique: new Set(), design_types: new Set() };
  // Волна оптимизаций 21.12: только колонки, из которых собираются фильтры —
  // description и прочие тяжёлые поля не гоняются из D1 при каждом открытии
  // меню фильтров бота (вызов на каждый клик filtermenu/filterset).
  const { results } = await db.prepare(
    "SELECT shape,length,style,colors,decor,materials,technique,design_types FROM designs WHERE status = 'опубликован'"
  ).all();
  for (const row of results) {
    for (const key of ["shape", "style"]) {
      if (row[key] && row[key] !== "неизвестно") options[key].add(row[key]);
    }
    if (LENGTHS.includes(row["length"])) options["length"].add(row["length"]);
    for (const key of ["colors", "decor", "materials", "technique", "design_types"]) {
      let values;
      try {
        values = JSON.parse(row[key]);
      } catch {
        continue;
      }
      if (!Array.isArray(values)) continue;
      for (const value of values) {
        if (value && value !== "неизвестно") options[key].add(value);
      }
    }
  }
  const result = {};
  for (const [key, values] of Object.entries(options)) result[key] = [...values].sort();
  // Длина — фиксированный фильтр, а не список значений из текущих карточек.
  result["length"] = [...LENGTHS];
  return result;
}

export async function favoriteDesigns(db, userPk) {
  const sql = `SELECT designs.* FROM designs JOIN favorites ON favorites.design_id = designs.id
    WHERE favorites.user_id = ? AND designs.status = 'опубликован' AND designs.catalog_kind = 'общий'
    ORDER BY favorites.created_at DESC, designs.id DESC`;
  const { results } = await db.prepare(sql).bind(userPk).all();
  return results;
}
