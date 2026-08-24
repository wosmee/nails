const API = "https://nailmood-api.vinogradrossii.workers.dev";
const telegram = window.Telegram?.WebApp;
const state = {
  designs: [], catalogs: { ideas: [], masters: [] }, activeCatalog: "ideas", filters: {}, catalogSearch: "", favorites: new Set(JSON.parse(localStorage.getItem("nailmood-favorites") || "[]")),
  generationToggle: null, favoritesOnly: false, openDesign: null, openCollection: null, collections: [], authenticated: Boolean(telegram?.initData), generationAccess: false,
};
const groups = [
  ['shape', 'Форма', design => design.shape ? [design.shape] : []], ['length', 'Длина', design => design.length ? [design.length] : []],
  ['colors', 'Цвет', design => design.colors], ['style', 'Стиль', design => design.style ? [design.style] : []],
  ['decor', 'Декор', design => design.decor], ['technique', 'Техника', design => design.technique], ['designTypes', 'Дизайн', design => design.designTypes],
];
function api(path, options = {}) {
  if (!state.authenticated) return Promise.reject(new Error("Открой каталог через Telegram"));
  return fetch(API + path, { ...options, headers: { "content-type": "application/json", "X-Telegram-Init-Data": telegram.initData, ...(options.headers || {}) } })
    .then(async response => { if (!response.ok) throw new Error((await response.json()).error || "Ошибка сохранения"); return response.json(); });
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
function persistFavorites() { localStorage.setItem("nailmood-favorites", JSON.stringify([...state.favorites])); }
async function toggleFavorite(id) {
  const wasFavorite = state.favorites.has(id); state.favorites[wasFavorite ? "delete" : "add"](id); render();
  try {
    if (state.authenticated) await api(`/me/favorites/${id}`, { method: "POST" });
    persistFavorites();
  } catch (error) { state.favorites[wasFavorite ? "add" : "delete"](id); render(); window.alert(error.message); }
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
  const searchable = [design.title, design.description, design.shape, design.length, ...(design.colors || []), design.style, ...(design.decor || []), ...(design.technique || []), ...(design.designTypes || [])].filter(Boolean).join(" ").toLocaleLowerCase("ru").replace(/ё/g, "е");
  const semanticSearchable = `${searchable} ${semanticSearchText(searchable)}`;
  return terms.every(term => searchTermsMatch(semanticSearchable, term));
}
function filteredDesigns() { const sort = document.querySelector("#sort").value; const collectionIds = state.openCollection ? new Set(JSON.parse(state.openCollection.design_ids || "[]").filter(Number.isSafeInteger)) : null; const source = collectionIds ? Object.values(state.catalogs).flat() : state.designs; const designs = source.filter(design => matchesCatalogSearch(design, state.catalogSearch) && (!collectionIds || collectionIds.has(design.id)) && (!state.favoritesOnly || state.favorites.has(design.id)) && groups.every(([key, , getter]) => !state.filters[key]?.length || state.filters[key].some(value => getter(design).includes(value)))); return sort === "random" ? designs : designs.sort((a, b) => sort === "title" ? a.title.localeCompare(b.title, "ru") : String(b.createdAt).localeCompare(String(a.createdAt))); }
function renderFilters() { const root = document.querySelector("#filterGroups"); const query = document.querySelector("#filterSearch").value.trim().toLocaleLowerCase("ru"); root.replaceChildren(); groups.forEach(([key, label, getter]) => { const values = allValues(key, getter); const matching = !query || label.toLocaleLowerCase("ru").includes(query) || values.some(value => value.toLocaleLowerCase("ru").includes(query)); if (!matching) return; const row = document.createElement("div"); row.className = "filter-group"; row.innerHTML = `<strong>${label}</strong>`; values.filter(value => !query || label.toLocaleLowerCase("ru").includes(query) || value.toLocaleLowerCase("ru").includes(query)).forEach(value => { const button = document.createElement("button"); button.className = "filter-option"; button.type = "button"; button.textContent = value; button.setAttribute("aria-pressed", String(selected(key, value))); button.addEventListener("click", () => toggle(key, value)); row.append(button); }); root.append(row); }); }
function renderActiveFilters() { const root = document.querySelector("#activeFilters"); root.replaceChildren(); const entries = Object.entries(state.filters).flatMap(([key, values]) => values.map(value => [key, value])); document.querySelector("#activeFilterCount").textContent = entries.length; entries.forEach(([key, value]) => { const button = document.createElement("button"); button.type = "button"; button.className = "active-filter"; button.textContent = value; button.title = `Убрать фильтр: ${value}`; button.addEventListener("click", () => toggle(key, value)); root.append(button); }); }
function renderCollections() {
  const list = document.querySelector("#collectionsList"); list.replaceChildren();
  state.collections.forEach(collection => { const row = document.createElement("button"); const ids = JSON.parse(collection.design_ids || "[]").filter(Number.isSafeInteger); row.className = "collection-row"; row.type = "button"; row.textContent = `${collection.name} · ${ids.length} дизайнов`; row.addEventListener("click", () => openCollection(collection)); list.append(row); });
  const select = document.querySelector("#dialogCollection"); select.replaceChildren(new Option("Выбери коллекцию", "")); state.collections.forEach(collection => select.add(new Option(collection.name, collection.id)));
}
function openCollection(collection) { state.openCollection = collection; state.filters = {}; state.favoritesOnly = false; document.querySelector("#collectionsDialog").close(); render(); }
function closeCollection() { state.openCollection = null; render(); }
function similarDesigns(design) {
  const fieldMatches = candidate => [
    candidate.shape === design.shape,
    candidate.length === design.length,
    candidate.style === design.style,
    (candidate.colors || []).some(value => (design.colors || []).includes(value)),
    (candidate.decor || []).some(value => (design.decor || []).includes(value)),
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
  const details = [["Цвета", design.colors], ["Стиль", design.style ? [design.style] : []], ["Декор", design.decor], ["Техника", design.technique], ["Вид дизайна", design.designTypes]]; const root = document.querySelector("#dialogDetails"); root.replaceChildren(); details.filter(([, values]) => values.length).forEach(([label, values]) => { const term = document.createElement("dt"); term.textContent = label; const definition = document.createElement("dd"); definition.textContent = values.join(" · "); root.append(term, definition); });
  document.querySelector("#dialogFavorite").textContent = state.favorites.has(design.id) ? "♥ В избранном" : "♡ В избранное"; renderCollections(); renderSimilarDesigns(design); if (!dialog.open) dialog.showModal();
}
function renderCards() { const designs = filteredDesigns(); const root = document.querySelector("#cards"); root.replaceChildren(); document.querySelector("#resultCount").textContent = state.openCollection ? `${state.openCollection.name}: ${designs.length}` : `Найдено: ${designs.length}`; document.querySelector("#collectionViewClear").hidden = !state.openCollection; document.querySelector("#favoriteCount").textContent = state.favorites.size; document.querySelector("#favoritesToggle").setAttribute("aria-pressed", String(state.favoritesOnly)); designs.forEach(design => { const node = document.querySelector("#cardTemplate").content.firstElementChild.cloneNode(true); const image = node.querySelector("img"); image.loading = "lazy"; image.decoding = "async"; image.src = design.thumbnail || design.image || ""; image.srcset = design.thumbnailSrcset || ""; image.sizes = "(max-width: 640px) 50vw, 280px"; image.alt = design.title; node.querySelector(".card-open").addEventListener("click", () => openDesign(design)); const heart = node.querySelector(".heart"); heart.dataset.active = String(state.favorites.has(design.id)); heart.textContent = state.favorites.has(design.id) ? "♥" : "♡"; heart.addEventListener("click", () => toggleFavorite(design.id)); node.querySelector(".meta").textContent = [`Карточка №${design.id}`, design.shape, design.length, design.sourceType].filter(Boolean).join(" · "); node.querySelector("h2").textContent = design.title; node.querySelector(".description").textContent = design.description; [...design.colors, ...design.decor, ...design.technique, ...design.designTypes].slice(0, 5).forEach(value => { const tag = document.createElement("span"); tag.textContent = value; node.querySelector(".tags").append(tag); }); root.append(node); }); }
function setCatalog(name) {
  state.activeCatalog = name; state.designs = state.catalogs[name]; state.filters = {}; state.favoritesOnly = false; state.openDesign = null; state.openCollection = null;
  document.querySelectorAll(".catalog-tab").forEach(button => button.setAttribute("aria-selected", String(button.dataset.catalog === name)));
  render(); track("catalog_viewed");
}
function render() {
  const openedDesign = state.openDesign;
  const dialogIsOpen = document.querySelector("#designDialog").open;
  renderFilters(); renderActiveFilters(); renderCollections(); renderCards();
  if (openedDesign && dialogIsOpen) openDesign(openedDesign);
}
async function syncLocalFavorites(remoteIds) {
  const favoriteIds = new Set(remoteIds);
  for (const designId of state.favorites) {
    if (!favoriteIds.has(designId)) {
      await api(`/me/favorites/${designId}`, { method: "POST" });
      favoriteIds.add(designId);
    }
  }
  return favoriteIds;
}
function updatePlanPrices(role) {
  document.querySelectorAll("[data-price-user][data-price-master]").forEach(price => {
    const isMaster = role === "master";
    price.textContent = `${isMaster ? price.dataset.priceMaster : price.dataset.priceUser} ₽`;
    price.nextElementSibling.textContent = isMaster ? "Цена мастера" : "Цена для пользователей";
  });
  document.querySelector("#masterDiscountNotice").hidden = role !== "master";
}
async function loadAccount() {
  if (!state.authenticated) {
    document.querySelector("#accountStatus").textContent = "Telegram не передал авторизацию: открой сайт кнопкой «🌐 Открыть сайт» в боте";
    document.querySelector("#accountStatus").dataset.auth = "missing";
    return;
  }
  telegram.ready(); telegram.expand(); document.querySelector("#accountStatus").textContent = "Синхронизация подключена…";
  try {
    const [favorites, collections, account] = await Promise.all([api("/me/favorites"), api("/me/collections"), api("/me/account")]);
    state.favorites = await syncLocalFavorites(favorites.designIds);
    persistFavorites(); state.collections = collections.collections;
    updatePlanPrices(account.role);
    state.generationAccess = account.entitlements.some(item => Number(item.generations_remaining) > 0);
    const generationToggle = document.querySelector("#generationToggle");
    generationToggle.setAttribute("aria-disabled", String(!state.generationAccess));
    generationToggle.querySelector("small").textContent = state.generationAccess ? "Из своих референсов" : "Нет активного пакета или подписки";
    document.querySelector("#accountStatus").textContent = "Избранное и доступ к AI синхронизируются с аккаунтом"; render();
  } catch (error) {
    document.querySelector("#accountStatus").textContent = `Ошибка синхронизации: ${error.message}`;
    document.querySelector("#accountStatus").dataset.auth = "error";
    throw error;
  }
}
async function fileToDataUrl(file) {
  if (!/^(image\/jpeg|image\/png|image\/webp)$/.test(file.type) || file.size > 2_000_000) throw new Error("Подойдут JPEG, PNG или WebP до 2 МБ");
  return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onerror = () => reject(new Error("Не удалось прочитать фото")); reader.onload = () => resolve({ type: file.type, dataUrl: reader.result }); reader.readAsDataURL(file); });
}
function downloadGeneratedImage(event, source, index) {
  event.preventDefault();
  const [header, encoded] = source.split(",", 2); const mime = /^data:([^;]+);base64$/.exec(header)?.[1] || "image/png";
  const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0)); const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const download = document.createElement("a"); download.href = url; download.download = `nailmood-ai-idea-${index + 1}.png`; document.body.append(download); download.click(); download.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
function openGenerationImage(source, index) {
  const dialog = document.querySelector("#generationImageDialog"); const image = document.querySelector("#generationImage"); const download = document.querySelector("#generationImageDownload");
  image.src = source; image.alt = `AI-концепт ${index + 1}`; download.href = source; download.download = `nailmood-ai-idea-${index + 1}.png`; download.onclick = event => downloadGeneratedImage(event, source, index); dialog.showModal();
}
function renderGenerationResults(images) {
  const root = document.querySelector("#generationResults"); root.replaceChildren();
  images.forEach((source, index) => { const item = document.createElement("figure"); const image = document.createElement("img"); image.src = source; image.alt = `AI-концепт ${index + 1}`; image.tabIndex = 0; image.title = "Открыть в полном размере"; image.addEventListener("click", () => openGenerationImage(source, index)); image.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openGenerationImage(source, index); } }); const download = document.createElement("a"); download.href = source; download.download = `nailmood-ai-idea-${index + 1}.png`; download.textContent = "Скачать"; download.addEventListener("click", event => downloadGeneratedImage(event, source, index)); item.append(image, download); root.append(item); });
}
async function runGeneration(event) {
  event.preventDefault();
  const status = document.querySelector("#generationStatus"); const submit = document.querySelector("#generationSubmit");
  try {
    if (!state.authenticated) throw new Error("Открой сайт кнопкой «🌐 Открыть сайт» в боте");
    const files = [...document.querySelector("#generationFiles").files];
    if (!files.length || files.length > 6) throw new Error("Выбери от одного до шести фото");
    submit.disabled = true; status.textContent = "⏳ В процессе… AI создаёт 3 идеи. Сайт работает, это не больше пяти минут…";
    const references = await Promise.all(files.map(fileToDataUrl));
    const result = await api("/me/generations", { method: "POST", body: JSON.stringify({ references, preferences: document.querySelector("#generationPreferences").value }) });
    renderGenerationResults(result.images); status.textContent = "Готово. Скачай идеи, чтобы не потерять их после закрытия страницы.";
  } catch (error) { status.textContent = error.message; } finally { submit.disabled = false; }
}

async function loadCatalogs() {
  const load = async kind => {
    const response = await fetch(`${API}/catalog?kind=${kind}`);
    if (!response.ok) throw new Error("catalog");
    return response.json();
  };
  const [ideas, masters] = await Promise.all([load("ideas"), load("masters")]);
  const withSiteImages = design => ({ ...design, image: design.image ? new URL(design.image, location.href).href : "", thumbnail: design.thumbnail ? new URL(design.thumbnail, location.href).href : "", thumbnailSrcset: design.thumbnailSrcset ? design.thumbnailSrcset.split(", ").map(item => { const [path, size] = item.split(" "); return `${new URL(path, location.href).href} ${size}`; }).join(", ") : "" });
  state.catalogs.ideas = shuffleDesigns(ideas.designs.map(withSiteImages)); state.catalogs.masters = shuffleDesigns(masters.designs.map(withSiteImages)); state.designs = state.catalogs.ideas; render(); await loadAccount(); track("site_opened"); track("catalog_viewed");
}
loadCatalogs().catch(() => { document.querySelector("#resultCount").textContent = "Не удалось загрузить каталог."; });

document.querySelectorAll(".catalog-tab").forEach(button => button.addEventListener("click", () => setCatalog(button.dataset.catalog)));
document.querySelector("#clearFilters").addEventListener("click", clearFilters); document.querySelector("#catalogSearch").addEventListener("input", event => { state.catalogSearch = event.target.value; renderCards(); }); document.querySelector("#filterSearch").addEventListener("input", renderFilters); document.querySelector("#filtersToggle").addEventListener("click", () => document.querySelector("#filtersDialog").showModal()); document.querySelector("#closeFilters").addEventListener("click", () => document.querySelector("#filtersDialog").close()); document.querySelector("#closeFiltersIcon").addEventListener("click", () => document.querySelector("#filtersDialog").close()); document.querySelector("#applyFilters").addEventListener("click", () => document.querySelector("#filtersDialog").close()); document.querySelector("#favoritesToggle").addEventListener("click", () => { state.favoritesOnly = !state.favoritesOnly; renderCards(); }); document.querySelector("#sort").addEventListener("change", renderCards); document.querySelector("#closeDialog").addEventListener("click", () => document.querySelector("#designDialog").close()); document.querySelector("#closeCollections").addEventListener("click", () => document.querySelector("#collectionsDialog").close()); document.querySelector("#collectionsToggle").addEventListener("click", () => document.querySelector("#collectionsDialog").showModal()); document.querySelector("#collectionViewClear").addEventListener("click", closeCollection);
function showGenerationAccessError() {
  window.alert("На вашем аккаунте нет активного пакета или подписки для генерации идей. Оформите пакет или подписку в разделе «Пакеты и подписки».");
}
document.querySelector("#generationToggle").addEventListener("click", () => { if (state.generationAccess) document.querySelector("#generationDialog").showModal(); else showGenerationAccessError(); }); document.querySelector("#closeGeneration").addEventListener("click", () => document.querySelector("#generationDialog").close()); document.querySelector("#closeGenerationImage").addEventListener("click", () => document.querySelector("#generationImageDialog").close()); document.querySelector("#generationFiles").addEventListener("change", event => { const files = [...event.target.files]; document.querySelector("#generationFileStatus").textContent = files.length ? `Выбрано: ${files.length}/6` : ""; }); document.querySelector("#generationForm").addEventListener("submit", runGeneration);
document.querySelector("#plansToggle").addEventListener("click", () => document.querySelector("#plansDialog").showModal()); document.querySelector("#closePlans").addEventListener("click", () => document.querySelector("#plansDialog").close()); document.querySelectorAll(".plan-select").forEach(button => button.addEventListener("click", async () => { const status = document.querySelector("#planStatus"); if (button.dataset.plan === "trial") { try { const trial = await api("/me/trial", { method: "POST" }); status.textContent = `Пробный пакет активирован: осталось ${trial.generations_remaining} из 2 генераций.`; await loadAccount(); } catch { status.textContent = "Пробный пакет уже был использован."; } return; } try { button.disabled = true; status.textContent = "Переходим к безопасной оплате..."; const payment = await api("/payments", { method: "POST", body: JSON.stringify({ productId: button.dataset.plan }) }); if (telegram?.openLink) telegram.openLink(payment.paymentUrl, { try_instant_view: false }); else window.location.assign(payment.paymentUrl); } catch (error) { status.textContent = error.message; button.disabled = false; } }));

document.querySelector("#dialogFavorite").addEventListener("click", () => { if (state.openDesign) toggleFavorite(state.openDesign.id); }); document.querySelector("#dialogCollection").addEventListener("change", async event => { if (!event.target.value || !state.openDesign) return; try { await api(`/me/collections/${event.target.value}/designs/${state.openDesign.id}`, { method: "POST" }); await loadAccount(); } catch (error) { window.alert(error.message); } event.target.value = ""; }); document.querySelector("#collectionForm").addEventListener("submit", async event => { event.preventDefault(); const input = document.querySelector("#collectionName"); try { await api("/me/collections", { method: "POST", body: JSON.stringify({ name: input.value }) }); input.value = ""; await loadAccount(); } catch (error) { window.alert(error.message); } });

function formatAccessDate(value) { return value ? new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" }).format(new Date(`${value.replace(" ", "T")}Z`)) : "без срока"; }
async function showAccount() {
  let dialog = document.querySelector("#accountDialog");
  if (!dialog) {
    dialog = document.createElement("dialog"); dialog.id = "accountDialog";
    dialog.innerHTML = '<button class="dialog-close" type="button" aria-label="Закрыть">×</button><div class="dialog-content"><p class="meta">ЛИЧНЫЙ КАБИНЕТ</p><h2>Мой доступ</h2><div id="accountDetails" class="account-status"></div></div>';
    document.body.append(dialog); dialog.querySelector("button").addEventListener("click", () => dialog.close());
  }
  const details = dialog.querySelector("#accountDetails");
  if (!state.authenticated) { details.textContent = "Открой сайт через Telegram, чтобы увидеть доступ к AI."; dialog.showModal(); return; }
  details.textContent = "Загружаем данные…"; dialog.showModal();
  try {
    const account = await api("/me/account");
    const access = account.entitlements.length ? account.entitlements.map(item => `${item.product_name}: осталось ${item.generations_remaining} из ${item.generations_total}, до ${formatAccessDate(item.expires_at)}`).join("\n") : "Активного доступа пока нет.";
    details.textContent = access;
  } catch (error) { details.textContent = error.message; }
}
function setupAccountUi() {
  const tools = document.querySelector(".account-tools");
  if (!tools || document.querySelector("#accountToggle")) return;
  const button = document.createElement("button"); button.id = "accountToggle"; button.className = "account-action"; button.type = "button"; button.innerHTML = '<span class="action-icon" aria-hidden="true">◉</span><span class="action-copy"><strong>Личный кабинет</strong><small>Доступ и покупки</small></span>';
  button.addEventListener("click", showAccount); tools.prepend(button);
  if (new URLSearchParams(location.search).get("payment") === "success") {
    const notice = document.createElement("p"); notice.className = "account-status"; notice.textContent = "Оплата принята. Доступ зачислен. Вернись в Telegram и открой «Личный кабинет»."; document.querySelector(".intro")?.prepend(notice);
  }
}
setupAccountUi();
