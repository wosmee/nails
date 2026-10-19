# Деплой NailMood: Render + Supabase

> СТАТУС: частично реализовано (проверено аудитом 18.10.2026, F-N4-03). Render-воркер ботов
> существует (`nailmood-telegram-bots-prod`, `render.yaml`, autoDeploy: false — деплой ручной).
> Supabase-очередь НЕ реализована: `tools/run_job_worker.py` не существует, `SUPABASE_*`
> кодом не читаются. Разделы про Supabase — план на будущее.

## Назначение первого этапа

- Render запускает четыре Telegram-бота как один постоянно работающий **Background Worker**.
- Supabase хранит только очередь и диагностику новых фоновых задач.
- SQLite `data/nails.db`, Cloudflare D1 и текущая выдача изображений не мигрируются.
- Первый кандидат на очередь — `ai_generation`; до подключения реального пути не создаём универсальные неиспользуемые обработчики.

Архитектурные границы и владельцы данных: [cloud-architecture.md](cloud-architecture.md).

## Предварительные условия

1. Рабочая копия `E:/nails` подключена к `origin`; перед подключением Render зафиксировать cloud-safe supervisor, `render.yaml` и этот runbook в приватном репозитории. Не подключать Render к незакоммиченной рабочей папке.
2. Не коммитить `.env`, SQLite-базы, `photos/`, токены или ключи. Проверить: `git check-ignore .env data/nails.db`.
3. Создать отдельные staging-проекты Render/Supabase (рекомендуется) либо явно согласовать controlled test jobs в production.
4. Выбрать регион, ближайший к предполагаемым пользователям и Supabase-проекту.
5. Подключить в Render только переменные, перечисленные в `.env.example`, и только тем сервисам, которым они необходимы.

## Render: первый Worker — Telegram-боты

Сервис описан в [`render.yaml`](../../render.yaml). Blueprint не содержит значений секретов: Render при первом создании запросит их в панели. Для import в Render выбрать репозиторий и Blueprint `render.yaml`.

| Параметр | Значение первого этапа |
|---|---|
| Имя | `nailmood-telegram-bots-prod` |
| Тип | Background Worker |
| Runtime | Python 3.11.11 (`PYTHON_VERSION` в Blueprint) |
| Регион | Frankfurt |
| Plan | Starter |
| Build command | `pip install -r requirements.txt` |
| Start command | `python tools/start_four_bots.py` |
| Экземпляры | 1, постоянно работающий paid-plan |
| Auto deploy | выключен до controlled cutover |
| Доставка Telegram | Только polling |

### Секреты первого Worker

Blueprint объявляет только те значения, которые используются ботами. Заполнить их **только в Render Environment**:

- `TELEGRAM_BOT_TOKEN`
- `MASTER_REVIEW_BOT_TOKEN`
- `SUPPORT_REVIEW_BOT_TOKEN`
- `RECEIPT_BOT_TOKEN`
- `ADMIN_TELEGRAM_USER_ID`
- `BOT_AUTH_SECRET`
- необходимые AI-переменные (`AI_*`, `IMAGE_AI_*`)

`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, Telegram API/phone-переменные импорта и `RENDER_EXTERNAL_URL` этому worker не передаются. Реальные значения не добавлять в `render.yaml`, `.env.example`, коммиты или логи.

### Признаки работоспособности

1. Build завершён успешно.
2. В stdout виден запуск всех четырёх модулей, но без значений токенов.
3. Render помечает Background Worker как running.
4. После cutover каждый бот отвечает на безопасное действие ровно один раз.

## Будущий сервис фоновых задач

| Параметр | Значение |
|---|---|
| Имя | `nailmood-job-worker-prod` |
| Тип | Background Worker |
| Экземпляры | 1 до подтверждения атомарного claim и мониторинга |
| Start command | `python tools/run_job_worker.py` после реализации и тестов |
| Секреты | `SUPABASE_URL`, серверный ключ Supabase и только ключи обработчика |

Токены Telegram не передавать этому воркеру, если конкретный обработчик не обязан отправлять сообщение.

## Логи, откат и аварийный сценарий

- Логи Render — основной источник диагностики процесса; писать только stdout/stderr и не выводить секреты.
- Откат — redeploy предыдущего проверенного Git commit.
- Аварийный переход на ноутбук допустим **только после остановки Render worker**, иначе два poller-а одного токена начнут конфликтовать.
- Перед production cutover отдельно подтвердить: локальный супервизор остановлен, все четыре дочерних процесса завершены, на Render нужный commit и все секреты.

## Ротация секретов

1. Сгенерировать/получить новый секрет у провайдера.
2. Обновить его только в Render environment variables нужного сервиса.
3. Выполнить controlled restart/redeploy и безопасный smoke test.
4. Отозвать старый секрет у провайдера.
5. Проверить логи и Git-историю на отсутствие утечки.

## Проверка перед любым production cutover

- [ ] Приватный Git-репозиторий содержит исходники без `.env` и секретов.
- [ ] Supabase используется только для очереди, с RLS и без доступа браузера.
- [ ] У Render готов корректный start command, не зависящий от локального `.venv311`.
- [ ] Локальный supervisor не будет одновременно poll-ить с Render.
- [ ] Пройдены unit/integration tests очереди и controlled smoke test каждого бота.
- [ ] Есть предыдущий проверенный Git commit для rollback.
