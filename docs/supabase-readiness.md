# Подготовка к Supabase

> СТАТУС: ПЛАН, не реализовано (проверено аудитом 18.10.2026, F-N4-03). Supabase в коде
> не используется: `SUPABASE_*`/`JOB_WORKER_ID` читает только `.env.example`, очереди задач
> в проекте нет. Документ описывает задел на будущее, а не текущую архитектуру.

## Решение

Готовим **частичное подключение без миграции рабочих данных**.

Supabase будет будущим контуром для:

- очередей фоновых задач;
- журналов выполнения, повторных попыток и ошибок;
- объектов, которые появятся только после подключения.

До отдельного решения остаются авторитетными:

- SQLite `data/nails.db` для Telegram-ботов: каталог, роли, избранное, заявки, биллинг;
- Cloudflare D1 для сайта и admin-WebApp;
- текущие фото и публичная выдача через Cloudflare.

## Почему частично

Полная миграция сейчас затрагивает доступы, платежи, избранное и несколько работающих процессов. Она не нужна для подготовки очередей. Изолированный слой очереди позволит позднее подключить Supabase без изменения бизнес-данных.

## Контракт очереди

Каждая задача должна иметь:

| Поле | Назначение |
|---|---|
| `id` | UUID задачи |
| `kind` | Тип: `ai_generation`, `image_analysis`, `catalog_publish`, `notification` |
| `payload` | JSON с минимальными параметрами; без токенов и секретов |
| `status` | `queued`, `running`, `completed`, `failed`, `cancelled` |
| `attempts` | Число попыток |
| `max_attempts` | Лимит повторов |
| `run_after` | Когда задачу можно выполнять |
| `locked_at`, `locked_by` | Атомарное получение воркером |
| `result`, `last_error` | Итог либо диагностическое сообщение без секретов |
| `created_at`, `updated_at`, `completed_at` | Аудит и наблюдаемость |

Правила:

1. Обработчик должен быть идемпотентным: повтор одной задачи не создаёт вторую оплату, карточку или сообщение.
2. Воркер получает задачу атомарно и с блокировкой; зависшая задача возвращается в очередь по тайм-ауту.
3. Повторять только временные ошибки, с возрастающей задержкой.
4. Секреты, Telegram `initData`, пароли и ключи API в `payload`, `result` и `last_error` не записываются.
5. Результаты изображений остаются в текущем файловом/Cloudflare-контуре, пока отдельно не решено переносить их в Storage.

## Будущий минимальный SQL

```sql
create type public.queue_status as enum (
  'queued', 'running', 'completed', 'failed', 'cancelled'
);

create table public.job_queue (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('ai_generation', 'image_analysis', 'catalog_publish', 'notification')),
  payload jsonb not null default '{}'::jsonb,
  status public.queue_status not null default 'queued',
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 3 check (max_attempts between 1 and 10),
  run_after timestamptz not null default now(),
  locked_at timestamptz,
  locked_by text,
  result jsonb,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);

create index job_queue_claim_idx
  on public.job_queue (status, run_after, created_at)
  where status = 'queued';
```

## Что потребуется при реальном подключении

1. Supabase-проект и регион.
2. Переменные окружения только на сервере: URL проекта и ключ с минимальными правами.
3. Миграция `job_queue` и политика RLS: браузер не читает и не изменяет очередь напрямую.
4. Python-адаптер очереди и воркер.
5. Тест: поставить задачу → получить её одним воркером → обработать → записать итог; отдельно проверить повтор и зависшую блокировку.
6. Первый боевой сценарий: очередь AI-генерации. После него решить, оправдана ли миграция остального хранения.

## Критерий для полной миграции

Вернуться к переносу SQLite/D1 в Supabase только если одновременно нужны хотя бы два пункта:

- постоянная облачная работа ботов;
- несколько экземпляров воркеров;
- общая транзакционная база для сайта и ботов;
- объём/ценность данных требуют управляемых бэкапов;
- текущая синхронизация SQLite ↔ D1 создаёт реальные ошибки или задержки.
