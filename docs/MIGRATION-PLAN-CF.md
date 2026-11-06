# План миграции ботов NailMood с ПК на Cloudflare Workers

> Составлен 19.10.2026 по итогам аудита 18.10.2026 (docs/AUDIT-2026-10-18.md).
> Статус на 19.10.2026 (вечер): **РЕШЕНИЕ ВЛАДЕЛЬЦА ПОЛУЧЕНО — Илья сказал «давай перенесём
> ботов на Cloudflare». Фаза 1 (данные) и фаза 2 (grammY-скелет вебхуков) выполнены и
> задеплоены.** Воркер nailmood-api Version ff95fca7, миграции D1 до 0018, вебхуки трёх
> тестовых ботов поставлены (main=konstrtest11_bot, master=testau2_bot, support=testau3_bot).
> Прод-боты НЕ тронуты (TG_TEST_MODE=true, webhook ставится только тест-токенам).
> Локальный перезапуск ботов невозможен: api.telegram.org из среды агента не отвечает
> (VPN выключен), процессов ботов на ПК нет. Перезапуск/деплой ботов — на фазе 6 (cutover).
> Готовый бриф для новой сессии — раздел 7.

## 1. Цель и мотивация

Сейчас четыре бота (клиентский, мастер-ревью, сапорт-ревью, чеки) живут на ПК Ильи:
python-telegram-bot, long polling, супервизор `tools/start_four_bots.py`, состояние —
локальный SQLite `data/nails.db` + файлы на диске. Боли, которые убирает миграция:

- VPN/прокси: Telegram доступен только через VPN, порт ротируется, SSL-падения (инцидент 31.08, раздел «Проксирование ботов» в заметке Obsidian).
- Аптайм: ПК выключен/уснул — боты мертвы. Супервизор не переживает закрытие сессии агента (задача 32).
- Риск двойного запуска (F-023): локальный запуск при живом Render → 409 Conflict, апдейты теряются.
- Render-сервис в `render.yaml` описан, но autoDeploy=false и ephemeral disk: `data/nails.db` не переживает редеплой (подтверждение из аудита §11). На CF состояние живёт в D1/R2 — персистентно по построению.
- Двойная бухгалтерия: локальный SQLite ↔ D1 синхронизируются очередями (`/internal/admin-catalog/sync`, `admin-users/sync`, `public-catalog/sync`) с HMAC-токенами. Половина находок аудита (F-N1-03, F-028, F-007/F-008) — рассинхроны этой двухконтурной схемы. На CF контур один.

## 2. Инвентаризация (факты на 19.10.2026)

Код (app/, ~230 КБ Python):
| Модуль | Размер | Судьба при миграции |
|---|---|---|
| bot.py | 102 КБ, 21 add_handler | портируется на grammY (TS) |
| review_bots.py + master/support_review_bot.py | 15 КБ | портируется |
| receipt_bot.py | 7 КБ | вливается в вебхук-воркер (чеки уже инициируются воркером) |
| catalog.py | 24 КБ | заменяется прямыми запросами к D1 |
| access.py | 19 КБ | роли → D1 (после решения M-02) |
| billing.py | 17 КБ | УЖЕ СНЯТ (решение M-07, Stars-фиксы 18–19.10) |
| remote_billing.py / remote_favorites.py | 7 КБ | ИСЧЕЗАЮТ: бот и API станут одним воркером, HTTP+HMAC между ними не нужен |
| generator.py, importer.py | 35 КБ | генерация: воркер УЖЕ умеет AI-генерацию для сайта (/me/generations) — бот переиспользует тот же код; импорт фото — разовый скрипт миграции |

Данные (`data/nails.db`, 14 таблиц): designs 245, user_roles 5, master_requests 8, support_requests 17, user_starts 22, news_deliveries 17, favorites 10, user_menu_messages 14, generation_* и billing_orders — мёртвый Stars-наслед (архивируются, не мигрируют), metadata_audit 0.

Файлы: `photos/` 359 шт / 20 МБ (оригиналы каталога), `data/moodboards` + `data/generations` + `data/master_requests` 88 шт / 78 МБ.

Уже на CF: API-воркер nailmood-api + D1 nailmood (users, orders, entitlements, generations, public_catalog, admin_catalog, favorites, webhook_events, analytics, rate limits, alerts), Pages-витрина, админка. Витрина УЖЕ читает каталог из D1 (`fetch(API/catalog)`), статические catalog.json/masters.json — только картинки `images/*.webp` лежат на Pages.

## 3. Целевая архитектура

Один воркер = API сайта + вебхуки четырёх ботов (grammY, TypeScript):
```
Telegram ──webhook──> /tg/main /tg/master /tg/support /tg/receipt ─┐
Браузер  ──────────> /catalog /me/* /admin/* /payments /webhooks ──┤> единый worker
                                                                  │   (grammY + fetch-роуты)
D1 nailmood: +designs +master_requests +bot_support_requests      │
             +user_roles +user_starts +news_deliveries +bot_states │
Медиа (R2 НЕВОЗМОЖЕН: активация требует карту на аккаунте, код 10042):│
             webp каталога — как есть на Pages (images/*),           │
             видео заявок — getFile из Telegram по video_file_id,    │
             новые загрузки (фаза 3.5) — D1 BLOB (решение 20.10)   ┘
```
Что исчезает как класс: супервизор, VPN-зависимость, `remote_billing`/`remote_favorites` и весь `/internal/*`-слой синхронизации (admin-catalog/users/public-catalog sync, очереди операций админки) — админка и боты пишут в одну D1 напрямую. `publish_website_catalog`/`build_catalog.py`/деплой Workers Assets — тоже: витрина берёт данные из D1, картинки из R2.

Состояния диалогов (мастера загрузки, роли, поддержка, ответ модератора) — сейчас в `context.user_data` (in-memory, теряется при рестарте): на CF это таблица `bot_states` в D1 (урок ViTuCoin: НЕ KV — eventual consistency ломает пошаговые мастера; запись состояния ДО отправки кнопок).

Рендер webp (сейчас PIL в build_catalog.py): на Workers PIL нет. Варианты — решение владельца:
- (a) Cloudflare Images / Image Resizing: +$5/мес, трансформации на лету, кода ноль. РЕКОМЕНДАЦИЯ.
- (b) GitHub Actions: CI-шаг тянет оригиналы из R2, рендерит webp (sharp), кладёт обратно. Бесплатно, латентность минуты, ещё один движущийся узел.
- (c) wasm-рендер в воркере при загрузке: медленно, лимиты CPU, не рекомендуется.

## 4. Фазы (каждая independently деплоится и откатывается)

**Фаза 0 — предусловия (не часть миграции).** Дожать волну фиксов аудита (идёт). Решить M-02 (модель ролей: сейчас 5 русских ролей локально vs master/user в D1 — пока не решено, access.py не мигрируется). Завести тестового бота (отдельный токен) для параллельной отладки — живой прогон на прод-боте недопустим.

**Фаза 1 — данные на CF.** Миграции D1: designs (+колонки AI-разметки), master_requests, bot_support_requests, user_roles, user_starts, news_deliveries, bot_states, bot_menu_messages. ~~R2-бакет~~ ОТМЕНЁН 19.10 (вечер): активация R2 требует банковскую карту (code 10042), решение владельца — бесплатно без карты. Медиа-стратегия вместо R2: webp каталога уже на Pages (остаются), видео мастерских заявок — getFile из Telegram по video_file_id (он мигрирует в D1), оригиналы photos/ — архив на ПК, новые загрузки фазы 3 — getFile-он-деманд / Workers KV (1 ГБ бесплатно). Разовый скрипт экспорта: SQLite → D1 (245 карточек + справочники + favorites с маппингом telegram_id → users.id). Приёмка: SELECT-сверки счётчиков, `/catalog` из D1 отдаёт те же 245 карточек (картинки — Pages, как сейчас).

**Фаза 2 — скелет вебхук-воркера.** ✅ ВЫПОЛНЕНО 19.10.2026 (вечер): `src/bots.js` (grammY, 4 роута /tg/<kind> + /tg/bootstrap), секреты вебхуков через X-Telegram-Bot-Api-Secret-Token (fail-closed), идемпотентность через webhook_events (id `tg:<kind>:<update_id>`), error-handler отвечает 200 вместо 500. 12 vitest-тестов на локальном mock Bot API (TG_API_ROOT). Задеплоено (Version ff95fca7), живая приёмка: bootstrap поставил вебхуки 3 тестовых ботов, синтетический апдейт 200 + повтор skipped. **Истинный round-trip подтверждён владельцем: @konstrtest11_bot отвечает через вебхук (19.10).** Токены receipt-бота для теста нет — роут отвечает 503 до его появления. Прод-боты не тронуты.

**Фаза 3 — клиентский бот.** ✅ ВЫПОЛНЕНО 20.10.2026: `src/bot-main.js` (grammY) — меню, каталог+фильтры+пагинация (D1-запросы `src/bot-catalog.js` вместо catalog.py), избранное (прямая запись в favorites), карточка (webp с Pages по URL), поддержка (bot_support_requests + уведомление сапорт-боту байтами через getFile), заявка мастера (кружок → getFile → мастер-боту), owner-команды (роли из user_roles M-02 с синхронизацией users.role, новости-рассылка, гранты прямой записью entitlements), AI-генерация (референсы в bot_media 0019, провайдер-слой вынесен в src/ai.js — ОДИН код с /me/generations сайта; фоновое выполнение через executionCtx.waitUntil, refund при сбое, rate-limits сайта). Состояния — bot_states в D1. 97 новых vitest (235 всего, 219 unittest без изменений). Задеплоено Version 680a57a2, миграция 0019 на проде. Живая приёмка синтетикой: user_starts/bot_states пишутся, идемпотентность жива, ошибки не роняют вебхук. По решениям владельца: показ карточки без админ-управления (card:*/reanalyze → alert «переезжает»); /upload и mastercard:* отложены (фаза 3.5 между 4 и 5: хранилище оригиналов — D1 BLOB по решению §6.6, рендер webp на старте не делаем). Финал — живой прогон @konstrtest11_bot владельцем.

**Фаза 4 — модерация и чеки.** ✅ Ревью-боты ВЫПОЛНЕНО 20.10.2026: `src/bot-review.js` (grammY) — мастер-ревью (/start, /requests: видео кружком через getFile+байты, кнопки одобрения; одобрение пишет роль мастера ОДНИМ батчем в user_roles + users.role — end-to-end без /internal/user-role и remote_favorites) и сапорт-ревью (take/reply/close, гард taken_by, /cancel; состояние активного ответа в bot_states bot='support', запись ДО приглашения). Уведомления пользователю — токеном основного бота (sendViaBot). 20 новых vitest (260 всего), unittest 219 без изменений. Задеплоено Version ddeecdee, живая приёмка синтетикой: все D1-эффекты подтверждены SELECT-свёркой, уборка leftover=0. **Receipt-бот НЕ портирован** (решение §6.11: токена четвёртого тест-бота нет — роут остаётся скелетом/503 до рассказа владельца). Финал — живой прогон master/support тест-ботов владельцем.

**Фаза 5 — админка без очередей.** ✅ ВЫПОЛНЕНО 20.10.2026: /catalog читает designs напрямую (public_catalog как вторая копия больше не читается — F-028 невозможен структурно); PATCH/DELETE /admin/catalog/:id и PATCH /admin/users/:id пишут в D1 сразу (без очередей admin_*_operations); /admin/users показывает роли из первоисточника user_roles ∪ user_starts (F-008); гейт isAdmin берёт роль из user_roles через bot-roles (F-007 оживает: администратор сайта достижим); роли M-02 (легас-подписочные нормализуются). Удалены роуты: /internal/public-catalog/sync, /internal/admin-catalog/{sync,operations,complete,:id}, /internal/admin-users/{sync,operations,complete}. В app/bot.py удалены apply_admin_catalog_operations, apply_admin_user_operations, snapshot-синки; 15-секундный job сужен до website_support_sync_job (импорт обращений с сайта остаётся до cutover). RemoteFavorites похудел до избранного/ролей/поддержки. Админка: роли M-02 в select, тексты «применяется сразу». Гейты: 266 vitest + 215 unittest. Задеплоено: worker Version 72411be5, nailmood-admin Version 64467e94. Живая приёмка: /catalog 245=245 (designs≡public_catalog), PATCH 200, все 6 удалённых роутов 404, /admin/users 26 (владелец 1, мастер 1, пользователи 24), маркеры в задеплоенных app.js/index.html. Таблицы public_catalog/admin_catalog/admin_users/admin_*_operations в D1 пока не дропаются (фаза 7). **Приёмка владельцем:** правка карточки в админке → мгновенно на витрине и в боте.

**Фаза 3.5 — хранилище новых загрузок + /upload + mastercard + порт receipt-бота.** ✅ ВЫПОЛНЕНО 24.10.2026: живая проба D1 BLOB до старта (реальное фото Telegram 395 КБ → INSERT → SELECT length совпал; заодно прошли 1.9/2/2.5 МБ — запас большой, проба на временном воркере nailmood-blob-probe, удалён). Миграция 0020 `media_blobs` на проде (SELECT из sqlite_master подтверждает). Роут GET /img/:id (байты как есть, cache immutable; грабля: D1 отдаёт BLOB числовым массивом — Response(row.data) даёт пустое тело, нужен Uint8Array.from; найдено живой приёмкой, фикс 744ff1f). Клиентский бот: /upload, upload:start/finish/cancel, mastercard:publish/edit/discard + editingMasterDraft; AI-разметка — src/analyze.js (порт VisionAnalyzer из importer.py: два шага analysis+verification, пороги 0.75/0.80, нормализация catalog.py), дедуп по sha256 ДО AI-запроса, фон через executionCtx.waitUntil; отказ/дубликат — blob удаляется. Карточка: image_path="blob:<id>", /catalog и sendCard отдают абсолютный /img URL (webp новых загрузок НЕ рендерим — решение §6.6). Receipt-бот портирован (src/bot-receipt.js): owner-only, receipt:send → bot_states (запись ДО приглашения), приём PDF/фото/ссылки, доставка клиентке токеном основного бота, mark_sent напрямую в D1 (F-N1-13 сохранён). TEST_RECEIPT_BOT_TOKEN — фиктивный «0:TESTDUMMY»: /tg/receipt жив, а bootstrap не поставит вебхук чужому тест-боту (перед cutover не трогать; в TG_TEST_MODE прод-CHEKI_BOT не используется). Гейты: 323 vitest + 215 unittest. Воркер Version d1bc00d1. Живая приёмка: фаза 3.5 — 19/19 PASS (маркеры бандла, /catalog 245, /img байты, синтетика upload с фейковым админом), receipt — 7/7 PASS (состояние, pending при сбое доставки, идемпотентность), уборка leftover=0 в обеих. Коммиты 266fef3/04d2017/744ff1f. Финал — живой прогон владельцем: /upload в @konstrtest11_bot (фото → AI-карточка → витрина), mastercard:* в каталоге мастеров, чеки — на реальном платеже после cutover.

**Фаза 6 — переключение (cutover).** ✅ ВЫПОЛНЕНО 26.10.2026 ~07:40 UTC (решение владельца «переключаем сейчас», приёмки на тест-ботах пройдены). Порядок прогона: (1) новый роут `/tg/teardown` (админ-ключ, mode test/prod, deleteWebhook + getWebhookInfo-подтверждение) — снял вебхуки тестовых ботов: апдейт тест-бота, обработанный прод-токеном, делил бы ключ идемпотентности `tg:<kind>:<update_id>` с продом, коллизия проглотила бы легитимный апдейт (грабля, которой не было в плане); (2) `TG_TEST_MODE="false"` → deploy Version b27e6023; (3) `POST /tg/bootstrap` → mode:"prod", вебхуки четырёх прод-ботов: heplnails_bot→/tg/main, MastHelp_bot→/tg/master, letternails_bot→/tg/support, nailmoodchek_bot→/tg/receipt, pending=0, last_error пусто; (4) синтетическая приёмка 6/6 PASS (без секрета 401, /start фейкового id → user_starts записан, дубль skipped, leftover=0); (5) wrangler tail первого часа. Супервизор на ПК не запускался (боты мертвы с 17.09 — риска 409 polling+webhook не было). Откат: `POST /tg/teardown {mode:"prod"}` + TG_TEST_MODE="true" → deploy; данные не теряются (D1 общая). Итог мониторинга первого часа и живой прогон владельца — ниже в статусе дня.

**Фаза 7 — зачистка.** ✅ ВЫПОЛНЕНО 06.11.2026 (решения владельца получены в тот же день).
Удалены: `app/remote_billing.py`, `app/remote_favorites.py` (HTTP+HMAC между ботом и API не нужен —
они в одном воркере), `tools/start_four_bots.py` (супервизор; polling отменён cutover'ом),
`render.yaml` (Render никогда не подключался), `tools/mark_synced_removed.py` (одноразовая
применённая миграция), `docs/deployment/{render-supabase,cloud-architecture}.md` (описывали
отменённый план Render+Supabase). Из 35 unittest-файлов удалены 33 (импортировали `app.*` либо
тестировали супервизор); остались `test_web_catalog.py` (переписан), `test_deploy_all.py`
(убрано ожидание python-гейта), `test_admin_webapp.py`. Python-гейт убран из `deploy_all.py`
и CI (`.github/workflows/tests.yml`) — живой гейт проекта vitest + tsc.

**Найденный и закрытый блокер (в плане его не было).** План считал `app/` и `data/nails.db`
мусором, но витрина отдаёт картинки ОТНОСИТЕЛЬНЫМ путём `images/<id>.webp`
(`cloudflare-worker/src/index.js:444`, `bot-main.js:92`), а эти 735 webp собирал
`build_catalog.py` из SQLite через PIL. Удаление как в плане дало бы 245 карточек с битыми
картинками на проде. Решение владельца: `web-catalog/dist/images/` снят с .gitignore и
закоммичен (источник правды), `build_catalog.py` переписан — больше не читает SQLite/PIL,
копирует статику и падает loudly, если картинок нет (F2-010).

**Снято требование «уйти с двух деплоев на один»** — противоречит решению владельца §6.10:
близнец `nailmood-site` (Workers Assets) остаётся единственным приёмочным каналом витрины
из среды агента (`pages.dev` недоступен по DPI, урок §47 глобальных правил). Деплой-цепочка
из 4 шагов сохраняется.

`app/` целиком и `data/nails.db` пока НЕ удалены — по решению §6.9 они держатся 2 недели после
cutover (26.10) как страховка отката; перенос в архив на `E:\` — 09.11.2026. Файлы
`tools/pinterest_loader.py`, `tools/export_sqlite_to_d1.py`, `tools/sync_sqlite_to_d1.py`,
`scripts/evaluate_analyzer.py` и `requirements.txt` живут до той же даты (зависят от `app/`
и/или нужны для архивации).

## 5. Оценка

- Объём порта: ~200 КБ Python → TS. grammY-код компактнее PTB (нет Application/Context-обвязки), но тесты (156 unittest) переписываются в vitest с нуля.
- Реально: 4–6 рабочих сессий агента (фаза 1 — одна, 2+3 — две, 4+5 — одна-две, 6+7 — одна). Не «вечер»; ориентировочно неделя календарного времени с приёмками Ильи между фазами.
- Деньги: Workers free (100k req/день — текущий трафик на порядки ниже), D1 free (5M reads/день), R2 free (10 ГБ — занято ~100 МБ). Опционально +$5 Cloudflare Images. Итого $0–5/мес против Render starter $7.
- Главный риск не технический, а дисциплина cutover (фаза 6): два живых инстанса = потерянные апдейты. Второй риск: AI-генерация из воркера — таймауты провайдера vs лимит CPU Workers (сайт-генерация уже работает на воркере — значит, решаемо тем же паттерном).

## 6. Решения, нужные от Ильи до старта

**ВСЕ РЕШЕНИЯ ПОЛУЧЕНЫ 19.10.2026 (вечер), фаза 1 запущена:**

1. M-02: **оставить роль «администратор».** Модель владелец/администратор/мастер/пользователь:
   администратор сайта с правами на каталог и модерацию, но без управления ролями; ветка
   isAdmin в воркере оживает на фазе 3. Подписка — НЕ роль (entitlements в D1); локальные
   роли «пользователь с подпиской» / «пользователь без подписки» маппятся в «пользователь».
2. Рендер webp: **бесплатно, без карты, без участия владельца.** Cloudflare Images отклонён
   (+$5/мес и банковская карта). Для текущих 245 карточек webp УЖЕ отрендерены
   build_catalog.py (735 файлов в web-catalog/dist/images) — в R2 переносятся как есть.
   Раздача — роут `/img/*` на воркере с R2-binding: бакет приватный, r2.dev публичный URL —
   dev-only с рейт-лимитами, custom domain невозможен (на аккаунте CF-аккаунт Ногтей
   нет DNS-зоны). R2 egress бесплатный, Workers free 100k req/день — с запасом.
   Рендер НОВЫХ загрузок (бот/админка) решается на фазе 3 (кандидат: GitHub Actions + sharp,
   бесплатно и автоматически).
3. Тестовый бот: **токены из `E:\secrets\bots.env`** (TEST_BOT_TOKEN, TEST_BOT_TOKEN2,
   TEST_BOT_TOKEN3). С фазы 2 кладутся на CF через `wrangler secret put`, в git не попадают.
4. moodboards/generations: **НЕ переносить** (чистый лист; F-027 требует retention). В R2
   идут только: photos/ (367 файлов, 19,7 МБ — оригиналы каталога), отрендеренные webp
   (735 файлов, 15,5 МБ) и видео мастерских заявок data/master_requests (7 файлов, 10,2 МБ).
5. Сроки: миграция начата сейчас (решение владельца «давай перенесём ботов на Cloudflare»).
6. Хранилище новых загрузок (фаза 3.5): **D1 BLOB** (решение владельца 20.10.2026).
   Таблица `media_blobs` рядом с карточкой — одна транзакция, роут `/img/:id` на воркере
   с кэш-заголовками. Filebase free (5 ГБ, S3) — план B, KV — план C (если упрёмся в
   лимит ответа D1 ≤2 МБ — не должны: фото из Telegram обычно ≤1 МБ). Telegram getFile
   остаётся только для видео мастерских заявок. Рендер webp новых загрузок на старте НЕ
   делаем: отдаём байты Telegram как есть (он уже сжимает до 100–400 КБ); апгрейд —
   GitHub Actions + sharp, если вырастут объёмы/требования (хранилище при этом не меняется,
   колонка `webp_blob` рядом с `original_blob`). Перед стартом фазы 3.5 — живая проба:
   реальное фото из Telegram → INSERT BLOB → SELECT длины (лимит ≤2 МБ подтвердить фактом).
7. Порядок фаз (20.10.2026): **4 → 5 → 3.5**, затем 6 (cutover) → 7 (зачистка).
8. Cutover (фаза 6): день/час назначает владелец после всех живых приёмок (нужен его
   живой мониторинг первого часа).
9. Зачистка (фаза 7): app/, супервизор и data/nails.db **держим 2 недели после cutover**
   (страховка отката), потом удаляем; nails.db — в архив на E:\.
10. Pages-близнец `nailmood-site` **остаётся** как приёмочный канал для среды агента
    (pages.dev из неё недоступен, урок §47); прод — только Pages. Деплой-цепочка из
    4 шагов сохраняется.
11. **ЗАКРЫТО 20.10.2026 (вечер) — прод-токены всех четырёх ботов получены.** Владелец
    записал в `E:\secrets\ногти.txt`: OSNOVA_BOT (клиентский/main), ZAYAVKI_BOT
    (мастер-ревью), PODDERZHKA_BOT (сапорт-ревью), CHEKI_BOT (чеки). Соответствие
    подтверждено владельцем. Все четыре залиты секретами в воркер nailmood-api
    (TELEGRAM_BOT_TOKEN, MASTER_REVIEW_BOT_TOKEN, SUPPORT_REVIEW_BOT_TOKEN,
    RECEIPT_BOT_TOKEN) — `wrangler secret list` подтверждает; значения передавались
    через stdin скриптом tmp/put-prod-secrets.cjs, нигде не светились. Прод-боты при
    этом НЕ затронуты: TG_TEST_MODE=true в [vars] wrangler.toml, вебхуки прод-ботам не
    ставились (cutover, фаза 6). Отдельный тест-токен для receipt-бота больше не нужен:
    порт receipt-бота можно делать и отлаживать на ПРОД-токене (бот приватный,
    владелец один) либо завести тест-бот позже — решение за владельцем.

## 7. Бриф для новой сессии (копировать целиком)

> **Задача:** миграция четырёх Telegram-ботов NailMood с ПК на Cloudflare Workers.
> Полный план — `E:\nails\docs\MIGRATION-PLAN-CF.md` (прочитать ПЕРВЫМ делом, фазы 0–7).
> Проект: `E:\nails` (main), правила проекта — `E:\nails\AGENTS.md`, глобальные уроки среды —
> `C:\Users\vinog\.config\opencode\AGENTS.md` (особенно §47 — деплой-цепочка Ногтей).
>
> **Факты на 19.10.2026 (день):**
> - Волна фиксов аудита (группы 1–3) завершена: main @ 9878721+, воркер nailmood-api
>   Version 86a1d17b, миграции D1 до 0017 включительно применены к проду, витрина Pages
>   source 9447a63. Гейты: 219 unittest OK + 125 vitest.
> - Боты на ПК НЕ запущены (скан пустой), VPN выключен — api.telegram.org из среды агента
>   не отвечает (getMe: fetch failed). Локальный перезапуск невозможен и не нужен: боты
>   оживут на cutover (фаза 6) уже на CF-вебхуках.
> - Render никогда не подключался; render.yaml — исторический план, игнорировать.
> - CF-аккаунт: CF-аккаунт Ногтей (OAuth wrangler в
>   `C:\Users\vinog\AppData\Roaming\xdg.config\.wrangler\config\default.toml`). wrangler —
>   `node E:\nails\cloudflare-worker\node_modules\wrangler\bin\wrangler.js`.
> - Секреты ботов: `E:\nails\.env` (4 токена, BOT_AUTH_SECRET, ADMIN_TELEGRAM_USER_ID,
>   AI-ключи). Не логировать, в git не класть; на CF — wrangler secret put.
> - Существующий воркер уже умеет: AI-генерацию по фото (/me/generations), entitlements,
>   вебхук ЮKassa с уведомлением receipt-бота. Порт бота переиспользует этот код, не дублирует.
>
> **Порядок работы (детали в §4 плана):**
> фаза 1 (данные: миграции D1 designs/master_requests/bot_support_requests/user_roles/
> user_starts/news_deliveries/bot_states + R2 nailmood-media + экспорт из data/nails.db) →
> фаза 2 (grammY-скелет на 4 вебхук-роута, vitest-harness с mock apiRoot по образцу E:\bots) →
> фаза 3 (клиентский бот) → фаза 4 (ревью-боты + чеки) → фаза 5 (админка без /internal-очередей) →
> фаза 6 (cutover: setWebhook, НИКОГДА не держать polling+webhook одновременно) →
> фаза 7 (зачистка app/, супервизора, remote_*.py).
> Каждая фаза: гейты + коммит + (где применимо) деплой + живая приёмка. Субагентами по
> непересекающимся зонам, контракты в промптах.
>
> **До старта спросить у Ильи (§6):** M-02 роли, рендер webp (рекомендация: Cloudflare
> Images +$5), тестовый бот-токен (без него фазы 2–4 отлаживать не на чем — живой прогон
> на прод-боте до cutover запрещён), переносить ли 78 МБ moodboards/generations
> (рекомендация: нет, F-027 требует retention).
>
> **Проверка результата:** после каждой фазы — факты, не декларации (SELECT-свёрки счётчиков,
> sha256 файлов в R2, живой ответ тестового бота через вебхук, wrangler tail). После cutover —
> все 4 прод-бота отвечают, getWebhookInfo у каждого = URL воркера, 0 Conflict в логах.
