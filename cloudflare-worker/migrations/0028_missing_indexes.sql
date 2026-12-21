-- Волна оптимизаций 21.12.2026: недостающие вторичные индексы под живые
-- запросы продакшена. Все IF NOT EXISTS — идемпотентно.
--
-- 1. favorites: /me/favorites и favoriteDesigns (bot-catalog.js) сортируют
--    по created_at внутри пользователя; PK (user_id, design_id) покрывает
--    поиск, но не порядок — без индекса сортировка идёт по временной таблице.
CREATE INDEX IF NOT EXISTS idx_favorites_user_created ON favorites(user_id, created_at DESC);
--
-- 2. designs.ai_image_hash: дедуп-проверка при КАЖДОЙ загрузке фото в каталог
--    (bot-main.js receiveUploadPhoto) ищет по этому полю без индекса — full scan
--    на каждый файл.
CREATE INDEX IF NOT EXISTS idx_designs_ai_image_hash ON designs(ai_image_hash) WHERE ai_image_hash != '';
--
-- 3. orders.user_id: /me/account (accountSummary) читает последние покупки
--    пользователя LIMIT 20; без индекса — full scan orders на каждый профиль.
CREATE INDEX IF NOT EXISTS idx_orders_user_created ON orders(user_id, created_at DESC);
