# NailMood («Ногти») — правила проекта

## Что это
Telegram-боты + сайт-витрина маникюра с AI-подбором дизайна. Четыре бота (клиентский,
мастер-ревью, сапорт-ревью, чеки), Python на python-telegram-bot, SQLite локально,
плюс CF Worker для API сайта и Pages для витрины.

## Структура
```
app/                 боты и логика (app.bot, app.master_review_bot, app.support_review_bot, app.receipt_bot)
tests/               30 файлов тестов (unittest)
cloudflare-worker/   CF Worker nailmood-api, D1 база nailmood, wrangler.toml
web-catalog/         витрина: build_catalog.py, dist/, wrangler-site.toml
admin-webapp/        админка
tools/               start_four_bots.py (супервизор), deploy_all.py (полный деплой), add_material_prompt.py
photos/<материал>/<цвет>/   исходники каталога
```

## Чтение проекта (не читать лишнего)
Карта проекта — память Serena `nails_codemap` (слои, роуты воркера, миграции D1, команды, грабли).
Структуру и связи берём из графа кода CBM (проект `nails`) и символов Serena, а не чтением файлов.
- `app/bot.py` (106 КБ) — только `get_file_outline` + тела нужных функций, не целиком.
- Кто вызывает функцию → `trace_path` (CBM); поиск литералов → `search_code` с `regex: true`.

## Команды
```bash
# Тесты (unittest, pytest.ini нет)
python -m unittest discover -s tests -v

# Боты локально — через супервизор (venv .venv311)
.venv311/Scripts/python.exe tools/start_four_bots.py

# Полный деплой публичных слоёв одной командой
.venv311/Scripts/python.exe tools/deploy_all.py   # или из кода: deploy_all(root)
```

## Деплой (порядок из tools/deploy_all.py)
1. `web-catalog/build_catalog.py` — сборка каталога
2. `wrangler deploy` в `cloudflare-worker/` — API-воркер `nailmood-api`
3. `wrangler deploy --config wrangler-site.toml` в `web-catalog/` — Workers Assets
4. `wrangler pages deploy dist --project-name nailmood --branch main` — прод-витрина

Прод-витрина: https://nailmood.pages.dev/ (Pages-проект `nailmood`, ветка `main`).
`nailmood-catalog` — не прод, не путать.
CF-аккаунт: `CF-аккаунт Ногтей` (отличается от аккаунта конструктора ботов).

## Конвенции
- Весь UI и тексты ботов — на русском.
- Тесты: `python -m unittest`, файлы `tests/test_*.py`. Новую логику — с тестом.
- Живой прогон ботов упирается во включённый VPN (Telegram доступен только через него).
- Телеграм-токены читаются из окружения, не логировать. В `start_four_bots.py` есть redact — использовать его.
- Оплата на сайте — ЮKassa, вебхуки в воркере. При правках биллинга проверять идемпотентность.
- Секреты — в `.env` (не коммитить).

## Проверка результата
Тесты зелёные + живой результат на проде. Для «Ногтей» деплой витрины или воркера без
проверки ответа сайта не считается сделанной работой.
