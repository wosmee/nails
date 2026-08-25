DELETE FROM orders
WHERE id IN (
  SELECT id FROM (
    SELECT id, ROW_NUMBER() OVER (
      PARTITION BY user_id, product_type, product_name, provider
      ORDER BY created_at DESC, id DESC
    ) AS row_number
    FROM orders
    WHERE status = 'pending'
  )
  WHERE row_number > 1
);

ALTER TABLE orders ADD COLUMN checkout_url TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_one_pending_checkout
  ON orders(user_id, product_type, product_name, provider)
  WHERE status = 'pending';
