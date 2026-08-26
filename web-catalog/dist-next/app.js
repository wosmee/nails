const state = { designs: [], filters: {}, favorites: new Set(JSON.parse(localStorage.getItem('nailmood-favorites') || '[]')), favoritesOnly: false, openDesign: null };
const groups = [
  ['shape', 'Форма', design => design.shape ? [design.shape] : []],
  ['length', 'Длина', design => design.length ? [design.length] : []],
  ['colors', 'Цвет', design => design.colors],
  ['style', 'Стиль', design => design.style ? [design.style] : []],
  ['decor', 'Декор', design => design.decor],
  ['technique', 'Техника', design => design.technique],
  ['designTypes', 'Дизайн', design => design.designTypes],
];

function selected(key, value) { return (state.filters[key] || []).includes(value); }
function toggle(key, value) {
  const values = state.filters[key] || [];
  state.filters[key] = values.includes(value) ? values.filter(item => item !== value) : [...values, value];
  if (!state.filters[key].length) delete state.filters[key];
  render();
}
function persistFavorites() { localStorage.setItem('nailmood-favorites', JSON.stringify([...state.favorites])); }
function toggleFavorite(id) { state.favorites.has(id) ? state.favorites.delete(id) : state.favorites.add(id); persistFavorites(); render(); }
function allValues(key, getter) { return [...new Set(state.designs.flatMap(getter).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ru')); }
function filteredDesigns() {
  const sort = document.querySelector('#sort').value;
  return state.designs.filter(design => {
    if (state.favoritesOnly && !state.favorites.has(design.id)) return false;
    return groups.every(([key, , getter]) => !state.filters[key]?.length || state.filters[key].some(value => getter(design).includes(value)));
  }).sort((a, b) => sort === 'title' ? a.title.localeCompare(b.title, 'ru') : String(b.createdAt).localeCompare(String(a.createdAt)));
}
function renderFilters() {
  const root = document.querySelector('#filterGroups'); root.replaceChildren();
  groups.forEach(([key, label, getter]) => {
    const row = document.createElement('div'); row.className = 'filter-group';
    const strong = document.createElement("strong"); strong.textContent = label; row.append(strong);
    allValues(key, getter).forEach(value => {
      const button = document.createElement('button'); button.className = 'filter-option'; button.type = 'button';
      button.textContent = value; button.setAttribute('aria-pressed', String(selected(key, value)));
      button.addEventListener('click', () => toggle(key, value)); row.append(button);
    }); root.append(row);
  });
}
function openDesign(design) {
  state.openDesign = design;
  const dialog = document.querySelector('#designDialog');
  const image = document.querySelector('#dialogImage');
  image.src = design.image || ''; image.alt = design.title; image.hidden = !design.image;
  document.querySelector('#dialogMeta').textContent = [design.shape, design.length, design.sourceType].filter(Boolean).join(' · ');
  document.querySelector('#dialogTitle').textContent = design.title;
  document.querySelector('#dialogDescription').textContent = design.description;
  const details = [['Цвета', design.colors], ['Стиль', design.style ? [design.style] : []], ['Декор', design.decor], ['Техника', design.technique], ['Вид дизайна', design.designTypes]];
  const root = document.querySelector('#dialogDetails'); root.replaceChildren();
  details.filter(([, values]) => values.length).forEach(([label, values]) => {
    const term = document.createElement('dt'); term.textContent = label;
    const definition = document.createElement('dd'); definition.textContent = values.join(' · '); root.append(term, definition);
  });
  const favorite = document.querySelector('#dialogFavorite');
  favorite.textContent = state.favorites.has(design.id) ? '♥ В избранном' : '♡ В избранное';
  if (!dialog.open) dialog.showModal();
}
function renderCards() {
  const designs = filteredDesigns(); const root = document.querySelector('#cards'); root.replaceChildren();
  document.querySelector('#resultCount').textContent = `Найдено: ${designs.length}`;
  document.querySelector('#favoriteCount').textContent = state.favorites.size;
  document.querySelector('#favoritesToggle').setAttribute('aria-pressed', String(state.favoritesOnly));
  designs.forEach(design => {
    const node = document.querySelector('#cardTemplate').content.firstElementChild.cloneNode(true);
    const image = node.querySelector('img'); image.src = design.image || ''; image.alt = design.title;
    const opener = node.querySelector('.card-open'); opener.addEventListener('click', () => openDesign(design));
    const heart = node.querySelector('.heart'); heart.dataset.active = String(state.favorites.has(design.id)); heart.textContent = state.favorites.has(design.id) ? '♥' : '♡';
    heart.addEventListener('click', () => toggleFavorite(design.id));
    node.querySelector('.meta').textContent = [design.shape, design.length, design.sourceType].filter(Boolean).join(' · ');
    node.querySelector('h2').textContent = design.title; node.querySelector('.description').textContent = design.description;
    [...design.colors, ...design.decor, ...design.technique, ...design.designTypes].slice(0, 5).forEach(value => { const tag = document.createElement('span'); tag.textContent = value; node.querySelector('.tags').append(tag); });
    root.append(node);
  });
}
function render() { renderFilters(); renderCards(); if (state.openDesign) openDesign(state.openDesign); }

fetch('catalog.json').then(response => { if (!response.ok) throw new Error('catalog'); return response.json(); }).then(designs => { state.designs = designs; render(); }).catch(() => { document.querySelector('#resultCount').textContent = 'Не удалось загрузить каталог.'; });
document.querySelector('#clearFilters').addEventListener('click', () => { state.filters = {}; render(); });
document.querySelector('#favoritesToggle').addEventListener('click', () => { state.favoritesOnly = !state.favoritesOnly; renderCards(); });
document.querySelector('#sort').addEventListener('change', renderCards);
document.querySelector('#closeDialog').addEventListener('click', () => document.querySelector('#designDialog').close());
document.querySelector('#designDialog').addEventListener('click', event => { if (event.target === event.currentTarget) event.currentTarget.close(); });
document.querySelector('#dialogFavorite').addEventListener('click', () => { if (state.openDesign) toggleFavorite(state.openDesign.id); });
