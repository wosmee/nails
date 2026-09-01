DROP TABLE IF EXISTS collection_designs;
DROP TABLE IF EXISTS collections;
DELETE FROM request_rate_limits WHERE scope = 'collections';
