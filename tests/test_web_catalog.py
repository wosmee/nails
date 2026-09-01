from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


WEB = Path(__file__).resolve().parents[1] / "web-catalog"


class PublicCatalogBuildTests(unittest.TestCase):
    def test_build_creates_a_deployable_catalog_with_security_headers(self):
        with tempfile.TemporaryDirectory() as temporary:
            result = subprocess.run(
                [sys.executable, "build_catalog.py", "--output", temporary],
                cwd=WEB,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            output = Path(temporary)
            for name in ("index.html", "styles.css", "app.js", "catalog.json", "masters.json", "_headers", "offer.html", "privacy.html", "terms.html"):
                self.assertTrue((output / name).is_file(), name)
            catalog = json.loads((output / "catalog.json").read_text(encoding="utf-8"))
            masters_catalog = json.loads((output / "masters.json").read_text(encoding="utf-8"))
            self.assertGreater(len(catalog), 0)
            self.assertIsInstance(masters_catalog, list)
            for design in catalog + masters_catalog:
                self.assertIn(design["catalogKind"], {"общий", "мастера"})
                if design["image"]:
                    self.assertTrue(design["image"].endswith(".webp"))
                    self.assertTrue((output / design["image"]).is_file())
                    self.assertTrue(design["thumbnail"].endswith("-480.webp"))
                    self.assertTrue((output / design["thumbnail"]).is_file())
                    self.assertLess((output / design["thumbnail"]).stat().st_size, (output / design["image"]).stat().st_size)
            self.assertIn("Content-Security-Policy", (output / "_headers").read_text(encoding="utf-8"))
            page = (output / "index.html").read_text(encoding="utf-8")
            script = (output / "app.js").read_text(encoding="utf-8")
            self.assertIn('id="designDialog"', page)
            self.assertIn('id="filtersDialog"', page)
            self.assertIn('id="catalogSearch"', page)
            self.assertIn('id="catalogSearch"', page)
            self.assertIn('id="menuToggle"', page)
            self.assertIn('id="scrollTopBtn"', page)
            self.assertIn('id="favoritesDock"', page)
            self.assertIn('id="favoriteCountBadge"', page)
            self.assertIn('id="mastersDock"', page)
            self.assertIn('id="profileDock"', page)
            self.assertIn('id="profilePage"', page)
            self.assertIn('id="supportPage"', page)
            self.assertIn('data-cat="generation"', page)
            self.assertIn('Пакеты и подписки', page)
            self.assertIn('id="sideMenu"', page)
            self.assertIn("topbarEl.classList.toggle", script)
            self.assertIn("describeEntitlement", script)
            self.assertNotIn("collection", page.lower())
            self.assertNotIn('id="plansToggle"', page)
            self.assertNotIn('class="account-tools"', page)
            self.assertNotIn('class="hero"', page)
            self.assertIn("function normalizedSearchTerms", script)
            self.assertIn("function matchesCatalogSearch(design, query)", script)
            self.assertIn("state.catalogSearch", script)
            self.assertIn("matchesCatalogSearch(design, state.catalogSearch)", script)
            self.assertIn('"#catalogSearch"', script)
            self.assertIn('addEventListener("input", event => { state.catalogSearch = event.target.value; scheduleCatalogSearch(); })', script)
            self.assertIn("function scheduleCatalogSearch()", script)
            self.assertIn("clearTimeout(searchTimer)", script)
            self.assertIn("setTimeout(renderCards, 180)", script)
            self.assertIn("function updateFavoritePresentation(id)", script)
            self.assertIn("node.dataset.designId = String(design.id)", script)
            self.assertNotIn('toggleFavorite(design.id); heart.classList.remove("fav-pop"); void heart.offsetWidth; heart.classList.add("fav-pop"); }); root.append(node); }); }', script)
            self.assertIn('addEventListener("keydown", event => { if (event.key === "Enter" || event.key === "Search") { event.preventDefault(); event.target.blur(); } })', script)
            self.assertIn('addEventListener("search", event => { event.target.blur(); })', script)
            node_script = "\n".join([
                script[script.index("function normalizedSearchTerms"):script.index("function filteredDesigns")],
                "const catalog = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'));",
                "console.log(JSON.stringify({ anime: catalog.filter(design => matchesCatalogSearch(design, 'аниме')).map(design => design.id), animals: catalog.filter(design => matchesCatalogSearch(design, 'животные')).map(design => design.id), cats: catalog.filter(design => matchesCatalogSearch(design, 'кошка')).map(design => design.id), newYear: catalog.filter(design => matchesCatalogSearch(design, 'новогодний')).map(design => design.id) }));",
            ])
            search_result = subprocess.run(
                ["node", "-e", node_script, str(output / "catalog.json")],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(search_result.returncode, 0, search_result.stderr)
            self.assertEqual(json.loads(search_result.stdout), {
                "anime": [34],
                "animals": [140, 122, 119, 67, 65],
                "cats": [65],
                "newYear": [79],
            })
            self.assertIn("function clearFilters(event)", script)
            self.assertIn("event.stopImmediatePropagation();", script)
            self.assertIn('id="clearFilters"', page)
            self.assertIn("filterSearch", script)
            self.assertNotIn('filterSearch").focus()', script)
            self.assertIn("state.filters = {};", script)
            self.assertIn("openDesign", script)
            self.assertIn("function openDesign(design)", script)
            self.assertIn("const details = [[\"Цвета\", design.colors]", script)
            self.assertIn("...(design.materials || [])", script)
            self.assertIn("materials: Array.isArray(design.materials) ? design.materials : []", script)
            self.assertIn("if (!dialog.open) dialog.showModal();", script)
            self.assertIn("#dialogSimilar", script)
            self.assertIn("Похожие дизайны", page)
            self.assertIn('id="dialogSimilar"', page)
            self.assertIn("Карточка №", script)
            self.assertIn("design.id", script)
            self.assertIn("card-number", page)
            self.assertIn('<option value="random" selected>Случайный</option>', page)
            self.assertIn('id="homeDock"', page)
            self.assertIn('NailMood<sup>+</sup>', page)
            self.assertIn('Поиск дизайна...', page)
            self.assertIn("function shuffleDesigns(designs)", script)
            self.assertIn("image.loading = \"lazy\"", script)
            self.assertIn("image.srcset = design.thumbnailSrcset", script)
            self.assertIn("image.sizes = \"(max-width: 640px) 50vw, 280px\"", script)
            self.assertIn("image.src = design.thumbnail || design.image || \"\"", script)
            self.assertIn("state.catalogs.ideas = shuffleDesigns(ideas.designs.map(withSiteImages));", script)
            self.assertIn('sort === "random"', script)
            self.assertIn("syncLocalFavorites", script)
            self.assertIn("persistFavorites();", script)
            self.assertIn("const openedDesign = state.openDesign", script)
            self.assertIn("dialogIsOpen", script)
            self.assertIn("openDesign(openedDesign);", script)
            self.assertIn('id="mastersDock"', page)
            self.assertIn('data-plan="subscription-start"', page)
            self.assertIn('data-plan="package-fan"', page)
            self.assertIn("function loadCatalogs()", script)
            self.assertIn('fetch(`${API}/catalog?kind=${kind}`)', script)
            self.assertIn("const withSiteImages", script)
            self.assertNotIn('fetch("catalog.json")', script)
            self.assertNotIn("masters.json", script)
            self.assertIn("function setCatalog(name)", script)
            self.assertIn("state.catalogs.masters", script)
            self.assertIn('id="generationSubmit"', page)
            self.assertIn('class="btn-svg"', page)
            self.assertIn('class="txt-wrapper"', page)
            self.assertIn('<span class="btn-letter">С</span><span class="btn-letter">г</span>', page)
            self.assertIn('<span class="btn-letter">т</span><span class="btn-letter">ь</span>', page)
            styles = (output / "styles.css").read_text(encoding="utf-8")
            self.assertIn('.generation-submit .btn-svg', styles)
            self.assertIn('background:#d997a3!important', styles)
            self.assertIn('left:18px', styles)
            self.assertIn('justify-content:center', styles)

            self.assertNotIn('>Популярное<', page)
            self.assertNotIn('<button class="tab-pill"', page)
            self.assertIn('id="generationFiles"', page)
            self.assertIn('id="generationResults"', page)
            self.assertIn('id="generationImageDialog"', page)
            self.assertIn('id="generationImage"', page)
            self.assertIn('id="profilePage"', page)
            self.assertIn('id="supportPage"', page)
            self.assertIn('data-cat="generation"', page)
            self.assertIn('id="plansDialog"', page)
            self.assertIn('data-plan="trial"', page)
            self.assertIn('data-plan="package-starter"', page)
            self.assertIn('data-plan="package-fan"', page)
            self.assertIn('data-plan="subscription-premium"', page)
            self.assertIn('data-price-user="35" data-price-master="25"', page)
            self.assertIn('data-price-user="50" data-price-master="35"', page)
            self.assertIn('data-price-user="149" data-price-master="99"', page)
            self.assertIn('data-price-user="199" data-price-master="139"', page)
            self.assertIn('data-price-user="259" data-price-master="179"', page)
            self.assertIn('id="masterDiscountNotice"', page)
            self.assertIn("function updatePlanPrices(role)", script)
            self.assertIn("updatePlanPrices(account.role)", script)
            self.assertIn("#openPlansFromProfile", script)
            self.assertNotIn("Оплата скоро будет доступна", script)
            self.assertIn('api("/payments"', script)
            self.assertIn("Переходим к безопасной оплате", script)
            self.assertNotIn("Приём платежей временно недоступен", script)
            self.assertIn('id="documentsMenu"', page)
            self.assertIn('aria-label="Документы"', page)
            self.assertIn("/me/generations", script)
            self.assertIn("function showGenerationAccessError", script)
            self.assertIn("На вашем аккаунте нет активного пакета или подписки для генерации идей.", script)
            styles = (output / "styles.css").read_text(encoding="utf-8")
            self.assertIn("generation-dialog-enter", styles)
            self.assertIn("generation-orb", styles)
            self.assertNotIn('id="generationToggle" class="dock-center generation-trigger" type="button" disabled', page)
            self.assertNotIn("generationToggle.disabled = !state.generationAccess", script)
            self.assertIn("function showProfile()", script)
            self.assertIn('id="profileEntitlements"', page)
            self.assertNotIn("Покупки\\n${purchases}", script)
            self.assertNotIn("Покупок пока нет.", script)
            self.assertNotIn("account.orders.filter", script)
            self.assertIn("function downloadGeneratedImage", script)
            self.assertIn("fetch(source)", script)
            self.assertIn("await response.blob()", script)
            self.assertIn("event.preventDefault()", script)
            self.assertIn("URL.createObjectURL", script)
            self.assertIn("URL.revokeObjectURL", script)
            self.assertIn("window.alert(\"Не удалось скачать изображение.", script)
            self.assertIn("download.addEventListener(\"click\"", script)
            styles = (output / "styles.css").read_text(encoding="utf-8")
            self.assertIn(".cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:22px}", styles)
            self.assertIn("aspect-ratio:1/1", styles)
            self.assertIn("-webkit-line-clamp:2", styles)
            self.assertIn(".tags span:nth-child(n+4){display:none}", styles)
            self.assertIn("#designDialog{width:min(640px,calc(100vw - 24px));height:min(760px,calc(100dvh - 24px));max-height:calc(100dvh - 24px);overflow-y:auto;overflow-x:hidden}", styles)
            self.assertIn("#designDialog .dialog-grid{display:flex;flex-direction:column}", styles)
            self.assertIn("#designDialog .dialog-content{flex:none;min-height:auto;overflow:visible;padding:24px}", styles)
            self.assertNotIn("#designDialog .dialog-content{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden", styles)
            for legal_name in ("offer.html", "terms.html", "privacy.html"):
                legal_page = (output / legal_name).read_text(encoding="utf-8")
                self.assertIn("ЮKassa", legal_page)
                self.assertNotIn("Приём платежей на сайте временно недоступен", legal_page)


class DockNavigationAndTrialCardTests(unittest.TestCase):
    def test_dock_navigation_and_trial_hiding_logic(self):
        script = (WEB / "app.js").read_text(encoding="utf-8")
        self.assertIn("function goToSection(name)", script)
        for dock in ("homeDock", "mastersDock", "favoritesDock", "profileDock"):
            self.assertIn(f'document.querySelector("#{dock}").addEventListener("click", () => goToSection(', script)
        self.assertNotIn("openCollection", script)
        self.assertNotIn("collections", script.lower())
        worker = (WEB.parent / "cloudflare-worker" / "src" / "index.js").read_text(encoding="utf-8")
        self.assertIn("trial_used: Boolean(trial)", worker)
        self.assertIn("trial_available: !trial", worker)
        self.assertIn("function applyTrialAvailability()", script)
        self.assertIn('state.trialUsed = Boolean(account.trial_used); applyTrialAvailability();', script)
        self.assertIn("applyTrialAvailability(); document.querySelector(\"#plansDialog\").showModal();", script)


if __name__ == "__main__":
    unittest.main()
