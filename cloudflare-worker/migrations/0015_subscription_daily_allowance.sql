-- Subscriptions are sold as "N generations per day for 30 days"
-- (web-catalog/offer.html section 3). Until now `generations_total` held the
-- whole month's portion, so a 259 RUB Premium subscription delivered 11
-- generations instead of 11 a day.
--
-- `daily_generations` is the per-day portion. It stays NULL for one-shot
-- products (packages, trial, manual package grants), which keep their current
-- behaviour untouched.
-- `allowance_date` is the UTC day the current portion was granted for. The
-- worker refills when it is older than today and sets the balance back to the
-- daily portion: what is left unused at midnight is lost, as the offer states.
ALTER TABLE entitlements ADD COLUMN daily_generations INTEGER;
ALTER TABLE entitlements ADD COLUMN allowance_date TEXT;

-- Existing subscriptions were sold with the daily promise, so they inherit the
-- daily portion equal to what they were granted. Leaving `allowance_date` NULL
-- makes the next refill grant a fresh portion immediately.
UPDATE entitlements SET daily_generations = generations_total
  WHERE product_type = 'subscription' AND daily_generations IS NULL;

CREATE INDEX IF NOT EXISTS idx_entitlements_daily_allowance ON entitlements(product_type, allowance_date);
