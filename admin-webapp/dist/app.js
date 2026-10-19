const API = "https://nailmood-api.vinogradrossii.workers.dev";
function getTelegram() { return window.Telegram?.WebApp; }
const app = document.querySelector("#app");
const denied = document.querySelector("#denied");
const status = document.querySelector("#status");
const titles = { overview: "Сегодня", catalog: "Каталог", masters: "Работы мастеров", users: "Пользователи", payments: "Платежи и чеки" };

function showDenied() {
  app.hidden = true;
  denied.hidden = false;
}

async function api(path, options = {}) {
  const telegram = getTelegram();
  if (!telegram?.initData) throw new Error("Доступ запрещён");
  const response = await fetch(API + path, { ...options, headers: { "content-type": "application/json", "X-Telegram-Init-Data": telegram.initData, ...(options.headers || {}) } });
  if (response.status === 401) throw new Error("Доступ запрещён");
  if (!response.ok) throw new Error("Не удалось получить данные");
  return response.json();
}

function setStatus(message = "", isError = false) {
  status.textContent = message;
  status.classList.toggle("error", isError);
}

function openSection(name) {
  document.querySelectorAll(".section").forEach(section => section.classList.toggle("active", section.id === name));
  document.querySelectorAll(".nav-link").forEach(button => button.classList.toggle("active", button.dataset.section === name));
  document.querySelector("#pageTitle").textContent = titles[name];
  if (name === "payments") loadPayments();
  if (name === "users") loadUsers();
}

function setText(id, value) { document.querySelector(id).textContent = String(value ?? 0); }

async function loadOverview() {
  const data = await api("/admin/overview");
  setText("#todayUsers", data.today.users);
  setText("#todayGenerations", data.today.generations);
  setText("#todayPayments", data.today.payments);
  setText("#failedGenerations", data.attention.failedGenerations);
  setText("#pendingReceipts", data.attention.pendingReceipts);
  const events = data.funnel?.events || {};
  document.querySelector("#funnelSummary").textContent = `Воронка за ${data.funnel?.days || 7} дней: открыли сайт ${events.site_opened || 0} · стартовали AI ${events.generation_started || 0} · успешно получили идеи ${events.generation_succeeded || 0} · trial ${events.trial_claimed || 0} · открыли оплату ${events.checkout_opened || 0} · оплатили ${events.payment_succeeded || 0}.`;
}

async function loadPayments() {
  const data = await api("/admin/payments");
  document.querySelector("#paymentSummary").textContent = `Платежей в журнале: ${data.payments.length}. Чеков: ${data.receipts.length}.`;
  const tbody = document.querySelector("#receipts");
  tbody.replaceChildren(...data.receipts.map(item => {
    const row = document.createElement("tr");
    row.innerHTML = `<td>${escapeHtml(item.order_id)}</td><td>${escapeHtml(item.product_name || "—")}</td><td>${Number(item.amount_minor || 0) / 100} ₽</td><td>${escapeHtml(item.status)}</td><td>${escapeHtml(item.telegram_id || "—")}</td>`;
    return row;
  }));
  if (!data.receipts.length) tbody.innerHTML = '<tr><td colspan="5">Чеков пока нет.</td></tr>';
}

let knownUsers = [];

function normalizedUserSearch(value) {
  return String(value || "").trim().replace(/^@+/, "").toLowerCase();
}

function filterUsers(users, query) {
  const needle = normalizedUserSearch(query);
  if (!needle) return users;
  return users.filter(user => String(user.telegram_id || "").includes(needle) || normalizedUserSearch(user.username).includes(needle));
}

function renderUsers(users) {
  const tbody = document.querySelector("#usersTable");
  tbody.replaceChildren(...users.map(user => {
    const row = document.createElement("tr");
    const username = normalizedUserSearch(user.username);
    const safeUsername = escapeHtml(username);
    const displayName = user.display_name ? escapeHtml(user.display_name) : "";
    const profile = username ? `<a class="telegram-profile" href="https://t.me/${encodeURIComponent(username)}" target="_blank" rel="noopener noreferrer">@${safeUsername}</a>` : "";
    row.innerHTML = `<td>${displayName || profile || "—"}${profile && displayName ? `<br><small>${profile}</small>` : ""}</td><td>${escapeHtml(user.telegram_id)}</td><td></td><td></td>`;
    const select = document.createElement("select");
    ["администратор", "мастер", "пользователь с подпиской", "пользователь без подписки"].forEach(role => {
      const option = new Option(role, role, false, user.role === role);
      select.add(option);
    });
    row.children[2].append(select);
    const button = document.createElement("button");
    button.className = "secondary";
    button.type = "button";
    button.textContent = "Сохранить";
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await api(`/admin/users/${encodeURIComponent(user.telegram_id)}`, { method: "PATCH", body: JSON.stringify({ role: select.value }) });
        setStatus("Роль поставлена в очередь. Обновляем список…");
      } catch (error) {
        setStatus(error.message, true);
      } finally {
        button.disabled = false;
      }
    });
    row.children[3].append(button);
    return row;
  }));
  if (!users.length) tbody.innerHTML = '<tr><td colspan="4">Пользователи не найдены.</td></tr>';
}

function updateUserSearch() {
  const query = document.querySelector("#userSearch").value;
  const filtered = filterUsers(knownUsers, query);
  document.querySelector("#usersSearchStatus").textContent = query.trim() ? `Найдено: ${filtered.length} из ${knownUsers.length}.` : "";
  renderUsers(filtered);
}

async function loadUsers() {
  const data = await api("/admin/users");
  knownUsers = data.users || [];
  document.querySelector("#usersSummary").textContent = `Всего известных пользователей: ${knownUsers.length}.`;
  updateUserSearch();
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>'"]/g, char => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", "'":"&#39;", '"':"&quot;" })[char]);
}

async function refresh() {
  try {
    setStatus("Обновляем…");
    await loadOverview();
    if (document.querySelector("#payments").classList.contains("active")) await loadPayments();
    if (document.querySelector("#users").classList.contains("active")) await loadUsers();
    setStatus("Данные обновлены.");
  } catch (error) {
    if (error.message === "Доступ запрещён") return showDenied();
    setStatus(error.message, true);
  }
}
function csv(value) { return String(value || "").split(",").map(item => item.trim()).filter(Boolean); }
function fillCard(card) { currentCardId = card.id; const form = document.querySelector("#cardForm"); for (const field of form.elements) { if (!field.name) continue; field.value = Array.isArray(card[field.name]) ? card[field.name].join(", ") : (card[field.name] || ""); } form.hidden = false; }
async function findCard(event) { event.preventDefault(); const id = Number(document.querySelector("#cardNumber").value); const note = document.querySelector("#cardSearchStatus"); try { note.textContent = "Ищем…"; fillCard((await api(`/admin/catalog/${id}`)).card); note.textContent = `Карточка №${id}`; } catch { document.querySelector("#cardForm").hidden = true; note.textContent = "Карточка не найдена или ещё синхронизируется."; } }
async function saveCard(event) { event.preventDefault(); if (!currentCardId) return; const form = event.currentTarget; const payload = Object.fromEntries(new FormData(form)); for (const key of ["colors", "decor", "technique", "design_types"]) payload[key] = csv(payload[key]); await api(`/admin/catalog/${currentCardId}`, { method: "PATCH", body: JSON.stringify(payload) }); document.querySelector("#cardSearchStatus").textContent = "Изменение принято и будет применено ботом в течение 15 секунд."; }
async function deleteCard() { if (!currentCardId || !confirm(`Удалить карточку №${currentCardId}? Это необратимо.`)) return; await api(`/admin/catalog/${currentCardId}`, { method: "DELETE" }); document.querySelector("#cardForm").hidden = true; document.querySelector("#cardSearchStatus").textContent = "Удаление принято и будет применено ботом в течение 15 секунд."; }
document.querySelectorAll(".nav-link").forEach(button => button.addEventListener("click", () => openSection(button.dataset.section)));
document.querySelector("#cardSearch").addEventListener("submit", findCard);
document.querySelector("#cardForm").addEventListener("submit", saveCard);
document.querySelector("#deleteCard").addEventListener("click", deleteCard);
document.querySelector("#userSearch").addEventListener("input", updateUserSearch);
document.querySelector("#refresh").addEventListener("click", refresh);
let bootstrapped = false;
function bootstrap() {
  if (bootstrapped) return;
  bootstrapped = true;
  const telegram = getTelegram();
  if (!telegram?.initData) { showDenied(); return; }
  telegram.ready();
  telegram.expand();
  telegram.disableVerticalSwipes?.();
  app.hidden = false;
  refresh();
}
const tgScript = document.querySelector('script[src*="telegram-web-app.js"]');
if (tgScript && !getTelegram()) {
  tgScript.addEventListener("load", bootstrap, { once: true });
  tgScript.addEventListener("error", bootstrap, { once: true });
  setTimeout(bootstrap, 10000);
} else bootstrap();
