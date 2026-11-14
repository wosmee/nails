import { describe, expect, it } from "vitest";
import worker from "../src/index.js";
import { createDb } from "./real-sql-harness.mjs";

async function seed(db, n) {
  for (let i = 1; i <= n; i++) {
    await db.prepare(
      "INSERT INTO designs (id,title,description,shape,length,colors,status,catalog_kind,image_path) VALUES (?,?,'','овал','короткие','[]','опубликован','общий','')"
    ).bind(i, `Карточка ${i}`).run();
  }
}

describe("/catalog limit/offset pagination", () => {
  it("returns a limited window with total count", async () => {
    const db = createDb();
    await seed(db, 10);
    const res = await worker.fetch(new Request("https://api.example/catalog?limit=4&offset=4"), { DB: db });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.designs).toHaveLength(4);
    expect(body.total).toBe(10);
    expect(body.designs[0].id).toBe(6); // id DESC: 10..1 → offset 4 → 6,5,4,3
  });

  it("defaults to a page size and returns total for the frontend loop", async () => {
    const db = createDb();
    await seed(db, 120);
    const res = await worker.fetch(new Request("https://api.example/catalog"), { DB: db });
    const body = await res.json();
    expect(body.designs.length).toBeLessThanOrEqual(60);
    expect(body.total).toBe(120);
  });

  it("clamps invalid limit/offset values", async () => {
    const db = createDb();
    await seed(db, 3);
    const res = await worker.fetch(new Request("https://api.example/catalog?limit=-5&offset=abc"), { DB: db });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(3);
  });
});
