const API = "";
function getTelegram() { return window.Telegram?.WebApp; }
function loadFavorites() { try { const raw = localStorage.getItem("nailmood-favorites"); const parsed = raw ? JSON.parse(raw) : []; return new Set(Array.isArray(parsed) ? parsed.filter(Number.isSafeInteger) : []); } catch { localStorage.removeItem("nailmood-favorites"); return new Set(); } }
const state = {
  designs: [], catalogs: { ideas: [], masters: [] }, activeCatalog: "ideas", filters: {}, catalogSearch: "", favorites: loadFavorites(),
  moodboard: [], generationToggle: null, favoritesOnly: false, openDesign: null, catalogTotals: { ideas: 0, masters: 0 }, catalogLoading: { ideas: false, masters: false },
  get authenticated() { return Boolean(getTelegram()?.initData); }, generationAccess: false, trialUsed: false,
};
const LENGTHS = ['короткие', 'средние', 'длинные'];
const MAX_MOODBOARD_FILES = 6;
// Воркер принимает <= 2*1024*1024 байт раскодированного референса; держим запас.
const MAX_REFERENCE_BYTES = 1_900_000;
const MAX_REFERENCE_EDGE = 2048;
// Снимок последнего известного состояния сервера: нужен, чтобы отличить
// «добавил на этом устройстве» от «удалили в боте/на другом устройстве».
const FAVORITES_SNAPSHOT_KEY = "nailmood-favorites-snapshot";
const PAGE_SIZE = 30;
let visibleCount = PAGE_SIZE;
let catalogSentinel = null;
let catalogObserver = null;
// Привязка DOM к данным: какой каталог отрисован и сколько карточек уже в DOM.
// Рендер дозаписывает карточки от renderedCount до visibleCount вместо полной
// пересборки списка (меньше работы, лента не «дёргается» при подгрузке).
let renderedCatalog = null;
let renderedCount = 0;
const groups = [
  ['shape', 'Форма', design => design.shape ? [design.shape] : []], ['length', 'Длина', design => LENGTHS.includes(design.length) ? [design.length] : []],
  ['colors', 'Цвет', design => design.colors], ['style', 'Стиль', design => design.style ? [design.style] : []],
  ['decor', 'Декор', design => design.decor], ['materials', 'Материал / основа', design => design.materials], ['technique', 'Техника', design => design.technique], ['designTypes', 'Дизайн', design => design.designTypes],
];
function asList(value) { return Array.isArray(value) ? value : value ? [value] : []; }
function normalizeDesign(design) {
  return { ...design, colors: asList(design.colors), decor: asList(design.decor), materials: Array.isArray(design.materials) ? design.materials : [], technique: asList(design.technique), designTypes: asList(design.designTypes) };
}
function showDialog(dialog) {
  if (dialog.open) return;
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
}
function closeDialog(dialog) {
  if (typeof dialog.close === "function") dialog.close();
  else dialog.removeAttribute("open");
}
function api(path, options = {}) {
  if (!state.authenticated) return Promise.reject(new Error("Открой каталог через Telegram"));
  return fetch(API + path, { ...options, headers: { "content-type": "application/json", "X-Telegram-Init-Data": getTelegram().initData, ...(options.headers || {}) } })
    // F2-019: тело ошибки может быть HTML (WAF/502) — .json() падал с
    // «Unexpected token... SyntaxError», который уходил в UI вместо причины.
    .then(async response => {
      if (!response.ok) {
        let message = "";
        try { message = (await response.json()).error || ""; } catch { /* не JSON — нейтральный текст ниже */ }
        throw new Error(message || "Сервис временно недоступен");
      }
      return response.json();
    });
}
function track(eventType) {
  if (!state.authenticated) return;
  api("/me/events", { method: "POST", body: JSON.stringify({ eventType }) }).catch(() => {});
}
function selected(key, value) { return (state.filters[key] || []).includes(value); }
function toggle(key, value) { const values = state.filters[key] || []; state.filters[key] = values.includes(value) ? values.filter(item => item !== value) : [...values, value]; if (!state.filters[key].length) delete state.filters[key]; render(); }
function clearFilters(event) {
  event.preventDefault();
  event.stopImmediatePropagation();
  state.filters = {};
  render();
}
function persistFavorites() { try { localStorage.setItem("nailmood-favorites", JSON.stringify([...state.favorites])); } catch {} }
function loadFavoriteSnapshot() {
  try {
    const raw = localStorage.getItem(FAVORITES_SNAPSHOT_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter(Number.isSafeInteger)) : null;
  } catch { return null; }
}
function persistFavoriteSnapshot(ids) { try { localStorage.setItem(FAVORITES_SNAPSHOT_KEY, JSON.stringify([...ids])); } catch {} }
function rememberServerFavorite(id, active) {
  // Снимок отражает ТОЛЬКО известное состояние сервера: в обычном браузере
  // (без initData) его создавать нельзя, иначе локальные избранные при первом
  // входе через Telegram определятся как «удалённые где-то ещё» и пропадут.
  if (!state.authenticated) return;
  const snapshot = loadFavoriteSnapshot() || new Set();
  snapshot[active ? "add" : "delete"](id);
  persistFavoriteSnapshot(snapshot);
}
let searchTimer = null;
function scheduleCatalogSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(renderCards, 180);
}
function updateFavoritePresentation(id) {
  const active = state.favorites.has(id);
  document.querySelectorAll("[data-design-id]").forEach(node => {
    if (node.dataset.designId !== String(id)) return;
    const heart = node.querySelector(".heart");
    if (!heart) return;
    heart.dataset.active = String(active);
    heart.setAttribute("aria-pressed", String(active));
  });
  const dialogFavButton = document.querySelector("#dialogFavorite");
  if (state.openDesign?.id === id) {
    dialogFavButton.classList.toggle("fav-big-on", active);
    dialogFavButton.setAttribute("aria-label", active ? "Убрать из избранного" : "Добавить в избранное");
    dialogFavButton.setAttribute("aria-pressed", String(active));
  }
  const favBadge = document.querySelector("#favoriteCountBadge");
  favBadge.textContent = state.favorites.size;
  favBadge.hidden = !state.favorites.size;
  document.querySelector("#favoritesDock").setAttribute("aria-pressed", String(state.favoritesOnly));
}
const favoriteRequests = new Set();
// Явное желаемое состояние, а не toggle: при расхождении локального и серверного
// множеств toggle инвертировал бы чужое изменение (сайт «снимал» добавленное ботом).
async function setFavorite(id, active) {
  return api(`/me/favorites/${id}`, { method: "POST", body: JSON.stringify({ favorite: active }) });
}
async function toggleFavorite(id) {
  if (favoriteRequests.has(id)) return;
  favoriteRequests.add(id);
  const wasFavorite = state.favorites.has(id);
  state.favorites[wasFavorite ? "delete" : "add"](id);
  if (state.favoritesOnly) renderCards(); else updateFavoritePresentation(id);
  try {
    if (state.authenticated) await setFavorite(id, !wasFavorite);
    rememberServerFavorite(id, !wasFavorite);
    persistFavorites();
  } catch (error) {
    state.favorites[wasFavorite ? "add" : "delete"](id);
    if (state.favoritesOnly) renderCards(); else updateFavoritePresentation(id);
    window.alert(error.message);
  } finally {
    favoriteRequests.delete(id);
  }
}
function applyFavorites(next) {
  const previous = new Set(state.favorites);
  state.favorites = next;
  persistFavorites();
  const changed = new Set([...previous, ...next].filter(id => previous.has(id) !== next.has(id)));
  if (state.favoritesOnly) { renderCards(); return; }
  changed.forEach(updateFavoritePresentation);
}
function allValues(key, getter) { return [...new Set(state.designs.flatMap(getter).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ru")); }
function shuffleDesigns(designs) { const shuffled = [...designs]; for (let index = shuffled.length - 1; index > 0; index -= 1) { const randomIndex = Math.floor(Math.random() * (index + 1)); [shuffled[index], shuffled[randomIndex]] = [shuffled[randomIndex], shuffled[index]]; } return shuffled; }
function normalizedSearchTerms(value) {
  return value.toLocaleLowerCase("ru").replace(/ё/g, "е").match(/[\p{L}\p{N}]+/gu) || [];
}
function searchVariants(term) {
  const stem = term.length >= 6 ? term.replace(/(иями|ями|ами|ого|ему|ому|ыми|ими|ая|яя|ое|ее|ый|ий|ой|ей|ые|ие|ов|ев|ам|ям|ах|ях|а|я|ы|и|у|ю|о|е)$/u, "") : term;
  return [...new Set([term, stem].filter(part => part.length >= 3))];
}
const SEARCH_SYNONYMS = {
  "аниме": ["аниме", "анимешный", "аниме-дизайн"],
};
function searchTermsMatch(searchable, term) {
  const variants = [...searchVariants(term), ...(SEARCH_SYNONYMS[term] || [])];
  return variants.some(variant => searchable.includes(variant));
}
const SEARCH_CONCEPTS = [
  { aliases: ["животные", "животное", "животн"], signals: ["панд", "мыш", "лап", "котик", "кошк", "собак"] },
  { aliases: ["кошка", "кошки", "кот", "котик"], signals: ["котик", "кошк"] },
  { aliases: ["новогодний", "новогодн", "рождественский", "зимний"], signals: ["новогод", "рождеств", "зимн", "снежин", "елоч", "ёлоч"] },
  { aliases: ["романтика", "романтический", "любовь", "сердечки", "сердце"], signals: ["серд", "романтич", "любов", "валентин"] },
];
function semanticSearchText(searchable) {
  return SEARCH_CONCEPTS.filter(concept => concept.signals.some(signal => searchable.includes(signal))).flatMap(concept => concept.aliases).join(" ");
}
function matchesCatalogSearch(design, query) {
  const terms = normalizedSearchTerms(query);
  if (!terms.length) return true;
  const searchable = [design.title, design.description, design.shape, design.length, ...(design.colors || []), design.style, ...(design.decor || []), ...(design.materials || []), ...(design.technique || []), ...(design.designTypes || [])].filter(Boolean).join(" ").toLocaleLowerCase("ru").replace(/ё/g, "е");
  const semanticSearchable = `${searchable} ${semanticSearchText(searchable)}`;
  return terms.every(term => searchTermsMatch(semanticSearchable, term));
}
function filteredDesigns() { const sort = document.querySelector("#sort").value; const designs = state.designs.filter(design => matchesCatalogSearch(design, state.catalogSearch) && (!state.favoritesOnly || state.favorites.has(design.id)) && groups.every(([key, , getter]) => !state.filters[key]?.length || state.filters[key].some(value => getter(design).includes(value)))); return sort === "random" ? designs : designs.sort((a, b) => sort === "title" ? a.title.localeCompare(b.title, "ru") : String(b.createdAt).localeCompare(String(a.createdAt))); }
function renderFilters() { const root = document.querySelector("#filterGroups"); const query = document.querySelector("#filterSearch").value.trim().toLocaleLowerCase("ru"); root.replaceChildren(); groups.forEach(([key, label, getter]) => { const values = allValues(key, getter); if (!values.length) return; const matching = !query || label.toLocaleLowerCase("ru").includes(query) || values.some(value => value.toLocaleLowerCase("ru").includes(query)); if (!matching) return; const row = document.createElement("div"); row.className = "filter-group"; const strong = document.createElement("strong"); strong.textContent = label; row.append(strong); values.filter(value => !query || label.toLocaleLowerCase("ru").includes(query) || value.toLocaleLowerCase("ru").includes(query)).forEach(value => { const button = document.createElement("button"); button.className = "filter-option"; button.type = "button"; button.textContent = value; button.setAttribute("aria-pressed", String(selected(key, value))); button.addEventListener("click", () => toggle(key, value)); row.append(button); }); root.append(row); }); }
function renderActiveFilters() { const root = document.querySelector("#activeFilters"); root.replaceChildren(); const entries = Object.entries(state.filters).flatMap(([key, values]) => values.map(value => [key, value])); document.querySelector("#activeFilterCount").textContent = entries.length; entries.forEach(([key, value]) => { const button = document.createElement("button"); button.type = "button"; button.className = "active-filter"; button.textContent = value; button.title = `Убрать фильтр: ${value}`; button.addEventListener("click", () => toggle(key, value)); root.append(button); }); }
function similarDesigns(design) {
  const fieldMatches = candidate => [
    candidate.shape === design.shape,
    candidate.length === design.length,
    candidate.style === design.style,
    (candidate.colors || []).some(value => (design.colors || []).includes(value)),
    (candidate.decor || []).some(value => (design.decor || []).includes(value)),
    (candidate.materials || []).some(value => (design.materials || []).includes(value)),
    (candidate.technique || []).some(value => (design.technique || []).includes(value)),
    (candidate.designTypes || []).some(value => (design.designTypes || []).includes(value)),
  ].filter(Boolean).length;
  return state.designs.filter(candidate => candidate.id !== design.id).map(candidate => ({ candidate, score: fieldMatches(candidate) })).filter(({ score }) => score > 0).sort((left, right) => right.score - left.score || String(right.candidate.createdAt).localeCompare(String(left.candidate.createdAt))).slice(0, 6).map(({ candidate }) => candidate);
}
function renderSimilarDesigns(design) {
  const root = document.querySelector("#dialogSimilar"); root.replaceChildren();
  similarDesigns(design).forEach(candidate => { const button = document.createElement("button"); button.type = "button"; button.className = "similar-design"; const image = document.createElement("img"); image.src = candidate.thumbnail || candidate.image || ""; image.alt = candidate.title; image.loading = "lazy"; const title = document.createElement("span"); title.textContent = candidate.title; button.append(image, title); button.addEventListener("click", () => openDesign(candidate)); root.append(button); });
}
function openDesign(design) {
  state.openDesign = design; const dialog = document.querySelector("#designDialog"); const image = document.querySelector("#dialogImage"); image.src = design.image || ""; image.alt = design.title; image.hidden = !design.image;
  document.querySelector("#dialogMeta").textContent = [`Карточка №${design.id}`, design.shape, design.length, design.sourceType].filter(Boolean).join(" · "); document.querySelector("#dialogTitle").textContent = design.title; document.querySelector("#dialogDescription").textContent = design.description;
  const details = [["Цвета", design.colors], ["Стиль", design.style ? [design.style] : []], ["Декор", design.decor], ["Материал / основа", design.materials], ["Техника", design.technique], ["Вид дизайна", design.designTypes]]; const root = document.querySelector("#dialogDetails"); root.replaceChildren(); details.filter(([, values]) => values.length).forEach(([label, values]) => { const term = document.createElement("dt"); term.textContent = label; const definition = document.createElement("dd"); definition.textContent = values.join(" · "); root.append(term, definition); });
  const favBtn = document.querySelector("#dialogFavorite");
  favBtn.classList.toggle("fav-big-on", state.favorites.has(design.id));
  favBtn.setAttribute("aria-label", state.favorites.has(design.id) ? "Убрать из избранного" : "Добавить в избранное"); favBtn.setAttribute("aria-pressed", String(state.favorites.has(design.id)));
  renderSimilarDesigns(design); showDialog(dialog); // if (!dialog.open) dialog.showModal();
}

// v2.0: профиль мастера — модалка с аватаром, городом и работами автора.
// Работы берём из уже загруженного каталога мастеров (state.catalogs.masters),
// поэтому клик работает без дополнительных запросов.
function openMasterProfile(master) {
  if (!master || !master.name) return;
  const dialog = document.querySelector("#masterDialog");
  const avatar = document.querySelector("#masterAvatar");
  if (master.avatar) { avatar.src = master.avatar; avatar.hidden = false; } else { avatar.removeAttribute("src"); avatar.hidden = true; }
  document.querySelector("#masterDialogTitle").textContent = master.name;
  document.querySelector("#masterCity").textContent = master.city ? `Город: ${master.city}` : "";
  // v2.1 (20.12.2026): «Написать мастеру» — t.me-ссылка, если у мастера есть
  // username. Без username кнопку не показываем (фейковый username дал бы
  // нерабочую ссылку). Открываем через Telegram.WebApp.openTelegramLink —
  // внутри Mini App target=_blank игнорируется, а это открывает чат в клиенте.
  const contact = document.querySelector("#masterContact");
  if (master.username) {
    contact.href = `https://t.me/${encodeURIComponent(master.username)}`;
    contact.hidden = false;
  } else {
    contact.removeAttribute("href");
    contact.hidden = true;
  }
  const works = state.catalogs.masters.filter(design => design.master && design.master.name === master.name);
  const root = document.querySelector("#masterWorks");
  root.replaceChildren();
  works.forEach(work => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "similar-design";
    const image = document.createElement("img");
    image.src = work.thumbnail || work.image || "";
    image.alt = work.title;
    image.loading = "lazy";
    const title = document.createElement("span");
    title.textContent = work.title;
    button.append(image, title);
    button.addEventListener("click", () => { document.querySelector("#masterDialog").close(); openDesign(work); });
    root.append(button);
  });
  showDialog(dialog);
}
function renderCards() {
  visibleCount = PAGE_SIZE;
  // Полная перерисовка списка: сбрасываем привязанный рендер и рисуем первую
  // порцию с нуля (новый каталог, смена фильтров/поиска/сортировки, избранное).
  renderedCatalog = state.activeCatalog;
  renderedCount = 0;
  const root = document.querySelector("#cards");
  root.replaceChildren();
  renderBatch();
}

function renderBatch() {
  const designs = filteredDesigns();
  const root = document.querySelector("#cards");
  // Дописывание в конец корректно только для «Случайный» (порядок загруженных
  // карточек стабилен, новые — в конце). «Новое»/«А–Я» пересортировывают ВЕСЬ
  // список при подгрузке, поэтому там рисуем с нуля: иначе в DOM останутся
  // дубли и/или пропуски (позиции сдвигаются). Плюс общий страж рассинхрона:
  // сменился каталог или список стал короче — тоже полная перерисовка.
  const sortMode = document.querySelector("#sort")?.value || "random";
  if (renderedCatalog !== state.activeCatalog || renderedCount > designs.length
    || (sortMode !== "random" && renderedCount > 0)) {
    renderedCatalog = state.activeCatalog;
    renderedCount = 0;
    root.replaceChildren();
  }
  const visible = designs.slice(0, visibleCount);
  document.querySelector("#resultCount").textContent = `Найдено: ${designs.length}`;
  const favBadge = document.querySelector("#favoriteCountBadge");
  favBadge.textContent = state.favorites.size;
  favBadge.hidden = !state.favorites.size;
  document.querySelector("#favoritesDock").setAttribute("aria-pressed", String(state.favoritesOnly));

  // 21.12.2026: карточки ДОПИСЫВАЮТСЯ, а не перерисовываются с нуля целиком.
  // Раньше на каждую подгрузку пересобирался весь список (до 300 карточек):
  // дорого и «дёргает» ленту. Теперь рендерим только новые карточки — к уже
  // отрисованным (renderedCount) добавляем недостающие до visibleCount. Если
  // сменился каталог (или список пересобран), renderedCount = 0 и рисуем всё.
  const start = renderedCount;
  const template = document.querySelector("#cardTemplate").content.firstElementChild;
  visible.slice(start).forEach((design, offset) => {
    const index = start + offset;
    const node = template.cloneNode(true);
    node.dataset.designId = String(design.id);
    const image = node.querySelector("img");
    image.loading = index < 2 ? "eager" : "lazy";
    image.decoding = "async";
    if (index === 0) image.fetchPriority = "high";
    image.src = design.thumbnail || design.image || "";
    image.srcset = design.thumbnailSrcset || "";
    image.sizes = "(max-width: 640px) 50vw, 280px";
    image.alt = design.title;
    node.querySelector(".card-open").addEventListener("click", () => openDesign(design));
    const heart = node.querySelector(".heart");
    heart.dataset.active = String(state.favorites.has(design.id));
    heart.setAttribute("aria-pressed", String(state.favorites.has(design.id)));
    heart.addEventListener("click", event => { event.stopPropagation(); const adding = !state.favorites.has(design.id); heart.classList.remove("fav-pop"); if (adding) { void heart.offsetWidth; heart.classList.add("fav-pop"); } toggleFavorite(design.id); });
    node.querySelector(".meta").textContent = `№${design.id}`;
    node.querySelector("h2").textContent = design.title;
    node.querySelector(".description").textContent = design.description;
    // v2.0: автор работы мастера — строка «Работа мастера: Имя · Город».
    if (design.master && design.master.name) {
      const author = document.createElement("button");
      author.type = "button";
      author.className = "card-author";
      author.textContent = `🧑‍🎨 ${design.master.name}${design.master.city ? " · " + design.master.city : ""}`;
      author.addEventListener("click", event => { event.stopPropagation(); openMasterProfile(design.master); });
      node.querySelector(".description").after(author);
    }
    [...design.colors, ...design.decor, ...design.technique, ...design.designTypes].slice(0, 5).forEach(value => { const tag = document.createElement("span"); tag.textContent = value; node.querySelector(".tags").append(tag); });
    root.append(node);
  });
  renderedCatalog = state.activeCatalog;
  renderedCount = visible.length;

  setupSentinel();
}

function setupSentinel() {
  // Лента бесконечная (21.12.2026, переписано): один ПОСТОЯННЫЙ сентинел и
  // наблюдатель на весь срок жизни страницы. Раньше sentinel и observer
  // пересоздавались на каждый рендер; на границе страницы пересечение
  // (in/out) не менялось — колбэк «засыпал», и лента могла встать на 210/240
  // при 300 в каталоге (воспроизведено в браузере). Теперь pumpFeed() сам
  // повторяет проверку, поэтому «застрять» невозможно: пока sentinel в
  // вьюпорте и есть что показать/подгрузить — он продолжает работать.
  if (!catalogSentinel || !catalogSentinel.isConnected) {
    catalogSentinel = document.createElement("div");
    catalogSentinel.className = "catalog-sentinel";
    catalogSentinel.style.cssText = "height:1px;width:100%";
    document.querySelector("#cards").after(catalogSentinel);
  }
  if (!catalogObserver) {
    catalogObserver = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) pumpFeed();
    }, { rootMargin: "600px" });
    catalogObserver.observe(catalogSentinel);
  }
  pumpFeed();
}

// «Насос» ленты: показывает уже загруженные карточки, затем догружает
// следующую страницу с API, и так по кругу — пока sentinel во вьюпорте,
// есть что показать и не мешают фильтры/поиск/избранное.
let feedPumping = false;
function hasActiveFilters() {
  return Boolean(state.favoritesOnly || String(state.catalogSearch || "").trim()
    || Object.values(state.filters || {}).some(list => Array.isArray(list) && list.length));
}
function feedCanFetchMore() {
  const loaded = state.catalogs[state.activeCatalog]?.length || 0;
  const total = state.catalogTotals?.[state.activeCatalog] || 0;
  return loaded < total && !hasActiveFilters();
}
async function pumpFeed() {
  if (feedPumping) return;
  if (!catalogSentinel || !catalogSentinel.isConnected) return;
  if (!catalogSentinelInView()) return;
  feedPumping = true;
  try {
    for (let guard = 0; guard < 20; guard += 1) {
      if (!catalogSentinelInView()) break;
      const designs = filteredDesigns();
      if (visibleCount < designs.length) {
        visibleCount = Math.min(visibleCount + PAGE_SIZE, designs.length);
        renderBatch(); // дописывает только новые карточки
        continue; // и сразу проверяем sentinel снова: вьюпорт мог ещё не заполниться
      }
      if (!feedCanFetchMore()) break;
      try {
        const name = state.activeCatalog;
        const before = state.catalogs[name]?.length || 0;
        await loadMoreCatalogs(); // сам вызывает renderBatch при активном каталоге
        feedFailures = 0;
        const after = state.catalogs[name]?.length || 0;
        if (after === before) {
          // Сервер вернул пустую/дублирующую страницу при loaded<total:
          // total устарел — выравниваем, иначе насос долбил бы тот же offset.
          // Сравнение с длиной ДО запроса устойчиво к смене каталога во время
          // await (порция дописывается в «старый» каталог, новые данные — нет).
          state.catalogTotals[name] = state.catalogs[name].length;
          break;
        }
      } catch {
        // Сеть/воркер моргнули: до трёх тихих повторов, дальше — по следующему
        // пересечению сентинела (пользователь скроллит — IO стреляет снова).
        if (feedFailures < 3) {
          feedFailures += 1;
          clearTimeout(feedRetryTimer);
          feedRetryTimer = setTimeout(pumpFeed, 2000);
        }
        break;
      }
    }
  } finally {
    feedPumping = false;
  }
  // guard — защита от вечного цикла внутри ОДНОГО прогона, не потолок ленты:
  // если sentinel всё ещё во вьюпорте и есть работа, продолжаем следующим тиком.
  // При сетевых сбоях продолжения нет — только 2s-ретраи и новые пересечения IO.
  if (feedFailures === 0 && catalogSentinelInView()
    && (visibleCount < filteredDesigns().length || feedCanFetchMore())) {
    setTimeout(pumpFeed, 50);
  }
}
let feedFailures = 0;
let feedRetryTimer = null;
function catalogSentinelInView() {
  if (!catalogSentinel) return false;
  const rect = catalogSentinel.getBoundingClientRect();
  const viewport = window.innerHeight || document.documentElement.clientHeight || 0;
  return rect.top <= viewport + 600;
}
function setCatalog(name) {
  state.activeCatalog = name; state.designs = state.catalogs[name]; state.filters = {}; state.favoritesOnly = false; state.openDesign = null;
  document.querySelector("#mastersDock").setAttribute("aria-pressed", String(name === "masters"));
  render(); track("catalog_viewed");
}
function render() {
  const openedDesign = state.openDesign;
  const dialogIsOpen = document.querySelector("#designDialog").open;
  renderFilters(); renderActiveFilters(); renderCards();
  if (openedDesign && dialogIsOpen) openDesign(openedDesign);
}
async function syncFavorites(remoteIds) {
  const remote = new Set((remoteIds || []).filter(Number.isSafeInteger));
  const snapshot = loadFavoriteSnapshot();
  const local = new Set(state.favorites);
  // Без снимка (первый вход) считаем все локальные избранные новыми — сохраняем
  // сделанное в обычном браузере до авторизации через Telegram (правило проекта).
  const locallyAdded = snapshot ? [...local].filter(id => !snapshot.has(id)) : [...local];
  const removedElsewhere = snapshot ? new Set([...snapshot].filter(id => !remote.has(id))) : new Set();
  const merged = new Set(remote);
  locallyAdded.forEach(id => merged.add(id));
  removedElsewhere.forEach(id => merged.delete(id));
  // Идемпотентная добавка: повторная синхронизация не инвертирует состояние.
  for (const id of locallyAdded) {
    if (remote.has(id)) continue;
    await setFavorite(id, true);
    remote.add(id);
  }
  persistFavoriteSnapshot(remote);
  return merged;
}
let favoritesSyncing = false;
async function resyncFavorites() {
  if (!state.authenticated || favoritesSyncing || favoriteRequests.size) return;
  favoritesSyncing = true;
  try {
    const favorites = await api("/me/favorites");
    if (favoriteRequests.size) return; // не перетираем незавершённый тап
    const merged = await syncFavorites(favorites.designIds);
    if (favoriteRequests.size) return; // тап начался, пока сливали состояния
    applyFavorites(merged);
  } catch { /* каталог остаётся рабочим без синхронизации */ }
  finally { favoritesSyncing = false; }
}
// WebApp часто не перезагружается, а сворачивается: избранное, изменённое ботом
// или на другом устройстве, должно подъезжать при возврате в приложение.
document.addEventListener("visibilitychange", () => { if (!document.hidden) resyncFavorites(); });
window.addEventListener("focus", resyncFavorites);
function applyTrialAvailability() {
  document.querySelectorAll('#plansDialog [data-plan="trial"]').forEach(button => { const card = button.closest(".plan"); if (card) card.hidden = state.trialUsed; });
}
function updatePlanPrices(role) {
  document.querySelectorAll("[data-price-user][data-price-master]").forEach(price => {
    const isMaster = role === "master";
    price.textContent = `${isMaster ? price.dataset.priceMaster : price.dataset.priceUser} ₽`;
    price.nextElementSibling.textContent = isMaster ? "Цена мастера" : "Цена для пользователей";
  });
  document.querySelector("#masterDiscountNotice").hidden = role !== "master";
}
function setLoadNotice(name, message, visible) {
  const notice = document.querySelector(`#${name}Notice`);
  notice.hidden = !visible;
  if (visible) document.querySelector(`#${name}NoticeText`).textContent = message;
}
async function loadAccount() {
  if (!state.authenticated) {
    document.querySelector("#accountStatus").textContent = "Telegram не передал авторизацию: открой сайт кнопкой «🌐 Открыть сайт» в боте";
    document.querySelector("#accountStatus").dataset.auth = "missing";
    setLoadNotice("account", "Профиль недоступен: открой сайт через Telegram для синхронизации аккаунта.", true);
    return;
  }
  const tg = getTelegram(); tg?.ready(); tg?.expand(); document.querySelector("#accountStatus").textContent = "Синхронизация подключена…";
  try {
    const [favorites, account] = await Promise.all([api("/me/favorites"), api("/me/account")]);
    applyFavorites(await syncFavorites(favorites.designIds));
    state.trialUsed = Boolean(account.trial_used); applyTrialAvailability();
    updatePlanPrices(account.role);
    state.generationAccess = account.entitlements.some(item => Number(item.generations_remaining) > 0);
    // 19.12.2026: одна активная подписка на пользователя — кнопки подписок
    // гасятся, пока активна хоть одна (воркер отказал бы 409, но честнее
    // не давать нажать). product_type приходит из /me/account entitlements.
    const activeSubscription = account.entitlements.some(item => item.product_type === "subscription" && Number(item.generations_remaining) > 0);
    document.querySelectorAll('.plan-select[data-plan^="subscription"]').forEach(button => {
      button.disabled = activeSubscription;
      button.title = activeSubscription ? "У вас уже есть активная подписка" : "";
    });
    const generationToggle = document.querySelector("#generationToggle");
    generationToggle.setAttribute("aria-disabled", String(!state.generationAccess));
    generationToggle.title = state.generationAccess ? "Создать 3 AI-идеи из своих референсов" : "Нет активного пакета или подписки";
    document.querySelector("#accountStatus").textContent = "Избранное и доступ к AI синхронизируются с аккаунтом"; document.querySelector("#accountStatus").dataset.auth = "ok";
    setLoadNotice("account", "", false); render();
  } catch (error) {
    document.querySelector("#accountStatus").textContent = `Ошибка синхронизации: ${error.message}`;
    document.querySelector("#accountStatus").dataset.auth = "error";
    setLoadNotice("account", "Профиль временно недоступен. Каталог продолжает работать.", true);
    throw error;
  }
}
function declaredImageType(file) {
  const type = String(file?.type || "").toLowerCase();
  if (/^(image\/jpeg|image\/png|image\/webp)$/.test(type)) return type;
  // Telegram WebView на Android часто отдаёт file.type="" — определяем по расширению.
  const ext = String(file?.name || "").split(".").pop().toLowerCase();
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "png") return "image/png";
  if (ext === "webp") return "image/webp";
  return "";
}
function dataUrlBytes(dataUrl) {
  const base64 = String(dataUrl).split(",")[1] || "";
  return Math.max(0, Math.floor(base64.length * 3 / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0));
}
function fileToDataUrl(file, type) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Не удалось прочитать фото"));
    reader.onload = () => resolve({ type, dataUrl: reader.result });
    reader.readAsDataURL(file);
  });
}
async function loadBitmap(file, type) {
  if (typeof createImageBitmap === "function") {
    try { return await createImageBitmap(file); } catch { /* старый WebView — читаем через <img> */ }
  }
  // CSP разрешает data: для img-src, но не blob:— превью/декодирование идёт
  // через data URL, а не createObjectURL.
  const { dataUrl } = await fileToDataUrl(file, type);
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Не удалось прочитать фото"));
    image.src = dataUrl;
  });
}
function drawToJpeg(bitmap, scale, quality) {
  const width = Math.max(1, Math.round((bitmap.width || 1) * scale));
  const height = Math.max(1, Math.round((bitmap.height || 1) * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width; canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Не удалось подготовить фото");
  context.fillStyle = "#fff"; // JPEG без альфы: прозрачный PNG не станет чёрным
  context.fillRect(0, 0, width, height);
  context.drawImage(bitmap, 0, 0, width, height);
  return canvas.toDataURL("image/jpeg", quality);
}
function releaseBitmap(bitmap) { if (bitmap && typeof bitmap.close === "function") bitmap.close(); }
async function prepareReference(file) {
  const name = String(file?.name || "Фото");
  const type = declaredImageType(file);
  if (!type) throw new Error(`«${name}»: подойдут JPEG, PNG или WebP`);
  let bitmap;
  try {
    bitmap = await loadBitmap(file, type);
    const scale = Math.min(1, MAX_REFERENCE_EDGE / (Math.max(bitmap.width || 1, bitmap.height || 1)));
    for (const [factor, quality] of [[1, 0.86], [1, 0.72], [1, 0.58], [0.75, 0.7], [0.5, 0.65]]) {
      const dataUrl = drawToJpeg(bitmap, scale * factor, quality);
      // Воркер проверяет РАСКОДИРОВАННЫЕ байты и совпадение MIME с сигнатурой.
      if (dataUrlBytes(dataUrl) <= MAX_REFERENCE_BYTES) return { type: "image/jpeg", dataUrl };
    }
    throw new Error("Не удалось сжать фото до допустимого размера");
  } catch (error) {
    // Без canvas (редкие WebView) годится только уже небольшой корректный файл.
    if (file.size <= MAX_REFERENCE_BYTES) {
      try {
        const fallback = await fileToDataUrl(file, type);
        if (dataUrlBytes(fallback.dataUrl) <= MAX_REFERENCE_BYTES) return fallback;
      } catch { /* ниже — общая ошибка */ }
    }
    throw new Error(`«${name}»: ${error?.message || "не удалось подготовить фото"}`);
  } finally {
    releaseBitmap(bitmap);
  }
}
async function downloadGeneratedImage(event, source, index) {
  event.preventDefault();
  const download = event.currentTarget;
  try {
    const response = await fetch(source);
    if (!response.ok) throw new Error("image download failed");
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url; link.download = `nailmood-ai-idea-${index + 1}.png`; link.rel = "noopener";
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  } catch (error) {
    // Do not navigate away from the Web App if the browser blocks blob downloads.
    window.alert("Не удалось скачать изображение. Нажми и удерживай картинку, чтобы сохранить её.");
  }
}
function openGenerationImage(source, index) {
  const dialog = document.querySelector("#generationImageDialog"); const image = document.querySelector("#generationImage"); const download = document.querySelector("#generationImageDownload");
  image.src = source; image.alt = `AI-концепт ${index + 1}`; download.href = source; download.download = `nailmood-ai-idea-${index + 1}.png`; download.onclick = event => downloadGeneratedImage(event, source, index); dialog.showModal();
}
function renderGenerationResults(images) {
  const root = document.querySelector("#generationResults"); root.replaceChildren();
  images.forEach((source, index) => { const item = document.createElement("figure"); const image = document.createElement("img"); image.src = source; image.alt = `AI-концепт ${index + 1}`; image.tabIndex = 0; image.title = "Открыть в полном размере"; image.addEventListener("click", () => openGenerationImage(source, index)); image.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openGenerationImage(source, index); } }); const download = document.createElement("a"); download.href = source; download.download = `nailmood-ai-idea-${index + 1}.png`; download.textContent = "Скачать"; download.addEventListener("click", event => downloadGeneratedImage(event, source, index)); item.append(image, download); root.append(item); });
}
// Фоновая генерация: после запуска (202) кнопка остаётся заблокированной, пока
// не закрыт диалог — вторую параллельную запускать нельзя (single-flight на
// воркере всё равно откажет, но UI честнее). Закрытие раздела сбрасывает форму.
function updateMoodboardStatus(extra = "") {
  document.querySelector("#generationFileStatus").textContent = `Добавлено: ${state.moodboard.length}/${MAX_MOODBOARD_FILES}${extra}`;
}
function renderMoodboard() {
  const root = document.querySelector("#generationMoodboard");
  root.replaceChildren();
  state.moodboard.forEach((item, index) => {
    const figure = document.createElement("figure");
    figure.className = "moodboard-item";
    const preview = document.createElement("img");
    preview.alt = item.name;
    preview.hidden = !item.preview;
    preview.src = item.preview || "";
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "moodboard-remove";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Убрать ${item.name}`);
    remove.addEventListener("click", () => {
      state.moodboard.splice(index, 1);
      renderMoodboard(); updateMoodboardStatus();
    });
    figure.append(preview, remove);
    root.append(figure);
  });
}
function moodboardKey(file) { return `${file.name}|${file.size}|${file.lastModified || ""}`; }
async function makeThumbnail(file, type) {
  const bitmap = await loadBitmap(file, type);
  try { return drawToJpeg(bitmap, Math.min(1, 120 / Math.max(bitmap.width || 1, bitmap.height || 1)), 0.7); }
  finally { releaseBitmap(bitmap); }
}
// Нативный input заменяет выбор при каждом открытии, а Telegram WebView на
// Android нередко отдаёт только один файл даже при multiple. Поэтому копим
// выбранное в state.moodboard и сбрасываем input.value для следующего выбора.
function addMoodboardFiles(files) {
  const known = new Set(state.moodboard.map(item => item.key));
  let overflow = 0, skipped = 0;
  for (const file of files || []) {
    const type = declaredImageType(file);
    if (!type) { skipped += 1; continue; }
    const key = moodboardKey(file);
    if (known.has(key)) continue;
    if (state.moodboard.length >= MAX_MOODBOARD_FILES) { overflow += 1; continue; }
    known.add(key);
    const item = { key, name: String(file.name || "Фото"), type, file, preview: "", reference: null };
    state.moodboard.push(item);
    makeThumbnail(file, type).then(preview => {
      item.preview = preview;
      const image = document.querySelectorAll("#generationMoodboard .moodboard-item")[state.moodboard.indexOf(item)]?.querySelector("img");
      if (image) { image.src = preview; image.hidden = false; }
    }).catch(() => {});
  }
  renderMoodboard();
  updateMoodboardStatus(`${overflow ? " · больше 6 нельзя" : ""}${skipped ? " · неподходящие файлы пропущены" : ""}`);
}
function resetGenerationForm() {
  const submit = document.querySelector("#generationSubmit");
  const status = document.querySelector("#generationStatus");
  submit.disabled = false;
  status.textContent = "";
  state.moodboard = [];
  document.querySelector("#generationFiles").value = "";
  renderMoodboard();
  updateMoodboardStatus();
}
async function runGeneration(event) {
  event.preventDefault();
  const status = document.querySelector("#generationStatus"); const submit = document.querySelector("#generationSubmit");
  try {
    if (!state.authenticated) throw new Error("Открой сайт кнопкой «🌐 Открыть сайт» в боте");
    if (!state.moodboard.length) throw new Error("Добавь хотя бы одно фото в мудборд");
    submit.disabled = true; status.textContent = "⏳ Готовим фото…";
    const references = [];
    for (const item of state.moodboard) {
      if (!item.reference) {
        try { item.reference = await prepareReference(item.file); }
        catch (error) { throw new Error(error.message); }
      }
      references.push(item.reference);
    }
    status.textContent = "⏳ Генерация запущена — это не больше пяти минут.";
    await api("/me/generations", { method: "POST", body: JSON.stringify({ references, preferences: document.querySelector("#generationPreferences").value }) });
    // Фоновая генерация: результат приходит сообщением от бота в Telegram.
    document.querySelector("#generationResults").replaceChildren();
    status.textContent = "✨ Генерация запущена. Можешь закрыть этот раздел или выйти из приложения — бот пришлёт 3 идеи сообщением в Telegram (до 5 минут).";
  } catch (error) { status.textContent = error.message; submit.disabled = false; }
}

async function loadCatalogs() {
  setLoadNotice("catalog", "", false);
  // Загружаем первую страницу каждого каталога; остальное довозит sentinel
  // (loadMoreCatalogs) при скролле. shuffleDesigns применяется в рамках
  // загруженной порции (обезличивает порядок, порядок страниц стабилен).
  const load = async kind => {
    const response = await fetch(`${API}/catalog?kind=${kind}&limit=60&offset=0`);
    if (!response.ok) throw new Error("catalog");
    return response.json();
  };
  const [ideas, masters] = await Promise.all([load("ideas"), load("masters")]);
  const withSiteImages = design => { const normalized = normalizeDesign(design); return { ...normalized, image: normalized.image ? new URL(normalized.image, location.href).href : "", thumbnail: normalized.thumbnail ? new URL(normalized.thumbnail, location.href).href : "", thumbnailSrcset: normalized.thumbnailSrcset ? normalized.thumbnailSrcset.split(", ").map(item => { const [path, size] = item.split(" "); return `${new URL(path, location.href).href} ${size}`; }).join(", ") : "" }; };
  state.catalogs.ideas = shuffleDesigns(ideas.designs.map(withSiteImages));
  state.catalogs.masters = shuffleDesigns(masters.designs.map(withSiteImages));
  state.catalogTotals = { ideas: Number(ideas.total) || 0, masters: Number(masters.total) || 0 };
  state.catalogOffsets = { ideas: ideas.designs.length, masters: masters.designs.length };
  state.catalogLoading = { ideas: false, masters: false };
  state.designs = state.catalogs.ideas; render();
  try { await loadAccount(); } catch (error) { /* The catalog is usable without account synchronization. */ }
  track("site_opened"); track("catalog_viewed");
}

async function loadMoreCatalogs() {
  const name = state.activeCatalog;
  const loaded = state.catalogs[name]?.length || 0;
  const total = state.catalogTotals?.[name] || 0;
  if (state.catalogLoading?.[name] || loaded >= total) return false;
  state.catalogLoading[name] = true;
  try {
    const response = await fetch(`${API}/catalog?kind=${name === "masters" ? "masters" : "ideas"}&limit=60&offset=${loaded}`);
    if (!response.ok) throw new Error("catalog");
    const data = await response.json();
    const withSiteImages = design => { const normalized = normalizeDesign(design); return { ...normalized, image: normalized.image ? new URL(normalized.image, location.href).href : "", thumbnail: normalized.thumbnail ? new URL(normalized.thumbnail, location.href).href : "", thumbnailSrcset: normalized.thumbnailSrcset ? normalized.thumbnailSrcset.split(", ").map(item => { const [path, size] = item.split(" "); return `${new URL(path, location.href).href} ${size}`; }).join(", ") : "" }; };
    const batch = data.designs.map(withSiteImages);
    state.catalogs[name].push(...batch);
    state.catalogOffsets[name] = state.catalogs[name].length;
    // total мог измениться (сборка каталога / правки) — выравниваем.
    if (Number(data.total) > 0 || batch.length) state.catalogTotals[name] = Number(data.total) || state.catalogTotals[name];
    if (state.activeCatalog === name) { state.designs = state.catalogs[name]; renderBatch(); }
    return true;
  } finally {
    state.catalogLoading[name] = false;
  }
}
loadCatalogs().catch(() => {
  document.querySelector("#resultCount").textContent = "Не удалось загрузить каталог.";
  setLoadNotice("catalog", "Каталог временно недоступен.", true);
});
document.querySelector("#catalogRetry").addEventListener("click", () => loadCatalogs().catch(() => {
  document.querySelector("#resultCount").textContent = "Не удалось загрузить каталог.";
  setLoadNotice("catalog", "Каталог временно недоступен.", true);
}));
document.querySelector("#accountRetry").addEventListener("click", () => loadAccount().catch(() => {}));

document.querySelector("#clearFilters").addEventListener("click", clearFilters); document.querySelector("#catalogSearch").addEventListener("input", event => { state.catalogSearch = event.target.value; scheduleCatalogSearch(); }); document.querySelector("#catalogSearch").addEventListener("keydown", event => { if (event.key === "Enter" || event.key === "Search") { event.preventDefault(); event.target.blur(); } }); document.querySelector("#catalogSearch").addEventListener("search", event => { event.target.blur(); }); document.querySelector("#filterSearch").addEventListener("input", renderFilters); document.querySelector("#filterSearch").addEventListener("keydown", event => { if (event.key === "Enter" || event.key === "Search") { event.preventDefault(); event.target.blur(); } }); document.querySelector("#filtersToggle").addEventListener("click", () => showDialog(document.querySelector("#filtersDialog"))); document.querySelector("#closeFilters").addEventListener("click", () => closeDialog(document.querySelector("#filtersDialog"))); document.querySelector("#applyFilters").addEventListener("click", () => closeDialog(document.querySelector("#filtersDialog"))); document.querySelector("#sort").addEventListener("change", renderCards);
document.querySelector("#closeDialog").addEventListener("click", () => document.querySelector("#designDialog").close());  
document.querySelector("#closeMasterDialog").addEventListener("click", () => document.querySelector("#masterDialog").close());  
document.querySelector("#masterContact").addEventListener("click", event => {
  const tg = getTelegram();
  if (!tg?.openTelegramLink) return; // обычный браузер — работает href/target
  event.preventDefault();
  tg.openTelegramLink(event.currentTarget.href);
});
function showGenerationAccessError() {
  window.alert("На вашем аккаунте нет активного пакета или подписки для генерации идей. Оформите пакет или подписку в разделе «Пакеты и подписки».");
}
document.querySelector("#generationToggle").addEventListener("click", () => { const dialog = document.querySelector("#generationDialog"); if (state.generationAccess) { renderMoodboard(); updateMoodboardStatus(); showDialog(dialog); dialog.classList.remove("generation-dialog-enter"); requestAnimationFrame(() => dialog.classList.add("generation-dialog-enter")); } else showDialog(document.querySelector("#plansDialog")); }); document.querySelector("#closeGeneration").addEventListener("click", () => { document.querySelector("#generationDialog").close(); resetGenerationForm(); }); document.querySelector("#closeGenerationImage").addEventListener("click", () => document.querySelector("#generationImageDialog").close()); document.querySelector("#generationFiles").addEventListener("change", event => { addMoodboardFiles([...event.target.files]); event.target.value = ""; }); document.querySelector("#generationForm").addEventListener("submit", runGeneration);
document.querySelector("#closePlans").addEventListener("click", () => document.querySelector("#plansDialog").close()); document.querySelectorAll(".plan-select").forEach(button => button.addEventListener("click", async () => { const status = document.querySelector("#planStatus"); if (button.dataset.plan === "trial") { try { const trial = await api("/me/trial", { method: "POST" }); status.textContent = `Пробный пакет активирован: осталось ${trial.generations_remaining} из 2 генераций.`; await loadAccount(); } catch (error) { status.textContent = state.authenticated ? "Пробный пакет уже был использован." : "Открой сайт через Telegram, чтобы получить пробный пакет."; } return; } try { button.disabled = true; status.textContent = "Переходим к безопасной оплате..."; const payment = await api("/payments", { method: "POST", body: JSON.stringify({ productId: button.dataset.plan }) }); const tg = getTelegram(); if (tg?.openLink) tg.openLink(payment.paymentUrl, { try_instant_view: false }); else window.location.assign(payment.paymentUrl); } catch (error) { status.textContent = error.message; button.disabled = false; } }));

const dialogFavButton = document.querySelector("#dialogFavorite");
dialogFavButton.addEventListener("click", () => {
  if (!state.openDesign) return;
  toggleFavorite(state.openDesign.id);
  dialogFavButton.classList.remove("fav-pop"); void dialogFavButton.offsetWidth; dialogFavButton.classList.add("fav-pop");
});
function formatAccessDate(value) { return value ? new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium" }).format(new Date(`${value.replace(" ", "T")}Z`)) : "без срока"; }
function describeEntitlement(item) {
  const isSubscription = /подписк/i.test(item.product_name || "") || item.is_subscription;
  const left = `осталось генераций: ${item.generations_remaining} из ${item.generations_total}`;
  const daysLeft = item.expires_at ? Math.max(0, Math.ceil((new Date(`${item.expires_at.replace(" ", "T")}Z`) - Date.now()) / 86400000)) : null;
  const term = daysLeft === null ? "срок: без ограничения" : `осталось дней: ${daysLeft}`;
  return `• ${item.product_name}: ${left}; ${term}${isSubscription ? " (ежедневный лимит обновляется)" : ""}`;
}
let pageTransitioning = false;
function showPage(id) {
  const page = document.querySelector("#" + id);
  const main = document.querySelector("#main");
  if (!page || !page.hidden || pageTransitioning) return;
  pageTransitioning = true;
  main.classList.add("view-fade");
  setTimeout(() => {
    document.querySelectorAll(".page").forEach(node => node.hidden = true);
    main.hidden = true;
    page.hidden = false; page.classList.add("page-enter");
    requestAnimationFrame(() => requestAnimationFrame(() => page.classList.remove("page-enter")));
    window.scrollTo({ top: 0 });
    setTimeout(() => { pageTransitioning = false; }, 60);
  }, 160);
}
function closePages() {
  const main = document.querySelector("#main");
  const anyOpen = [...document.querySelectorAll(".page")].some(node => !node.hidden);
  if (!anyOpen || pageTransitioning) return;
  pageTransitioning = true;
  document.querySelectorAll(".page").forEach(node => node.classList.add("page-leave"));
  setTimeout(() => {
    document.querySelectorAll(".page").forEach(node => { node.hidden = true; node.classList.remove("page-leave"); });
    main.hidden = false; main.classList.add("view-fade");
    requestAnimationFrame(() => main.classList.remove("view-fade"));
    setTimeout(() => { pageTransitioning = false; }, 60);
  }, 160);
}
document.querySelectorAll("[data-back]").forEach(btn => btn.addEventListener("click", closePages));
function setActiveDock(name) {
  document.querySelector("#homeDock").classList.toggle("act", name === "home");
  document.querySelector("#profileDock").classList.toggle("act", name === "profile");
  document.querySelector("#favoritesDock").setAttribute("aria-pressed", String(name === "favorites"));
}
function goToSection(name) {
  closePages();
 
  if (name === "profile") { setActiveDock("profile"); showProfile(); return; }
  setActiveDock(name);
  if (name === "masters") { setCatalog("masters"); }
  else if (name === "favorites") {
    if (state.activeCatalog !== "ideas") setCatalog("ideas");
    state.filters = {}; state.favoritesOnly = true;
    renderCards();
  } else {
    if (state.activeCatalog !== "ideas") setCatalog("ideas");
    else { state.filters = {}; state.favoritesOnly = false; renderCards(); }
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}
document.querySelector("#homeDock").addEventListener("click", () => goToSection("home"));
document.querySelector("#mastersDock").addEventListener("click", () => goToSection("masters"));
document.querySelector("#favoritesDock").addEventListener("click", () => goToSection("favorites"));
document.querySelector("#profileDock").addEventListener("click", () => goToSection("profile"));
document.querySelector("#favoritesTop")?.addEventListener("click", () => goToSection("favorites"));
var sideMenuEl = document.querySelector("#sideMenu");
const sideMenuToggle = document.querySelector("#menuToggle");
sideMenuToggle.addEventListener("click", () => { sideMenuEl.hidden = false; });
sideMenuEl.querySelectorAll("[data-close-menu]").forEach(node => node.addEventListener("click", () => { sideMenuEl.hidden = true; }));
sideMenuEl.querySelectorAll("[data-support-link]").forEach(link => link.addEventListener("click", event => { event.preventDefault(); openSupport(); }));

async function showProfile() {
  showPage("profilePage");
  const details = document.querySelector("#profileEntitlements");
  if (!state.authenticated) { details.textContent = "Открой сайт через Telegram, чтобы увидеть свой доступ к AI."; return; }
  details.textContent = "Загружаем данные…";
  try {
    const account = await api("/me/account");
    state.trialUsed = Boolean(account.trial_used); applyTrialAvailability();
    updatePlanPrices(account.role);
    state.generationAccess = account.entitlements.some(item => Number(item.generations_remaining) > 0);
    const generationToggle = document.querySelector("#generationToggle");
    generationToggle.setAttribute("aria-disabled", String(!state.generationAccess));
    details.textContent = account.entitlements.length ? account.entitlements.map(describeEntitlement).join("\n") : "Активного пакета или подписки пока нет. Оформи пробный пакет — 2 генерации бесплатно.";
  } catch (error) { details.textContent = `Ошибка: ${error.message}`; }
}
const SUPPORT_CATEGORIES = [["generation","✨ Генерация"],["catalog","📚 Каталог"],["payment","💳 Оплата"],["other","💬 Другое"]];
let supportCategory = "";
document.querySelectorAll(".support-cat").forEach(button => button.addEventListener("click", () => {
  supportCategory = button.dataset.cat;
  document.querySelector("#supportCatLabel").textContent = (SUPPORT_CATEGORIES.find(([key]) => key === supportCategory) || ["",""])[1];
  document.querySelector("#supportCategories").hidden = true;
  document.querySelector("#supportForm").hidden = false;
}));
async function submitSupport(event) {
  event.preventDefault();
  const status = document.querySelector("#supportStatus");
  const submit = document.querySelector("#supportSubmit");
  try {
    if (!state.authenticated) throw new Error("Открой сайт через Telegram, чтобы написать в поддержку");
    if (!supportCategory) throw new Error("Выбери вид обращения");
    const text = document.querySelector("#supportText").value.trim();
    if (text.length < 5) throw new Error("Опиши обращение подробнее");
    submit.disabled = true; status.textContent = "Отправляем…";
    await api("/me/support", { method: "POST", body: JSON.stringify({ category: supportCategory, text }) });
    document.querySelector("#supportText").value = "";
    status.textContent = "✅ Обращение отправлено. Ответ придёт сообщением от бота.";
  } catch (error) { status.textContent = error.message; } finally { submit.disabled = false; }
}
document.querySelector("#supportForm").addEventListener("submit", submitSupport);
document.querySelector("#openPlansFromProfile").addEventListener("click", () => { applyTrialAvailability(); document.querySelector("#plansDialog").showModal(); });
function openSupport() {
  sideMenuEl.hidden = true;
  supportCategory = "";
  document.querySelector("#supportCategories").hidden = false;
  document.querySelector("#supportForm").hidden = true;
  document.querySelector("#supportStatus").textContent = "";
  document.querySelector("#supportForm").reset();
  showPage("supportPage");
}

const topbarEl = document.querySelector("#topbar");
const scrollTopBtn = document.querySelector("#scrollTopBtn");
let lastScrollY = window.scrollY;
window.addEventListener("scroll", () => {
  const goingDown = window.scrollY > lastScrollY && window.scrollY > 140;
  topbarEl.classList.toggle("hidden", goingDown);
  lastScrollY = window.scrollY;
}, { passive: true });
scrollTopBtn.addEventListener("click", () => {
  if (topbarEl.classList.contains("hidden")) { topbarEl.classList.remove("hidden"); window.scrollTo({ top: 0, behavior: "smooth" }); }
  else if (window.scrollY > 10) window.scrollTo({ top: 0, behavior: "smooth" });
  else topbarEl.classList.toggle("hidden");
});

/* оплата успешна: показать заметку на главной */
if (new URLSearchParams(location.search).get("payment") === "success") {
  const notice = document.createElement("p");
  notice.className = "account-status payment-success";
  notice.textContent = "Оплата принята. Доступ зачислен.";
  document.querySelector("#main")?.prepend(notice);
}

/* telegram-web-app.js грузится async: если авторизация появилась позже первого прогона, синхронизируем аккаунт один раз */
document.querySelector('script[src*="telegram-web-app.js"]')?.addEventListener("load", () => {
  if (getTelegram()?.initData && document.querySelector("#accountStatus").dataset.auth === "missing") loadAccount().catch(() => {});
}, { once: true });
