import { describe, expect, it } from "vitest";
import { collectionRows, toggleFavorite } from "../src/index.js";

function dbMock() {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...args) { calls.push({ sql, args }); return this; },
        async first() { return null; },
        async run() { return { success: true }; },
        async all() { return { results: [] }; },
      };
    },
    async batch(statements) { calls.push({ batch: statements }); return []; },
  };
}

describe("server favorites and collections", () => {
  it("toggles a favorite only for the authenticated user", async () => {
    const db = dbMock();
    await toggleFavorite(db, "user_1", 17);
    expect(db.calls[0].args).toEqual(["user_1", 17]);
    expect(db.calls.some(call => String(call.sql).includes("INSERT INTO favorites"))).toBe(true);
  });

  it("returns collection cards with their saved design ids", async () => {
    const db = dbMock();
    await collectionRows(db, "user_1");
    expect(db.calls.some(call => String(call.sql).includes("collection_designs"))).toBe(true);
  });
});
