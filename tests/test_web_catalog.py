"""Гейт витрины web-catalog: сборка dist и контракт фронтенда.

С фазы 7 (06.11.2026) сборка не читает SQLite и не рендерит webp — картинки лежат в
git (`dist/images`), данные карточек приходят из D1 через API. Проверяем: сборка
копирует статику, картинки на месте, фронтенд содержит ожидаемые контракты.
"""
from __future__ import annotations

import importlib.util
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "web-catalog"
IMAGES = WEB / "dist" / "images"

# Каталог называется через дефис: импорт по имени пакета невозможен, грузим файл.
_spec = importlib.util.spec_from_file_location("build_catalog", WEB / "build_catalog.py")
_module = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_module)
build_stamp, content_hash, hashed_name = _module.build_stamp, _module.content_hash, _module.hashed_name
STAMP = build_stamp()


class CatalogBuildTests(unittest.TestCase):
    def test_build_copies_static_files_with_security_headers(self):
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
            for name in (
                "index.html",
                "styles.css",
                "app.js",
                "_headers",
                "offer.html",
                "privacy.html",
                "terms.html",
            ):
                self.assertTrue((output / name).is_file(), name)
            self.assertIn("Content-Security-Policy", (output / "_headers").read_text(encoding="utf-8"))

    def test_build_emits_content_hashed_assets_and_only_versioned_html_links(self):
        """11.12.2026: `?v=` бил кэш HTML, но app.js/styles.css подключались без версии.

        Telegram WebView продолжал отдавать старый бандл даже после деплоя Pages.
        Имя ассета обязано содержать хеш содержимого, HTML — ссылаться только на него.
        """
        with tempfile.TemporaryDirectory() as temporary:
            result = subprocess.run(
                [sys.executable, "build_catalog.py", "--output", temporary],
                cwd=WEB,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(f"asset-version={STAMP}", result.stdout)
            output = Path(temporary)
            names = {
                name: hashed_name(name, content_hash(WEB / name))
                for name in ("app.js", "styles.css")
            }
            for name in names.values():
                self.assertTrue((output / name).is_file(), name)
            for page_name in ("index.html", "offer.html", "terms.html", "privacy.html"):
                page = (output / page_name).read_text(encoding="utf-8")
                self.assertIn(f'href="{names["styles.css"]}"', page, page_name)
                self.assertNotIn('src="app.js"', page, page_name)
                self.assertNotIn('href="styles.css"', page, page_name)
                if page_name == "index.html":
                    self.assertIn(f'src="{names["app.js"]}"', page, page_name)
            headers = (output / "_headers").read_text(encoding="utf-8")
            for name in names.values():
                self.assertIn(f"/{name}\n  Cache-Control: public, max-age=31536000, immutable", headers)

    def test_build_removes_stale_hashed_assets(self):
        """dist в git: хешированные копии прошлых сборок не должны накапливаться."""
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary)
            stale = output / "app.deadbeefdead.js"
            stale.write_text("old bundle", encoding="utf-8")
            result = subprocess.run(
                [sys.executable, "build_catalog.py", "--output", temporary],
                cwd=WEB,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse(stale.exists())

    def test_bot_webapp_url_stamp_matches_built_static(self):
        """Золотое правило деплоя, п.3: URL кнопки меняется вместе со статикой.

        Октябрьский `?v=20261019-audit-wave2` висел после деплоя 10.12 — Telegram
        не запрашивал свежий HTML, и пять сайт-фиксов до телефона не доехали.
        """
        bot_ui = (ROOT / "cloudflare-worker" / "src" / "bot-ui.js").read_text(encoding="utf-8")
        match = re.search(r'WEB_CATALOG_URL\s*=\s*"https://nailmood\.pages\.dev/\?v=([0-9a-f]{12})"', bot_ui)
        self.assertIsNotNone(match, "URL кнопки должен указывать на прод-Pages nailmood с ?v=<штамп сборки>")
        self.assertEqual(match.group(1), STAMP, "штамп сборки в bot-ui.js устарел — обновить ?v=")

    def test_dist_matches_source_stamp(self):
        """Собранная витрина в git обязана соответствовать исходной статике."""
        dist_html = (WEB / "dist" / "index.html").read_text(encoding="utf-8")
        app_hash = content_hash(WEB / "app.js")
        css_hash = content_hash(WEB / "styles.css")
        self.assertIn(f'src="app.{app_hash}.js"', dist_html)
        self.assertIn(f'href="styles.{css_hash}.css"', dist_html)
        self.assertNotIn('src="app.js"', dist_html)
        dist_headers = (WEB / "dist" / "_headers").read_text(encoding="utf-8")
        for name in (f"app.{app_hash}.js", f"styles.{css_hash}.css"):
            self.assertIn(f"/{name}\n  Cache-Control: public, max-age=31536000, immutable", dist_headers)

    def test_build_stops_when_catalog_images_are_missing(self):
        """F2-010: без картинок карточки уйдут на витрину с image:"" — сборка падает."""
        with tempfile.TemporaryDirectory() as temporary:
            empty = Path(temporary) / "no-images"
            empty.mkdir()
            result = subprocess.run(
                [sys.executable, "build_catalog.py", "--output", str(Path(temporary) / "out"), "--images", str(empty)],
                cwd=WEB,
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            output = (result.stderr or "") + (result.stdout or "")
            self.assertIn("not found", output.lower())
            self.assertFalse((Path(temporary) / "out").exists())

    @unittest.skipUnless(IMAGES.is_dir(), "нужен каталог web-catalog/dist/images (в git, с фазы 7)")
    def test_tracked_images_cover_catalog_thumbnails(self):
        """Картинки каталога: 245 карточек = id.webp + id-320.webp + id-480.webp."""
        webp = sorted(IMAGES.glob("*.webp"))
        self.assertGreaterEqual(len(webp), 245)
        for path in webp[:5]:
            self.assertGreater(path.stat().st_size, 0, path.name)


class CatalogFrontendContractTests(unittest.TestCase):
    def test_site_reads_catalog_from_api_not_static_json(self):
        script = (WEB / "app.js").read_text(encoding="utf-8")
        # Серверная пагинация (перф-пасс 15.11.2026): фронт тянет страницы limit/offset.
        self.assertIn("fetch(`${API}/catalog?kind=${kind}&limit=60&offset=0`)", script)
        self.assertIn("loadMoreCatalogs", script)
        self.assertNotIn('fetch("catalog.json")', script)
        self.assertNotIn("masters.json", script)

    def test_catalog_feed_is_infinite_not_capped_at_first_page(self):
        """21.12.2026: лента вставала на 60, потом на 210/240 карточек при 300.

        Две причины в истории: (1) observer гасился при visibleCount >= длине
        УЖЕ загруженного массива; (2) после «фикса» sentinel и observer
        пересоздавались на каждый рендер, и на границе страницы пересечение
        не менялось — колбэк «засыпал» (воспроизведено в браузере: встала на
        210 при загруженных 240). Контракт новой архитектуры: ПОСТОЯННЫЙ
        sentinel и наблюдатель, «насос» pumpFeed сам повторяет проверку, пока
        sentinel во вьюпорте; карточки ДОПИСЫВАЮТСЯ (renderedCount), а не
        перерисовываются целиком.
        """
        script = (WEB / "app.js").read_text(encoding="utf-8")
        self.assertIn("async function pumpFeed()", script)
        self.assertIn("if (!catalogObserver) {", script)
        self.assertIn("if (!catalogSentinel || !catalogSentinel.isConnected) {", script)
        self.assertIn("renderedCount = 0;", script)
        # Подгрузка следующей страницы — по total каталога из API.
        self.assertIn("state.catalogTotals?.[state.activeCatalog]", script)
        self.assertIn("return loaded < total && !hasActiveFilters();", script)
        # Регресс-страховки:observer больше не пересоздаётся на каждый рендер
        # и не гасится по длине массива; подгрузка не вешается на .then-цепочку.
        self.assertNotIn("if (visibleCount >= total) return;", script)
        self.assertNotIn("setupSentinel(designs.length)", script)
        self.assertNotIn("loadMoreCatalogs().then(renderBatch)", script)

    def test_index_has_core_landmarks(self):
        page = (WEB / "index.html").read_text(encoding="utf-8")
        for landmark in (
            'id="designDialog"',
            'id="filtersDialog"',
            'id="catalogSearch"',
            'id="menuToggle"',
            'id="favoritesDock"',
            'id="mastersDock"',
            'id="profileDock"',
            'id="profilePage"',
            'id="supportPage"',
            'id="generationSubmit"',
            'id="plansDialog"',
        ):
            self.assertIn(landmark, page)
        self.assertNotIn("collection", page.lower())

    def test_header_and_styles_keep_responsive_contract(self):
        styles = (WEB / "styles.css").read_text(encoding="utf-8")
        self.assertIn("aspect-ratio:1/1", styles)
        self.assertIn(".cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:22px}", styles)
        # §53: классы, задающие display, обязаны уступать [hidden]/закрытому dialog.
        self.assertIn("[hidden]{display:none!important}", styles)
        self.assertIn("dialog:not([open]){display:none!important}", styles)

    def test_legal_pages_reference_payments_provider(self):
        for legal_name in ("offer.html", "terms.html", "privacy.html"):
            legal_page = (WEB / legal_name).read_text(encoding="utf-8")
            self.assertIn("ЮKassa", legal_page)
            self.assertNotIn("Приём платежей на сайте временно недоступен", legal_page)

    def test_fonts_load_without_css_import(self):
        """Шрифты — <link> в каждой странице, не @import внутри styles.css.

        @import даёт последовательную загрузку CSS → CSS → шрифты и попадал в
        render-blocking (−680 мс в Lighthouse 10.11, #47). CSP уже разрешает
        fonts.googleapis.com (style-src) и fonts.gstatic.com (font-src).
        """
        styles = (WEB / "styles.css").read_text(encoding="utf-8")
        # Проверяем правило, а не упоминание: в CSS оставлен комментарий,
        # объясняющий, почему @import убран.
        without_comments = re.sub(r"/\*.*?\*/", "", styles, flags=re.S)
        self.assertNotIn("@import", without_comments)
        for page_name in ("index.html", "offer.html", "terms.html", "privacy.html"):
            page = (WEB / page_name).read_text(encoding="utf-8")
            self.assertIn('rel="preconnect" href="https://fonts.googleapis.com"', page, page_name)
            self.assertIn('rel="preconnect" href="https://fonts.gstatic.com"', page, page_name)
            self.assertIn("fonts.googleapis.com/css2?", page, page_name)

    def test_first_cards_load_eagerly_for_lcp(self):
        """Первые карточки — eager: на них приходится LCP-элемент каталога.

        `loading="lazy"` на всех карточках откладывал LCP до расчёта layout
        (Lighthouse: «Largest Contentful Paint image was lazily loaded»).
        Остальные остаются lazy — в каталоге 250 карточек.
        """
        script = (WEB / "app.js").read_text(encoding="utf-8")
        self.assertIn('image.loading = index < 2 ? "eager" : "lazy"', script)
        self.assertIn('image.fetchPriority = "high"', script)
        # 21.12.2026: карточки дозаписываются (append), а не перерисовываются
        # целиком — цикл идёт по видимой части отрисованного списка.
        self.assertIn("visible.slice(start).forEach((design, offset)", script)

    def test_generation_moodboard_accumulates_and_compresses_references(self):
        """10.12.2026: мудборд копил только один файл, а фото с телефона >2 МБ
        отсекались клиентом до запроса к воркеру."""
        script = (WEB / "app.js").read_text(encoding="utf-8")
        page = (WEB / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="generationMoodboard"', page)
        self.assertIn("state.moodboard", script)
        self.assertIn("function addMoodboardFiles", script)
        self.assertIn('event.target.value = ""', script)
        self.assertIn("MAX_MOODBOARD_FILES", script)
        self.assertIn("function prepareReference", script)
        self.assertIn("MAX_REFERENCE_BYTES", script)
        self.assertIn('toDataURL("image/jpeg"', script)
        self.assertIn("Добавлено:", script)
        # Источник истины при отправке — накопленный мудборд, не input.files.
        self.assertNotIn("document.querySelector(\"#generationFiles\").files]", script)

    def test_favorites_sync_is_idempotent_and_tracks_remote_removals(self):
        """Сайт не должен воскрешать удалённое в боте и не должен слать toggle
        с неопределённым результатом при расхождении локального и серверного state."""
        script = (WEB / "app.js").read_text(encoding="utf-8")
        worker = (ROOT / "cloudflare-worker" / "src" / "index.js").read_text(encoding="utf-8")
        storage = (ROOT / "cloudflare-worker" / "src" / "favorites.js").read_text(encoding="utf-8")
        self.assertIn("nailmood-favorites-snapshot", script)
        self.assertIn("function syncFavorites", script)
        self.assertIn("visibilitychange", script)
        self.assertIn("favorite: ", script)
        self.assertIn("setFavorite", worker)
        self.assertIn("INSERT OR IGNORE INTO favorites", storage)

    def test_animations_are_compositor_friendly(self):
        """Дёрганые анимации: бесконечные box-shadow/color/text-shadow → transform/opacity."""
        styles = (WEB / "styles.css").read_text(encoding="utf-8")
        self.assertIn("@media (prefers-reduced-motion: reduce)", styles)
        self.assertNotIn("animation:generation-orb-pulse", styles)
        self.assertNotIn("@keyframes btn-letter-anim", styles)
        self.assertNotIn("text-shadow:0 0 3px #fff", styles)
        # Текст кнопки «Сгенерировать» больше не перекрывается абсолютной иконкой.
        self.assertIn(".generation-submit .txt-wrapper{position:relative", styles)
        self.assertIn(".generation-submit .btn-svg{position:absolute", styles)

    def test_dock_navigation_and_trial_logic(self):
        script = (WEB / "app.js").read_text(encoding="utf-8")
        self.assertIn("function goToSection(name)", script)
        for dock in ("homeDock", "mastersDock", "favoritesDock", "profileDock"):
            self.assertIn(f'document.querySelector("#{dock}").addEventListener("click", () => goToSection(', script)
        self.assertNotIn("openCollection", script)
        self.assertNotIn("collections", script.lower())
        worker = (ROOT / "cloudflare-worker" / "src" / "index.js").read_text(encoding="utf-8")
        self.assertIn("trial_used: Boolean(trial)", worker)
        self.assertIn("trial_available: !trial", worker)


if __name__ == "__main__":
    unittest.main()
