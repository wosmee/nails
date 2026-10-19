import { describe, expect, it } from "vitest";
import { createDb } from "./real-sql-harness.mjs";
import {
  LENGTHS,
  normalizeShape,
  seededShuffle,
  designById,
  designPage,
  filterOptions,
  favoriteDesigns,
} from "../src/bot-catalog.js";

function insertDesign(db, { title, shape = "", length = "", colors = "[]", style = "", decor = "[]", technique = "[]", design_types = "[]", materials = "[]", status = "опубликован", catalogKind = "общий", createdAt = null }) {
  const stmt = db.prepare(
    `INSERT INTO designs (title, shape, length, colors, style, decor, technique, design_types, materials, status, catalog_kind${createdAt ? ", created_at" : ""})
     VALUES (?,?,?,?,?,?,?,?,?,?,?${createdAt ? ",?" : ""})`
  );
  const args = [title, shape, length, colors, style, decor, technique, design_types, materials, status, catalogKind];
  if (createdAt) args.push(createdAt);
  return stmt.bind(...args).run();
}

async function insertFavorite(db, userId, designId, createdAt) {
  return db.prepare("INSERT INTO favorites (user_id, design_id, created_at) VALUES (?,?,?)").bind(userId, designId, createdAt).run();
}

describe("designPage", () => {
  it("без фильтров: только опубликованные общего каталога, total верный", async () => {
    const db = createDb();
    insertDesign(db, { title: "A", createdAt: "2026-01-01 00:00:00" });
    insertDesign(db, { title: "B", createdAt: "2026-01-02 00:00:00" });
    insertDesign(db, { title: "C", status: "черновик" });
    insertDesign(db, { title: "D", status: "скрыт" });
    insertDesign(db, { title: "E", catalogKind: "мастера" });

    const { items, total } = await designPage(db, { page: 0 });
    expect(total).toBe(2);
    expect(items).toHaveLength(1);
    // ORDER BY created_at DESC, id DESC — свежая карточка первой
    expect(items[0].title).toBe("B");
  });

  it("page=0 и page=1 дают разные карточки; page вне диапазона → пусто, total верный", async () => {
    const db = createDb();
    insertDesign(db, { title: "A", createdAt: "2026-01-01 00:00:00" });
    insertDesign(db, { title: "B", createdAt: "2026-01-02 00:00:00" });

    const p0 = await designPage(db, { page: 0 });
    const p1 = await designPage(db, { page: 1 });
    const p9 = await designPage(db, { page: 9 });
    expect(p0.items[0].title).not.toBe(p1.items[0].title);
    expect(p9.items).toEqual([]);
    expect(p9.total).toBe(2);
    // отрицательная страница прижимается к нулю
    const pNeg = await designPage(db, { page: -3 });
    expect(pNeg.items[0].title).toBe(p0.items[0].title);
  });

  it("скалярный фильтр shape с нормализацией синонимов", async () => {
    const db = createDb();
    insertDesign(db, { title: "almond-row", shape: "миндаль" });
    insertDesign(db, { title: "square-row", shape: "квадрат" });

    const { items, total } = await designPage(db, { filters: { shape: ["Миндалевидная"] } });
    expect(total).toBe(1);
    expect(items[0].title).toBe("almond-row");
  });

  it("скалярные фильтры length и style", async () => {
    const db = createDb();
    insertDesign(db, { title: "L1", length: "короткие", style: "френч" });
    insertDesign(db, { title: "L2", length: "длинные", style: "графика" });

    const byLength = await designPage(db, { filters: { length: "длинные" } });
    expect(byLength.total).toBe(1);
    expect(byLength.items[0].title).toBe("L2");

    const byStyle = await designPage(db, { filters: { style: ["френч"] } });
    expect(byStyle.items[0].title).toBe("L1");
  });

  it("списочный фильтр color через json_each и комбинация двух фильтров", async () => {
    const db = createDb();
    insertDesign(db, { title: "gold", colors: '["молочный","золотой"]', style: "френч" });
    insertDesign(db, { title: "milk-only", colors: '["молочный"]', style: "графика" });

    const byColor = await designPage(db, { filters: { color: ["молочный"] } });
    expect(byColor.total).toBe(2);

    const combo = await designPage(db, { filters: { color: ["золотой"], style: ["френч"] } });
    expect(combo.total).toBe(1);
    expect(combo.items[0].title).toBe("gold");

    const noMatch = await designPage(db, { filters: { color: ["золотой"], style: ["графика"] } });
    expect(noMatch.total).toBe(0);
    expect(noMatch.items).toEqual([]);
  });

  it("пустые и дублирующиеся значения фильтра отбрасываются; пустой фильтр не добавляет условие", async () => {
    const db = createDb();
    insertDesign(db, { title: "A" });
    // пустые элементы отбрасываются → условие не добавляется, видны все
    const { total } = await designPage(db, { filters: { color: ["", "", null, undefined] } });
    expect(total).toBe(1);
    // дубликаты уникализируются: два одинаковых значения → тот же результат
    const dup = await designPage(db, { filters: { style: ["френч", "френч"] } });
    expect(dup.total).toBe(0);
  });

  it("seed даёт детерминированный порядок страниц", async () => {
    const db = createDb();
    for (let i = 1; i <= 5; i++) insertDesign(db, { title: `D${i}`, createdAt: `2026-01-0${i} 00:00:00` });

    const order = [];
    for (let page = 0; page < 5; page++) {
      const { items } = await designPage(db, { page, seed: 42 });
      order.push(items[0].title);
    }
    expect(new Set(order).size).toBe(5);

    // тот же seed — та же первая карточка
    const again = await designPage(db, { page: 0, seed: 42 });
    expect(again.items[0].title).toBe(order[0]);
  });

  it("SQL-инъекшен в значении фильтра не ломает запрос и ничего не находит", async () => {
    const db = createDb();
    insertDesign(db, { title: "A", colors: '["молочный"]' });
    const { items, total } = await designPage(db, { filters: { color: ["'; DROP TABLE designs;--"] } });
    expect(total).toBe(0);
    expect(items).toEqual([]);
    // таблица цела
    const check = await designById(db, 1);
    expect(check.title).toBe("A");
  });
});

describe("designById", () => {
  it("возвращает строку по id и null для несуществующего", async () => {
    const db = createDb();
    await insertDesign(db, { title: "One" });
    const row = await designById(db, 1);
    expect(row?.title).toBe("One");
    expect(await designById(db, 999)).toBeNull();
  });
});

describe("filterOptions", () => {
  it("собирает уникальные отсортированные значения, игнорирует «неизвестно» и черновики", async () => {
    const db = createDb();
    insertDesign(db, { title: "A", shape: "миндаль", style: "френч", length: "короткие", colors: '["золотой","молочный"]', decor: '["блёстки"]', materials: '["гель-лак"]', technique: '["френч"]', design_types: '["абстрактный дизайн"]' });
    insertDesign(db, { title: "B", shape: "миндаль", style: "неизвестно", length: "гигант", colors: '["золотой","неизвестно",""]', decor: '[]' });
    insertDesign(db, { title: "C-draft", status: "черновик", shape: "квадрат", style: "графика", colors: '["красный"]' });

    const options = await filterOptions(db);
    expect(options.shape).toEqual(["миндаль"]);
    expect(options.style).toEqual(["френч"]);
    expect(options.colors).toEqual(["золотой", "молочный"]);
    expect(options.decor).toEqual(["блёстки"]);
    expect(options.materials).toEqual(["гель-лак"]);
    expect(options.technique).toEqual(["френч"]);
    expect(options.design_types).toEqual(["абстрактный дизайн"]);
    // длина — всегда фиксированный список
    expect(options.length).toEqual(LENGTHS);
  });

  it("переживает битый JSON в списочных полях", async () => {
    const db = createDb();
    insertDesign(db, { title: "A", colors: "не-json" });
    const options = await filterOptions(db);
    expect(options.colors).toEqual([]);
  });
});

describe("favoriteDesigns", () => {
  it("только избранные опубликованные общего каталога, порядок created_at DESC", async () => {
    const db = createDb();
    db.prepare("INSERT INTO users (id, telegram_id) VALUES (?,?)").bind("u1", "111").run();
    db.prepare("INSERT INTO users (id, telegram_id) VALUES (?,?)").bind("u2", "222").run();
    insertDesign(db, { title: "old-fav", createdAt: "2026-01-01 00:00:00" });
    insertDesign(db, { title: "new-fav", createdAt: "2026-01-02 00:00:00" });
    insertDesign(db, { title: "draft-fav", status: "черновик" });
    insertDesign(db, { title: "master-fav", catalogKind: "мастера" });
    insertDesign(db, { title: "not-fav" });

    await insertFavorite(db, "u1", 1, "2026-02-01 00:00:00");
    await insertFavorite(db, "u1", 2, "2026-02-05 00:00:00");
    await insertFavorite(db, "u1", 3, "2026-02-06 00:00:00");
    await insertFavorite(db, "u1", 4, "2026-02-07 00:00:00");
    await insertFavorite(db, "u2", 1, "2026-02-09 00:00:00");

    const rows = await favoriteDesigns(db, "u1");
    expect(rows.map(r => r.title)).toEqual(["new-fav", "old-fav"]);
  });
});

describe("seededShuffle", () => {
  it("детерминирован: одинаковый seed → одинаковый порядок", () => {
    const items = [1, 2, 3, 4, 5, 6, 7, 8];
    const a = seededShuffle(items, 123);
    const b = seededShuffle(items, 123);
    expect(a).toEqual(b);
  });

  it("разные seeds дают разный порядок", () => {
    const items = Array.from({ length: 20 }, (_, i) => i);
    const a = seededShuffle(items, 1);
    const b = seededShuffle(items, 2);
    expect(a).not.toEqual(b);
  });

  it("не мутирует входной массив и сохраняет состав", () => {
    const items = ["a", "b", "c", "d"];
    const copy = [...items];
    const shuffled = seededShuffle(items, 7);
    expect(items).toEqual(copy);
    expect([...shuffled].sort()).toEqual([...copy].sort());
  });
});

describe("normalizeShape", () => {
  it("таблица синонимов", () => {
    expect(normalizeShape("миндалевидная")).toBe("миндаль");
    expect(normalizeShape("Almond")).toBe("миндаль");
    expect(normalizeShape("ГРОБ")).toBe("балерина");
    expect(normalizeShape("squoval")).toBe("мягкий квадрат");
    expect(normalizeShape("  Острый   Квадрат  ")).toBe("острый квадрат");
    expect(normalizeShape("коготь")).toBe("когти");
  });

  it("пустое значение → «неизвестно», неизвестная форма возвращается нормализованной", () => {
    expect(normalizeShape("")).toBe("неизвестно");
    expect(normalizeShape("   ")).toBe("неизвестно");
    expect(normalizeShape(null)).toBe("неизвестно");
    expect(normalizeShape(undefined)).toBe("неизвестно");
    expect(normalizeShape("  Треугольная  ")).toBe("треугольная");
  });
});
