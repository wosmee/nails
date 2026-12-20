-- v2.0: аватар мастера для витрины. file_id Telegram с веба недоступен,
-- поэтому байты аватара дублируются в media_blobs и раздаются роутом /img/:id.
ALTER TABLE masters_profile ADD COLUMN avatar_blob_id INTEGER;
