import { describe, expect, it, vi, afterEach } from "vitest";
import worker from "../src/index.js";
import { createDb } from "./real-sql-harness.mjs";

describe("/catalog caching and Content-Length", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sets Content-Length on JSON API responses", async () => {
    const db = createDb();
    const res = await worker.fetch(new Request("https://api.example/catalog"), { DB: db });
    expect(res.status).toBe(200);
    const len = Number(res.headers.get("content-length"));
    expect(len).toBeGreaterThan(0);
    const body = await res.text();
    expect(Number(len)).toBe(new TextEncoder().encode(body).length);
  });

  it("caches /catalog at the edge with s-maxage and serves repeats from cache", async () => {
    const store = new Map();
    const cacheMock = {
      match: vi.fn(async (req) => store.get(req.url)),
      put: vi.fn(async (req, res) => { store.set(req.url, res); }),
    };
    vi.stubGlobal("caches", { default: cacheMock });
    const db = createDb();
    await db.prepare(
      "INSERT INTO designs (id,title,description,shape,length,colors,status,catalog_kind,image_path) VALUES (5,'Карточка','','овал','короткие','[]','опубликован','общий','')"
    ).run();

    const env = { DB: db };
    const req = () => new Request("https://api.example/catalog");
    const r1 = await worker.fetch(req(), env, { waitUntil(p) { p.catch(() => {}); } });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("cache-control")).toContain("s-maxage");
    expect(cacheMock.put).toHaveBeenCalledTimes(1);

    const r2 = await worker.fetch(req(), env, { waitUntil(p) { p.catch(() => {}); } });
    expect(r2.status).toBe(200);
    expect(cacheMock.put).toHaveBeenCalledTimes(1);
  });
});
