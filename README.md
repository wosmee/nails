<div align="center">

# 💅 NailMood

**Каталог дизайнов маникюра с AI-подбором: Telegram-боты + витрина + генерация изображений**

[![tests](https://github.com/wosmee/nails/actions/workflows/tests.yml/badge.svg)](https://github.com/wosmee/nails/actions/workflows/tests.yml)
[![Python](https://img.shields.io/badge/python-3.11-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![D1](https://img.shields.io/badge/Cloudflare-D1-222?logo=cloudflare&logoColor=F38020)](https://developers.cloudflare.com/d1/)
[![License: MIT](https://img.shields.io/badge/license-MIT-4DA35B)](LICENSE)

[Прод-витрина](https://nailmood.pages.dev/) · [Архитектура](docs/deployment/cloud-architecture.md) · [v2026.11.0](https://github.com/wosmee/nails/releases/tag/v2026.11.0)

</div>

## Что это

NailMood — сервис для мастеров маникюра и их клиентов:

- **Каталог дизайнов** с AI-разметкой фотографий (форма, длина, цвет, стиль, покрытия)
- **Четыре Telegram-бота**: клиентский каталог, ревью мастера, ревью саппорта, чеки
- **Витрина-сайт** с фильтрами и избранным
- **AI-генерация изображений** дизайна по описанию
- **Биллинг**: пакеты генераций через ЮKassa + выдача доступов

## Архитектура

```
┌─────────────┐     ┌──────────────────┐     ┌──────────────────┐
│  Telegram    │────▶│  nailmood-api     │────▶│  D1  nailmood    │
│  4 bots      │     │  CF Worker        │     │  (SQLite edge)   │
└─────────────┘     └────────┬─────────┘     └──────────────────┘
                             │
              ┌──────────────┼──────────────┐
              ▼              ▼              ▼
      ┌──────────────┐ ┌───────────┐ ┌──────────────┐
      │ ЮKassa        │ │ AI-провайдер│ │ Workers      │
      │ (вебхуки)     │ │ (разметка/  │ │ Assets site  │
      │               │ │  генерация) │ │ + Pages      │
      └──────────────┘ └───────────┘ └──────────────┘
```

| Слой | Технологии | Что делает |
|---|---|---|
| `app/` | Python 3.11, python-telegram-bot | Клиентский бот, ревью-боты, бот чеков; импорт фото и AI-разметка |
| `cloudflare-worker/` | TypeScript, CF Workers, D1, KV | API витрины, вебхуки ЮKassa, Telegram-вебхуки (cutover фазы 6), выдача доступов |
| `web-catalog/` | HTML/CSS/JS, Workers Assets + Pages | Публичная витрина: фильтры, карточки, избранное |
| `admin-webapp/` | HTML/CSS/JS | Админ-панель каталога |
| `tests/` | unittest (229) | Гейт для Python-слоя |
| `cloudflare-worker/test/` | vitest | Гейт для воркера |

## Быстрый старт

```bash
# 1. Зависимости
python -m venv .venv311
.venv311/Scripts/pip install -r requirements.txt

# 2. Токены и секреты — в .env (см. .env.example)

# 3. Тесты
.venv311/Scripts/python -m unittest discover -s tests -v

# 4. Локальный запуск ботов (супервизор)
.venv311/Scripts/python tools/start_four_bots.py

# 5. Деплой публичных слоёв (гейты → сборка → воркер → сайт → Pages)
.venv311/Scripts/python tools/deploy_all.py
```

## Деплой

Порядок и гейты зашиты в `tools/deploy_all.py`:

1. Гейты: unittest + vitest + `tsc --noEmit`
2. `build_catalog.py` — сборка витрины
3. `wrangler deploy` — воркер `nailmood-api` (D1-каталог)
4. Workers Assets — витрина `nailmood-site`
5. Pages — прод `nailmood.pages.dev` (ветка `main`)

Если сеть к `api.cloudflare.com` деградировала (деплой флапает на первом GET),
используются инструменты пиннинга из `tools/`:

- `node tools/cf_ip_probe.cjs` — какие адреса `api.cloudflare.com` живы сейчас
  (DNS отдаёт ~6, живы 0–2, состав плавает ~30 с)
- `node tools/cf_pin.cjs` — preload для `NODE_OPTIONS`: пиннит `api.cloudflare.com`
  на адрес из env `CF_PIN_IP` внутри процесса wrangler
- `node tools/cf_deploy_retry.cjs <label> <wrangler-аргументы…>` — деплой с пробой
  адресов, пиннингом и ретраями (токен — env `CLOUDFLARE_API_TOKEN`)
- `node tools/probe_retry.cjs <host> <path> [METHOD] [body-файл]` — живые HTTP-пробы
  воркеров с перебором адресов хоста

## Структура

```
app/                 # боты и доменная логика (Python)
cloudflare-worker/   # API-воркер, миграции D1, тесты vitest
web-catalog/         # витрина: сборка, wrangler-site.toml (dist/images генерируется, не в git)
admin-webapp/        # админка
docs/                # архитектура, планы миграции, аудиты
photos/              # исходники каталога: <материал>/<цвет>/ (не в git)
scripts/             # отчёты по разметке, оценка анализатора
tests/               # unittest-гейты
tools/               # супервизор ботов, deploy_all.py, пиннинг CF (cf_ip_probe/cf_pin/cf_deploy_retry/probe_retry)
data/                # локальная SQLite (nails.db, не в git)
```

## AI-разметка

Фотографии проходят автоматическую разметку (форма/длина/цвет/стиль) через
vision-модель провайдера. Промпты и пороги — в `app/importer.py` (Python-контур)
и `src/analyze.js` (воркер). При ошибках лимита/баланса импорт останавливается
с понятной причиной в `data/ai_alert.txt`.

Ключи провайдера — только через переменные окружения, никогда в коде и git.

## Лицензия

[MIT](LICENSE)
