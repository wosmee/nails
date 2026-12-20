import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "web-catalog", "app.js");

describe("catalog pagination (incremental rendering)", () => {
  const script = fs.readFileSync(appPath, "utf8");

  it("renders cards in batches, not all at once", () => {
    expect(script).toContain("PAGE_SIZE");
    expect(script).toContain("renderBatch");
  });

  it("uses IntersectionObserver to load next batch on scroll", () => {
    expect(script).toContain("IntersectionObserver");
    expect(script).toContain("catalogSentinel");
  });

  it("resets pagination when filters/search change", () => {
    expect(script).toMatch(/visibleCount\s*=\s*PAGE_SIZE/);
  });

  it("fetches catalog pages from the API lazily (limit/offset + totals)", () => {
    expect(script).toContain("loadMoreCatalogs");
    expect(script).toContain("limit=60&offset=");
    expect(script).toContain("catalogTotals");
  });

  it("v2.0: страница мастера — клик по автору открывает профиль с работами", () => {
    const page = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "web-catalog", "index.html"), "utf8");
    expect(page).toContain('id="masterDialog"');
    expect(page).toContain('id="masterWorks"');
    expect(page).toContain('id="masterAvatar"');
    expect(script).toContain("function openMasterProfile");
    expect(script).toContain("card-author");
    expect(script).toContain("openMasterProfile(design.master)");
  });
});
