import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import worker from "../src/index.js";
import { createDb } from "./real-sql-harness.mjs";

describe("CDN edge cache for /img/:id", () => {
  let db;
  beforeEach(async () => {
    db = createDb();
    await db.prepare("INSERT INTO media_blobs (id,mime_type,data,size_bytes) VALUES (1,'image/webp',?,4)").bind(new Uint8Array([1,2,3,4])).run();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("serves /img/:id from edge cache on second request without hitting D1", async () => {
    const cacheStore = new Map();
    const cacheMock = {
      match: vi.fn(async (req) => cacheStore.get(req.url)),
      put: vi.fn(async (req, res) => { cacheStore.set(req.url, res); }),
    };
    vi.stubGlobal("caches", { default: cacheMock });

    const env = { DB: db };
    const req = () => new Request("https://api.example/img/1");

    const r1 = await worker.fetch(req(), env, { waitUntil(p) { p.catch(() => {}); } });
    expect(r1.status).toBe(200);
    expect(cacheMock.match).toHaveBeenCalledTimes(1);
    expect(cacheMock.put).toHaveBeenCalledTimes(1);

    const r2 = await worker.fetch(req(), env, { waitUntil(p) { p.catch(() => {}); } });
    expect(r2.status).toBe(200);
    expect(cacheMock.match).toHaveBeenCalledTimes(2);
    expect(cacheMock.put).toHaveBeenCalledTimes(1);
  });

  it("sets s-maxage on /img/:id for edge caching", async () => {
    vi.stubGlobal("caches", { default: { match: async () => undefined, put: async () => {} } });
    const r = await worker.fetch(new Request("https://api.example/img/1"), { DB: db }, { waitUntil(p) { p.catch(() => {}); } });
    expect(r.headers.get("cache-control")).toContain("s-maxage");
  });
});
