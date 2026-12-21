// Волна оптимизаций 21.12.2026: миграция 0028 добавляет вторичные индексы под
// живые запросы (favorites ORDER BY created_at, дедуп по designs.ai_image_hash,
// /me/account по orders.user_id). Тест доказывает, что индексы реально созданы
// схемой (real-sql-harness применяет настоящие миграции), а не только текст
// файла существует.
import { describe, expect, it } from "vitest";
import { createDb } from "./real-sql-harness.mjs";

const EXPECTED = ["idx_designs_ai_image_hash", "idx_favorites_user_created", "idx_orders_user_created"];

describe("migration 0028: недостающие вторичные индексы", () => {
  it("создаёт все три индекса при прогоне миграций", async () => {
    const db = createDb();
    const rows = await db.prepare(
      `SELECT name FROM sqlite_master WHERE type='index' AND name IN (${EXPECTED.map(() => "?").join(",")})`
    ).bind(...EXPECTED).all();
    expect(rows.results.map(row => row.name).sort()).toEqual([...EXPECTED].sort());
  });

  it("план чтения избранного пользователя уходит с полного скана на индекс", async () => {
    const db = createDb();
    await db.prepare("INSERT INTO users (id,telegram_id) VALUES ('u1','111')").run();
    await db.prepare("INSERT INTO favorites (user_id,design_id) VALUES ('u1',1)").run();
    const plan = await db.prepare("EXPLAIN QUERY PLAN SELECT design_id FROM favorites WHERE user_id='u1' ORDER BY created_at DESC").all();
    const detail = plan.results.map(row => String(row.detail)).join(" | ");
    expect(detail).toContain("idx_favorites_user_created");
    expect(detail).not.toMatch(/SCAN favorites(?!\w)/);
  });
});
