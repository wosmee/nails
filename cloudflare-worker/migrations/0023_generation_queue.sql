-- Durable payload for long-running website generations. HTTP waitUntil is limited
-- to a short grace period, so the cron worker must be able to resume queued jobs.
ALTER TABLE generations ADD COLUMN input_json TEXT;
