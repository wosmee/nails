const API = "https://nailmood-api.vinogradrossii.workers.dev";
const telegram = window.Telegram?.WebApp;
const state = {
  designs: [], filters: {}, favorites: new Set(JSON.parse(localStorage.getItem("nailmood-favorites") || "[]")),
  favoritesOnly: false, openDesign: null, collections: [], authenticated: Boolean(telegram?.initData),
};
const groups = [
  ["shape", "Форма", design => design.shape ? [design.shape] : []], ["length", "Длина", design => design.length ? [design.length] : []],
  ["colors", "Цвет", design => design.colors], ["style", "Стиль", design => design.style ? [design.style] : []],
  ["decor", "Декор", design => design.decor], ["technique", "Техника", design => design.technique], ["designTypes", "Дизайн", design => design.designTypes],
];
function api(path, options = {}) {
  if (!state.authenticated) return Promise.reject(new Error("Открой каталог через Telegram"));
  return fetch(API + path, { ...options, headers: { "content-type": "application/json", "X-Telegram-Init-Data": telegram.initData, ...(options.headers || {}) } })
    .then(async response => { if (!response.ok) throw new Error((await response.json()).error || "Ошибка сохранения"); return response.json(); });
}
function selected(key, value) { return (state.filters[key] || []).includes(value); }
function toggle(key, value) { const values = state.filters[key] || []; state.filters[key] = values.includes(value) ? values.filter(item => item !== value) : [...values, value]; if (!state.filters[key].length) delete state.filters[key]; render(); }
function persistFavorites() { localStorage.setItem("nailmood-favorites", JSON.stringify([...state.favorites])); }
async function toggleFavorite(id) {
  const wasFavorite = state.favorites.has(id); state.favorites[wasFavorite ? "delete" : "add"](id); render();
  try {
    if (state.authenticated) await api(`/me/favorites/${id}`, { method: "POST" }); else persistFavorites();
  } catch (error) { state.favorites[wasFavorite ? "add" : "delete"](id); render(); window.alert(error.message); }
}
function allValues(key, getter) { return [...new Set(state.designs.flatMap(getter).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ru")); }
function filteredDesigns() { const sort = document.querySelector("#sort").value; return state.designs.filter(design => (!state.favoritesOnly || state.favorites.has(design.id)) && groups.every(([key, , getter]) => !state.filters[key]?.length || state.filters[key].some(value => getter(design).includes(value)))).sort((a, b) => sort === "title" ? a.title.localeCompare(b.title, "ru") : String(b.createdAt).localeCompare(String(a.createdAt))); }
function renderFilters() { const root = document.querySelector("#filterGroups"); root.replaceChildren(); groups.forEach(([key, label, getter]) => { const row = document.createElement("div"); row.className = "filter-group"; row.innerHTML = `<strong>${label}</strong>`; allValues(key, getter).forEach(value => { const button = document.createElement("button"); button.className = "filter-option"; button.type = "button"; button.textContent = value; button.setAttribute("aria-pressed", String(selected(key, value))); button.addEventListener("click", () => toggle(key, value)); row.append(button); }); root.append(row); }); }
function renderCollections() {
  const list = document.querySelector("#collectionsList"); list.replaceChildren();
  state.collections.forEach(collection => { const row = document.createElement("p"); const ids = JSON.parse(collection.design_ids || "[]"); row.textContent = `${collection.name} · ${ids.length} дизайнов`; list.append(row); });
  const select = document.querySelector("#dialogCollection"); select.replaceChildren(new Option("Выбери коллекцию", "")); state.collections.forEach(collection => select.add(new Option(collection.name, collection.id)));
}
function openDesign(design) {
  state.openDesign = design; const dialog = document.querySelector("#designDialog"); const image = document.querySelector("#dialogImage"); image.src = design.image || ""; image.alt = design.title; image.hidden = !design.image;
  document.querySelector("#dialogMeta").textContent = [design.shape, design.length, design.sourceType].filter(Boolean).join(" · "); document.querySelector("#dialogTitle").textContent = design.title; document.querySelector("#dialogDescription").textContent = design.description;
  const details = [["Цвета", design.colors], ["Стиль", design.style ? [design.style] : []], ["Декор", design.decor], ["Техника", design.technique], ["Вид дизайна", design.designTypes]]; const root = document.querySelector("#dialogDetails"); root.replaceChildren(); details.filter(([, values]) => values.length).forEach(([label, values]) => { const term = document.createElement("dt"); term.textContent = label; const definition = document.createElement("dd"); definition.textContent = values.join(" · "); root.append(term, definition); });
  document.querySelector("#dialogFavorite").textContent = state.favorites.has(design.id) ? "♥ В избранном" : "♡ В избранное"; renderCollections(); if (!dialog.open) dialog.showModal();
}
function renderCards() { const designs = filteredDesigns(); const root = document.querySelector("#cards"); root.replaceChildren(); document.querySelector("#resultCount").textContent = `Найдено: ${designs.length}`; document.querySelector("#favoriteCount").textContent = state.favorites.size; document.querySelector("#favoritesToggle").setAttribute("aria-pressed", String(state.favoritesOnly)); designs.forEach(design => { const node = document.querySelector("#cardTemplate").content.firstElementChild.cloneNode(true); const image = node.querySelector("img"); image.src = design.image || ""; image.alt = design.title; node.querySelector(".card-open").addEventListener("click", () => openDesign(design)); const heart = node.querySelector(".heart"); heart.dataset.active = String(state.favorites.has(design.id)); heart.textContent = state.favorites.has(design.id) ? "♥" : "♡"; heart.addEventListener("click", () => toggleFavorite(design.id)); node.querySelector(".meta").textContent = [design.shape, design.length, design.sourceType].filter(Boolean).join(" · "); node.querySelector("h2").textContent = design.title; node.querySelector(".description").textContent = design.description; [...design.colors, ...design.decor, ...design.technique, ...design.designTypes].slice(0, 5).forEach(value => { const tag = document.createElement("span"); tag.textContent = value; node.querySelector(".tags").append(tag); }); root.append(node); }); }
function render() { renderFilters(); renderCards(); if (state.openDesign) openDesign(state.openDesign); }
async function loadAccount() { if (!state.authenticated) { document.querySelector("#accountStatus").textContent = "Открой через Telegram, чтобы сохранять между устройствами"; return; } telegram.ready(); document.querySelector("#accountStatus").textContent = "Избранное и коллекции синхронизируются"; const [favorites, collections] = await Promise.all([api("/me/favorites"), api("/me/collections")]); state.favorites = new Set(favorites.designIds); state.collections = collections.collections; render(); }
fetch("catalog.json").then(response => { if (!response.ok) throw new Error("catalog"); return response.json(); }).then(designs => { state.designs = designs; render(); return loadAccount(); }).catch(() => { document.querySelector("#resultCount").textContent = "Не удалось загрузить каталог."; });
document.querySelector("#clearFilters").addEventListener("click", () => { state.filters = {}; render(); }); document.querySelector("#favoritesToggle").addEventListener("click", () => { state.favoritesOnly = !state.favoritesOnly; renderCards(); }); document.querySelector("#sort").addEventListener("change", renderCards); document.querySelector("#closeDialog").addEventListener("click", () => document.querySelector("#designDialog").close()); document.querySelector("#closeCollections").addEventListener("click", () => document.querySelector("#collectionsDialog").close()); document.querySelector("#collectionsToggle").addEventListener("click", () => document.querySelector("#collectionsDialog").showModal());
document.querySelector("#dialogFavorite").addEventListener("click", () => { if (state.openDesign) toggleFavorite(state.openDesign.id); }); document.querySelector("#dialogCollection").addEventListener("change", async event => { if (!event.target.value || !state.openDesign) return; try { await api(`/me/collections/${event.target.value}/designs/${state.openDesign.id}`, { method: "POST" }); await loadAccount(); } catch (error) { window.alert(error.message); } event.target.value = ""; }); document.querySelector("#collectionForm").addEventListener("submit", async event => { event.preventDefault(); const input = document.querySelector("#collectionName"); try { await api("/me/collections", { method: "POST", body: JSON.stringify({ name: input.value }) }); input.value = ""; await loadAccount(); } catch (error) { window.alert(error.message); } });
