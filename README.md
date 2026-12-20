<div align="center">

# 💅 NailMood

**Каталог дизайнов маникюра с AI-подбором: Telegram-боты + витрина + генерация изображений**

[![tests](https://github.com/wosmee/nails/actions/workflows/tests.yml/badge.svg)](https://github.com/wosmee/nails/actions/workflows/tests.yml)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![D1](https://img.shields.io/badge/Cloudflare-D1-222?logo=cloudflare&logoColor=F38020)](https://developers.cloudflare.com/d1/)
[![License: MIT](https://img.shields.io/badge/license-MIT-4DA35B)](LICENSE)

[Прод-витрина](https://nailmood.pages.dev/) · [v2.0](https://github.com/wosmee/nails/releases/tag/v2.0)

</div>

## Витрина и AI-подбор

![Витрина NailMood](web-catalog/dist/images/screenshot.png)

Сервис для мастеров маникюра и клиентов:

- **Каталог дизайнов**: поиск по AI-тегам (форма, длина, цвет, стиль, покрытие)
- **Витрина-сайт**: фильтрация, избранное, карточки дизайнов
- **Система мастеров v2.0**: пошаговый онбординг мастера в боте (имя → город → аватар),
  каталог работ мастеров с авторством и профиль мастера на витрине
- **Четыре Telegram-бота**: каталог для клиентов, ревью для мастеров, саппорт, чеки
- **AI-генерация**: создание концептов по описанию (GPT-4/DALL-E)
- **Биллинг**: пакеты генераций и подписки (Start/Pro/Premium) через ЮKassa

## Архитектура

Всё живёт на Cloudflare: один воркер обслуживает и API витрины, и вебхуки четырёх ботов.
Второго (локального) контура нет — миграция с ПК завершена, фазы 0–7 плана
`docs/MIGRATION-PLAN-CF.md`.

```
Telegram ──webhook──▶ /tg/main /tg/master /tg/support /tg/receipt ─┐
Браузер  ──────────▶ /catalog /me/* /admin/* /payments /webhooks  ─┴─▶ nailmood-api
                                                                        (CF Worker)
                     ┌──────────────┬──────────────┬──────────────┐
                     ▼              ▼              ▼              ▼
              ┌────────────┐ ┌───────────┐ ┌────────────┐ ┌──────────────┐
              │ D1 nailmood│ │ ЮKassa    │ │ AI-провайдер│ │ Workers      │
              │ (SQLite)   │ │ (вебхуки) │ │ (разметка/  │ │ Assets +     │
              │            │ │           │ │  генерация) │ │ Pages        │
              └────────────┘ └───────────┘ └────────────┘ └──────────────┘
```

| Слой | Технологии | Что делает |
|---|---|---|
| `cloudflare-worker/` | TypeScript/JS, grammY, CF Workers, D1, KV | API витрины, вебхуки четырёх ботов, вебхуки ЮKassa, AI-разметка и генерация, выдача доступов |
| `web-catalog/` | HTML/CSS/JS, Workers Assets + Pages | Публичная витрина: фильтры, карточки, избранное, генерация |
| `admin-webapp/` | HTML/CSS/JS | Админ-панель каталога |
| `tests/` | unittest | Гейт сборки витрины и порядка деплоя |
| `cloudflare-worker/test/` | vitest | Основной гейт воркера |

Картинки каталога (`web-catalog/dist/images/*.webp`) лежат в git: рендер шёл с Python-контура,
который удалён, а витрина отдаёт их относительным путём `images/<id>.webp`. Данные карточек —
из D1 через `GET /catalog`.

## Быстрый старт

```bash
# 1. Тесты витрины и деплой-цепочки
python -m unittest discover -s tests -v

# 2. Тесты воркера
cd cloudflare-worker && npm ci && node node_modules/vitest/vitest.mjs run

# 3. Деплой публичных слоёв (гейты → сборка → воркер → сайт → Pages)
python tools/deploy_all.py
```

## Деплой

Порядок и гейты зашиты в `tools/deploy_all.py`:

1. Гейты: vitest + `tsc --noEmit` воркера
2. `web-catalog/build_catalog.py` — сборка витрины (статика + проверка картинок)
3. `wrangler deploy` — воркер `nailmood-api` (D1-каталог, вебхуки ботов)
4. Workers Assets — витрина-близнец `nailmood-site`
5. Pages — прод `nailmood.pages.dev` (ветка `main`)

Близнец на Workers Assets оставлен как приёмочный канал: `pages.dev` из агентской среды
недоступен (DPI), а тот же `dist` на `workers.dev` открывается.

Если сеть к `api.cloudflare.com` деградировала (деплой флапает на первом GET),
используются инструменты пиннинга из `tools/`:

- `node tools/cf_ip_probe.cjs` — какие адреса `api.cloudflare.com` живы сейчас
- `node tools/cf_pin.cjs` — preload для `NODE_OPTIONS`: пиннит `api.cloudflare.com`
  на адрес из env `CF_PIN_IP` внутри процесса wrangler
- `node tools/cf_deploy_retry.cjs <label> <wrangler-аргументы…>` — деплой с пробой
  адресов, пиннингом и ретраями (токен — env `CLOUDFLARE_API_TOKEN`)
- `node tools/probe_retry.cjs <host> <path> [METHOD] [body-файл]` — живые HTTP-пробы
  воркеров с перебором адресов хоста

## Структура

```
cloudflare-worker/   # API-воркер, боты (grammY), миграции D1, тесты vitest
web-catalog/         # витрина: сборка, wrangler-site.toml, dist/ (картинки в git)
admin-webapp/        # админка
docs/                # план миграции, аудиты
scripts/             # отчёты по разметке
tests/               # unittest-гейты витрины и деплоя
tools/               # deploy_all.py, пиннинг CF, экспорт/сверка D1
data/                # локальная SQLite (архив, не в git)
```

## AI-разметка

Фотографии проходят автоматическую разметку (форма/длина/цвет/стиль) через
vision-модель провайдера. Промпты и пороги — в `cloudflare-worker/src/analyze.js`.

Ключи провайдера — только через переменные окружения и секреты воркера, никогда в коде и git.

## Лицензия

[MIT](LICENSE)
